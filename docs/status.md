# 实现状态


| 里程碑（design.md §22） | 状态 |
|---|---|
| M0 骨架：存储（BeeGFS 感知）、单实例锁、RPC、SSH 部署 | ✅ moon 登录节点实测 |
| M1 作业值守：运行目录契约、ao-exec、local/sbatch/模板 launcher、交叉核对、失败分类、runkit/ao_log 适配器、合并投递、在场状态、规则版早报 | ✅ |
| M2 矩阵：ao 模式补位、external 模式（matrix.py manifest）、阶段流水线、gate、infra 重跑（D20）、单格补跑（D25）、续跑（D26） | ✅ |
| M3 监控：指标规则与 `rl-training` 预设、停滞、时限预警、资源检查 | ✅ |
| M4 后台 agent：pi-durable 宿主、工具与审批挂起、预算护栏、模型回退、`/ao agent ask` | ✅ |
| M5 自主模式 L1–L3（D28、D29） | ✅ 规则与测试（未在真实夜间跑过） |
| M6 远端宿主（RPC）、值班令牌、`/ao agent move`、`agent doctor/install`、离线提醒 | ✅ 协议与本机 socket 测试；远端依赖部署与 doctor 已在 moon 实测 |
| 任务（D35）：会话绑定、主驾驶接管、按任务投递、`--worktree` | ✅ |
| 飞书渠道（D18、D33） | ✅ 代码与假接口测试；**未连真实飞书**。接入教程见 [feishu.md](feishu.md) |
| 本机网关 G1（design/gateway.md）：WebSocket、令牌与 Host/Origin 校验、`gateway.json`、`/demo` 调试页 | ✅ G2–G6 进行中 |
| 手机中继 G6（design/gateway.md §9）：hub 身份、设备配对与确认码、remote-device 白名单、密封通知与 wake、吊销、重启恢复 | ✅ 进程内假中继测试；**未连真实中继与真机** |
| 设备角色 T1（design/gateway.md §9.4）：owner / member、主设备经中继的完整方法与通知、重连与闲置清理、`devices pair --owner` CLI、约 2 MB 消息 | ✅ 进程内假中继测试；二次验证暂缓 |
| 工作区 W2（ao-desk workspace.md）：常设授权、审批超时策略、值守、任务对话、离开摘要 | ✅ 单元与契约测试 |
| 工作区 W3：对话驱动的后台 agent、工作区工具与风险判定（在场 / cite / 授权 / 审批）、国内模型（OpenAI 兼容） | ✅ faux 模型端到端（真实 exec、ao-batch 作业）与契约测试；**未连真实厂商** |
| V3 产出（引擎）：`artifacts.list/get`、`ws_artifact`（表格、文档、图表、网页、代码，版本，`输出/` 副本）、批次结束自动生成表格产出 | ✅ 单元、契约（含手机只读）与 faux 模型端到端（批改结束 → 表格产出 → 叫醒；模型改正不合法的图表） |
| 文件产出（D43）：`ws_artifact` 生成 docx / xlsx / pptx（自写 OOXML + ZIP）、展示文件夹里已有的文件（`exec.fileReadBase64`，≤ 8 MB） | ✅ 生成器结构与 XML 检查、CJK、数字、越界与上限、经中继读 5 MB 文件与写回 docx、契约；装有 LibreOffice 时转 PDF（否则跳过；开发时用 LibreOffice 7 转换并目检过三种样例） |
| pi 工具集（D46）：工作区 agent 的 read / bash / edit / write / grep / find / ls / web_search / web_fetch（`exec.agent.*` 原语，本机 / ssh / 中继）、bash 分级与审批（授权 `shell.risky`）、SSRF 防护、`agent.model.get/set` 与默认 thinking | ✅ 分级器、原语、web（DuckDuckGo 样例页、本地 HTTP 服务、SSRF）单元测试；faux 模型端到端（读改写、命令、越界、审批批准 / 拒绝、授权、web_fetch、thinking=medium 到 pi-ai）；经中继的电脑上读写、大文件与命令；契约；**未连真实搜索服务与真实厂商的 thinking 参数** |
| P3 交付关卡、规则记忆、监测与触发（D47，[engine.md §10](engine.md)）：工具 / 模型清单关卡、“仍然交付”审批、规则提议与系统提示、文件 / 插件工具 / 网址触发器（`exec.agent.fs.snapshot`） | ✅ 单元、契约与 faux 模型端到端（关卡拦截与放行、清单检查、规则进提示与停用、触发叫醒一次、阈值、ETag 与 SSRF、连续叫醒上限）；中继电脑上的文件触发；**未连真实厂商** |
| P4 修改已有文档与数据集（D48，[engine.md §11](engine.md)）：docx_revise（修订 + 批注）/ docx_changes / xlsx_patch / review_parse / review_reply；数据集（`<home>/datasets/*.sqlite`、插件声明与 seed、`ws_dataset` 结构化查询与 stats、`datasets.*`、`dataset.write` 授权） | ✅ Python 工具测试（跨 run 的修订 XML、表格单元格、批注部件、not_found / ambiguous、修订稿续改、xlsx 公式保留与修改记录、意见拆条、回复表两种格式）；数据集单元、清单、风险判定（审批 / 授权 / cite / agentWritable）、手机只读、契约；faux 模型端到端（经插件工具在本机 exec 上修订 Word、ws_dataset 对标）；**生成的 docx 未用 Word / WPS / LibreOffice 实际打开核对** |
| 平台与领域插件分工（[engine.md §13](engine.md)）：平台内置插件（x-platform：总启用、隐藏、不能停用 / 覆盖）、model 声明、平台工具 ws_params / ws_compare / ws_benchmark / ws_sensitivity / ws_scenarios、core-docs fill_mapped / data_values、数值阈值触发器、tasks.create 默认文件夹 | ✅ 单元（单位换算、参数表、对比、二分临界值与缓存、清单）、本机 exec 上的 Node 模型工具与 Python 工具（uv）端到端、经中继在电脑上建默认文件夹、契约、faux 模型调用 ws_sensitivity；**power-econ 参考插件的数值对照在 ao-desk 插件测试里** |
| V2 agent 连续性：批次 / 作业 / 审批 / 授权结束叫醒工作区 agent（`ws_batch get` 读结果）、连续自动叫醒上限、agent 模型调用走代理 | ✅ faux 模型端到端（批改 → 成绩表、空转上限、审批唤醒、用户自己的批次不叫醒）、经 HTTP CONNECT 代理的流式模型调用；**未连真实厂商** |
| V4 扩展开关：`extensions.list/set`、“远程计算”扩展（`research.*`、`peers.add`、`ws_run` 远程执行端的门控）、老配置迁移 | ✅ 单元、daemon 与契约测试（含手机不能改开关） |
| T3 执行节点主动连出（[engine.md §7](engine.md)）：`devices pair --exec` / `exec join`、中继上的 exec 会话（分段、会话号、心跳）、离线 -32005 与离线队列、不需要“远程计算” | ✅ 两个真实 daemon + 进程内假中继（配对、作业、批次、大文件、离线排队与补跑、断网重连、hub 重启、吐销），打包后的命令行实测配对；**未连真实中继与 Windows** |
| docs 包 F1（ao-desk framework.md）：`ao-batch` 工具、批次作业与续跑、审阅状态、模型设置 | ✅ 假模型服务测试；**未连真实厂商** |
| Windows / macOS | ✅ 三平台 CI（Ubuntu / macOS / Windows × Node 22 / 24）全绿；Windows 上跳过只适用于 POSIX 的用例（sbatch、进程组信号、bash 日志库等） |
| Windows 本机模式（[engine.md §14](engine.md)）：Windows 原生 daemon（无 WSL）、PowerShell / Git Bash shell 与分级、UTF-8 输出、uv 固定 Python、运行时打包 | ✅ 真实 Windows 11 + Node 22.23.5（win-x64 zip）：`scripts/windows-smoke.mjs` 8 个阶段全过（PowerShell 与 Git Bash 各一遍，修剪后的运行时目录也跑过）；测试套件在 Windows 上 362 过 / 34 跳过 / 0 失败 |

依赖的仓库外能力：
- moon：`~/Workspace/tools/resource_session/rs-run`（模板 launcher 用的一次性入口，权限 700；README 已补说明；记录在 `design/patches/rs-run`）。
- research-experiment-code skill：`tools/matrix.py --retry-failed`（单格补跑，skill 自带，在 skill 里维护）。
