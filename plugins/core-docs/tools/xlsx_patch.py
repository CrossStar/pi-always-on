"""xlsx_patch：改 Excel 里指定的单元格，标出改动并附一张“修改记录”表（design/plugins.md C5）。

输入 {path, out?, inPlace?: false, changes: [{sheet?, cell, value, note?}], highlight?: true, log?: true}
输出 {out, backup?, changed: [{sheet, cell, old, old_value?, new, note?}], skipped: [{sheet, cell, reason}], log_sheet?}

- cell 为 B3 或 Sheet1!B3（sheet 省略时为第一张表）；合并单元格写到左上角。value 为文字 / 数字 / true/false / null，
  以 = 开头的文字按公式写入。old 为原来的内容（公式时为公式文字），old_value 为文件里缓存的计算结果（公式单元格才有）。
- 其他单元格的公式、样式、合并单元格、列宽都保留；工作簿设为打开时完全重算（openpyxl 不保存公式的缓存结果，Excel / WPS 打开即重算）。
- highlight（默认 true）：改过的单元格填浅黄色底纹（其余格式不变）；log（默认 true）：在“修改记录”表（没有就新建，有就接着写）
  追加 工作表、单元格、原值、新值、说明、时间。
- 输出：默认 输出/<原名>-修改.xlsx（重名加序号）；inPlace=true 时改原文件并先复制一份 <原名>.xlsx.bak。.xlsm 的宏保留（keep_vba）。
"""

from __future__ import annotations

import os
import shutil
import time
from typing import Any

from aocommon import ToolError, free_target, log, main, output_in, rel, resolve_in
from xlsx_fill import CELL, check_value, split_ref, writable

LOG_SHEET = "修改记录"
HIGHLIGHT = "FFF2CC"
MAX_CHANGES = 5000


def run(args: dict[str, Any]) -> dict[str, Any]:
    import openpyxl
    from openpyxl.styles import Alignment, Font, PatternFill

    src = resolve_in(args.get("path"), "path")
    ext = os.path.splitext(src)[1].lower()
    if ext not in (".xlsx", ".xlsm"):
        raise ToolError("path must be an .xlsx or .xlsm file")
    changes = args.get("changes")
    if not isinstance(changes, list) or not changes:
        raise ToolError("changes is required: [{sheet?, cell, value, note?}]")
    if len(changes) > MAX_CHANGES:
        raise ToolError(f"at most {MAX_CHANGES} changes per call")
    in_place = args.get("inPlace") is True
    highlight = args.get("highlight") is not False
    write_log = args.get("log") is not False
    if in_place:
        target = src
    else:
        target = output_in(args.get("out") or f"输出/{os.path.splitext(os.path.basename(src))[0]}-修改{ext}")
        if os.path.splitext(target)[1].lower() != ext:
            raise ToolError(f"out must be a {ext} file (same type as the original)")
        if os.path.realpath(target) == src:
            raise ToolError("out is the original file; use inPlace: true to change the original (a .bak copy is kept)")

    keep_vba = ext == ".xlsm"
    wb = openpyxl.load_workbook(src, keep_vba=keep_vba, keep_links=True)
    cached = openpyxl.load_workbook(src, data_only=True, keep_vba=False)
    log("patch", f"path={rel(src)} changes={len(changes)} sheets={len(wb.sheetnames)}")
    fill = PatternFill(fill_type="solid", start_color=HIGHLIGHT, end_color=HIGHLIGHT)
    now = time.strftime("%Y-%m-%d %H:%M:%S")
    done: list[dict[str, Any]] = []
    skipped: list[dict[str, Any]] = []
    for i, c in enumerate(changes):
        if not isinstance(c, dict):
            raise ToolError(f"changes[{i}] must be an object")
        raw = c.get("cell")
        if not isinstance(raw, str) or not raw.strip():
            raise ToolError(f"changes[{i}].cell is required (B3 or Sheet1!B3)")
        sheet, ref = split_ref(raw.strip())
        if sheet is None and isinstance(c.get("sheet"), str) and c.get("sheet").strip():
            sheet = c.get("sheet").strip()
        if sheet is None:
            sheet = wb.sheetnames[0]
        if sheet == LOG_SHEET:
            raise ToolError(f"changes[{i}]: the {LOG_SHEET} sheet is written by this tool")
        if sheet not in wb.sheetnames:
            raise ToolError(f"changes[{i}]: no sheet named {sheet} (sheets: {', '.join(wb.sheetnames)})")
        if not CELL.match(ref):
            raise ToolError(f"changes[{i}].cell {raw} must be one cell like B3 or Sheet1!B3")
        if "value" not in c:
            raise ToolError(f"changes[{i}].value is required (null clears the cell)")
        value = check_value(f"changes[{i}]", c.get("value"))
        ws = wb[sheet]
        cell = writable(ws, ws[ref.upper()])
        coord = cell.coordinate
        old = cell.value
        note = c.get("note") if isinstance(c.get("note"), str) else None
        if old == value:
            skipped.append({"sheet": sheet, "cell": coord, "reason": "same value"})
            continue
        item: dict[str, Any] = {"sheet": sheet, "cell": coord, "old": old, "new": value}
        if isinstance(old, str) and old.startswith("="):
            item["old_value"] = cached[sheet][coord].value
        if note:
            item["note"] = note
        if coord != ref.upper():
            item["merged_from"] = ref.upper()
        cell.value = value
        if highlight:
            cell.fill = fill
        done.append(item)

    result: dict[str, Any] = {}
    if write_log and done:
        if LOG_SHEET in wb.sheetnames:
            ls = wb[LOG_SHEET]
        else:
            ls = wb.create_sheet(LOG_SHEET)
            ls.append(["工作表", "单元格", "原值", "新值", "说明", "时间"])
            for col, width in zip("ABCDEF", (14, 10, 22, 22, 40, 20)):
                ls.column_dimensions[col].width = width
            for cell in ls[1]:
                cell.font = Font(bold=True)
        for d in done:
            ls.append([d["sheet"], d["cell"], d["old"], d["new"], d.get("note") or "", now])
            for cell in ls[ls.max_row]:
                cell.alignment = Alignment(wrap_text=True, vertical="top")
                # 记录里的公式按文字保存，不在记录表里计算
                if isinstance(cell.value, str) and cell.value.startswith("="):
                    cell.data_type = "s"
        result["log_sheet"] = LOG_SHEET

    from openpyxl.workbook.properties import CalcProperties

    if wb.calculation is None:
        wb.calculation = CalcProperties()
    wb.calculation.fullCalcOnLoad = True
    if in_place:
        backup = free_target(src + ".bak")
        shutil.copy2(src, backup)
        result["backup"] = rel(backup)
        wb.save(src)
        out_path = src
    else:
        os.makedirs(os.path.dirname(target), exist_ok=True)
        out_path = free_target(target)
        wb.save(out_path)
    log("patch", f"wrote {rel(out_path)}: {len(done)} changed, {len(skipped)} skipped")
    result.update(out=rel(out_path), changed=done, skipped=skipped)
    return result


if __name__ == "__main__":
    main("xlsx_patch", run)
