"""P4 文档修订测试用的样例文件（tests/p4-docs-revise.test.ts）：python p4_docs_fixtures.py <工作区目录>

- 报告.docx：标题“第一章 概述 / 第二章 投资估算”；一段被拆成三个 run 的文字（第一个 run 加粗）；重复出现两次的句子；
  两行两列的表格；一个已有的、别人做的修订（w:ins，作者“评审专家”）与一条批注；
- 估算.xlsx：B4 为 SUM 公式（缓存值 430），B2 有数字格式；
- 意见.txt：带“一、二、”章节与 1. / 2、/ （1）编号的评审意见；
- 意见表.docx：有“序号 / 评审意见 / 页码”表头的意见表。
"""

import os
import sys

import docx
import openpyxl
from docx.oxml import parse_xml
from docx.oxml.ns import nsdecls

ws = sys.argv[1]
os.makedirs(ws, exist_ok=True)

d = docx.Document()
d.add_heading("第一章 概述", 1)
p = d.add_paragraph()
r = p.add_run("本项目装机容")
r.bold = True
p.add_run("量 100")
p.add_run(" MW，年利用小时数 2200 h。")
d.add_heading("第二章 投资估算", 1)
d.add_paragraph("静态投资 5.2 亿元。动态投资 5.4 亿元，静态投资 5.2 亿元。")
t = d.add_table(rows=2, cols=2)
t.cell(0, 0).text = "设备费"
t.cell(0, 1).text = "3.1 亿元"
t.cell(1, 0).text = "建安费"
t.cell(1, 1).text = "1.2 亿元"
# 别人做的修订（插入）
p2 = d.add_paragraph("送出工程由")
p2._p.append(parse_xml(f'<w:ins {nsdecls("w")} w:id="90" w:author="评审专家" w:date="2026-11-30T09:00:00Z"><w:r><w:t>业主</w:t></w:r></w:ins>'))
p2.add_run("自建。")
d.add_comment(p2.runs[0], text="请核实送出工程的建设主体", author="评审专家", initials="PS")
d.save(os.path.join(ws, "报告.docx"))

wb = openpyxl.Workbook()
sh = wb.active
sh.title = "估算"
sh["A1"], sh["B1"] = "项目", "金额（万元）"
sh["A2"], sh["B2"] = "设备", 310
sh["A3"], sh["B3"] = "建安", 120
sh["A4"], sh["B4"] = "合计", "=SUM(B2:B3)"
sh["B2"].number_format = "0.00"
wb.save(os.path.join(ws, "估算.xlsx"))

with open(os.path.join(ws, "意见.txt"), "w", encoding="utf-8") as f:
    f.write(
        "专家评审意见\n"
        "一、技术部分\n"
        "1. 第12页装机容量与接入批复不一致，请核实。\n"
        "2、年利用小时数偏高，建议按 P75 取值。\n"
        "补充：参考周边项目。\n"
        "二、经济部分\n"
        "（1）设备价格应采用最新询价（P.35）。\n"
        "（2）补充送出工程费用。\n"
    )

d2 = docx.Document()
d2.add_paragraph("XX 风电项目可研评审意见")
t2 = d2.add_table(rows=3, cols=3)
for i, (a, b, c) in enumerate([("序号", "评审意见", "页码"), ("1", "核实装机容量", "12"), ("2", "补充储能配置说明", "第 20 页")]):
    t2.cell(i, 0).text, t2.cell(i, 1).text, t2.cell(i, 2).text = a, b, c
d2.save(os.path.join(ws, "意见表.docx"))
print("ok")
