"""测试夹具：在给定目录里生成 core-docs 工具的样例文件（由 tests/core-docs.test.ts 经 uv 运行）。

用法：uv run --no-project --with pymupdf==2.2 --with openpyxl==3.1.5 --with python-docx==1.2.0 --with python-pptx==1.0.2 python core_docs_fixtures.py <dir>
生成：可研报告.pdf（第 1 页文字层、第 2 页只有图片的“扫描页”）、扫描件.png、说明.docx、参数.xlsx、汇报.pptx、
     估算表模板.xlsx（含公式与命名区域）、报告模板.docx（变量与表格重复行）、以及版本 / 重复文件。
stdout 只输出一行 JSON（生成的文件列表），日志写 stderr。
"""

import json
import os
import shutil
import sys
import time


def log(msg: str) -> None:
    sys.stderr.write(f"{time.strftime('%H:%M:%S')} [fixtures] {msg}\n")


def main() -> int:
    import docx
    import openpyxl
    import pymupdf
    from openpyxl.workbook.defined_name import DefinedName
    from pptx import Presentation
    from pptx.util import Inches

    out = sys.argv[1]
    os.makedirs(out, exist_ok=True)
    made = []

    # PDF：第 1 页文字层；第 2 页把一段文字渲染成图片后只放图片（模拟扫描页）
    pdf = pymupdf.open()
    p1 = pdf.new_page()
    p1.insert_text((72, 90), "某风电场可行性研究报告", fontname="china-s", fontsize=16)
    p1.insert_text((72, 130), "本项目装机容量 100 MW，年等效满负荷小时数 2650 h。", fontname="china-s", fontsize=11)
    p1.insert_text((72, 150), "静态总投资 52,300 万元，资本金比例 20%。", fontname="china-s", fontsize=11)
    tmp = pymupdf.open()
    tp = tmp.new_page(width=400, height=120)
    tp.insert_text((20, 60), "测风塔 70m 高度年平均风速 6.8 m/s", fontname="china-s", fontsize=14)
    img = tp.get_pixmap(matrix=pymupdf.Matrix(2, 2)).tobytes("png")
    p2 = pdf.new_page()
    p2.insert_image(pymupdf.Rect(72, 72, 472, 192), stream=img)
    pdf.save(os.path.join(out, "可研报告.pdf"))
    made.append("可研报告.pdf")
    with open(os.path.join(out, "扫描件.png"), "wb") as f:
        f.write(img)
    made.append("扫描件.png")

    d = docx.Document()
    d.add_paragraph("项目说明")
    d.add_paragraph("送出线路长度 18 km。")
    t = d.add_table(rows=2, cols=2)
    t.cell(0, 0).text = "参数"
    t.cell(0, 1).text = "数值"
    t.cell(1, 0).text = "储能"
    t.cell(1, 1).text = "10 MW / 20 MWh"
    d.save(os.path.join(out, "说明.docx"))
    made.append("说明.docx")

    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "参数"
    ws["A1"], ws["B1"] = "容量(MW)", 100
    ws["A2"], ws["B2"] = "单价(元/W)", 5.23
    wb.save(os.path.join(out, "参数.xlsx"))
    made.append("参数.xlsx")

    prs = Presentation()
    s = prs.slides.add_slide(prs.slide_layouts[5])
    s.shapes.title.text = "项目概况"
    tb = s.shapes.add_textbox(Inches(1), Inches(2), Inches(6), Inches(1))
    tb.text_frame.text = "建设工期 12 个月"
    prs.save(os.path.join(out, "汇报.pptx"))
    made.append("汇报.pptx")

    # 估算表模板：B2、B3 待填，B4 = B2*B3 的公式；命名区域“容量”指向 B2；明细从 A7 开始，A6 是表头，B10 合计公式
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "估算"
    ws["A1"] = "投资估算表"
    ws["A1"].font = openpyxl.styles.Font(bold=True, size=14)
    ws["A2"], ws["A3"], ws["A4"] = "容量(MW)", "单价(万元/MW)", "设备费(万元)"
    ws["B4"] = "=B2*B3"
    ws["A6"], ws["B6"] = "项目", "金额"
    ws["A10"], ws["B10"] = "合计", "=SUM(B7:B9)"
    wb.defined_names["容量"] = DefinedName("容量", attr_text="估算!$B$2")
    wb.save(os.path.join(out, "估算表模板.xlsx"))
    made.append("估算表模板.xlsx")

    d = docx.Document()
    d.add_paragraph("项目名称：{{ 项目名称 }}")
    d.add_paragraph("编制单位：{{ 编制单位 }}")
    # 表格重复行：{%tr for %} 与 {%tr endfor %} 各占一行（docxtpl 用标签替换掉所在的整行）
    t = d.add_table(rows=4, cols=2)
    t.cell(0, 0).text = "项目"
    t.cell(0, 1).text = "金额"
    t.cell(1, 0).text = "{%tr for r in rows %}"
    t.cell(2, 0).text = "{{ r.name }}"
    t.cell(2, 1).text = "{{ r.amount }}"
    t.cell(3, 0).text = "{%tr endfor %}"
    d.save(os.path.join(out, "报告模板.docx"))
    made.append("报告模板.docx")

    # 版本与重复：同名不同版本、完全相同的副本
    with open(os.path.join(out, "询价单_v1.txt"), "w", encoding="utf-8") as f:
        f.write("风机报价 1800 元/kW")
    with open(os.path.join(out, "询价单_v2.txt"), "w", encoding="utf-8") as f:
        f.write("风机报价 1750 元/kW")
    shutil.copy(os.path.join(out, "说明.docx"), os.path.join(out, "说明 (1).docx"))
    made += ["询价单_v1.txt", "询价单_v2.txt", "说明 (1).docx"]
    log(f"{len(made)} files in {out}")
    print(json.dumps({"files": made}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
