"""review_parse：把评审意见文件拆成逐条的意见清单（design/plugins.md C5）。

输入 {path, maxItems?: 500}（.docx / .xlsx / .txt / .md）
输出 {path, style, count, comments: [{id, text, page?, section?, source}], truncated}

- 表格优先：Word 表格或 Excel 工作表里有“意见 / 问题 / 内容”一类的表头时，每一行是一条（“序号 / 编号”列作 id，
  “页码 / 位置”列作 page，“章节 / 部位 / 专业”列作 section）。
- 否则按编号拆文字：1. / 1、/ 1．/ （1）/ (1) / 1) / ① / 第1条 / 一、（多种编号并存时取条数最多且连续的一种作为“意见”，
  更高一级的编号（例如 一、二、）作为 section）；没有编号的行接到上一条。
- page：意见里写的“第 12 页 / P.12 / p.12 / 12 页”（P75 这类不算页码）；source：意见在文件里的位置（Word 段落 p12 / 表格行 t1r3、Excel 行 Sheet1!3、文本第 N 行）。
- 只解析、不判断；逐条处理后用 review_reply 生成回复表。
"""

from __future__ import annotations

import os
import re
from typing import Any

from aocommon import ToolError, log, main, rel, resolve_in

CN_NUM = "一二三四五六七八九十"
CIRCLED = "①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳"

# (样式名, 正则)：group(1) 为编号，group(2) 为正文
STYLES: list[tuple[str, re.Pattern[str]]] = [
    ("cn", re.compile(r"^\s*([一二三四五六七八九十]{1,3})\s*[、.．]\s*(.*)$")),
    ("article", re.compile(r"^\s*第\s*(\d{1,3}|[一二三四五六七八九十]{1,3})\s*条\s*[：:、.．]?\s*(.*)$")),
    ("paren", re.compile(r"^\s*[（(]\s*(\d{1,3})\s*[）)]\s*(.*)$")),
    ("dot", re.compile(r"^\s*(\d{1,3})\s*[.．](?!\d)\s*(.*)$")),
    ("dun", re.compile(r"^\s*(\d{1,3})\s*、\s*(.*)$")),
    ("half", re.compile(r"^\s*(\d{1,3})\s*[)）]\s*(.*)$")),
    ("circled", re.compile(r"^\s*([①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳])\s*(.*)$")),
]

PAGE = re.compile(r"(?:第\s*(\d{1,4})\s*页|(?<![A-Za-z])[Pp](?:age)?\.\s*(\d{1,4})(?!\d)|(\d{1,4})\s*页)")

COMMENT_HEAD = re.compile(r"(评审)?(意见|问题|内容|建议|审查意见|专家意见|comment)", re.I)
ID_HEAD = re.compile(r"^(序号|编号|No\.?|#|序)$", re.I)
PAGE_HEAD = re.compile(r"(页码|页|位置|page)", re.I)
SECTION_HEAD = re.compile(r"(章节|部位|专业|分项|类别|section)", re.I)


def cn_value(s: str) -> int:
    if s.isdigit():
        return int(s)
    if s in CIRCLED:
        return CIRCLED.index(s) + 1
    total = 0
    if "十" in s:
        a, _, b = s.partition("十")
        total = (CN_NUM.index(a) + 1 if a else 1) * 10 + (CN_NUM.index(b) + 1 if b else 0)
    else:
        total = CN_NUM.index(s) + 1 if s in CN_NUM else 0
    return total


def page_of(text: str) -> int | None:
    m = PAGE.search(text)
    if m is None:
        return None
    return int(next(g for g in m.groups() if g))


# ---------------------------------------------------------------------------------------------
# 表格


