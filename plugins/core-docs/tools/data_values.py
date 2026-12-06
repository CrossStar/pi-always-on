"""data_values：从数据文件（.xlsx / .xlsm / .csv，可带通配）里取数值，供平台的数值阈值触发器（watch.value）与 agent 取数用。

输入 {path: "价格库/*.xlsx", sheet?, cell?: "Sheet1!C3" | "C3,C4", column?: "单价", key?: "设备" | ["设备", "规格"], latest?: "日期"}
输出 {values: {键: 数值}, files: [相对路径], rows, warnings}

- cell：取这些单元格（公式取文件里缓存的结果）；键为 “文件!单元格”（只有一个文件时为 “单元格”）。
- column：取这一列的每一行；表头为第一行里同时有 column（与 key 各列）的那一行。键为 key 各列的值用 | 连起来（没给 key 时用
  表头之后第一个文字列，再没有就用行号）；多个文件里同一个键取后读到的；给了 latest 时同一个键取 latest 列最大（日期最新）的那一行。
- 数字文字（“1,650”“5%”）按数值读；读不成数字的行列进 warnings。
"""

from __future__ import annotations

import csv
import datetime as _dt
import glob
import io
import os
import re
from typing import Any

from aocommon import ToolError, log, main, rel, resolve_in, workspace

NUM = re.compile(r"^\s*([-+]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|[-+]?\.\d+)\s*(%)?\s*$")


def number(v: Any) -> float | None:
    if isinstance(v, bool) or v is None:
        return None
    if isinstance(v, (int, float)):
        return float(v)
    m = NUM.match(str(v))
    if m is None:
        return None
    x = float(m.group(1).replace(",", ""))
    return x / 100 if m.group(2) else x


def sortable(v: Any) -> str:
    if isinstance(v, (_dt.datetime, _dt.date)):
        return v.strftime("%Y-%m-%d")
    if isinstance(v, (int, float)) and not isinstance(v, bool):
        return f"{v:020.6f}"
    return "" if v is None else str(v).strip().replace("/", "-").replace(".", "-")


def files_of(pattern: str) -> list[str]:
    root = workspace()
    if pattern.startswith("/") or ".." in pattern.replace("\\", "/").split("/"):
        raise ToolError("path 必须是工作区内的相对路径（可带通配），例如 价格库/*.xlsx")
    out = []
    for f in sorted(glob.glob(os.path.join(root, pattern))):
        if os.path.basename(f).startswith(("~$", ".")) or not os.path.isfile(f):
            continue
        out.append(resolve_in(f, "path"))
    return out


def grid_xlsx(path: str, sheet: str | None) -> list[list[Any]]:
    import openpyxl

    wb = openpyxl.load_workbook(path, data_only=True, read_only=True)
    try:
        if sheet is not None and sheet not in wb.sheetnames:
            raise ToolError(f"{rel(path)} 没有工作表 {sheet}（有：{'、'.join(wb.sheetnames)}）")
        ws = wb[sheet] if sheet is not None else wb.worksheets[0]
        return [list(r) for r in ws.iter_rows(values_only=True)]
    finally:
        wb.close()


def grid_csv(path: str) -> list[list[Any]]:
    data = open(path, "rb").read()
    for enc in ("utf-8-sig", "gb18030"):
        try:
            text = data.decode(enc)
            break
        except UnicodeDecodeError:
            continue
    else:
        raise ToolError(f"{rel(path)} 不是 UTF-8 / GB18030 编码的 CSV")
    return [row for row in csv.reader(io.StringIO(text))]


