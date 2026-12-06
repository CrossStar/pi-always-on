"""doc_read：把 PDF / 图片 / Word / Excel / PPT / 文本读成分页、分块的文字，每块带锚点（design/plugins.md C3）。

输入 {path, pages?, images?: 'auto'|'never'|'always', maxChars?}
输出 {file, path, kind, page_count, pages: [{page, label?, text, blocks: [{id, text, bbox?}], image?: {path, width, height, mime, bytes}}],
      image_pages, truncated, chars}

不做本地 OCR：扫描页与图片交给能看图的模型（D45）。
- PDF：文字层（PyMuPDF）；images=auto 时，文字很少的页（扫描页）渲染成图片（约 150 dpi，长边不超过 1600 px，
  单张不超过约 1.5 MB，JPEG 更小时用 JPEG），存到工作区的 .ao/pages/<文件 sha1>-p<页>.<png|jpg>，页里给出 image；
  always 时每页都渲染（表格、图表页也让模型看图），never 时不渲染。
- 图片：同样归一化后给出 image（images=never 时只返回空页）。
- Word：段落与表格行为块（p12 / t2r3），没有页码（page 为 null）。
- Excel：每张工作表一页（label 为表名），非空单元格为块（Sheet1!B3），值取文件里缓存的计算结果。
- PPT：每张幻灯片一页，形状为块（s3sh2），表格行为块（s3t1r2）。
- 文本（.txt/.md/.csv）：一页（page 为 null），空行分段为块（p3）。
"""

from __future__ import annotations

import hashlib
import os
import re
from typing import Any

from aocommon import ToolError, log, main, rel, resolve_in, workspace

PDF = {".pdf"}
IMAGE = {".png", ".jpg", ".jpeg", ".bmp", ".tif", ".tiff", ".webp"}
DOCX = {".docx"}
XLSX = {".xlsx", ".xlsm"}
PPTX = {".pptx"}
TEXT = {".txt", ".md", ".csv", ".tsv"}

# 一页文字少于这么多个非空白字符时，auto 模式认为是扫描页（或几乎只有图）
SCAN_MIN_CHARS = 30
IMAGE_DPI = 150
IMAGE_MAX_SIDE = 1600
IMAGE_MAX_BYTES = 1_500_000


def kind_of(path: str) -> str:
    ext = os.path.splitext(path)[1].lower()
    for kind, exts in (("pdf", PDF), ("image", IMAGE), ("docx", DOCX), ("xlsx", XLSX), ("pptx", PPTX), ("text", TEXT)):
        if ext in exts:
            return kind
    raise ToolError(f"unsupported file type {ext or '(none)'}; supported: pdf, images, docx, xlsx, pptx, txt, md, csv")


def parse_pages(raw: Any, count: int) -> list[int]:
    """pages：[1, 3] 或 "1-3,5"（从 1 开始）；省略为全部。"""
    if raw is None or raw == "" or raw == []:
        return list(range(1, count + 1))
    out: list[int] = []
    if isinstance(raw, int):
        raw = [raw]
    if isinstance(raw, str):
        for part in raw.split(","):
            part = part.strip()
            if not part:
                continue
            m = re.fullmatch(r"(\d+)\s*-\s*(\d+)", part)
            if m:
                out.extend(range(int(m.group(1)), int(m.group(2)) + 1))
            elif part.isdigit():
                out.append(int(part))
            else:
                raise ToolError(f"pages: cannot parse {part!r} (use e.g. \"1-3,5\")")
    elif isinstance(raw, list):
        for x in raw:
            if not isinstance(x, int):
                raise ToolError("pages must be page numbers (from 1)")
            out.append(x)
    else:
        raise ToolError("pages must be a list of page numbers or a string like \"1-3,5\"")
    bad = [p for p in out if p < 1 or p > count]
    if bad:
        raise ToolError(f"pages {bad[:5]} out of range 1–{count}")
    return sorted(set(out))


def clean(s: str) -> str:
    return re.sub(r"[ \t\u00a0]+\n", "\n", s.replace("\r\n", "\n").replace("\r", "\n")).strip()


# ---------------------------------------------------------------------------------------------