def from_table(rows: list[tuple[str, list[str]]]) -> list[dict[str, Any]] | None:
    """rows：[(位置, 单元格文字)]；找到意见表头时返回意见列表。"""
    for hi, (_, head) in enumerate(rows[:5]):
        cols = [c.strip() for c in head]
        ci = next((i for i, c in enumerate(cols) if COMMENT_HEAD.search(c) and not ID_HEAD.match(c)), None)
        if ci is None:
            continue
        ii = next((i for i, c in enumerate(cols) if ID_HEAD.match(c)), None)
        pi = next((i for i, c in enumerate(cols) if i != ci and PAGE_HEAD.search(c)), None)
        si = next((i for i, c in enumerate(cols) if i not in (ci, pi) and SECTION_HEAD.search(c)), None)
        out = []
        for src, r in rows[hi + 1 :]:
            text = r[ci].strip() if ci < len(r) else ""
            if not text:
                continue
            item: dict[str, Any] = {"id": (r[ii].strip() if ii is not None and ii < len(r) and r[ii].strip() else str(len(out) + 1)), "text": text, "source": src}
            if pi is not None and pi < len(r) and r[pi].strip():
                pg = page_of(r[pi]) if not r[pi].strip().isdigit() else int(r[pi].strip())
                if pg is not None:
                    item["page"] = pg
                else:
                    item["location"] = r[pi].strip()
            elif page_of(text) is not None:
                item["page"] = page_of(text)
            if si is not None and si < len(r) and r[si].strip():
                item["section"] = r[si].strip()
            out.append(item)
        if out:
            return out
    return None


# ---------------------------------------------------------------------------------------------
# 编号文字


def from_lines(lines: list[tuple[str, str]]) -> tuple[str, list[dict[str, Any]]]:
    """lines：[(位置, 一行文字)]。返回 (主编号样式, 意见列表)。

    “一、”在有别的编号时作章节（section）；第一个出现的编号样式是主样式；别的样式紧跟在主样式的一条之后、
    且从 1 开始时视为它的小项（并进这一条），否则与主样式同级（各自成条，例如混用 1. 与 2、）。
    """
    def match(line: str) -> tuple[str, str, str] | None:
        for name, rx in STYLES:
            m = rx.match(line)
            if m and m.group(2).strip():
                return name, m.group(1), m.group(2).strip()
        return None

    found = [m for m in (match(t) for _, t in lines) if m is not None]
    if not found:
        # 没有编号：每个非空段落一条
        out = [{"id": str(i + 1), "text": t.strip(), "source": src} for i, (src, t) in enumerate((s, t) for s, t in lines if t.strip())]
        for it in out:
            pg = page_of(it["text"])
            if pg is not None:
                it["page"] = pg
        return "paragraphs", out
    only_cn = all(m[0] == "cn" for m in found)
    primary = "cn" if only_cn else next(m[0] for m in found if m[0] != "cn")
    sub: set[str] = set()
    out: list[dict[str, Any]] = []
    section: str | None = None
    cur: dict[str, Any] | None = None
    for src, line in lines:
        if not line.strip():
            continue
        m = match(line)
        if m is not None and m[0] == "cn" and not only_cn:
            section = m[2]
            cur = None
            continue
        if m is not None:
            name, num, body = m
            if name != primary and cur is not None and cur["_style"] == primary and (name in sub or cn_value(num) == 1):
                sub.add(name)
                cur["text"] += "\n" + line.strip()
                continue
            cur = {"id": str(cn_value(num)), "text": body, "source": src, "_style": name}
            if section is not None:
                cur["section"] = section
            out.append(cur)
        elif cur is not None:
            cur["text"] += "\n" + line.strip()
    # 编号在不同章节里重复（每章从 1 开始）时，id 带上章节序号：2-1；仍有重复时按顺序编号
    ids = [o["id"] for o in out]
    if len(set(ids)) < len(ids):
        sec_no: dict[str, int] = {}
        for o in out:
            sec = o.get("section") or ""
            if sec not in sec_no:
                sec_no[sec] = len(sec_no) + 1
            o["id"] = f"{sec_no[sec]}-{o['id']}" if len(sec_no) > 1 or sec else o["id"]
        if len({o["id"] for o in out}) < len(out):
            for k, o in enumerate(out, start=1):
                o["id"] = str(k)
    for o in out:
        del o["_style"]
        pg = page_of(o["text"])
        if pg is not None:
            o["page"] = pg
    return primary, out


