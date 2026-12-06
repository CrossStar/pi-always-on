"""docx_fill：按 Word 模板填写（docxtpl；design/plugins.md C4）。

输入 {template, out, context: {…}}
输出 {out, placeholders, missing}

模板里的写法（Jinja2）：
- 变量 {{ 项目名称 }}、{{ p.容量 }}；
- 表格重复行：重复行的上一行写 {%tr for r in rows %}、下一行写 {%tr endfor %}（标签所在的整行会被去掉），重复行里用 {{ r.名称 }}；
- 条件段落：{%p if 有储能 %} … {%p endif %}。
模板不动，写到 out（只能在工作区的 输出/ 或 outputs/ 下；重名时加序号）。missing 为模板里用到、但 context 没给的变量（渲染为空）。
"""

from __future__ import annotations

import os
from typing import Any

from aocommon import ToolError, free_target, log, main, output_in, rel, resolve_in


def run(args: dict[str, Any]) -> dict[str, Any]:
    from docxtpl import DocxTemplate

    template = resolve_in(args.get("template"), "template")
    out = output_in(args.get("out"))
    if os.path.splitext(template)[1].lower() != ".docx" or os.path.splitext(out)[1].lower() != ".docx":
        raise ToolError("template and out must be .docx files")
    context = args.get("context")
    if not isinstance(context, dict):
        raise ToolError("context must be an object")
    tpl = DocxTemplate(template)
    try:
        declared = sorted(tpl.get_undeclared_template_variables())
        missing = sorted(tpl.get_undeclared_template_variables(context=context))
    except Exception as e:  # noqa: BLE001 —— 模板语法错误：原样回给调用方
        raise ToolError(f"template syntax error: {e}") from e
    log("fill", f"template={rel(template)} placeholders={len(declared)} given={len(context)} missing={len(missing)}")
    try:
        tpl.render(context, autoescape=True)
    except Exception as e:  # noqa: BLE001
        raise ToolError(f"cannot render the template: {type(e).__name__}: {e}") from e
    os.makedirs(os.path.dirname(out), exist_ok=True)
    target = free_target(out)
    tpl.save(target)
    log("fill", f"wrote {rel(target)}")
    return {"out": rel(target), "placeholders": declared, "missing": missing}


if __name__ == "__main__":
    main("docx_fill", run)
