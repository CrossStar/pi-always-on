"""review_reply：按评审意见逐条生成回复表（.xlsx 与 .docx 各一份；design/plugins.md C5）。

输入 {comments?: [{id?, text, page?, section?}] | path?: 评审意见文件（先按 review_parse 拆条）,
      changes: [{comment: id | 序号(从 1 开始), action: 采纳|部分采纳|不采纳|…, note?, location?, before?, after?}],
      out: "输出/评审意见回复表", title?: "评审意见回复表", project?}
输出 {xlsx, docx, rows, unhandled: [id…], counts: {采纳: n, …}}（counts 按每条意见的第一处处理方式计）

- 表格列：序号、评审意见、处理情况（action + 说明）、修改位置、修改前、修改后；一条意见有几处修改时合并在同一行（分行列出）。
- 内容由你（agent）提供，工具只排版：标题、表头加粗底纹、自动换行、列宽、Word 横向页面；没有对应修改的意见在处理情况写“（待处理）”，
  并在 unhandled 里列出。
- out 只能在工作区的 输出/ 或 outputs/ 下；给的扩展名会被换成 .xlsx / .docx；重名时加序号。
"""

from __future__ import annotations

import os
from typing import Any

from aocommon import ToolError, free_target, log, main, output_in, rel

HEAD = ["序号", "评审意见", "处理情况", "修改位置", "修改前", "修改后"]
WIDTHS_XLSX = [8, 42, 26, 18, 30, 30]
WIDTHS_DOCX_CM = [1.3, 7.0, 4.2, 3.0, 4.6, 4.6]
PENDING = "（待处理）"


def load_comments(args: dict[str, Any]) -> list[dict[str, Any]]:
    raw = args.get("comments")
    if isinstance(raw, list) and raw:
        out = []
        for i, c in enumerate(raw):
            if isinstance(c, str):
                c = {"text": c}
            if not isinstance(c, dict) or not isinstance(c.get("text"), str) or not c["text"].strip():
                raise ToolError(f"comments[{i}].text is required")
            item = dict(c)
            item["id"] = str(c.get("id")) if c.get("id") not in (None, "") else str(i + 1)
            out.append(item)
        return out
    if isinstance(args.get("path"), str) and args.get("path").strip():
        import review_parse

        return review_parse.run({"path": args["path"]})["comments"]
    raise ToolError("give comments: [{id?, text, page?, section?}] or path: the review comments file")


def build_rows(comments: list[dict[str, Any]], changes: list[Any]) -> tuple[list[list[str]], list[str], dict[str, int]]:
    by_id = {c["id"]: k for k, c in enumerate(comments)}
    groups: dict[int, list[dict[str, Any]]] = {}
    for i, ch in enumerate(changes):
        if not isinstance(ch, dict):
            raise ToolError(f"changes[{i}] must be an object")
        ref = ch.get("comment")
        k: int | None = None
        if isinstance(ref, str) and ref in by_id:
            k = by_id[ref]
        elif isinstance(ref, (int, float)) and not isinstance(ref, bool) and str(int(ref)) in by_id:
            k = by_id[str(int(ref))]
        elif isinstance(ref, (int, float)) and not isinstance(ref, bool) and 1 <= int(ref) <= len(comments):
            k = int(ref) - 1
        elif isinstance(ref, str) and ref.strip().isdigit() and 1 <= int(ref) <= len(comments):
            k = int(ref) - 1
        if k is None:
            raise ToolError(f"changes[{i}].comment {ref!r} does not match a comment id or number (ids: {', '.join(by_id)[:300]})")
        if not isinstance(ch.get("action"), str) or not ch["action"].strip():
            raise ToolError(f"changes[{i}].action is required (采纳 / 部分采纳 / 不采纳)")
        groups.setdefault(k, []).append(ch)
    rows = []
    unhandled = []
    counts: dict[str, int] = {}
    for k, c in enumerate(comments):
        chs = groups.get(k, [])
        text = c["text"].strip()
        extra = [x for x in (f"第 {c['page']} 页" if c.get("page") not in (None, "") else "", str(c.get("section") or "")) if x]
        if extra:
            text += f"\n（{'，'.join(extra)}）"
        if not chs:
            unhandled.append(c["id"])
            rows.append([c["id"], text, PENDING, "", "", ""])
            continue
        first = chs[0]["action"].strip()
        counts[first] = counts.get(first, 0) + 1
        actions = []
        for ch in chs:
            a = ch["action"].strip()
            note = str(ch.get("note") or "").strip()
            actions.append(f"{a}：{note}" if note else a)
        multi = len(chs) > 1

        def col(key: str) -> str:
            vals = [str(ch.get(key) or "").strip() for ch in chs]
            if not multi:
                return vals[0]
            return "\n".join(f"{n}) {v}" for n, v in enumerate(vals, start=1) if v)

        handled = actions[0] if not multi else "\n".join(f"{n}) {a}" for n, a in enumerate(actions, start=1))
        rows.append([c["id"], text, handled, col("location"), col("before"), col("after")])
    return rows, unhandled, counts


