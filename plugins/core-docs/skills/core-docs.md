# core-docs（平台能力）：读资料、盘点、取数、按模板填写

- 读一个文件用 doc_read：结果分页、分块，每块有锚点（PDF 页码 + 块号、Word 段落 p12 / 表格行 t2r3、Excel 单元格 Sheet1!B3、PPT 幻灯片）。引用数据时写明“文件、页码、原文”。
- 扫描件和图片不做文字识别：doc_read 把这些页渲染成图片（pages[].image），由你直接看图。看图得到的数值，原文摘录照图上的字逐字抄写，并说明来自图片（无法机器核对）。
- 一个文件夹里资料多、版本乱时，先用 doc_inventory 盘点：看类别、重复文件（duplicate_of）和新旧版本（version_group、latest），只用最新版本，重复的不要重复处理。
- 填院内模板：Excel 用 xlsx_fill（单元格 / 命名区域 / 明细行；模板里的公式不覆盖，打开时自动重算），Word 用 docx_fill（{{变量}}、表格重复行）。输出只写到工作区的 输出/ 下。
- 填完要核对结果时用 xlsx_read 读回；文件刚由程序写出、公式还没有缓存结果时（uncached > 0），用 recalc=true（需要 LibreOffice），否则请用户用 Excel 打开后再读。
- 修改已有的 Word / Excel（评审意见、用户的修改要求）：Word 用 docx_revise（修订痕迹 + 批注），Excel 用 xlsx_patch（标出改动 + 修改记录表），评审意见用 review_parse 拆条、review_reply 出回复表；评审人标注过的 Word 用 docx_changes 读修订与批注。完整流程见技能文档 skills/评审意见修改.md（ws_skill read）。
- 有一份 JSON 结果（插件工具算出的、ws_params 存的）要出成院内表格 / 报告：用 fill_mapped 按映射填模板——插件模板写 plugin_template: "<插件>/<模板 id>"（插件声明了映射），工作区里的模板写 template（旁边放同名 .map.json，或给 map）；数据用 data_file 指向结果文件。交付时把返回的 tag 带上（关卡按标签检查）。
- 从价格库、台账等数据文件里取数用 data_values（cell 取单元格，column + key 取一列）；要“数据变化超过 X% 时提醒”，用 ws_trigger 建 value 触发器（value 为文件，column / key 或 cell，threshold），不用写插件。
- 平台的分析工具（不属于任何插件）：ws_params 参数表（带来源、统一单位、列出缺项）、ws_compare 两表对比、ws_benchmark 对标数据集、ws_sensitivity 敏感性与临界值、ws_scenarios 情景矩阵（后两个调用插件声明了 model 的工具）。