def cells_of(path: str, cells: list[str], sheet: str | None, multi: bool, values: dict[str, float], warnings: list[str]) -> None:
    import openpyxl

    wb = openpyxl.load_workbook(path, data_only=True)
    for ref in cells:
        s, c = (ref.rsplit("!", 1) if "!" in ref else (sheet, ref))
        s = s.strip("'") if s else None
        if s is not None and s not in wb.sheetnames:
            warnings.append(f"{rel(path)}：没有工作表 {s}")
            continue
        ws = wb[s] if s else wb.worksheets[0]
        try:
            v = number(ws[c.replace("$", "")].value)
        except (ValueError, KeyError) as e:
            raise ToolError(f"单元格 {ref} 写法不对：{e}") from e
        key = f"{rel(path)}!{ref}" if multi else ref
        if v is None:
            warnings.append(f"{key} 不是数值")
        else:
            values[key] = v


def run(args: dict[str, Any]) -> dict[str, Any]:
    pattern = args.get("path")
    if not isinstance(pattern, str) or not pattern.strip():
        raise ToolError("path is required（数据文件，可带通配，例如 价格库/*.xlsx）")
    sheet = args.get("sheet") or None
    cell = args.get("cell")
    column = args.get("column")
    if bool(cell) == bool(column):
        raise ToolError("需要 cell 或 column 之一")
    key = args.get("key")
    keys = [key] if isinstance(key, str) else list(key or [])
    latest = args.get("latest") or None
    files = files_of(pattern.strip())
    values: dict[str, float] = {}
    warnings: list[str] = []
    rows = 0
    if not files:
        return {"values": {}, "files": [], "rows": 0, "warnings": [f"没有找到 {pattern}"]}
    if cell:
        refs = [x.strip() for x in str(cell).split(",") if x.strip()]
        for f in files:
            if f.lower().endswith(".csv"):
                raise ToolError("csv 文件用 column，不用 cell")
            cells_of(f, refs, sheet, len(files) > 1, values, warnings)
        log("values", f"files={len(files)} cells={len(values)}")
        return {"values": values, "files": [rel(f) for f in files], "rows": len(values), "warnings": warnings}
    best: dict[str, str] = {}
    for f in files:
        grid = grid_csv(f) if f.lower().endswith(".csv") else grid_xlsx(f, sheet)
        want = [column, *keys, *([latest] if latest else [])]
        head_i = None
        for i, r in enumerate(grid[:50]):
            names = [str(x).strip() if x is not None else "" for x in r]
            if all(w in names for w in want):
                head_i = i
                break
        if head_i is None:
            warnings.append(f"{rel(f)}：前 50 行里没有同时含 {'、'.join(want)} 的表头")
            continue
        head = [str(x).strip() if x is not None else "" for x in grid[head_i]]
        ci = head.index(column)
        ki = [head.index(k) for k in keys]
        li = head.index(latest) if latest else None
        text_col = None
        if not keys:
            for j, h in enumerate(head):
                if j != ci and h and any(isinstance(r[j] if j < len(r) else None, str) for r in grid[head_i + 1:]):
                    text_col = j
                    break
        for n, r in enumerate(grid[head_i + 1:], start=head_i + 2):
            if not any(x not in (None, "") for x in r):
                continue
            at = lambda j: r[j] if j is not None and j < len(r) else None  # noqa: E731
            if ki:
                k = "|".join(str(at(j) if at(j) is not None else "").strip() for j in ki)
            elif text_col is not None:
                k = str(at(text_col) or "").strip()
            else:
                k = f"第{n}行"
            if k.strip("|") == "":
                continue
            v = number(at(ci))
            if v is None:
                warnings.append(f"{rel(f)} 第 {n} 行（{k}）的 {column} 不是数值：{at(ci)!r}")
                continue
            rows += 1
            order = sortable(at(li)) if li is not None else ""
            if k in values and li is not None and order < best.get(k, ""):
                continue
            values[k] = v
            best[k] = order
    log("values", f"files={len(files)} rows={rows} keys={len(values)} warnings={len(warnings)}")
    return {"values": values, "files": [rel(f) for f in files], "rows": rows, "warnings": warnings[:50]}


if __name__ == "__main__":
    main("data_values", run)
