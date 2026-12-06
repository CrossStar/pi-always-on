# 决策记录

## 已定

| 编号 | 决策 | 备注 |
|---|---|---|
| D1 | 新建独立插件 `pi-always-on`，不继承 pi-background-tasks 的兼容负担 | 旧插件保留到在途任务结束后归档；不迁移历史数据 |
| D2 | 包含 headless 唤醒：会话离线时由 daemon 拉起 headless pi 消费事件 | 默认关闭，按会话显式开启，带预算护栏 |
| D3 | 元数据存储使用 `node:sqlite`，只由 daemon 打开；日志正文仍为文件 | 网络/并行文件系统上用 DELETE 日志模式 + EXCLUSIVE 锁 |
| D4 | 保留 Windows 支持 | |
| D5 | 远端是对等 daemon：长连接 + seq 游标续传，不做本地日志镜像 | 原始日志按需读取 |
| D6 | 日志协议（名称见 D9）+ Python/Bash 零依赖库，同时输出人读日志与结构化事件 | 对齐 `~/.pi/agent/script-logging.md` |
| D7 | sbatch / resource_session 支持提交模式，由插件分配运行目录并负责日志重定向；attach 模式保留 | 退出码由调度器与程序自报交叉核对 |
| D8（Q1） | 版本：开发期 0.x，GA 发 1.0.0；IPC 协议、DB schema、日志协议均从 v1 起 | 不沿用旧插件 3.0 版本线 |
| D9（Q2） | 工具前缀 `ao_*`；命令 `/ao`；环境变量 `PI_AO_*`；日志协议名 `ao.log.v1` | 与旧插件 `bg_*` 并存期间不冲突 |
| D10（Q4） | 提交审批分层：交互会话内 agent 提交直接执行；timer、headless 等无人值守路径触发的提交走 `ask` 审批 | 两种路径都受活动作业数上限（moon 默认 8）硬约束 |
| D11（Q9） | moon 登录节点 Node v24.16.0（`~/.local/node/bin/node`），`node:sqlite` 可用；远端 bundle 不自带 Node | `~` 在 BeeGFS 上，按 D3 用 DELETE + EXCLUSIVE；2026-12-05 实测 |
| D12（Q3） | 提交模式的运行目录默认在 daemon 的 `runsRoot`（默认 `<serviceRoot>/runs/<runId>/`），可单独配置，单次调用可用 `runDir` 覆盖 | `runsRoot` 必须在执行节点可见的共享盘；保留策略与 job 元数据分开；目录权限 700 |
| D13（Q6） | SSH 长连接默认使用系统 `ssh`（遵循 `~/.ssh/config`、agent、ControlMaster；Windows 用自带 OpenSSH）；transport 可插拔，sydney-kit 等可注册替代实现 | 本插件不保存凭据 |
| D14（Q7） | 日志库覆盖 Python 与 Bash，单文件零依赖，随 runtime bundle 分发并安装到 service root；Python 项目可用 `uv add <本地路径>` 引入，不发 PyPI | 提交模式注入 `PI_AO_LOG_LIB` 等变量 |
| D15（Q8） | 不做 attestation，也不预留专用钩子 | 旧 `bg_run_pi_attested` 不带入 |
| D16（Q5） | 集群提交模型不依赖 resource_session：插件定义运行目录契约 `ao.run.v1` 与 `ao-exec` 包装器，并通过通用 launcher 把命令送进执行环境；内置 `local`、`sbatch` 两个 launcher，其他由用户注册命令模板 | 两层分开：分配（slot）只做存活检查，不包 ao-exec，不收 holder 日志；任务（run）用 ao-exec 包装。resource_session 只需提供一次性的 `rs-run <jobId> [--cwd D] -- argv`（改动另行授权）。插件不再读取 `last_task.json` |
| D17（Q-A） | 后台 agent 宿主（本地 daemon + agent-host）跑在一台自己的常开机器上，不放笔记本，也不放 moon 登录节点 | LLM 凭据只留在这台机器；moon 上只跑远端 daemon（执行层） |
| D18（Q-B） | 手机通知渠道用飞书 | 审批用卡片按钮；倾向用自建应用加事件长连接，免公网回调（实现时验证） |
| D19（Q-C） | 首批覆盖 research-needs.md §3 的 A、C、B、D 四类场景，按此顺序实现 | F（外部信息）延后 |
| D20（Q-D） | 基础设施类失败的原样重跑做成可配置策略：`retry.infra = ask \| auto`，带每格次数上限；默认 `ask` | 可按项目或矩阵覆盖；只适用于同 commit、同配置；其他失败类别不能设为 auto |
| D21（Q10） | 后台 agent 由 pi-durable 托管，代码在同仓库的隔离模块 `src/agent-host/`（唯一 import pi-durable 的地方，锁定版本）；**宿主机器可配置**，不固定在主 daemon 所在机器 | 宿主要求：Node ≥ 22.19（pi-durable 的 engines）、本地盘存储（不放 BeeGFS）、能访问 LLM API、持有凭据。同一时刻只允许一个宿主运行 |
| D22（Q11） | daemon 按角色拆分为 exec（执行与确定性规则）、hub（事件枢纽、通知、审批、会话入口）、agent（pi-durable 宿主）；同一份代码按配置启用；hub 常驻常开机器，agent 可配置到任意机器并可迁移 | agent 离线时 hub 照常收事件、发飞书；agent 上线后按 seq 补拉。同一时刻只有持有最新值班令牌的 agent 宿主能写 |
| D23 | 采纳 research-needs.md §9 的 5 项改动：作业类别、结构化交代单（目标数字、偏差、阶段、监控预设）、项目能力声明（gate / results / reportCheck / retryCell）、动作与审批细化、时限预警 | 插件核心只新增通用概念，科研知识放在适配器和预设里 |
| D24 | 在场状态：`/ao away`、`/ao back` 手动切换，外加闲置自动切换（默认 30 分钟无输入视为离开，可配置）；离开时提交按无人值守策略，通知改发飞书 | 会话仍然接收事件并工作 |
| D25 | external 矩阵的单格补跑：在 research-experiment-code 模板的 `tools/matrix.py` 中加入“只补跑失败或未完成格子”的能力，插件经适配器的 `retryCell` 调用 | 模板改动在本仓库之外，需另行执行；补跑仍受 `retry.infra` 约束 |
| D26 | 从 checkpoint 续跑是独立动作，默认审批；即使 `retry.infra = auto` 也不自动，除非交代单显式允许；报告中标出续跑得到的格子 | 前提是项目声明支持续跑 |
| D27 | 作业类别（prep / check / smoke / formal / analysis）由适配器按命令推断，提交时可以显式覆盖；推断不出时拒绝提交，并要求指明 | |
| D28 | 自主等级 L0–L3（值守 / 自动运维 / 自主调度 / 自主探索），系统最高支持 L3；自主权只在批准的时间窗口内生效，带 GPU 小时与模型花费预算，到点自动回到 L0 | L3 只能在批准的探索范围内生成实验，标记为 `explore`，不进入正式结果；底线不因等级放宽 |
| D29 | 夜间允许自主改代码，但只能由 away 状态的终端 pi 在独立 git worktree / 分支上进行；基于该分支的运行只算探索实验；合并由你早上审阅决定 | 后台 agent 仍然没有写代码的工具 |
| D30 | 所有 LLM 参与点都支持更换模型：后台 agent 按角色（triage / ledger / report / chat / explore / compaction）配置 `provider/model` 加 thinking 等级，带回退链与自主窗口覆盖；终端 pi 仍由 pi 自己管理模型，可选在 away 时切换 | 更换在下一次运行生效；切换前校验可用性与能力；每个判断都记录所用模型 |
| D31 | 设计分为通用内核与领域包；现在只实现科研包。内核预留 6 个扩展接口：EventSource、Channel、Client、DutySchema、ToolPack，以及按风险等级的权限（read / notify / reversible / spend / irreversible / external） | 事件类型带包名前缀；在场状态属于用户；外部服务凭据只存引用（系统钥匙串）；表结构预留 `user` 字段；kernel 不得依赖任何 pack |
| D32 | pi 中的展示分层：状态栏始终显示；编辑器上方小部件有事才显示（最多 3 行）；会话中的事件批次默认折叠；`/ao` 面板快捷键沿用 shift+down（检测到被占用时不绑定并提示，可在设置中改）；内部调试信息默认隐藏，在面板中按 `?` 显示 | 详见 design.md §18.3；凭据与环境变量值永不显示 |
| D33 | 飞书侧：与机器人单聊，每个委托一个话题；卡片原地更新；收紧权限可在飞书做，放宽只能在 pi 做；睡前提醒只能一键复用已在 pi 确认过的自主配置；飞书对话可以问答，也可以由 agent 生成运维审批卡（你点同意才执行）；重要事项在安静时段内用应用内加急提醒（每类每小时最多一次） | 详见 design.md §14；研究决定在飞书只通知不批准；只有白名单中的 open_id 能操作。2026-12-06 按官方文档核实（§14.7）：长连接回调、卡片更新、图表、加急均支持；单聊话题未确认，备选为私有话题群；需要专用企业自建应用 |
| D34 | 多会话并行：用户会同时开多个 pi（同一或不同文件夹），各做一个任务。hub 登记每个会话的名字、目录、主机、在线/在场状态；状态栏、小部件、面板、`ao_inspect` 默认只看本会话，可切到全部会话；通知卡片带任务标签（会话名 · 目录）；新增 `/ao sessions`；8 个作业上限由所有会话共享 | 归属离线时的跨会话处理、fork 规则暂不处理 |
| D35 | 管理单位是**任务（工作线）**：任务 → 交代单 → 作业。会话绑定任务（`/ao task new/use`），事件发给当前绑定该任务的会话；同一任务同一时刻只有一个主驾驶会话，后来者接管时先前的会话变为只读观察；同一文件夹并行多个任务时 git worktree 可选（`--worktree`），共用工作树时提醒；未绑定任务的会话可以提交作业（归属会话），提交正式实验时提示先建任务；后台 agent 对话与飞书话题按任务划分 | 细化 D34：默认视图从“本会话”改为“本任务”，可切换到本项目、全部 |
| D36 | 工作区（ao-desk W2）的引擎部分：**常设授权**（`grants` 表：类别、范围 `{task}`/`{matrix}`/`{project}`、条件、次数、期限）在发起运维审批或执行自动策略前先匹配，用掉一次就直接执行并记 `kernel.grant.used`；交代单 `retryInfra = auto` 与自主模式视作隐含授权，同样记录；审批带**超时策略** `onTimeout = deny \| pause \| remind`（默认取任务交代单，再默认 deny）；任务有对话记录（`agent_messages`）、值守视图（`tasks.watch`）和离开摘要（`tasks.away`） | 放宽（新建、加次数、延期）只限本人（pi 会话与 local-ui）；手机等设备只能查看、收紧、撤销（topology.md §2）。研究类决策从不由授权自动批准。授权用完或使用中到期时通知一次 |
| D37 | 工作区 agent（ao-desk W3）：`agent.post` 的消息作为 `kernel.agent.post` 事件只交给 agent 队列，宿主按任务开工作区对话处理，回答记回任务对话；工作区工具（文件、批量处理、作业、定时、导出、授权提议）的风险判定全部在 hub：read 直接做；spend 在场或用户刚明确要求（cite：本任务、用户本人、30 分钟内、原话片段可核对、每条消息每类动作一次）直接做，否则先找授权再审批；停止只看授权；写文件只进输出目录且不覆盖；提议授权总是研究类审批 | 详见 design.md §12.8。没有单独的 agent 模型时借用 docs 模型（OpenAI 兼容，key 留在宿主）；所有执行与审批、授权共用 `hub.executeAction` |
| D38 | agent 连续性（ao-desk plan-v2 V2）：agent 用工作区工具发起的批次、作业、审批结束或被回答时，hub 以系统通知（`kernel.agent.post` + `payload.notice`）叫醒该任务的工作区 agent，让它按用户原来的要求接着做（例如读批次结果写成绩表）；用户自己开始的批次与作业不叫醒；授权结束只对用过工作区 agent 的任务通知。agent 的模型请求经出站代理 | 详见 design.md §12.8。没有用户新消息时连续自动叫醒最多 5 次（`hub.agent.maxAutoWakes`），到上限在对话里说明并通知一次，用户发消息后清零；已交给工作区 agent 的事件不再让值班对话另跑一轮。代理只注入 agent 的模型请求（包一层 Models），不改全局 fetch |
| D39 | 扩展（ao-desk plan-v2 V4）：进阶能力做成可选扩展，开关在 `config.extensions = { <id>: { enabled } }`，默认关闭。第一个是 `remote-compute`（远程计算）= 科研包（`HubPack.extension`）+ 工作区 agent 在非本机执行端跑作业 + `peers.add`；关闭时这些入口返回 -32004 `扩展“远程计算”未启用`，已有的作业、矩阵照常运行与监控 | 详见 design.md §3.5。开关即时生效、不需要重启；`extensions.set` 属主人级配置（不进手机白名单），`extensions.list` 手机可读。没写开关的老配置：有 exec peer、默认执行端不是本机、有 launcher / 调度器上限，或科研包已有矩阵 / 阶段 / 自主档案 → 开启，下次写配置时落盘 |
| D40 | 产出（ao-desk plan-v2 V3）：工作区 agent 用 `ws_artifact` 交付有类型（table / doc / chart / html / code）、有版本的成品；每个版本一行存在 hub 数据库（`artifacts`），另在工作区 `输出/` 下写一份普通文件；客户端经 `artifacts.list / get` 读、`changed { kind: 'artifact' }` 刷新，手机只读；agent 发起的批次结束时 hub 先把结果做成表格产出再叫醒 agent | 详见 design.md §12.8。风险同写文件（reversible、直接做）：内容进 hub 不碰用户文件，副本只写 `输出/`；更新替换的只是这个产出自己写过的副本（路径由 hub 记录，agent 指定不了），其余仍不覆盖。图表只给数据（客户端绘制），网页必须自包含（沙箱 iframe + CSP 禁网） |
| D41 | 设备角色（ao-desk topology.md §2，T1）：配对时选 `owner`（主设备）或 `member`（普通设备，默认），存在 `relay_devices.role`（老设备迁移为 member）。主设备经中继拿到与 local-ui 相同的方法与通知（类别 `remote-owner`），只有 `daemon.shutdown` 和 agent 宿主协议（`agent.*` 中除 status/ask/history/post/move 外）留在值守机器上；普通设备保持白名单不变。所有“只限本人”的判断都经 `isOwnerLevel`（pi、local-ui、remote-owner） | D33“放宽只能在本机”改为“只能由本人级调用方”。主设备的二次验证（放宽、研究类决定、配置修改前要求系统密码或生物识别）**暂缓**，见 gateway.md §9.4 TODO。第一台主设备在无界面的值守机器上用 `pi-always-on devices pair --owner` 配对；之后的设备可以由主设备发起配对并选角色 |
| D42 | 执行节点主动连出（ao-desk topology T3）：用户电脑上的 exec 经中继拨入 hub，复用设备配对（`setup.devices.pair { kind: 'exec' }`、确认码、会话密钥），在密封信封上跑带会话号、可分段的帧链路，作为 kind 为 `relay` 的 exec peer 的传输；这类 exec 是用户自己的机器，不属于“远程计算”扩展。电脑离线时查询返回 -32005 `电脑离线：结果在电脑上，电脑开机后可查看`，派发类工作（作业、批次、工作区动作、command 定时器）进 hub 的离线队列，上线后派发并说明“因电脑离线，推迟到 HH:MM 执行” | 详见 gateway.md §9.5。中继协议不变（电脑以 device 角色连接）；每次连上中继换新会话号，信箱里的旧请求不执行；hub 端不给电脑任何 handler，电脑端去掉 `daemon.shutdown`；ssh peer 的行为与门控不变 |
| D43 | 文件产出（ao-desk）：产出新增类型 `file`（`file: { name, mime, size, data? }`，每版 ≤ 8 MB，字节存在 hub 的 `artifacts.data`）。两种来源：agent 给结构化内容、引擎生成 Word / Excel / PowerPoint（`ws_artifact create { type: 'docx' \| 'xlsx' \| 'pptx' }`，副本写 `输出/<标题>.<扩展名>`）；工作区文件夹里已有的文件（`type: 'file', path`，经 `exec.fileReadBase64` 从工作区所在的机器读，不写副本，update 重读）。`artifacts.list` 不带 data，`artifacts.get` 带 | 详见 design.md §12.8。OOXML 与 ZIP 自己写（node:zlib + CRC-32），不加依赖；只覆盖报告、成绩表、汇报的常用结构（标题、段落、列表、表格、引用、代码；冻结表头、数字为数字；16:9 标题页 + 要点 / 表格 / 备注），中文字体写进样式与主题。展示已有文件的风险同读文件（只限工作区文件夹、真实路径检查），生成文件的风险同写产出副本。8 MB 的 base64 约 11 MB，放得进 12 MB 的中继帧与 16 MB 的 JSON 行；表格导出 xlsx 由客户端自己做，批次结束的自动表格不变 |
| D44 | 插件（ao-desk design/plugins.md P1：C1 插件机制 + C2 工具运行时）：插件是带 `plugin.json` 的目录（技能文档、Python / Node 工具、schema、模板、设置），与只做开关的“扩展”（D39）分开，方法为 `plugins.list / get / install / remove / enable / disable`（改动只限本人级调用方，手机只读）。内置插件随 bundle 发布（`plugins/` → `dist/plugins/`），安装的放 `<home>/plugins/<id>/<version>/`（目录、zip、git）；按工作区启用并带设置。工具在工作区所在的执行节点上运行：hub 按内容哈希经现有 exec RPC 同步到 `<exec home>/plugins/<id>/<hash>/`，`exec.tool.run` 用 uv（Python）或本机 node 跑，JSON 进出、超时杀进程树、输出 ≤ 8 MB、环境变量最少化。工作区 agent 把每个工具当作独立工具 `<插件>__<工具>`，always 技能进系统提示（≤ 12000 字符），其余用 `ws_skill` 按需读；read / compute 直接做，write 同 spend（授权类别 `plugin.write`） | 详见 design.md §12.9。不加 npm 依赖：JSON Schema 校验用已有的 typebox，zip 用自己的读取器，git 用系统的 git。执行节点上没有 uv 时工具失败并给出安装提示，不自动下载（要用户同意，留到以后）。工具调用是同步的，电脑离线时返回 -32005 而不排队。gates / triggers 只解析与保存，行为在 P3 |
| D45 | 读资料与按模板填写（ao-desk design/plugins.md P2：C3 + C4）：内置插件 `core-docs`（doc_read / doc_inventory / xlsx_fill / docx_fill / xlsx_read，Python + uv，依赖固定版本），每个工作区默认启用（`plugins.defaultEnabled`，只自动启用一次，停用后保持停用）。**不做本地 OCR**：扫描页与图片渲染成图片交给能看图的模型；模型不能看图时批量处理该份失败（`vision`），不只发文字。批量处理支持 PDF / 图片 / xlsx / pptx，schema 字段 `x-source` 要求 `{ value, source: { page, quote } }`，来源单独存（`ItemResult.sources`），核对摘录：true / false / null（来自图片）。表格产出加可选的平行数组 `TableData.sources`（不改单元格类型，旧客户端忽略）。模型接口格式属于厂商：`chat-completions` / `responses` / `anthropic-messages`，预设固定，用户可自定义厂商（`docs.customProviders`，key 只在 secrets.env），旧的 custom 迁成自定义厂商；agent 宿主按格式映射到 pi-ai 的 API，`vision` 时输入含图片。ao-batch 是执行节点上的独立进程，直接运行 bundle 里的插件（不经 exec.tool.run 的哈希同步）；工作区 agent 走 P1 的插件工具，hub 把输出里的页面图片字节附上。 |
| D46 | 工作区 agent 的 pi 工具集：默认（`hub.agent.tools = 'pi'`）给它 `read / bash / edit / write / grep / find / ls / web_search / web_fetch` 加领域工具（ws_batch、ws_run、ws_timer、ws_artifact、ws_brief、ws_skill、插件工具、ao_inspect），去掉 ws_files / ws_write；文件与命令在工作区所在的 exec 上（新的 `exec.agent.fs.*` / `exec.agent.shell.*`，经现有 exec RPC，本机 / ssh / 中继一样），策略在 hub（路径限工作区文件夹与 `extraRoots`，exec 再按真实路径核对；用户不在时有风险的 bash 走运维审批，bash 工具挂起等答复，授权 `shell.risky`）；web 在 hub 上、走代理、SSRF 防护；agent 可以单独选模型并默认对推理模型打开 thinking（`hub.agent.model`，网关 `agent.model.get / set`），一轮 80 个回合 | 详见 design.md §12.11。read / edit / write 直接用 pi-durable 的工具跑在自定义 `ExecutionEnv` 上，没有引入 pi-coding-agent（宿主跑在 pi-durable 上，部署的依赖里也没有它）。命令分级器不是沙箱：解释器里的代码、变量拼出的命令看不到，命令以 daemon 用户的权限运行——README 写明，并给出 `ask-all` / `deny` / `writes: deny` 收紧。审批批准只是放行（动作 `shell.allow` 不执行命令），命令由 agent 带审批 ID 再提交、逐字核对、只用一次，所以输出能回到同一次工具调用 |

## 待定

（无）