def file_sha1(path: str) -> str:
    h = hashlib.sha1()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def render_image(page: Any, sha: str, n: int, native: tuple[int, int] | None = None) -> dict[str, Any]:
    """把一页（或一张图片）渲染成给模型看的图：约 150 dpi、长边 ≤ 1600 px；PNG 与 JPEG 取小的，超过上限时降分辨率。
    存到工作区的 .ao/pages/ 下（按文件内容 sha1 命名，同一文件重复读直接复用）。"""
    import pymupdf

    cache = os.path.join(workspace(), ".ao", "pages")
    os.makedirs(cache, exist_ok=True)
    for ext in ("png", "jpg"):
        hit = os.path.join(cache, f"{sha[:16]}-p{n}.{ext}")
        if os.path.exists(hit):
            pix = pymupdf.Pixmap(hit)
            return {"path": rel(hit), "width": pix.width, "height": pix.height, "mime": "image/png" if ext == "png" else "image/jpeg", "bytes": os.path.getsize(hit)}
    w, h = page.rect.width, page.rect.height
    if native is not None:
        # 图片文件：不放大，只在超过长边上限时缩小
        scale = (native[0] / max(1.0, w)) * min(1.0, IMAGE_MAX_SIDE / max(1, native[0], native[1]))
    else:
        scale = min(IMAGE_DPI / 72, IMAGE_MAX_SIDE / max(1.0, w, h))
    data, ext = b"", "png"
    for _ in range(6):
        pix = page.get_pixmap(matrix=pymupdf.Matrix(scale, scale), alpha=False)
        png = pix.tobytes("png")
        jpg = pix.tobytes("jpeg", jpg_quality=85)
        data, ext = (png, "png") if len(png) <= len(jpg) else (jpg, "jpg")
        if len(data) <= IMAGE_MAX_BYTES:
            break
        scale *= 0.75
    target = os.path.join(cache, f"{sha[:16]}-p{n}.{ext}")
    tmp = f"{target}.tmp-{os.getpid()}"
    with open(tmp, "wb") as f:
        f.write(data)
    os.replace(tmp, target)
    return {"path": rel(target), "width": pix.width, "height": pix.height, "mime": "image/png" if ext == "png" else "image/jpeg", "bytes": len(data)}


def read_pdf(path: str, pages: Any, images: str) -> tuple[list[dict[str, Any]], int]:
    import pymupdf

    doc = pymupdf.open(path)
    count = doc.page_count
    wanted = parse_pages(pages, count)
    sha = file_sha1(path) if images != "never" else ""
    out: list[dict[str, Any]] = []
    for n in wanted:
        page = doc[n - 1]
        blocks = []
        for b in page.get_text("blocks", sort=True):
            x0, y0, x1, y1, text, _no, btype = b[:7]
            if btype != 0:
                continue
            t = clean(text)
            if t:
                blocks.append({"id": f"p{n}b{len(blocks) + 1}", "text": t, "bbox": [round(x0, 1), round(y0, 1), round(x1, 1), round(y1, 1)]})
        text = "\n".join(b["text"] for b in blocks)
        entry: dict[str, Any] = {"page": n, "text": text, "blocks": blocks}
        dense = len(re.sub(r"\s", "", text))
        if images == "always" or (images == "auto" and dense < SCAN_MIN_CHARS):
            entry["image"] = render_image(page, sha, n)
            log("image", f"page {n}: {entry['image']['width']}x{entry['image']['height']} {entry['image']['mime']} {entry['image']['bytes']} B")
        out.append(entry)
    doc.close()
    return out, count


def read_image(path: str, images: str) -> list[dict[str, Any]]:
    import pymupdf

    entry: dict[str, Any] = {"page": 1, "text": "", "blocks": []}
    if images != "never":
        doc = pymupdf.open(path)
        src = pymupdf.Pixmap(path)
        pdf = pymupdf.open("pdf", doc.convert_to_pdf())
        entry["image"] = render_image(pdf[0], file_sha1(path), 1, (src.width, src.height))
        pdf.close()
        doc.close()
    return [entry]


def read_docx(path: str) -> list[dict[str, Any]]:
    import docx
    from docx.table import Table

    from docxrev import q, visible_text

    d = docx.Document(path)
    blocks = []
    pi = 0
    ti = 0
    # 文字按“接受修订后”的样子读：含修订插入（w:ins）的文字，不含删除（w:del）的文字（C5）
    for el in d.element.body.iterchildren():
        tag = el.tag.rsplit("}", 1)[-1]
        if tag == "p":
            pi += 1
            t = clean(visible_text(el))
            if t:
                blocks.append({"id": f"p{pi}", "text": t})
        elif tag == "tbl":
            ti += 1
            for ri, row in enumerate(Table(el, d).rows, start=1):
                cells: list[str] = []
                for c in row.cells:
                    ct = clean("\n".join(visible_text(p) for p in c._tc.iter(q("p"))))
                    # 合并单元格在 python-docx 里会重复出现：相邻重复的只留一个
                    if not cells or cells[-1] != ct:
                        cells.append(ct)
                t = " | ".join(cells).strip(" |")
                if t:
                    blocks.append({"id": f"t{ti}r{ri}", "text": t})
    return [{"page": None, "text": "\n".join(b["text"] for b in blocks), "blocks": blocks}]


def fmt_cell(v: Any) -> str:
    if isinstance(v, float):
        return f"{v:.10g}"
    return str(v)


