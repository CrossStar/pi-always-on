"""xlsx_read：读回 Excel 里的值（公式取文件里缓存的计算结果；design/plugins.md C4 的 xlsx_read_results）。

输入 {path, sheet?, range?: "A1:F30", cells?: ["Sheet1!F20", "总投资"], recalc?: false}
输出 {path, sheets, sheet, range, rows: [[…]], cells?: {引用: 值}, formulas, uncached, recalc}

- 不给 range 时读已用区域（最多 200 行 × 50 列）。
- uncached：有公式但文件里没有缓存结果的单元格数（例如 openpyxl 写出、还没在 Excel 里打开过的文件）；
  这时可用 recalc=true（需要本机装有 LibreOffice）无界面重算后再读。
"""

from __future__ import annotations

import os
from typing import Any

from aocommon import ToolError, log, main, recalc_copy, rel, resolve_in
from xlsx_fill import resolve_targets

MAX_ROWS = 200
MAX_COLS = 50


def plain(v: Any) -> Any:
    if v is None or isinstance(v, (str, int, float, bool)):
        return v
    return str(v)


def run(args: dict[str, Any]) -> dict[str, Any]:
    import openpyxl
    from openpyxl.utils import get_column_letter

    path = resolve_in(args.get("path"))
    if os.path.splitext(path)[1].lower() not in (".xlsx", ".xlsm"):
        raise ToolError("path must be an .xlsx or .xlsm file")
    source = path
    recalc = "off"
    if args.get("recalc") is True:
        c = recalc_copy(path)
        if c is None:
            recalc = "skipped"
        else:
            source, recalc = c, "done"
    wbv = openpyxl.load_workbook(source, data_only=True)
    wbf = openpyxl.load_workbook(source, data_only=False)
    sheet = args.get("sheet")
    if sheet is not None and sheet not in wbv.sheetnames:
        raise ToolError(f"no sheet named {sheet} (sheets: {', '.join(wbv.sheetnames)})")
    wsv = wbv[sheet] if sheet is not None else wbv.worksheets[0]
    wsf = wbf[wsv.title]
    rng = args.get("range")
    if rng is None:
        rng = f"A1:{get_column_letter(min(max(1, wsv.max_column), MAX_COLS))}{min(max(1, wsv.max_row), MAX_ROWS)}"
    try:
        block = wsv[rng]
    except Exception as e:  # noqa: BLE001
        raise ToolError(f"range {rng}: {e}") from e
    if not isinstance(block, tuple):
        block = ((block,),)
    elif block and not isinstance(block[0], tuple):
        block = (block,)
    if len(block) > MAX_ROWS * 5:
        raise ToolError(f"range {rng} is too large; read at most {MAX_ROWS * 5} rows at a time")
    rows = [[plain(c.value) for c in row] for row in block]
    formulas = 0
    uncached = 0
    for row in block:
        for c in row:
            f = wsf[c.coordinate].value
            if isinstance(f, str) and f.startswith("="):
                formulas += 1
                if c.value is None:
                    uncached += 1
    out: dict[str, Any] = {"path": rel(path), "sheets": wbv.sheetnames, "sheet": wsv.title, "range": rng, "rows": rows, "formulas": formulas, "uncached": uncached, "recalc": recalc}
    cells = args.get("cells") or []
    if cells:
        res: dict[str, Any] = {}
        for k in cells:
            t = resolve_targets(wbv, str(k))
            res[str(k)] = plain(t[0].value) if len(t) == 1 else [plain(x.value) for x in t]
        out["cells"] = res
    log("read", f"{rel(path)} {wsv.title}!{rng}: {len(rows)} rows, formulas={formulas} uncached={uncached} recalc={recalc}")
    return out


if __name__ == "__main__":
    main("xlsx_read", run)