def write_xlsx(path: str, title: str, project: str | None, rows: list[list[str]]) -> None:
    import openpyxl
    from openpyxl.styles import Alignment, Border, Font, PatternFill, Side

    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "回复表"
    ws.merge_cells(start_row=1, start_column=1, end_row=1, end_column=len(HEAD))
    ws.cell(row=1, column=1, value=title).font = Font(bold=True, size=14)
    ws.cell(row=1, column=1).alignment = Alignment(horizontal="center")
    r0 = 2
    if project:
        ws.merge_cells(start_row=2, start_column=1, end_row=2, end_column=len(HEAD))
        ws.cell(row=2, column=1, value=f"项目：{project}")
        r0 = 3
    thin = Side(style="thin", color="999999")
    border = Border(left=thin, right=thin, top=thin, bottom=thin)
    head_fill = PatternFill(fill_type="solid", start_color="DDEBF7", end_color="DDEBF7")
    for ci, h in enumerate(HEAD, start=1):
        c = ws.cell(row=r0, column=ci, value=h)
        c.font = Font(bold=True)
        c.fill = head_fill
        c.border = border
        c.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
    for ri, row in enumerate(rows, start=r0 + 1):
        for ci, v in enumerate(row, start=1):
            c = ws.cell(row=ri, column=ci)
            c.value = v
            c.data_type = "s"  # “=…”这样的文字也按文字保存
            c.border = border
            c.alignment = Alignment(vertical="top", wrap_text=True, horizontal="center" if ci == 1 else "left")
    for ci, w in enumerate(WIDTHS_XLSX, start=1):
        ws.column_dimensions[openpyxl.utils.get_column_letter(ci)].width = w
    ws.freeze_panes = ws.cell(row=r0 + 1, column=1)
    ws.print_title_rows = f"{r0}:{r0}"
    ws.page_setup.orientation = "landscape"
    wb.save(path)


def write_docx(path: str, title: str, project: str | None, rows: list[list[str]]) -> None:
    import docx
    from docx.enum.section import WD_ORIENT
    from docx.enum.text import WD_ALIGN_PARAGRAPH
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn
    from docx.shared import Cm, Pt

    d = docx.Document()
    sec = d.sections[0]
    sec.orientation = WD_ORIENT.LANDSCAPE
    sec.page_width, sec.page_height = Cm(29.7), Cm(21.0)
    for side in ("left_margin", "right_margin"):
        setattr(sec, side, Cm(1.8))
    h = d.add_paragraph()
    h.alignment = WD_ALIGN_PARAGRAPH.CENTER
    hr = h.add_run(title)
    hr.bold = True
    hr.font.size = Pt(16)
    if project:
        d.add_paragraph(f"项目：{project}")
    t = d.add_table(rows=1, cols=len(HEAD))
    t.style = "Table Grid"
    t.autofit = False

    def shade(cell: Any, color: str) -> None:
        tcpr = cell._tc.get_or_add_tcPr()
        shd = OxmlElement("w:shd")
        shd.set(qn("w:val"), "clear")
        shd.set(qn("w:color"), "auto")
        shd.set(qn("w:fill"), color)
        tcpr.append(shd)

    def fill(cell: Any, text: str, bold: bool = False) -> None:
        lines = text.split("\n")
        p = cell.paragraphs[0]
        for k, line in enumerate(lines):
            if k > 0:
                p = cell.add_paragraph()
            r = p.add_run(line)
            r.bold = bold
            r.font.size = Pt(10)

    for ci, hd in enumerate(HEAD):
        c = t.rows[0].cells[ci]
        fill(c, hd, bold=True)
        c.paragraphs[0].alignment = WD_ALIGN_PARAGRAPH.CENTER
        shade(c, "DDEBF7")
    # 表头在每页重复
    trpr = t.rows[0]._tr.get_or_add_trPr()
    th = OxmlElement("w:tblHeader")
    th.set(qn("w:val"), "true")
    trpr.append(th)
    for row in rows:
        cells = t.add_row().cells
        for ci, v in enumerate(row):
            fill(cells[ci], v)
    for row in t.rows:
        for ci, w in enumerate(WIDTHS_DOCX_CM):
            row.cells[ci].width = Cm(w)
    d.save(path)


def run(args: dict[str, Any]) -> dict[str, Any]:
    comments = load_comments(args)
    changes = args.get("changes")
    if changes is None:
        changes = []
    if not isinstance(changes, list):
        raise ToolError("changes must be a list: [{comment, action, note?, location?, before?, after?}]")
    out_raw = args.get("out") or "输出/评审意见回复表"
    base = output_in(out_raw)
    stem, ext = os.path.splitext(base)
    if ext.lower() not in (".xlsx", ".docx", ""):
        stem = base
    title = str(args.get("title") or "评审意见回复表")[:200]
    project = str(args.get("project")).strip()[:200] if isinstance(args.get("project"), str) and args.get("project").strip() else None
    rows, unhandled, counts = build_rows(comments, changes)
    os.makedirs(os.path.dirname(stem), exist_ok=True)
    xlsx = free_target(stem + ".xlsx")
    docx_path = free_target(stem + ".docx")
    write_xlsx(xlsx, title, project, rows)
    write_docx(docx_path, title, project, rows)
    log("reply", f"{len(rows)} comment(s), {len(unhandled)} unhandled → {rel(xlsx)}, {rel(docx_path)}")
    return {"xlsx": rel(xlsx), "docx": rel(docx_path), "rows": len(rows), "unhandled": unhandled, "counts": counts}


if __name__ == "__main__":
    main("review_reply", run)