def read_xlsx(path: str, pages: Any) -> tuple[list[dict[str, Any]], int]:
    import openpyxl

    wb = openpyxl.load_workbook(path, data_only=True, read_only=True)
    names = wb.sheetnames
    wanted = parse_pages(pages, len(names))
    out = []
    for n in wanted:
        ws = wb[names[n - 1]]
        blocks = []
        lines = []
        for row in ws.iter_rows():
            parts = []
            for c in row:
                if c.value is None or (isinstance(c.value, str) and c.value.strip() == ""):
                    continue
                coord = f"{c.column_letter}{c.row}"
                v = fmt_cell(c.value).strip()
                blocks.append({"id": f"{ws.title}!{coord}", "text": v})
                parts.append(f"{coord}: {v}")
            if parts:
                lines.append("\t".join(parts))
        out.append({"page": n, "label": ws.title, "text": "\n".join(lines), "blocks": blocks})
    wb.close()
    return out, len(names)


def read_pptx(path: str, pages: Any) -> tuple[list[dict[str, Any]], int]:
    from pptx import Presentation

    prs = Presentation(path)
    slides = list(prs.slides)
    wanted = parse_pages(pages, len(slides))
    out = []
    for n in wanted:
        s = slides[n - 1]
        blocks = []
        ti = 0
        for si, sh in enumerate(s.shapes, start=1):
            if sh.has_text_frame:
                t = clean(sh.text_frame.text)
                if t:
                    blocks.append({"id": f"s{n}sh{si}", "text": t})
            if getattr(sh, "has_table", False) and sh.has_table:
                ti += 1
                for ri, row in enumerate(sh.table.rows, start=1):
                    t = " | ".join(clean(c.text) for c in row.cells).strip(" |")
                    if t:
                        blocks.append({"id": f"s{n}t{ti}r{ri}", "text": t})
        if s.has_notes_slide:
            t = clean(s.notes_slide.notes_text_frame.text)
            if t:
                blocks.append({"id": f"s{n}notes", "text": t})
        out.append({"page": n, "text": "\n".join(b["text"] for b in blocks), "blocks": blocks})
    return out, len(slides)


def read_text(path: str) -> list[dict[str, Any]]:
    raw = open(path, "rb").read()
    for enc in ("utf-8-sig", "gb18030"):
        try:
            text = raw.decode(enc)
            break
        except UnicodeDecodeError:
            continue
    else:
        text = raw.decode("utf-8", errors="replace")
    text = clean(text)
    blocks = [{"id": f"p{i}", "text": p.strip()} for i, p in enumerate(re.split(r"\n\s*\n", text), start=1) if p.strip()]
    return [{"page": None, "text": text, "blocks": blocks}]


# ---------------------------------------------------------------------------------------------


def run(args: dict[str, Any]) -> dict[str, Any]:
    path = resolve_in(args.get("path"))
    if os.path.isdir(path):
        raise ToolError(f"{args.get('path')} is a folder; use doc_inventory to list it")
    images = args.get("images", "auto")
    if images not in ("auto", "never", "always"):
        raise ToolError("images must be auto, never or always")
    max_chars = args.get("maxChars", 200_000)
    if not isinstance(max_chars, int) or max_chars < 100:
        raise ToolError("maxChars must be an integer >= 100")
    kind = kind_of(path)
    log("read", f"{rel(path)} kind={kind} images={images}")
    if kind == "pdf":
        pages, count = read_pdf(path, args.get("pages"), images)
    elif kind == "image":
        pages, count = read_image(path, images), 1
    elif kind == "docx":
        pages, count = read_docx(path), 1
    elif kind == "xlsx":
        pages, count = read_xlsx(path, args.get("pages"))
    elif kind == "pptx":
        pages, count = read_pptx(path, args.get("pages"))
    else:
        pages, count = read_text(path), 1

    # 总长度上限：超过时后面的页截掉（保留已经完整的页）
    total = 0
    truncated = False
    kept = []
    for p in pages:
        if total + len(p["text"]) > max_chars:
            truncated = True
            room = max_chars - total
            if room > 200 or not kept:
                p["text"] = p["text"][:room]
                acc = 0
                blocks = []
                for b in p["blocks"]:
                    acc += len(b["text"]) + 1
                    if acc > room:
                        break
                    blocks.append(b)
                p["blocks"] = blocks
                kept.append(p)
                total += len(p["text"])
            break
        kept.append(p)
        total += len(p["text"])
    image_pages = [p["page"] for p in kept if "image" in p]
    log("read", f"{len(kept)} page(s), {total} chars{' (truncated)' if truncated else ''}, image pages={len(image_pages)}")
    return {
        "file": os.path.basename(path),
        "path": rel(path),
        "kind": kind,
        "page_count": count,
        "pages": kept,
        "image_pages": image_pages,
        "truncated": truncated,
        "chars": total,
    }


if __name__ == "__main__":
    main("doc_read", run)