# ---------------------------------------------------------------------------------------------


def read_docx(path: str) -> tuple[list[list[tuple[str, list[str]]]], list[tuple[str, str]]]:
    import docx
    from docx.table import Table
    from docx.text.paragraph import Paragraph

    d = docx.Document(path)
    tables: list[list[tuple[str, list[str]]]] = []
    lines: list[tuple[str, str]] = []
    pi = ti = 0
    for el in d.element.body.iterchildren():
        tag = el.tag.rsplit("}", 1)[-1]
        if tag == "p":
            pi += 1
            p = Paragraph(el, d)
            for k, part in enumerate(p.text.split("\n")):
                lines.append((f"p{pi}", part))
        elif tag == "tbl":
            ti += 1
            rows = []
            for ri, row in enumerate(Table(el, d).rows, start=1):
                cells: list[str] = []
                prev = None
                for c in row.cells:
                    # 合并单元格在 python-docx 里重复出现：相邻同一个格只留一次
                    if prev is not None and c._tc is prev:
                        continue
                    prev = c._tc
                    cells.append(c.text.strip())
                rows.append((f"t{ti}r{ri}", cells))
            tables.append(rows)
    return tables, lines


def read_xlsx(path: str) -> list[list[tuple[str, list[str]]]]:
    import openpyxl

    wb = openpyxl.load_workbook(path, data_only=True, read_only=True)
    out = []
    for ws in wb.worksheets:
        rows = []
        for ri, row in enumerate(ws.iter_rows(values_only=True), start=1):
            cells = ["" if v is None else (f"{v:g}" if isinstance(v, float) else str(v)) for v in row]
            if any(c.strip() for c in cells):
                rows.append((f"{ws.title}!{ri}", cells))
        out.append(rows)
    return out


def run(args: dict[str, Any]) -> dict[str, Any]:
    src = resolve_in(args.get("path"), "path")
    ext = os.path.splitext(src)[1].lower()
    limit = args.get("maxItems") if isinstance(args.get("maxItems"), int) and args.get("maxItems") > 0 else 500
    comments: list[dict[str, Any]] | None = None
    style = "table"
    if ext == ".docx":
        tables, lines = read_docx(src)
        for t in tables:
            comments = from_table(t)
            if comments:
                break
        if not comments:
            # 没有意见表：表格里的文字也按行并进来（有的意见写在一个单元格里）
            for t in tables:
                for srcpos, cells in t:
                    for c in cells:
                        for part in c.split("\n"):
                            lines.append((srcpos, part))
            style, comments = from_lines(lines)
    elif ext in (".xlsx", ".xlsm"):
        for t in read_xlsx(src):
            comments = from_table(t)
            if comments:
                break
        if not comments:
            lines = [(s, " ".join(c for c in cells if c.strip())) for t in read_xlsx(src) for s, cells in t]
            style, comments = from_lines(lines)
    elif ext in (".txt", ".md"):
        with open(src, "rb") as f:
            raw = f.read()
        for enc in ("utf-8-sig", "gb18030"):
            try:
                text = raw.decode(enc)
                break
            except UnicodeDecodeError:
                continue
        else:
            raise ToolError("cannot decode the text file (utf-8 / gb18030)")
        lines = [(f"line {i}", re.sub(r"^\s*(#+|[-*+]\s+(?=\S))\s*", "", ln) if ext == ".md" else ln) for i, ln in enumerate(text.splitlines(), start=1)]
        style, comments = from_lines(lines)
    else:
        raise ToolError("path must be a .docx, .xlsx, .txt or .md file")
    comments = comments or []
    truncated = len(comments) > limit
    log("parse", f"{rel(src)}: {len(comments)} comment(s), style={style}")
    return {"path": rel(src), "style": style, "count": len(comments), "comments": comments[:limit], "truncated": truncated}


if __name__ == "__main__":
    main("review_parse", run)
