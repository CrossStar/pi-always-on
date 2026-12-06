"""fill_mapped：按映射（*.map.json）把一份 JSON 结果填进 Excel / Word 模板（平台能力；插件只提供模板、映射与数据）。

输入 {template?: "模板/估算表.xlsx", plugin_template?: "<插件>/<模板 id>", map?: "模板/估算表.map.json" | {映射},
      data?: {…}, data_file?: "输出/经济评价数据.json", out?: "输出/…", tag?}
  - 模板：工作区里的文件（template），或插件声明的模板（plugin_template，由 hub 取出模板与映射传进来，字段 _template / _map）；
  - 映射：map（工作区里的 .json 或直接给对象）；省略时用模板旁边的同名 .map.json（插件模板用它声明的 map）；
  - 数据：data_file（工作区里的 JSON）与 data（对象，覆盖同名的顶层键）。
输出 {out, template, tag?, written, kept_formulas, missing, undeclared?, warnings}

映射格式：
  Excel { "cells": { "工作表!B2": "project.name" | { "path": "…", "format": "pct|pp|n0|n2|n4|text" } },
          "tables": [{ "sheet": "工作表", "start": "A6", "rows": "estimate.items", "columns": ["no", "name", null, …], "maxRows": 35 }] }
        —— 路径为点分隔（数组下标写数字）；columns 里的 null 不写（保留模板公式）；目标单元格已有公式时不覆盖；文件设为打开时重算。
  Word  { "context": { "占位符": "路径" | { "path", "format" } | { "rows": "路径", "fields": { "列占位符": "字段" | { path, format } } } } }
        —— docxtpl（Jinja2）模板；数值默认按 n2 格式化，空值写 “—”。
"""

from __future__ import annotations

import base64
import json
import os
import shutil
import tempfile
from typing import Any

from aocommon import ToolError, free_target, log, main, output_in, rel, resolve_in

NUMBER_FORMATS = {"pct": "0.00%", "n0": "#,##0", "n2": "#,##0.00", "n4": "#,##0.0000"}


def fmt(v: Any, f: str | None) -> Any:
    if v is None:
        return "—"
    if f == "text" or isinstance(v, str):
        return v if isinstance(v, str) else str(v)
    if isinstance(v, bool):
        return "是" if v else "否"
    if not isinstance(v, (int, float)):
        return str(v)
    if f == "pct":
        return f"{v * 100:.2f}%"
    if f == "pp":
        return f"{v:+.2f}"
    if f == "n0":
        return f"{v:,.0f}"
    if f == "n4":
        return f"{v:,.4f}"
    return f"{v:,.2f}"


def get(ctx: Any, path: str | None) -> Any:
    if not path:
        return None
    cur = ctx
    for part in str(path).split("."):
        if isinstance(cur, dict):
            cur = cur.get(part)
        elif isinstance(cur, list) and part.isdigit() and int(part) < len(cur):
            cur = cur[int(part)]
        else:
            return None
        if cur is None:
            return None
    return cur


def cell_ref(ref: str) -> tuple[str | None, str]:
    if "!" in ref:
        s, c = ref.rsplit("!", 1)
        return s.strip("'"), c.replace("$", "")
    return None, ref.replace("$", "")


def fill_xlsx(tpl: str, mp: dict[str, Any], data: Any, out: str) -> dict[str, Any]:
    import openpyxl
    from openpyxl.utils.cell import column_index_from_string, coordinate_from_string

    wb = openpyxl.load_workbook(tpl)
    written = 0
    kept: list[str] = []
    missing: list[str] = []
    warnings: list[str] = []

    def sheet(name: str | None) -> Any:
        if name is None:
            return wb.active
        if name not in wb.sheetnames:
            raise ToolError(f"模板里没有工作表 {name}（有：{'、'.join(wb.sheetnames)}）")
        return wb[name]

    def put(ws: Any, coord: str, v: Any, number_format: str | None = None) -> None:
        nonlocal written
        c = ws[coord]
        if type(c).__name__ == "MergedCell":
            warnings.append(f"{ws.title}!{coord} 在合并单元格里（不是左上角），跳过")
            return
        if isinstance(c.value, str) and c.value.startswith("="):
            kept.append(f"{ws.title}!{coord}")
            return
        if v is not None and not isinstance(v, (str, int, float, bool)):
            v = json.dumps(v, ensure_ascii=False)
        c.value = v
        if number_format is not None and isinstance(v, (int, float)) and not isinstance(v, bool):
            c.number_format = number_format
        written += 1

    for ref, spec in (mp.get("cells") or {}).items():
        s, coord = cell_ref(ref)
        path = spec if isinstance(spec, str) else (spec or {}).get("path")
        f = None if isinstance(spec, str) else (spec or {}).get("format")
        v = get(data, path)
        if v is None:
            missing.append(str(path))
        if f == "text" and v is not None:
            v = fmt(v, "text")
        put(sheet(s), coord, v, NUMBER_FORMATS.get(f or ""))
    for i, t in enumerate(mp.get("tables") or []):
        if not isinstance(t, dict) or not t.get("start") or not t.get("rows") or not isinstance(t.get("columns"), list):
            raise ToolError(f"映射 tables[{i}] 需要 start、rows（数据路径）与 columns")
        ws = sheet(t.get("sheet"))
        rows = get(data, t["rows"])
        if rows is None:
            missing.append(str(t["rows"]))
            rows = []
        if not isinstance(rows, list):
            raise ToolError(f"{t['rows']} 不是数组（映射 tables[{i}]）")
        col_letter, row0 = coordinate_from_string(t["start"])
        col0 = column_index_from_string(col_letter)
        cap = int(t.get("maxRows") or len(rows))
        if len(rows) > cap:
            warnings.append(f"{ws.title}：{len(rows)} 行超过模板预留的 {cap} 行，只写前 {cap} 行")
        for r_i, row in enumerate(rows[:cap]):
            for c_j, key in enumerate(t["columns"]):
                if key is None:
                    continue
                v = get(row, key) if isinstance(row, dict) else (row[c_j] if isinstance(row, list) and c_j < len(row) else None)
                put(ws, ws.cell(row=row0 + r_i, column=col0 + c_j).coordinate, v)
    wb.calculation.fullCalcOnLoad = True
    wb.save(out)
    return {"written": written, "kept_formulas": len(kept), "missing": sorted(set(missing)), "warnings": warnings}


