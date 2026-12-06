"""xlsx_fill：按映射把数据写进 Excel 模板，保留公式与样式（design/plugins.md C4）。

输入 {template, out, values?: {"B3" | "Sheet1!B3" | "命名区域": 值}, tables?: [{sheet?, start: "A5", rows: [[…]], insert?: false}],
      recalc?: false, read?: ["Sheet1!F20", "总投资", …], overwriteFormulas?: false}
输出 {out, written, skipped_formulas, warnings, recalc: "done"|"skipped"|"off", results?: {单元格: 值}}

- 模板不动，写到 out（只能在工作区的 输出/ 或 outputs/ 下；重名时加序号，不覆盖）；用 openpyxl 打开（keep_vba=False，.xlsm 的宏不保留），
  未写到的单元格、公式、样式、合并单元格、列宽都原样保留；设置“打开时完全重算”（fullCalcOnLoad），Excel / WPS 打开即得新结果。
- 目标单元格已有公式时默认不覆盖（列进 skipped_formulas），除非 overwriteFormulas。值为以 = 开头的字符串时按公式写入。
- 合并单元格写到它的左上角。命名区域指向多个单元格时，值可以是列表（按行优先依次写入）。
- tables：从 start 开始逐行写二维数组；insert=true 时先在 start 行插入同样多的行并复制 start 行的样式
  （注意：openpyxl 插行不会调整其他公式里的引用，模板里的合计公式请用整列或预留行）。
- recalc=true 且本机装有 LibreOffice 时，无界面重算一份临时副本，读回 read 里的单元格；没有 LibreOffice 时 recalc 为 "skipped"。
"""

from __future__ import annotations

import copy
import os
import re
from typing import Any

from aocommon import ToolError, free_target, log, main, output_in, recalc_copy, rel, resolve_in

CELL = re.compile(r"^\$?([A-Za-z]{1,3})\$?(\d{1,7})$")


def split_ref(ref: str) -> tuple[str | None, str]:
    """'Sheet1!B3' / "'表 1'!B3" / 'B3' → (表名或 None, 'B3')。"""
    if "!" in ref:
        sheet, cell = ref.rsplit("!", 1)
        sheet = sheet.strip()
        if sheet.startswith("'") and sheet.endswith("'"):
            sheet = sheet[1:-1].replace("''", "'")
        return sheet, cell.replace("$", "").strip()
    return None, ref.replace("$", "").strip()


def cells_of_range(ws: Any, rng: str) -> list[Any]:
    cells = ws[rng]
    if not isinstance(cells, tuple):
        return [cells]
    out = []
    for row in cells:
        if isinstance(row, tuple):
            out.extend(row)
        else:
            out.append(row)
    return out


def resolve_targets(wb: Any, key: str) -> list[Any]:
    """单元格引用或命名区域 → 单元格列表；找不到抛 ToolError。"""
    sheet, ref = split_ref(key)
    if sheet is not None:
        if sheet not in wb.sheetnames:
            raise ToolError(f"{key}: no sheet named {sheet} (sheets: {', '.join(wb.sheetnames)})")
        return cells_of_range(wb[sheet], ref)
    if CELL.match(ref) or re.fullmatch(r"[A-Za-z]{1,3}\d+:[A-Za-z]{1,3}\d+", ref):
        return cells_of_range(wb.worksheets[0], ref)
    # 命名区域：工作簿级，再找工作表级
    dn = wb.defined_names.get(key)
    if dn is None:
        for ws in wb.worksheets:
            if key in ws.defined_names:
                dn = ws.defined_names[key]
                break
    if dn is None:
        raise ToolError(f"{key}: not a cell reference (B3, Sheet1!B3) or a defined name in the template")
    out = []
    for title, coord in dn.destinations:
        if title not in wb.sheetnames:
            raise ToolError(f"defined name {key} points to missing sheet {title}")
        out.extend(cells_of_range(wb[title], coord.replace("$", "")))
    if not out:
        raise ToolError(f"defined name {key} does not point to cells")
    return out


def writable(ws: Any, cell: Any) -> Any:
    """合并单元格 → 左上角单元格。"""
    from openpyxl.cell.cell import MergedCell

    if not isinstance(cell, MergedCell):
        return cell
    for rng in ws.merged_cells.ranges:
        if cell.coordinate in rng:
            return ws.cell(row=rng.min_row, column=rng.min_col)
    return cell


def check_value(key: str, v: Any) -> Any:
    if v is None or isinstance(v, (str, int, float, bool)):
        return v
    raise ToolError(f"{key}: values must be text, numbers, true/false or null")