def fill_docx(tpl: str, mp: dict[str, Any], data: Any, out: str) -> dict[str, Any]:
    from docxtpl import DocxTemplate

    ctx: dict[str, Any] = {}
    missing: list[str] = []
    for name, spec in (mp.get("context") or {}).items():
        if isinstance(spec, dict) and "rows" in spec:
            rows = get(data, spec["rows"]) or []
            if not rows:
                missing.append(str(spec["rows"]))
            items = []
            for r in rows:
                item = {}
                for fk, fs in (spec.get("fields") or {}).items():
                    path = fs if isinstance(fs, str) else fs.get("path")
                    item[fk] = fmt(get(r, path), None if isinstance(fs, str) else fs.get("format"))
                items.append(item)
            ctx[name] = items
        else:
            path = spec if isinstance(spec, str) else (spec or {}).get("path")
            v = get(data, path)
            if v is None:
                missing.append(str(path))
            ctx[name] = fmt(v, None if isinstance(spec, str) else (spec or {}).get("format"))
    doc = DocxTemplate(tpl)
    undeclared = sorted(doc.get_undeclared_template_variables() - set(ctx))
    doc.render(ctx)
    doc.save(out)
    return {"written": len(ctx), "missing": sorted(set(missing)), "undeclared": undeclared, "warnings": [f"模板里有映射没给出的占位符：{'、'.join(undeclared)}"] if undeclared else []}


def read_json(path: str, what: str) -> Any:
    try:
        with open(path, encoding="utf-8-sig") as f:
            return json.load(f)
    except ValueError as e:
        raise ToolError(f"{what} {rel(path)} 不是合法的 JSON：{e}") from e


def run(args: dict[str, Any]) -> dict[str, Any]:
    tmp = None
    try:
        injected = args.get("_template")
        if isinstance(injected, dict) and injected.get("data"):
            name = os.path.basename(str(injected.get("name") or "template.xlsx"))
            tmp = tempfile.mkdtemp(prefix="ao-fill-")
            tpl = os.path.join(tmp, name)
            with open(tpl, "wb") as f:
                f.write(base64.b64decode(str(injected["data"])))
            shown = str(args.get("plugin_template") or name)
            mp = args.get("_map")
        elif args.get("template"):
            tpl = resolve_in(args.get("template"), "template")
            shown = rel(tpl)
            mp = None
        else:
            raise ToolError("需要 template（工作区里的模板文件）或 plugin_template（插件模板，写成 <插件>/<模板 id>）")
        ext = os.path.splitext(tpl)[1].lower()
        if ext not in (".xlsx", ".xlsm", ".docx"):
            raise ToolError("模板必须是 .xlsx / .xlsm / .docx")
        m = args.get("map")
        if isinstance(m, dict):
            mp = m
        elif isinstance(m, str) and m.strip():
            mp = read_json(resolve_in(m, "map"), "map")
        elif mp is None:
            side = os.path.splitext(tpl)[0] + ".map.json"
            if not os.path.exists(side):
                raise ToolError(f"没有映射：给 map（工作区里的 .map.json 或对象），或在模板旁边放 {os.path.basename(side)}")
            mp = read_json(side, "map")
        if not isinstance(mp, dict):
            raise ToolError("映射必须是 JSON 对象（Excel：cells / tables；Word：context）")
        data: dict[str, Any] = {}
        if args.get("data_file"):
            d = read_json(resolve_in(args.get("data_file"), "data_file"), "data_file")
            if not isinstance(d, dict):
                raise ToolError("data_file 必须是 JSON 对象")
            data.update(d)
        if isinstance(args.get("data"), dict):
            data.update(args["data"])
        if not data:
            raise ToolError("没有数据：给 data（对象）或 data_file（工作区里的 JSON 结果）")
        out_raw = args.get("out")
        if not out_raw:
            out_raw = f"输出/{os.path.splitext(os.path.basename(tpl))[0]}{ext}"
        out = free_target(output_in(out_raw))
        if os.path.splitext(out)[1].lower() != ext:
            raise ToolError(f"out 的扩展名应为 {ext}（与模板相同）")
        os.makedirs(os.path.dirname(out), exist_ok=True)
        res = fill_docx(tpl, mp, data, out) if ext == ".docx" else fill_xlsx(tpl, mp, data, out)
        tag = args.get("tag") or (str(args["plugin_template"]).split("/", 1)[-1] if args.get("plugin_template") else None)
        log("fill", f"{shown} → {rel(out)} written={res['written']} missing={len(res['missing'])}")
        result: dict[str, Any] = {"out": rel(out), "template": shown, **res}
        if tag:
            result["tag"] = tag
            result["next"] = f"ws_artifact {{ op: create, type: file, path: {rel(out)} }}，交付时 tags: [\"{tag}\"]（关卡按标签检查）"
        return result
    finally:
        if tmp is not None:
            shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    main("fill_mapped", run)