def run(args: dict[str, Any]) -> dict[str, Any]:
    import openpyxl

    template = resolve_in(args.get("template"), "template")
    out_raw = args.get("out")
    out = output_in(out_raw)
    if os.path.splitext(out)[1].lower() != ".xlsx":
        raise ToolError("out must be an .xlsx file")
    if os.path.splitext(template)[1].lower() not in (".xlsx", ".xlsm"):
        raise ToolError("template must be an .xlsx or .xlsm file")
    values = args.get("values") or {}
    tables = args.get("tables") or []
    if not isinstance(values, dict) or not isinstance(tables, list):
        raise ToolError("values must be an object and tables a list")
    if not values and not tables:
        raise ToolError("nothing to fill: give values and/or tables")
    overwrite_formulas = args.get("overwriteFormulas") is True
    log("fill", f"template={rel(template)} values={len(values)} tables={len(tables)}")
    wb = openpyxl.load_workbook(template, keep_vba=False, keep_links=True)
    written = 0
    skipped: list[str] = []
    warnings: list[str] = []

    def put(ws: Any, cell: Any, v: Any, label: str) -> None:
        nonlocal written
        c = writable(ws, cell)
        cur = c.value
        if isinstance(cur, str) and cur.startswith("=") and not overwrite_formulas:
            skipped.append(f"{ws.title}!{c.coordinate}")
            return
        c.value = v
        written += 1

    for key, raw in values.items():
        targets = resolve_targets(wb, str(key))
        vals = raw if isinstance(raw, list) else [raw]
        if isinstance(raw, list) and len(raw) > len(targets):
            raise ToolError(f"{key}: {len(raw)} values for {len(targets)} cells")
        for cell, v in zip(targets, vals):
            put(cell.parent, cell, check_value(str(key), v), str(key))

    for i, t in enumerate(tables):
        if not isinstance(t, dict):
            raise ToolError(f"tables[{i}] must be an object")
        sheet = t.get("sheet")
        if sheet is not None and sheet not in wb.sheetnames:
            raise ToolError(f"tables[{i}].sheet: no sheet named {sheet}")
        ws = wb[sheet] if sheet is not None else wb.worksheets[0]
        m = CELL.match(str(t.get("start", "")))
        if m is None:
            raise ToolError(f"tables[{i}].start must be a cell like A5")
        from openpyxl.utils import column_index_from_string

        col0 = column_index_from_string(m.group(1).upper())
        row0 = int(m.group(2))
        rows = t.get("rows")
        if not isinstance(rows, list) or any(not isinstance(r, list) for r in rows):
            raise ToolError(f"tables[{i}].rows must be a list of rows (lists)")
        if t.get("insert") is True and rows:
            ws.insert_rows(row0, len(rows))
            # 插入的行沿用原 start 行（现在被挤到 row0+len）的样式与行高
            src = row0 + len(rows)
            for r in range(row0, row0 + len(rows)):
                for c in range(1, ws.max_column + 1):
                    s = ws.cell(row=src, column=c)
                    d = ws.cell(row=r, column=c)
                    if s.has_style:
                        d._style = copy.copy(s._style)
                if ws.row_dimensions[src].height is not None:
                    ws.row_dimensions[r].height = ws.row_dimensions[src].height
            warnings.append(f"tables[{i}]: inserted {len(rows)} rows at {ws.title}!{row0}; formulas elsewhere that reference rows below are not adjusted by openpyxl")
        for r, row in enumerate(rows):
            for c, v in enumerate(row):
                put(ws, ws.cell(row=row0 + r, column=col0 + c), check_value(f"tables[{i}]", v), f"tables[{i}]")

    # 打开时完全重算：Excel / WPS 打开即得到新结果
    from openpyxl.workbook.properties import CalcProperties

    if wb.calculation is None:
        wb.calculation = CalcProperties()
    wb.calculation.fullCalcOnLoad = True
    os.makedirs(os.path.dirname(out), exist_ok=True)
    target = free_target(out)
    wb.save(target)
    log("fill", f"wrote {rel(target)} ({written} cells, {len(skipped)} formula cells kept)")

    result: dict[str, Any] = {"out": rel(target), "written": written, "skipped_formulas": skipped, "warnings": warnings}
    read = args.get("read") or []
    if args.get("recalc") is True:
        copy_path = recalc_copy(target)
        if copy_path is None:
            result["recalc"] = "skipped"
            result["recalc_note"] = "LibreOffice is not installed on this computer; the file recalculates when opened in Excel / WPS"
        else:
            result["recalc"] = "done"
            wbv = openpyxl.load_workbook(copy_path, data_only=True)
            result["results"] = {str(k): [c.value for c in resolve_targets(wbv, str(k))] if len(resolve_targets(wbv, str(k))) > 1 else resolve_targets(wbv, str(k))[0].value for k in read}
    else:
        result["recalc"] = "off"
    return result


if __name__ == "__main__":
    main("xlsx_fill", run)
