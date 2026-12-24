# pi-always-on

pi 的常驻后台：一个 daemon 替你盯住长时间运行的实验。你关掉终端、合上笔记本、去睡觉，作业照常被跟踪：
结束了把结果送回 pi 对话；失败了判断是代码问题还是集群问题，能重跑的按你的规则重跑；需要你拍板的发到飞书；第二天早上给你一份早报。

它是 pi-background-tasks 的替代品，设计参考 Anthropic 的 *Building always-on agents*（event inbox、timers、memory、permissions、outbox 五个原语）。设计文档见 `design/`。

> 状态：0.x，开发中。186 项测试，Ubuntu / macOS / Windows CI 全绿；远端部署已在 moon 实测。进度见文末“实现状态”。

**目录**
1. [安装](#1-安装)
2. [五分钟上手](#2-五分钟上手)
3. [几个概念](#3-几个概念)
4. [常见用法](#4-常见用法)
5. [速查](#5-速查)
6. [配置参考](#6-配置参考)
7. [让程序输出可读的日志](#7-让程序输出可读的日志)
8. [排查](#8-排查)

---

## 1. 安装

```bash
pi install git:github.com/CrossStar/pi-always-on
```

装好后在 pi 里执行 `/reload`（或重开 pi）。不需要单独启动什么：扩展在每个 pi 会话启动时连接本机的 daemon，没有就在后台拉起。

为了方便在终端里用命令行，建议加一个别名（下文的 `ao` 都指它）：

```bash
alias ao='node ~/.pi/agent/git/github.com/CrossStar/pi-always-on/dist/runtime/cli.mjs'
ao status      # 看 daemon 是否在跑
```

以后更新：`pi update git:github.com/CrossStar/pi-always-on`，然后 `ao stop; ao start`。

**依赖的其他 pi 插件**：下面两项飞书功能直接对接另外两个插件的接口，需要把它们装在同一个 pi 里。没装时这两项功能不可用，其余功能照常：

| 插件 | 安装 | 用到它的功能 | 没装时 |
| --- | --- | --- | --- |
| [CrossStar/pi-subagents](https://github.com/CrossStar/pi-subagents) | `pi install git:github.com/CrossStar/pi-subagents` | pi 正忙时把飞书消息交给并行子 agent、飞书 `btw` 旁问、子 agent 状态卡（调用它的 `subagents:rpc:*`、生命周期事件和 `Symbol.for('pi-subagents:manager')`） | 飞书消息排队等主 pi，没有子 agent 状态卡 |
| [@juicesharp/rpiv-ask-user-question](https://www.npmjs.com/package/@juicesharp/rpiv-ask-user-question) | `pi install npm:@juicesharp/rpiv-ask-user-question` | 在飞书上回答 agent 的提问（§4.5.1，使用它的 `rpiv:ask-user:*` 事件和答案格式） | agent 不会把提问转到飞书 |

这两个插件改动对应接口时，pi-always-on 可能需要同步更新。

**接飞书（可选，一分钟）**：在运行 hub 的那台常开机器上运行 `ao setup`（或在 pi 里 `/ao setup`），用飞书 App 扫一次码。它会新建一个专用的机器人应用（装了官方 `lark-cli` 时也可以复用它配置的应用），写好凭据和配置，建一个只有你和机器人的私有话题群，重启 daemon，最后发一条消息、等你回一句来验证收发。之后 `ao setup --check` 只检查不改，缺权限时 `ao setup --add-scopes` 再扫一次码补上。细节和手动配置见 [docs/feishu.md](docs/feishu.md)。

> 和旧插件 pi-background-tasks 的工具名不冲突（`ao_*` 与 `bg_*`）。两者都绑定 shift+down，如果同时装，在 `~/.pi/always-on/` 下建一个空文件 `no-shortcut` 关掉本插件的快捷键，改用 `/ao` 打开面板。

## 2. 五分钟上手

不改任何配置，先在本机体验一遍。

**第一步：让 agent 跑一个长作业。** 在 pi 里直接说：

> 用 ao_run 在后台跑 `python train.py --epochs 3`，名字叫 demo

agent 会调用 `ao_run` 提交作业并结束这一轮，不会傻等。作业由 daemon 托管，和 pi 会话无关：你退出 pi，它也照样跑。

**第二步：看看它。** 输入 `/ao` 打开面板（示意）：

```
 本任务 │ 本项目 │ 全部                       Tab 切换范围
 ▶ demo        running   3m12s   local
   eval-seed1  succeeded 41m     moon
 Enter 详情 · l 日志 · a 审批 · r 刷新 · ? 调试 · Esc 关闭
```

选中作业按 `l` 看日志（有多个日志源时 Tab 切换）。

**第三步：等它结束。** 作业结束时，结果会作为一条 `<ao-events>` 消息送回对话，agent 接着处理：成功就汇报指标，失败就带着证据（退出码、失败类别、日志末尾）分析原因。

**第四步：离开。** 输入 `/ao away`（或者 30 分钟没在 pi 里打字，会自动视为离开）。离开期间：
- 失败和需要你决定的事会发到通知渠道（配置了[飞书](docs/feishu.md)就发飞书，否则只写日志）；
- 其他事件（成功完成、监控告警、进度）攒成摘要，你回来（`/ao back` 或在 pi 里打字）时一次性送到对话里，早上 08:30 的早报里也有。

就这些。下面是让它真正有用的几个概念。

## 3. 几个概念

**作业（job）**：一个托管的长命令。可以跑在本机，也可以跑在远端（例如 moon）。每个作业有运行目录（`~/.pi/always-on/runs/<id>/`），里面是 stdout/stderr、退出状态和事件流。结束后 exec 会做交叉核对：退出码、程序自报的结果、Slurm 记录三方一致才算成功；不一致会标出来（例如“退出码 0，但程序自己报告失败”）。失败会被分类：代码错误、OOM、超时、节点故障、被抢占……只有基础设施类故障（节点挂了、被抢占）才可能自动重跑。

**任务（task）**：一条工作线，比如“GRPO 消融实验”。在 pi 里 `/ao task new GRPO 消融` 把当前会话绑定到一个任务。之后这个会话提交的作业都归这个任务：
- 换一个 pi 会话、换一台电脑，`/ao task use <id>` 就能接着干，未读事件都还在；
- 同一任务同时只有一个“主驾驶”会话收事件，其他会话只读观察，避免两个 agent 抢着处理同一个失败；
- 在飞书里，每个任务是一个独立的话题（见 [docs/feishu.md §6](docs/feishu.md#6-话题模式)）。

不绑定任务也能用，事件只是归属于当前会话。

**在场 / 离开与通知层级**：决定事件发给谁。底栏常驻显示 `● 在线` / `○ 离开`。
- 在场（在 pi 里、或桌面客户端在前台）时，事件直接进对话，不推送飞书和手机；`/ao idle <分钟>` 设置多久没输入算离开（默认 30，0 表示只有 `/ao away` 才算），`/ao away`、`/ao back` 手动切换。
- 离开时按通知层级推送，`/ao notify <层级>` 选择：
  - `critical`：只推审批、失败和需要你处理的提醒；
  - `important`（默认）：再加正式实验成功、矩阵结束、批处理完成、触发器、agent 发给你的消息；
  - `all`：再加所有作业的开始和结束、监控告警（异动）。
- 例外：早报、周报、你在飞书里主动要的回复总是推送；审批超时提醒在场也推。默认在场时也推送（`whenPresent: true`）；`/ao notify --present off` 改成只在离开后推送。
- 安静时段内只有失败和审批立即推送，其余早上合并成一条。

**审批**：只有重要的事才要你点头，要不要批只看这件事本身，不看你在不在。会问你的：停止**别人**提交的作业（停自己任务的作业直接停）、pi 用 `ao_request_approval` 主动请你定的事（新的研究方向、明显很贵的新实验、改评测方式、推翻已经定好的计划）、后台 agent 的有风险命令和对外发送、工作规则提议、“仍然交付？”。提交作业、修错重跑、基础设施失败后的重跑与续跑都不再问。每张审批卡只有四行白话：要做什么、为什么要你批、代价、不批会怎样（命令和证据留在 `/ao approvals` 里）。只有你能批：pi 面板里按 `y`/`n`，或飞书卡片上点按钮（研究类也有按钮，紫色）。详细规则见 [docs/approvals.md](docs/approvals.md)。

**交代单（brief）**：离开前告诉它“这批实验是干什么的、什么算成功、失败了怎么处理”。由 agent 用 `ao_brief` 创建，作业提交时带上 `brief=<id>`。基础设施故障默认在次数上限内自动重跑或从 checkpoint 续跑；交代单写 `retryInfra: "ask"` 时先问你，指标越界按监控规则告警。

**定时器**：`ao_timer` 让 agent 在“2 小时后”或“每天 9 点”被叫醒检查某件事；也可以到点直接运行一条命令（例如每小时同步一次 Trackio），这时成功只记录、失败才叫醒 agent，上一次没跑完就跳过这一次。daemon 重启也不会丢。

## 4. 常见用法

### 4.1 在 moon 上跑作业

> SSH 机器、Slurm / launcher、矩阵、流水线与夜间自主模式属于可选扩展“远程计算”（§4.12），默认关闭；已经登记了远程机器或 launcher 的老配置自动保持开启。

在常开机器（跑 hub 的那台）的 `~/.pi/always-on/config.json` 里登记 moon：

```jsonc
{
  "roles": ["hub", "exec"],
  "hub": {
    "defaultExec": "moon",                                   // 不指定 exec 时默认去 moon
    "peers": { "moon": { "ssh": "moon", "home": "~/.pi/always-on", "cwd": "/mnt/home/me/Workspace/Projects/watermark" } }
  }
}
```

`cwd` 是这台机器上的默认工作目录：提交作业、矩阵、定时命令没给 `cwd` 时用它。pi 会话的目录在本机，不能拿去远端用，所以远端机器没配 `cwd` 时，没给 `cwd` 的提交会直接报错，提示你给出远端路径；本机作业仍默认用 pi 会话的目录。`/ao peers add moon --ssh moon --cwd <路径>` 可以在添加时一起设置。

`ssh moon` 需要能免密登录。hub 第一次连 moon 时会自动通过 ssh 把运行时部署到 moon 的 `~/.pi/always-on/runtime/`，并在登录节点上拉起 exec（只负责提交和跟踪，不在登录节点跑计算）。

然后在 pi 里说：

- “在 moon 上用 sbatch 跑 `scripts/train.sh`，A100 一张，时限 12 小时” → `ao_run` 用 `launcher: "sbatch"` 提交，参数放在 `sbatch: {gres, time, partition, …}`。
- “在我已有的 resource_session 分配里跑” → 用模板 launcher（例如 `rs`），需要在 moon 的配置里登记（见 [§6](#6-配置参考)）。
- “帮我盯着 Slurm 作业 123456” → `ao_run` 的 `attach: {slurmJobId: "123456"}`，只跟踪不提交。

moon 上同时最多 8 个作业：exec 的 `maxActiveSchedulerJobs` 会挡住超额提交。

### 4.2 一批实验（矩阵）

两种写法：

- **让 ao 逐格提交**：告诉 agent“对 seed 1–5 × lr {1e-4, 3e-4} 各跑一次，最多同时 4 个”。`ao_run` 的 `matrix.cells` 每格一个 key，命令里用环境变量 `AO_CELL` 区分。有空位就补提交，失败的格子按交代单处理。
- **项目用 research-experiment-code 模板**：直接让 agent 跑 `tools/matrix.py <实验名>`。exec 会识别出这是一个矩阵，读 `experiments/<名>/manifest.json` 逐格跟踪进度；失败的格子可以单独补跑（`--retry-failed`），不用整批重来。正式矩阵提交前会过一道 gate：`src/conf/tools` 没有未提交改动、`review/status.md` 的检查全绿且对应当前提交、没有待批的研究决定、矩阵已列在 `question.md` 的“正式实验”里。不满足时提交被拒绝并给出原因；`--smoke` 冒烟运行不受限制。

查看：`/ao matrix` 列出所有矩阵，`/ao matrix <id>` 看每格状态，`/ao matrix <id> pause|resume` 暂停或恢复补位。

### 4.3 离开前交代清楚

对 agent 说清楚你要什么，它会用 `ao_brief` 写一份交代单，例如：

> 今晚跑完 GRPO 的三个 seed。目标：eval 准确率 ≥ 0.62（容差 0.01）。节点故障自动重跑，每格最多 2 次；代码错误别重跑，等我回来。训练过程按 rl-training 预设盯 reward 和 KL。

交代单里的字段：`goal`（目的）、`success`（成功标准）、`targets`（目标数字和容差）、`retryInfra`（`ask` 每次问你 / `auto` 自动重跑）、`maxRetriesPerCell`、`watchPreset`（如 `rl-training`：reward 停滞、KL 爆炸、loss 出现 NaN 等规则）、`stages`（多阶段流水线，如 train → eval，`action=start` 后自动推进）。

然后 `/ao away` 去睡觉。早上 08:30 收到早报，`/ao` 面板里看细节。

### 4.4 多个会话 / 多台电脑

```
/ao task new GRPO 消融              新建任务，本会话成为主驾驶
/ao task new 换奖励函数 --worktree    同时建一个独立的 git worktree（分支 task/换奖励函数），并行开发互不干扰
/ao task list                       本目录的任务（list all 看全部）
/ao task use <id>                   在另一个会话里接着干（对方在线时会问你是否接管）
/ao sessions                        所有会话和它们绑定的任务
/ao task set --exec moon --project <文件夹>   改任务所在的机器和项目文件夹（文件夹必须真实存在）；--title 改名
/ao task chat                       给当前任务建专属飞书群（任务关闭时解散）
/ao task close                      收工
```

在笔记本上用、hub 在实验室台式机上：笔记本的 config 写 `{"client": {"hub": {"ssh": "lab-desktop"}}}`，笔记本上的 pi 会经 ssh 连到台式机的 hub，看到的是同一套作业和任务。

### 4.5 飞书

失败、审批、早报发到飞书；在飞书里能点按钮处理审批（只有你能批）、发 `status` 查进度、在任务话题里留言。配置：`ao setup`（或 pi 里 `/ao setup`）扫一次码；默认建一个私有话题群，每个任务一个话题。话题模式的用法和手动配置见 **[docs/feishu.md](docs/feishu.md)**。

### 4.5.1 agent 的提问也能在飞书上回答

需要安装插件 @juicesharp/rpiv-ask-user-question（见 §1 依赖）。agent 用它的 `ask_user_question` 提问时，pi-always-on 会把问题转给 hub：你在场时只在终端里弹出；你离开后（或一直没回答而进入离开状态时）飞书上会出现一张“agent 在等你回答”的卡片：
- 只有一道单选题：每个选项一个按钮，点一下就提交；
- 多道题、多选题：卡片里是表单（下拉选择、可选的文字回答），一次提交；
- 先答者胜：终端里先回答，卡片自动变成“已在终端处理”；飞书上回答后，终端里的对话框会自动关闭，agent 继续；
- 回答不完整或被拒绝时，卡片上会写明原因，可以重新提交；pi 会话关掉后，提问失效。

`ao notify-test --question` 会发两张示例问卷，用来检查按钮和表单。

### 4.6 后台 agent（可选）

pi 关着的时候，事件只能等你回来。启用后台 agent 后，hub 会在离开期间把带交代单的事件交给一个常驻的 agent（基于 pi-durable）处理：读日志、判断原因、在权限内重跑、写实验记录、需要你决定时发审批。它的权限比你在 pi 里的 agent 更小，所有副作用都经过 hub 的审批和策略检查。

```jsonc
"hub": {
  "agent": {
    "enabled": true,
    "host": "self",                          // 在 hub 本机运行；也可以是某个 peer 名
    "storageDir": "~/.pi/always-on/agent",   // 必须是本地盘（不能是 BeeGFS/NFS）
    "models": { "default": { "model": "anthropic/claude-sonnet-x" }, "fallback": ["openai/gpt-x"] },
    "dailyBudgetUsd": 5
  }
}
```

模型凭据用环境变量里的 API key（可以写进 `~/.pi/always-on/secrets.env`）；不支持 pi 的 OAuth 登录。用国内模型见 §4.11。

- `/ao agent` 查看状态，`/ao agent ask <问题>` 直接问它；
- `/ao agent move <机器>` 把它连同对话记录迁到另一台机器，`ao agent doctor` 检查某台机器能不能当宿主。

### 4.7 夜间自主模式（可选，需要后台 agent）

默认情况下，离开期间只做交代单允许的事。自主模式允许它在一个时间窗口内多做一些：

| 级别 | 多做什么 |
|---|---|
| L1 | 基础设施故障自动重跑、从 checkpoint 续跑、队列跑空了自动开下一个排队的矩阵 |
| L2 | 再加：OOM 时只调你声明过的引擎参数（如 batch size / 梯度累积成对调整） |
| L3 | 再加：在你声明的参数空间里自己开探索实验；发散的探索作业自己停掉 |

用法：
1. 对 agent 说“今晚 23:00 到 8:30 开 L1，预算 40 GPU 小时，队列里放 matrix X”，它用 `ao_autonomy` 起草；
2. 你在 pi 里 `/ao autonomy confirm` 确认（会弹出摘要）；只有在 pi 里确认过的配置才会生效；
3. `/ao autonomy` 查看已做的动作，`/ao autonomy off` 随时收回；窗口结束自动回到 L0。

`/ao away --autonomy` 会顺便建一个 `agent/<日期>` 分支的 worktree：夜里需要改代码只能在这个分支上改，基于它的运行一律算探索实验，合不合并由你早上决定。

### 4.8 文档批处理（docs 包）

对一个文件夹里的文件逐个按同一条指令调用模型，产出结构化结果（例如批改作文、从合同里提取字段）。目前由图形客户端经网关调用（`docs.*` 方法），pi 里没有对应命令。

- **模型**：用户自带厂商的 key，厂商决定接口格式与能否看图（见 4.15）。`docs.models.set { provider, model?, apiKey? }` 把 key 写进 `<home>/secrets.env`（`AO_LLM_API_KEY_<厂商 ID 大写>`，权限 600），选择写进 `config.json` 的 `docs.model`；返回值只带 key 的末 4 位。`docs.models.test` 用选中的接口格式发一个很小的请求验证。
- **批次 = 一个作业**：`docs.batch.create { name, dir | files, instruction, schema, concurrency? }` 在 exec 的 `<home>/batches/<批次 ID>/` 写 `batch.json`，再提交一个运行 `dist/runtime/ao-batch.mjs` 的作业（类别 analysis）。支持 `.txt`、`.md`、`.docx`（引擎自己读），以及 `.pdf`、图片（png/jpg/bmp/tif/webp）、`.xlsx`、`.pptx`（经内置插件 core-docs 读，需要 uv，见 4.15）；其他格式记为“格式不支持”。
- **带来源的抽取**：schema 字段加 `"x-source": true` 时，模型要给出 `{ value, source: { page, quote } }`；结果里 `output` 仍是值，来源另存在条目的 `sources { 字段: { file, path, page, quote, verified } }`，并核对摘录是否真在那一页的文字里（见 4.15）。
- **结果**：每份文件一个 `items/<序号>.json`（模型输出、按 schema 的校验、字数、是否截断、耗时、token）。输出不符合 schema 时带着错误重试一次；429 / 5xx 退避重试 3 次；key 无效（401/403）时整批停止。
- **续跑**：已有结果的条目跳过，所以 `docs.batch.resume { id }` 就是续跑（作业被停、电脑睡眠之后都可以）；`onlyFailed: true` 先删掉失败条目的结果，只重做失败的。
- **进度与通知**：进度、失败条目和结论写成 ao.log 事件，作业列表、早报照常可用；批次结束时发一条通知，例如“「三班作文」完成：44/46 份，2 份失败（输出格式不符）”。
- **审阅**：`docs.review.set { batch, item, status, edits? }`（pending / accepted / edited / rejected）存在 hub；`docs.batch.get` 返回条目、审阅状态和合并修改后的值（`effective`），原值保留。
- 远端 exec 上跑批次时，key 要在那台机器的 `secrets.env` 里（不随作业传输）。

### 4.9 手机（中继渠道 relay）

手机 App（ao-desk）经一台公共或自建的中继连回 hub：hub 在 NAT 后面也可以，中继只转发密文（ao-desk `design/relay.md`，本仓库 `design/gateway.md` §9）。

- **开启**：`config.json` 写 `"relay": { "url": "wss://<中继>/v1" }`。hub 启动后保持一条到中继的出站连接（断线指数退避重连，日志 `[relay] …`）。首次使用时生成 hub 身份 `<home>/relay/identity.json`（P-256 签名与协商密钥，权限 600）。
- **配对**（只限本人级调用方：pi、桌面客户端或主设备；普通设备不能调用 `setup.*`）：`setup.devices.pair { role? }` 返回二维码内容 `aodesk://pair?…`（含一次性密钥，10 分钟有效），`role` 为 `owner`（主设备）或 `member`（普通设备，默认）。设备扫码后桌面和在线的主设备收到 `devices.pairing { slot, device, name, platform, code, role }`，与手机上显示的 6 位确认码核对一致后调用 `setup.devices.confirm { slot, accept: true }`。`setup.devices.list` 列设备（不含密钥），`setup.devices.revoke { id }` 吊销（清空会话密钥，中继删除路由和离线信箱）。
- **设备角色**（T1，`design/gateway.md` §9.4）：主设备（`remote-owner`）经中继拿到与本机桌面客户端相同的方法和通知（订阅、日志跟随、放宽授权、研究类审批、`setup.*`、`extensions.set` …），只有 `daemon.shutdown` 与 agent 宿主协议留在值守机器上；`setup.devices.update { id, role }` 改角色，T1 之前配对的设备都是普通设备。无界面的服务器上配对第一台主设备：

  ```bash
  pi-always-on devices pair --owner          # 打印 aodesk://pair?… 链接，等设备扫码，显示确认码，终端里 y/N
  pi-always-on devices pair --owner --yes-code 123456   # 无终端时：确认码一致才接受
  pi-always-on devices list                  # 角色、在线时间；devices revoke <id>、devices role <id> owner|member
  ```

  电脑客户端经中继可以照常发 `auth.hello`（令牌忽略；表示新连接，hub 关掉旧会话的订阅），然后自己发 `session.hello` / `session.presence`；主设备 10 分钟没发任何消息时 hub 关掉它的会话，客户端打开期间应定期发请求保活。二次验证暂缓（TODO）。
- **普通设备（手机）能做什么**（`remote-device` 信任等级，与飞书相同）：`hub.info`、`api.describe`、`jobs.list/get`、`logs.read`、`tasks.list`、`approvals.list`、`approvals.answer`（**只限运维类**，研究类拒绝，审批记录 via 为 `phone`）、`docs.batch.list/get`、`docs.files.read`、`docs.review.set`、`digest.get`、`research.autonomy.status/off`（只能收紧）、`agent.ask`，以及工作区的 `tasks.watch`、`tasks.away`、`agent.history`、`agent.post`、`grants.actions/list/revoke`、`grants.update`（只能收紧：减次数、提前到期），产出的 `artifacts.list/get`（只读）。其余方法（包括 `grants.create`）一律返回 -32003 “not allowed from a phone”。
- **任务对话**：任务对话的新消息（`agent.message`）也以密封通知推给每台设备（不发 wake）。
- **通知**：`relay` 渠道和飞书、桌面渠道平级（安静时段、在场判断、合并规则相同）：每台设备收到一条密封的 `notification`，推送（APNs/FCM）里只有角标（待处理审批数）和用设备密钥密封的短标题。
- **存储**：设备登记在 `hub.db` 的 `relay_devices` 表，包括会话密钥原文（hub 重启后手机不用重新配对）和收发序号（拒绝重放）。`hub.db` 和身份文件都在权限 700 的 `<home>` 下，备份或拷贝 `<home>` 时请当作密钥对待。

### 4.10 工作区：常设授权、值守、对话、离开摘要

一个任务就是 ao-desk 里的一个工作区。人离开时事情照常进行，出问题按交代单和授权处理，回来时看到发生了什么（design.md §11.6、§13.4，决策 D36）。目前由图形客户端和手机经网关调用。

- **常设授权**：`grants.create { task?, action, scope?, condition?, maxUses?, expiresAt? | expiresIn?, note? }`，例如“这个任务的 infra 失败最多自动重跑 3 次，今晚有效”：`{ action: 'retry.infra', maxUses: 3, expiresIn: '10h', condition: { failure: 'infra' } }`。类别见 `grants.actions`（`retry.infra`、`retry.format`、`resume.checkpoint`、`stop`、`submit.formal`、`docs.redo`、`timer.create`、`external.send`，科研包另有 `submit.smoke`、`submit.explore`、`submit.check`、`submit.analysis`、`submit.prep`，docs 包另有 `docs.batch`）；`scope` 默认 `{ task }`，也可以是 `{ matrix }` 或 `{ project }`。hub 发起运维审批或执行自动策略前先找适用的有效授权，找到就用掉一次、直接执行，并记一条 `kernel.grant.used`（时间线：“依据授权 g_3 自动原样重跑「train」（剩 2 次）”）；用完或到期时通知一次。交代单 `retryInfra: "auto"` 和自主模式照旧生效，并同样记录为隐含授权。新建和放宽只能在 pi 或桌面客户端；手机只能看、收紧（`grants.update` 减次数、提前到期）和撤销（`grants.revoke`）。
- **审批超时**：审批带 `onTimeout`：`deny`（默认，按拒绝处理）、`pause`（暂停相关矩阵、审批继续等你）、`remind`（再提醒一次并延长一次）。在交代单里写 `"onTimeout": "pause"`（可加 `"approvalTimeoutMs"`）即对该任务之后的审批生效。
- **值守**：`tasks.watch { task }` 列出等你的审批、批次、矩阵、进行中的作业与监控（有 ETA 时给出预计完成时间）、定时器，每项带“下一步”和“出问题时怎么办”。`tasks.list` 的每个任务带 `approvals`（待审批数）和 `activity`（`idle` / `running` / `needs-you`）。
- **对话**：`agent.history { task }` 读任务对话（问答、系统行“你离开了 / 你回来了”、agent 做了事的卡片：审批、依据授权的自动处理、批次开始与结束、作业、定时器、导出的文件）；`agent.post { task, text }` 给任务的 agent 发消息，回答经 `agent.message` 推送。启用后台 agent 时它会在这个工作区里做事（§4.11）；没有启用时留言进任务收件箱，并回一条系统说明。
- **离开摘要**：`tasks.away { task, since? }` 返回离开以来（默认从最近一次离开算起）的条目：完成、自动重做、等你、定时器、失败。

### 4.11 工作区 agent：说完就走（用自己的国内模型 key）

在 ao-desk 的工作区对话里说“按我的标准批改这个文件夹”，然后关掉电脑：后台 agent 在值守机器上开始批量处理，结果卡片和回复推到手机（design.md §12.8，D37）。

**启用**（hub 所在机器的 `config.json`）。最省事的做法是先在 ao-desk 设置里选好文档处理用的模型（`docs.models.set`，key 写进 `secrets.env`），然后：

```jsonc
"hub": { "agent": { "enabled": true, "dailyBudgetUsd": 5 } }   // 不写 models：agent 借用 docs 模型
```

agent 就用同一个 OpenAI 兼容服务（provider 名 `ao-docs`），key 从宿主进程的环境变量 `AO_LLM_API_KEY_<厂商>` 读取，不写进配置、不下发、不进日志。也可以单独给 agent 指定模型：

```jsonc
"hub": { "agent": {
  "enabled": true,
  // pi-ai 内置：deepseek/…（DEEPSEEK_API_KEY）、moonshotai-cn/…（Kimi）、qwen-token-plan-cn/…、zai/…（智谱）等
  "models": { "default": { "model": "deepseek/deepseek-v4-pro" }, "roles": { "chat": { "model": "dashscope/qwen-plus" } } },
  // 内置目录里没有的 OpenAI 兼容服务：自己登记，key 放在宿主的环境变量（secrets.env）里
  "providers": [{ "id": "dashscope", "baseUrl": "https://dashscope.aliyuncs.com/compatible-mode/v1", "keyEnv": "DASHSCOPE_API_KEY", "models": ["qwen-plus"] }],
  "requestWindowMinutes": 30
} }
```

自己登记的模型没有单价，花费按 0 记，所以 `dailyBudgetUsd` 只对报告花费的 provider 起作用；每个工作区每天的唤醒次数上限（`maxWakesPerTaskPerDay`，默认 48）照常生效。宿主在别的机器上时，key 要在那台机器的 `secrets.env` 里。

**它能做什么**（风险判定在 hub，宿主绕不过去）：

| 工具 | 风险 | 什么时候直接做 |
|---|---|---|
| `ws_files` 列目录 / 读文件，`ws_batch get` 读批次结果，`ws_brief read`，`ao_inspect` | read | 直接做；路径限工作区文件夹，或你在对话里给过的绝对路径 |
| `ws_batch start/resume`、`ws_run submit`（要给类别）、`ws_timer create/cancel` | spend | 你在场时；你不在时，有匹配授权（`docs.batch`、`submit.<类别>`、`timer.create`）就做并记一次使用；或者你**本人**在这段对话里 30 分钟内明确要求了正是这件事（agent 引用你的那条消息和原话，hub 核对；每条消息每类动作只算一次）；否则发审批卡 |
| `ws_batch redo`（只重做失败项） | reversible | 有授权 `docs.redo`，或你刚明确要求；否则审批 |
| `ws_run stop` | irreversible | 只看授权 `stop`，否则审批 |
| `ws_write` | reversible | 只写进 `<文件夹>/输出/` 或 `outputs/`（csv、md、txt、tsv、json），不覆盖已有文件（重名加“ (1)”） |
| `ws_artifact create/update`（产出，V3；文件产出 D43）；`list/get` 为 read | reversible | 直接做：内容存在 hub（每个版本一行），文件副本只写 `<文件夹>/输出/`；更新只替换这个产出自己写过的副本；`type: 'file'` 只读工作区文件夹里的文件（真实路径检查，≤ 8 MB） |
| `ws_brief propose` | 放宽权限 | 总是审批，而且只能在 pi 或桌面上批 |
| `ws_artifact deliver`（或 create / update 的 `deliver: true`）、`ws_rule propose / list`、`ws_trigger create / list / remove`（P3，见 4.16） | reversible | 直接做；交付先过插件的检查关卡，拦截时不交付并发“仍然交付？”审批；规则提议发审批卡，用户确认后才生效 |
| 插件工具 `<插件>__<工具>`（D44，见 4.14）；`ws_skill read/list` 读插件技能文档 | 按清单的 risk | `read` / `compute` 直接做；`write` 同 spend（授权 `plugin.write`）；`ws_skill` 为 read |

**pi 工具集**（D46，默认）。工作区 agent 的能力与终端里的 pi 编码助手相同：`read`、`bash`、`edit`、`write`、`grep`、`find`、`ls`、`web_search`、`web_fetch`，再加上面表格里的领域工具（`ws_batch`、`ws_run`、`ws_timer`、`ws_artifact`、`ws_brief`、`ws_skill`、插件工具、`ao_inspect`）；`ws_files` / `ws_write` 由 read / write 取代。文件和命令都在**工作区所在的机器**上（`workspaceExec`：本机 exec、ssh 机器，或经中继连出的电脑），hub 核对策略后经现有的 exec RPC 转过去（`exec.agent.fs.*` / `exec.agent.shell.*`，大结果在中继上自动分段）；web 在 hub 上执行，走出站代理。`"tools": "classic"` 退回原来的工具集。

| 工具 | 规则 |
|---|---|
| `read` / `ls` / `find` / `grep` | 路径限工作区文件夹与 `extraRoots`（hub 按写法核对，exec 再按真实路径核对符号链接与 `..`）；read 支持 offset / limit 与图片，find / grep 遵守 `.gitignore`、跳过 `.git` 与 `node_modules` |
| `write` / `edit` | 同上范围；原子写（临时文件 + rename，自动建目录）；`toolPolicy.writes: "deny"` 时只读；对话里记一张紧凑的卡片（“修改了 notes.md”） |
| `bash` | cwd 为工作区文件夹，默认超时 120 秒（`timeoutSec`，上限 `maxTimeoutSec`），输出保留最后 2000 行 / 50 KB，超时或中止时结束整个进程树。你在场时直接运行（`bashPresent`，默认 `allow`）；你不在时（`bashAway`，默认 `ask-risky`）低风险命令直接运行，**有风险的命令**发运维审批卡（超时按拒绝），agent 的这次调用挂起等你回答：批准后运行、拒绝后是工具错误；有授权 `shell.risky` 时直接运行。每条运行过的命令在对话里记一张卡片（命令、退出码、用时、依据） |
| `web_search` | `hub.agent.web.provider`：`duckduckgo`（默认，HTML 端点，无需 key；被限流时给出明确错误）、`tavily` / `brave` / `exa`（key 在 hub 的环境变量，默认 `TAVILY_API_KEY` / `BRAVE_API_KEY` / `EXA_API_KEY`，可用 `keyEnv` 改）、`searxng`（`baseUrl`） |
| `web_fetch` | 只允许 http(s)，≤ 5 MB、20 秒；HTML 转成可读文字（标题、列表、表格、链接，去掉脚本、样式、导航）；**SSRF 防护**：每一跳（含重定向）解析域名后拒绝本机、内网、链路本地、云元数据地址（`web.allowPrivate: true` 放开） |

“有风险”的清单（分级器，`src/kernel/hub/shell-policy.ts`）：递归删除或删除工作区外的文件、`git push` / `reset --hard` / `clean -f` / `checkout --`、`sudo` / `su`、`chmod` / `chown -R`、`dd`、`mkfs`、关机重启、`kill` / `pkill` / `scancel`、`curl … | sh`、curl / wget 上传或 POST、安装软件包（pip、npm、uv、apt、brew、conda…）、`ssh` / `scp` / `rsync` 到别的机器、重定向或复制到工作区之外的绝对路径、`crontab`、`eval` 等；`bash -c "…"`、`$( … )`、反引号里的命令一并检查。**它是分级器，不是沙箱**：解释器里的代码（`python -c`）、变量拼出的命令、脚本文件的内容它看不到；命令以 daemon 用户的权限在那台机器上运行。需要更强的隔离时把 `bashAway` 设为 `ask-all`（不在时每条命令都问）或 `deny`，或用 `writes: "deny"`。

**模型与 thinking**（D46）。agent 默认沿用 docs 模型，可以单独选：`hub.agent.model { provider, model?, baseUrl?, thinking? }`，或在客户端设置里用 `agent.model.set`（本人级，手机不能改；在线的宿主用新配置重启）。`provider` 可以是 docs 的厂商（预设 `deepseek`、`qwen`、`doubao`、`kimi`、`zhipu`、`openai`、`anthropic`，或你在 docs 里自定义的厂商；接口格式、能否看图与 key `AO_LLM_API_KEY_<厂商>` 都同 docs，见 4.15）、`hub.agent.providers` 里的 id，或 docs 没有的 pi-ai 内置 provider（`google`、`openrouter`… 用它们自己的环境变量）；`provider: null` 回到 docs 模型。`thinking` 为 `off` / `minimal` / `low` / `medium` / `high`，不写时推理模型（deepseek-reasoner、o 系列与 gpt-5、Claude 4.x、qwen3 / qwq、glm-4.5+、kimi-k2-thinking 等；自己登记的模型可以写 `reasoning: true`）默认 `medium`，其余 `off`。pi 工具集下一轮最多 80 个工具回合；自己登记的模型默认上下文 128k、输出 16k。

提交作业不再因为你不在场要审批（科研包不再有这条准入规则）；其他包的准入照常。审批被批准后由 hub 直接执行，agent 不会重复申请。agent 自己设的提醒到点时会叫醒它。

**做完接着做**（V2）。“把作文批改一下，做成成绩表”：agent 开始批量处理后结束这一轮；批次结束时 hub 把结果作为一条系统通知交给它（“[系统] 批量处理「作文批改」完成：3/3 份成功；批次 b_…；用 ws_batch get 读结果…”），它读结果、用 `ws_write` 写 `输出/成绩表.csv`，再告诉你。会叫醒它的只有它自己的事：

| 事件 | 条件 |
|---|---|
| 批量处理结束（`docs.batch.finished`，带成功 / 失败数与失败原因） | 批次是 agent 用工具开始或续跑的（直接做、你批准后、依据授权都算）；依据授权自动重做失败项时，等重做结束才叫醒 |
| 作业结束（`research.job.terminal`） | 作业是 agent 用 `ws_run` 提交的 |
| 审批被回答（批准 / 拒绝 / 过期） | 审批是 agent 在工作区里发起的；拒绝时它会说明接下来怎么办，不会再申请同一件事 |
| 授权用完或到期 | 这个工作区用过 agent（你给它发过消息） |

你自己在桌面或 pi 里开始的批次与作业不会叫醒它；这些事件也不再让值班对话另跑一轮。防空转：没有你的新消息时，最多连续自动叫醒 5 次（`hub.agent.maxAutoWakes`），之后在对话里说一句、通知你一次，不再叫醒，你回任意一条消息就恢复；每天的唤醒上限与预算照常计算。

agent 的模型调用同样走出站代理（`config.proxy` / `setup.proxy.set`，没设时看 `HTTPS_PROXY` / `ALL_PROXY`），运行中改设置立即生效；宿主在别的机器上时用那台机器的 `config.proxy`。

**产出**（V3）。agent 交付的成品显示在客户端工作区的“产出”里（手机也能看），有类型、有版本：

| 类型 | 内容 | `输出/` 下的文件 |
|---|---|---|
| `table` 表格 | `{ columns: [{ key, label, kind? }], rows }`，最多 5000 行 | `<标题>.csv`（UTF-8 BOM，Excel 直接打开） |
| `doc` 文档 | Markdown | `<标题>.md` |
| `chart` 图表 | `{ kind: line/bar/scatter/heatmap, title?, x: { label?, values }, series: [{ name, values }], y? }`，每个 series 与 x 等长；客户端绘制 | `<标题>.chart.json` |
| `html` 网页 | 完整、自包含的页面（脚本与样式内联、数据嵌在页面里）；客户端在隔离 iframe 里运行，禁止联网 | `<标题>.html` |
| `code` 代码 | 源代码 + `language`（可给 `filename`） | 按语言推扩展名 |
| `file` 文件（D43） | 文件本身（`file: { name, mime, size, data? }`，每版 ≤ 8 MB）：见下 | 视来源而定 |

**文件产出**（D43）。两种来源，都存为 `type: 'file'`：

- **Office 文件**：agent 给结构化内容，引擎自己生成 OOXML（不依赖第三方库），副本写到 `输出/<标题>.<扩展名>`：
  - `ws_artifact create { type: 'docx', title, content }`：content 为 Markdown（`#`–`###` 标题、段落、**粗体** / *斜体* / `代码` / 链接、无序与有序列表、GFM 表格、引用、代码块）→ Word 文档（A4，中文字体等线、语言 zh-CN）。
  - `create { type: 'xlsx', title, table }` 或 `{ sheets: [{ name, table }] }` → 工作簿：数字存为数字（`kind: 'number'` 的列里像数字的文字也转换），表头加粗、底色、冻结首行、带筛选，列宽按内容（中文算两个字符）。
  - `create { type: 'pptx', title, slides: [{ title, bullets?, table?, notes? }] }` → 16:9 演示文稿：标题页（标题 + 日期）+ 每个条目一页，要点可缩进（两个空格一级），表格每页最多 20 行 10 列，备注进演讲者备注；中文字体微软雅黑。
  - `update { id, … }`（同类型的内容，没给就沿用上一版）重新生成新版本并替换这个产出自己的副本。
- **文件夹里已有的文件**：`create { type: 'file', path, title?, note? }` 把工作区文件夹里的文件（例如脚本生成的 PDF、图片、网页、用户自己的 Word 文件）作为产出给用户看；`path` 是相对文件夹的路径，必须在文件夹里（符号链接按真实路径检查），文件在工作区所在的机器上（`workspaceExec`，可以是经中继连出的电脑或 ssh 机器，经 `exec.fileReadBase64` 读取，中继上自动分段）。不另写副本；`update { id, path? }` 重新读一次（给了 path 就换成那个文件）。
- MIME 按扩展名：docx / xlsx / pptx / pdf / html / htm / md / csv / txt / png / jpg / jpeg / gif / svg / json，其余为 `application/octet-stream`。超过 8 MB 的文件直接拒绝并告诉 agent。`artifacts.list` 的 `file` 不带 `data`，`artifacts.get` 带（base64）；agent 的 `ws_artifact get` 不带字节，生成的 Office 文件把它的来源（Markdown / 工作表 / 幻灯片）放在 `content` 里便于修改。

每个版本序列化后不超过 1 MB；核对不过（例如 series 长度与 x 不一致）时原因直接交回给 agent 改正。`update` 生成新版本（旧版本保留，可切换），同一工作区同类型同名的产出不能重复 `create`。文件写不成（例如工作区没有文件夹）时产出照样保存，结果里说明原因。新建或更新时对话里多一张 `artifact` 卡片，客户端收到 `changed { kind: 'artifact', id }`。

agent 发起的批量处理结束时，hub 在叫醒 agent **之前**把成功的条目做成一个表格产出（第一列为文件，其余列来自输出 schema：列名取 `x-column` 或 `title`，`number` / `integer` 为数字列），同一批次再结束（续跑、重做）时生成新版本；给 agent 的通知里带上产出 ID，它不会再做一份同样的表。客户端经 `artifacts.list { task }`（最新版本、不带内容、最近更新的在前）与 `artifacts.get { id, version? }` 读取；手机只读。

### 4.12 扩展（V4）

基础功能（工作区、后台 agent、批量处理、定时、审批与授权、手机）所有人都有；进阶能力做成扩展，默认关闭，在 ao-desk“设置 → 扩展”里打开（网关方法 `extensions.list` / `extensions.set`，或直接写 `config.json` 的 `extensions`）。目前只有一个：

| ID | 名字 | 包含 |
|---|---|---|
| `remote-compute` | 远程计算 | SSH 机器（`peers.add`）、Slurm 与 launcher、矩阵、流水线、夜间自主模式（`research.*`）、工作区 agent 在远程机器上跑作业（`ws_run` 的 `exec`） |

- **关闭时**：`research.*` 与 `peers.add` 返回错误 -32004 `扩展“远程计算”未启用`（`research.autonomy.off` 例外，随时可以解除自主模式）；工作区 agent 的 `ws_run` 只能在本机运行（指定别的机器或调度器 launcher 时同样报这个错），给它的工作区概况里也不列远程机器。已经在跑的作业、矩阵照常运行和监控，关闭不会停止任何东西；已登记的机器保持连接。
- **打开时**：工作区概况多一行 `<machines>`，agent 可以用 `ws_run exec=<机器>` 把作业提交到那台机器（审批、授权、准入规则不变）。
- 开关写进 `config.json` 并**立即生效**，不用重启（`restartRequired` 恒为 false）；改动推送 `changed`（kind = `extension`）。`extensions.set` 只限本机界面和 pi，手机只能看（`extensions.list`）。
- **老配置迁移**：`config.json` 里没有 `extensions` 时，满足任一条件就视为已在用远程计算、保持开启：`hub.peers` 里有执行端（roles 省略或含 `exec`；只做 agent 宿主的不算）、`hub.defaultExec` 不是本机、配置了 `exec.launchers` 或 `exec.maxActiveSchedulerJobs`、hub 数据库里已有矩阵 / 流水线阶段 / 自主模式档案。否则关闭。推断结果在下一次 daemon 写配置时（`extensions.set`、`setup.proxy.set`、`peers.add`）写进文件。

### 4.12a 领域包（packs）

扩展是用户在界面里随时开关的功能；**领域包**是部署（产品）决定装不装的一整块领域能力，在 `config.json` 的 `packs` 里列出，改了要重启 daemon。内置两个，默认都加载（与以前相同）：

| 包 | 名字 | 包含 |
|---|---|---|
| `research` | 科研流水线 | `research.*`（矩阵、流水线、自主模式），作业按类别的准入规则、监控预设与科研通知格式 |
| `docs` | 批量处理 | `docs.batch.*`、`docs.review.set`、`docs.files.*`，工作区 agent 的 `ws_batch` |

- 没加载的包：它的方法返回 -32004 `包“…”（<名字>）未启用`，也不出现在 `api.describe` 里；它的 agent 工具不给工作区 agent（hub 在宿主配置里下发 `hiddenTools`）。
- `run.submit` 不按在不在场或作业类别要求审批（research 包已经去掉这条准入规则）；工作区 agent 的 `ws_run` 仍按自己的风险分级、授权与审批。
- **始终可用**（内核）：作业（`run.submit`、`jobs.*`，执行器实现仍在 `src/packs/research/exec/`）、模型设置 `docs.models.*`（agent 的模型也靠它；方法名保留 docs 前缀以兼容）、执行端的 `exec.docs.files.*`（工作区文件工具读文档用）。执行端总是注册全部包的执行端方法。
- 结构：内核（`src/kernel`）不引用 `src/packs`（`tests/packs.test.ts` 检查）；daemon 只经 `src/packs/registry.ts` 认识包。新增一个包的做法见 ao-desk 仓库 `docs/new-pack.md`，可运行的骨架在 `examples/packs/coop/`（测试 `tests/example-pack.test.ts`）。

### 4.13 本地执行节点（电脑主动连出）

hub 放在一台常开的服务器上（例如托管实例），文件在用户自己的电脑上（NAT 后面，hub 连不进去）。电脑跑一个只有 exec 角色的 daemon，经中继**主动连出**到 hub，成为 hub 的一个 exec（ao-desk `design/topology.md` §3.2 “本地模式”，里程碑 T3；设计见 `design/gateway.md` §9.5）。作业、批改、工作区 agent 的文件与命令都在电脑上执行，结果留在电脑上。

```bash
# hub（服务器）：config.json 已有 "relay": { "url": "wss://relay.sydneystory.qzz.io/v1" }
pi-always-on devices pair --exec pc        # 显示配对码，等电脑加入后核对确认码（输入 y）
# 电脑：粘贴上一步显示的命令
pi-always-on exec join 'aodesk://pair?…&x=exec' [--name pc]
pi-always-on exec status                   # 电脑上查看配对与 daemon
pi-always-on devices list | devices revoke <id>   # hub 上列出 / 吐销（手机与电脑一起列）
```

（没有装命令时用 `node dist/runtime/cli.mjs …`。）

- **配对**：与手机同一套（一次性密钥、ECDH、两边显示同一个 6 位确认码），网关方法是 `setup.devices.pair { kind: 'exec', name?, makeDefault? }`，确认仍是 `setup.devices.confirm`（只限 pi、本机界面与 hub 的命令行；`devices.pairing` 通知带 `kind`）。配对码里多一个 `x=exec`：手机扫到它、或电脑用手机的码，都会被拒绝。exec 名以 hub 端 `--exec <名字>` 为准（没给时用电脑的 `--name`，默认主机名），不能与已有 exec 重名。
- **电脑上写下的文件**：`<home>/relay/exec-node.json`（权限 600：本机身份、hub 公钥、会话密钥、收发序号）；`config.json` 没写 `roles` 时设为 `["exec"]`（电脑上不再起 hub）。之后 `exec join` 重启本机 daemon；daemon 发现这个文件就保持到中继的出站连接（断线指数退避重连，走 `relay.proxy` / `proxy` 代理设置），日志 `[exec-node] …`。
- **hub 上**：电脑登记在 `hub.db` 的 `relay_devices`（`kind = 'exec'`），启动时恢复为 exec；`peers.list` 里 `kind: 'relay'`（ssh 机器为 `ssh`，本机为 `local`），`connected` 表示电脑此刻在线，`queued` 是等它上线的工作数；状态变化推送 `changed { kind: 'peer' }`。hub 自己没有 exec（只有 hub 角色）时，第一台配对的电脑成为默认 exec（写进 `hub.defaultExec`；`--default` 强制），`exec: "local"` 也指向它。
- **工作区在哪台机器**：`tasks.create { exec }` 把工作区固定在某台机器上（`tasks.list` 的 `exec` 字段；未知名字直接拒绝）。没指定时沿用旧规则：hub 自己的 exec，没有再用默认 exec。托管的值守机器自己也有 exec 角色时，新建“文件在电脑上”的工作区要传 `exec: '<电脑名>'`，否则 agent 会去服务器上找文件夹。
- **能做什么**：与 ssh 机器相同——`run.submit`、作业与日志、docs 批次（文件在电脑上，`ao-batch` 在电脑上跑，模型 key 要在电脑的环境里）、`docs.files.list/read`、工作区的 `ws_files / ws_run / ws_write`。电脑是用户自己的机器：**不需要“远程计算”扩展**（ssh 机器仍然需要）。大结果（文件内容、批次条目）分段传输，不受中继单帧与离线信箱上限影响。
- **安全**：电脑只接受已配对 hub 的密封信封（来源、序号、AES-GCM 校验）；每次连上中继换一个新会话号，中继信箱里发给旧会话的请求一律丢弃，关机期间积压的请求不会在开机后被执行。hub 能调的方法与 ssh bridge 相同（去掉 `daemon.shutdown`），电脑不能调 hub 的任何方法；hub 的 agent 只能经已有的工作区动作（风险判定、审批、授权不变）碰到电脑。吐销后电脑停止重连。
- **电脑离线**（合盖、关机、断网；hub 每 15 秒 ping，45 秒没有回音即视为离线，正常退出时立刻知道）：
  - **查询**（`jobs.get`、`logs.read`、`docs.batch.get`、`docs.files.*`、`ws_files` 等要读电脑上数据的）返回错误 **-32005** `电脑离线：结果在电脑上，电脑开机后可查看`（`data.exec` 为 exec 名）；`jobs.list` 把它放在该 exec 的 `error` 里。
  - **派发类工作排队**（存在 `hub.db` 的 `exec_queue`，hub 重启不丢）：`run.submit`、`docs.batch.create / resume`、工作区 agent 与审批通过的动作（提交作业、开始 / 续跑批次、写文件）、到点的 command 定时器（同一个定时器离线期间到点多次只补跑一次）。调用方得到 `DeferredWork { deferred: true, queued, exec, title, message }`（`run.submit` 是 `{ deferred, exec, hints }`）；工作区对话里记一条“电脑离线：…已排队”。工作区 agent 开批次前的文件核对在离线时跳过（由电脑上的 prepare 再核对）。
  - **重新上线**：hub 按先后派发队列，每一项在任务对话（属于任务时）和通知里说明“因电脑离线，批次「三班作文」推迟到 08:47 执行”（时间按 hub 的时区），失败时说明原因；派发途中又离线的放回队列。已在电脑上运行的作业由电脑上的 exec 继续托管，上线后事件按游标补传。

### 4.14 插件（D44）

插件是一个目录：清单 `plugin.json` + 给 agent 读的技能文档（`skills/*.md`）+ 确定性工具（`tools/*.py` / `*.mjs`，JSON 进、JSON 出）+ 可选的抽取 schema、模板、参考数据。按工作区启用；启用后工作区 agent 多出插件的工具，工具在**工作区所在的机器**（本机、ssh 机器或主动连出的电脑）上、以工作区文件夹为工作目录运行。与 4.12 的“扩展”不同：扩展只是内置功能的开关，插件可以单独安装、升级、删除。设计见 ao-desk `design/plugins.md` §3 C1、C2。

```jsonc
{ "id": "power-econ", "name": "新能源技经", "version": "0.1.0", "description": "…",
  "skills": [{ "file": "skills/六个特殊变量.md", "always": true }, { "file": "skills/EPC.md", "when": "项目为 EPC" }],
  "tools": [{ "name": "fin_model", "title": "财务测算", "description": "…",
               "run": { "python": "tools/fin_model.py", "deps": ["numpy-financial==1.0.0"], "python_version": "3.12" },  // 或 { "node": "tools/x.mjs" }
               "input": { "type": "object", … }, "output": { … }, "risk": "compute", "timeoutSec": 120 }],
  "schemas": [{ "id": "params", "title": "参数表", "file": "schemas/params.json" }],
  "templates": [{ "id": "estimate", "title": "估算表", "file": "templates/估算表.xlsx", "map": "templates/估算表.map.json" }],
  "gates": […], "triggers": […],                       // 交付关卡与触发器（P3，见 4.16）
  "datasets": [{ "id": "final-accounts", "title": "决算指标库", "schema": { "columns": […], "key": ["project"] }, "seed": "data/x.csv" }],  // 数据集（P4，见 4.17）
  "settings": [{ "key": "province", "title": "项目所在省", "type": "string" }] }   // type：string / number / boolean / enum（配 options）
```

- **校验**（安装、加载与执行节点运行前都做，一次报出全部问题）：id 为 kebab-case（≤ 30）、version 为 semver；所有文件路径是插件目录内的相对路径（不许 `..`、绝对路径、指向目录外的符号链接）且存在；工具名 snake_case（≤ 30）且唯一，`run` 恰好是 python 或 node，`deps` 只能是包名加版本约束（不能伪装成 uv 的选项）；`input` 是 `type: object` 的 JSON Schema；schema 与模板映射是合法 JSON；设置项的默认值符合类型；不认识的字段报错（`$…` 与 `x-…` 除外）。
- **网关方法**：`plugins.list` / `plugins.get { id }`（清单与技能全文）手机也可用；`plugins.install { source }`、`plugins.remove { id }`、`plugins.enable { task, id, settings? }`、`plugins.disable { task, id }` 只限本人级调用方（pi、本机界面、主设备；手机 -32003）。变化推送 `changed { kind: 'plugin' }`。
- **安装来源**：hub 机器上的目录（绝对路径）、`.zip`（插件在 zip 根目录或唯一的顶层文件夹里；用引擎自己的 ZIP 读取）、git 地址（`https://` / `ssh://` / `git@` / `file://`，`git clone --depth 1`，需要机器上有 git）。放进 `<home>/plugins/<id>/<version>/`，同一 id 只留最后装的版本；不复制 `.git`、`node_modules`、`__pycache__`。
- **内置插件**：仓库的 `plugins/<id>/` 由构建复制到 `dist/plugins/`，随 bundle 发布（开发时直接读仓库的 `plugins/`）。内置插件不能删除；安装了同 id 的插件时以安装的为准，删掉后回到内置版本。
- **启用与设置**：存在 `hub.db` 的 `plugin_tasks`。再次 `plugins.enable` 可以改设置（给出的键覆盖，`null` 删除）；生效设置 = 清单默认值 + 工作区设的值，工具从环境变量 `AO_SETTINGS`（JSON）读。
- **给 agent**：每个工具是一个独立的工具，名字 `<插件 id 的 - 换成 _>__<工具名>`（例如 `power_econ__fin_model`），参数就是清单里的 `input`；`always` 的技能文档进系统提示（总长 ≤ 12000 字符，超出部分截断并注明），其余只列出标题与“何时读”，用 `ws_skill { op: 'read', plugin, file }` 按需读取。只有启用了插件的工作区看得到这些工具。
- **风险**：`read` / `compute` 直接运行；`write` 同 spend——用户在场、或引用了用户刚说的话（工具参数 `_cite`）→ 直接做；否则先找授权 `plugin.write`（“插件工具改写工作区文件”），没有就发审批卡。计算与写文件的工具在对话里记一张 `plugin-tool` 卡片。输入先在 hub 按 `input` schema 校验。
- **同步到执行节点**：第一次在某台机器上用某个版本时，hub 按内容哈希把插件文件经现有 exec RPC 发过去（`exec.plugin.status` / `exec.plugin.put`，每批 ≤ 4 MB，中继链路自动分段），执行节点核对哈希后放在 `<exec home>/plugins/<id>/<hash>/`。
- **运行**（`exec.tool.run { plugin, hash, tool, input, cwd, timeoutSec, settings }` → `{ ok, output, error?, stderrTail, durationMs, exitCode, timedOut?, log }`）：Python 工具用 **uv**：`uv run --no-project --quiet [--python <ver>] --with <dep>… python <file>`（uv 在 PATH 或 `<home>/bin/uv`；缓存 `<home>/cache/uv`，uv 下载的 Python 在 `<home>/python`）；Node 工具用 exec 的 node。stdin 是输入 JSON，stdout 的整段或最后一行是输出 JSON（上限 8 MB），有 `output` schema 时校验；stderr 进 `<exec home>/plugins/logs/<id>/…log` 并返回末尾；超时杀整个进程树；环境变量只传 PATH、HOME、临时目录、语言、代理与 `UV_*`，另加 `AO_WORKSPACE`、`AO_PLUGIN_DIR`、`AO_SETTINGS`（daemon 的 key 等不传）。执行节点上没有 uv 时工具失败并提示 `执行节点上没有 uv：…`（含安装命令）；目前不自动下载。
- **写插件**：示例见 `tests/fixtures/plugins/hello-calc/`（Python 复利计算、Node 统计、写文件、超时）。工具从 stdin 读 JSON、把结果 JSON 写到 stdout（日志写 stderr），工作目录就是工作区文件夹。

### 4.15 读资料与按模板填写（core-docs，D45）

内置插件 `plugins/core-docs/`（ao-desk `design/plugins.md` C3、C4）。**平台能力**（`x-platform`，见 4.18）：每个工作区都启用、不能停用、不列在插件里。工具（agent 里的名字为 `core_docs__<工具>`）：

| 工具 | 输入 → 输出 | 风险 |
|---|---|---|
| `doc_read` | `{ path, pages?, images?: auto\|never\|always, maxChars? }` → `{ file, path, kind, page_count, pages: [{ page, label?, text, blocks: [{ id, text, bbox? }], image? }], image_pages, truncated, chars }` | read |
| `doc_inventory` | `{ dir?, recursive?, maxFiles? }` → `{ dir, files: [{ path, name, kind, size, modified, pages, sha1, duplicate_of, version_group, version, latest, category }], counts, truncated }` | read |
| `xlsx_fill` | `{ template, out, values?: { "B3" \| "表!B3" \| 命名区域: 值 }, tables?: [{ sheet?, start, rows, insert? }], recalc?, read?, overwriteFormulas? }` → `{ out, written, skipped_formulas, warnings, recalc: done\|skipped\|off, results? }` | write |
| `docx_fill` | `{ template, out, context }`（docxtpl：`{{变量}}`、`{%tr for r in rows %}` 重复行、`{%p if x %}`）→ `{ out, placeholders, missing }` | write |
| `xlsx_read` | `{ path, sheet?, range?, cells?, recalc? }` → `{ sheets, sheet, range, rows, cells?, formulas, uncached, recalc }` | read |

- **锚点**：PDF 块 `p<页>b<序号>`（带 bbox，pt）；Word 段落 `p12`、表格行 `t2r3`（没有页码，page 为 null）；Excel 每张工作表一页（label 为表名），单元格 `Sheet1!B3`（值取文件里缓存的计算结果）；PPT 每张幻灯片一页，形状 `s3sh2`、表格行 `s3t1r2`。
- **扫描件不做本地 OCR**：几乎没有文字层的 PDF 页（`images: auto`）和图片文件渲染成图片（约 150 dpi，长边 ≤ 1600 px，单张 ≤ 约 1.5 MB，PNG / JPEG 取小的），存到工作区的 `.ao/pages/<文件 sha1 前 16 位>-p<页>.<png|jpg>`，在页里给出 `image: { path, width, height, mime, bytes }`；交给**能看图的模型**读。工作区 agent 调 `core_docs__doc_read` 时，hub 把这些图片（最多 8 张、共 8 MB）读出来，模型能看图时作为图片内容给它，不能看图时只说明“这些页读不到”。批量处理遇到扫描页而选中的模型不能看图时，该份直接失败（`errorKind: 'vision'`：“这份资料是扫描件/图片，需要能看图的模型（在 设置 › 模型 里选择支持图片的模型）”），不会只发文字让模型编造。
- **填写**：模板不动，输出只能写到工作区的 `输出/` 或 `outputs/` 下，重名加序号；Excel 用 openpyxl 打开（`.xlsm` 的宏不保留），公式、样式、合并单元格、列宽都保留，已有公式的单元格默认不覆盖（列在 `skipped_formulas`），工作簿设为打开时完全重算（`fullCalcOnLoad`）。`recalc: true` 且机器上装了 LibreOffice 时无界面重算一份临时副本并读回 `read` 的单元格，没有时 `recalc: "skipped"`（Excel / WPS 打开即重算）。
- **依赖**（uv 按清单装，固定版本）：`pymupdf==2.2`、`openpyxl==3.1.5`、`python-docx==1.2.0`、`python-pptx==1.0.2`、`docxtpl==0.20.2`（Linux x86_64 / Windows 都有轮子；Linux / macOS 不指定 Python 版本，用机器上已有的 ≥ 3.11；Windows 固定用 uv 托管的 Python 3.12（`UV_PYTHON` / `UV_PYTHON_PREFERENCE=managed`，装在 `<home>/python`；PATH 上的 Python 可能是商店占位程序或太新的版本，缺依赖的轮子），见 §4.19）。首次运行下载约 30 秒、uv 缓存约 300 MB（本机实测：空缓存装 doc_read 的依赖 30.7 s，docxtpl 再 2.6 s；有缓存时启动约 0.1 s）。
- **两条运行路径**：工作区 agent 经 P1 的插件机制（`exec.tool.run`，插件按哈希同步到执行节点，uv 缓存 `<home>/cache/uv`）；批量处理的 `ao-batch` 是执行节点上的独立进程，直接运行 bundle 里的 `plugins/core-docs`（同样的 uv 命令，缓存同为 `<home>/cache/uv`）。

**带来源的抽取（批量处理）**：schema 字段 `"x-source": true`（工作区 agent 的 `ws_batch` 字段 `source: true`）。发给模型的 schema 里这个字段换成 `{ value, source: { page, quote } | null }`，提示要求逐字摘录（图片页照图上的字转写）；用户消息按页标出 `[第 N 页]`、`[工作表 X]`，扫描页附图片。结果：`output.<字段>` 为值，`sources.<字段> = { file, path, page, quote, verified }`。`verified`：`true` 摘录（NFKC、去空白后）在该页文字层里找到（在别的文字页找到时改正页码）；`false` 哪里都找不到；`null` 来自页面图片，无法机器核对。审阅改过的字段不再沿用来源。批次结束时自动生成的表格产出带单元格来源（下面的 `TableData.sources`）。

**表格产出的单元格来源**（`TableData.sources`，可选，客户端可忽略）：与 `rows` 平行的数组，第 i 项是第 i 行 `{ 列 key: { file, path?, page?, quote?, verified? } }`，没有来源的行为 `null`；单元格值的类型不变。客户端显示：`verified: true` 已核对、`false` 未核对到（提示人工核对）、`null` 显示“来自图片”；`path` 与 `page` 用来打开文件并跳到那一页。

**模型厂商与接口格式**：厂商（provider）决定接口格式 `api` 与能否看图 `vision`。

| `api` | 请求 | 图片 | JSON 输出 |
|---|---|---|---|
| `chat-completions` | `POST {baseUrl}/chat/completions`，`Authorization: Bearer` | `image_url` 部分（data URL） | `response_format: json_object` |
| `responses` | `POST {baseUrl}/responses`，`instructions` + `input`（`input_text` / `input_image`） | `input_image`（data URL） | `text.format: json_schema`（非 strict） |
| `anthropic-messages` | `POST {baseUrl}/messages`，`x-api-key` + `anthropic-version: 2023-06-01`，`system` 在顶层，`max_tokens` | `{ type: 'image', source: { type: 'base64', media_type, data } }` | 只靠指令，从回复里取第一个能解析的 JSON 对象 |

内置预设（不可改）：DeepSeek（chat-completions）、通义千问 DashScope 兼容模式（chat-completions；`qwen-vl*` / `qvq*` 等模型能看图）、豆包 火山方舟（chat-completions，默认模型能看图）、Kimi、智谱（chat-completions；`glm-4v*` 能看图）、OpenAI（responses，能看图）、Anthropic（anthropic-messages，能看图）。预设的默认模型用预设的 `vision`，换了模型按名字猜。用户自定义厂商存在 `config.json` 的 `docs.customProviders: [{ id, name, api, baseUrl, vision, models, headers? }]`，key 只在 `secrets.env`（`AO_LLM_API_KEY_<ID 大写>`）：

- `docs.models.providers` → `[{ id, name, api, baseUrl, model（默认模型）, models?（自定义厂商）, vision, custom, keyEnv, keyPresent }]`（预设在前）；
- `docs.models.providers.save { id?, name, api, baseUrl, vision?, models, headers?, apiKey? }` → 同上一项（没给 id 时由名字生成小写 slug，全中文名为 `provider`、`provider-2`…；不能用预设的 id；`headers` 不能含鉴权头）；
- `docs.models.providers.remove { id }` → `{ ok: true, id }`（正被选中时 -32009）；
- `docs.models.set { provider, model?, apiKey? }`：api / vision / baseUrl 来自厂商；只有旧的 `provider: 'custom'` 还接受 `baseUrl`（兼容：建立或更新 id 为 `custom` 的自定义厂商）；旧配置里的 `docs.model.provider = 'custom'` 读取时迁成这个自定义厂商。`docs.models.get` / `test` 的返回多了 `api`、`vision`。

工作区 agent 没有单独配置模型时借用这个选择：`api` 映射到 pi-ai 的 `openai-completions` / `openai-responses` / `anthropic-messages`，`vision` 时模型的 `input` 含 `image`；`hub.agent.providers[]` 也可以直接写 `api`、`vision`、`headers`（单个模型可写 `{ id, vision }` 覆盖）。

### 4.16 交付关卡、工作规则、监测与触发（D47）

ao-desk `design/plugins.md` §3 C6–C8。三件事都只用已有的审批、通知与“叫醒 agent”路径，手机上照常确认。

**交付前检查关卡**。产出的每个版本有交付状态：agent 新建或更新的版本是 `draft`（草稿），交付后是 `delivered`（关卡之前就有的产出视为已交付）。交付有三个入口：agent 的 `ws_artifact { op: 'deliver', id, tags? }`、create / update 时 `deliver: true`、客户端的“交付”按钮 `artifacts.deliver { id, override?, tags? }`（本人级；手机 -32003）。交付前跑本工作区启用的插件里挂在这次交付上的关卡：

```jsonc
"gates": [
  { "id": "omissions", "title": "估算漏项", "on": ["deliver:estimate", "deliver:xlsx"], "check": { "tool": "check_omissions" }, "block": true },
  { "id": "report", "title": "报告清单", "on": "deliver:doc", "check": { "llm": "skills/报告检查清单.md" }, "block": false, "description": "…" }
]
```

- `on`：`deliver`（所有交付）或 `deliver:<键>`，键是产出类型（table / doc / chart / html / code / file）、文件扩展名（xlsx / docx / pdf…）或交付时给的标签（例如插件模板 ID `estimate`）。
- `check.tool`：同一插件的工具，在工作区所在的机器上运行，输入 `{ artifact: { id, version, type, title, status, path?, file?, source?, content?, table?, chart?, tags? }, workspace: { task, title, folder }, gate }`；`check.llm`：插件里的清单（Markdown），连同产出内容交给 agent 的模型（经宿主 `host.complete`，triage 角色）。两者都输出 `{ passed, items: [{ id, title, passed: true | false | null, detail?, evidence? }] }`（`null` 表示无法判断，不算不通过；任何一项 `false` 即不通过）。检查出错（工具失败、输出形状不对、没有模型）按不通过并带 `error`。
- 结果（关卡报告）存在这个版本上：`artifacts.get` 的 `gates`，`artifacts.list` 每项的 `status`、`gate { passed, failed, blocked, at }`（徽标）、`delivery { at, by, overridden?, tags? }`；对话里一张 `gate` 卡片。
- `block: true` 的关卡不通过：不交付。agent 收到逐项原因（改正后再交付）；同时 hub 发一张运维审批“仍然交付「X」？”（同一版本一张，不接受授权自动批准），手机上批准即交付并记 `overridden: true`；批准前已经有新版本时拒绝。客户端的 `artifacts.deliver { override: true }` 直接放行（同样记录）。用户不在、有不通过的关卡又没有发审批时通知一次。

**工作规则（规则记忆）**。用户纠正 agent 或演示了做法之后，agent 用 `ws_rule { op: 'propose', text, scope?, reason, source?: conversation | demonstration }` 提议一条规则：对话里一张 `rule` 卡片（`status: proposed`），同时一张运维审批（7 天有效）推到手机。接受后（审批、或 `rules.answer { id, accept: true, text? }`，可改写文字）规则生效，进这个工作区 agent 的系统提示“工作规则（用户确认过，必须遵守）”（本工作区的 + 全局的 + 启用插件的，≤ 4000 字符），下一轮起遵守；拒绝或过期为 `rejected`。规则存在 `hub.db` 的 `rules` 表：`{ id, task（null = 所有工作区）, plugin?, text, scope?, reason?, source, status: proposed | active | disabled | rejected, createdAt, updatedAt, createdBy, approval? }`。网关：`rules.list { task? }`、`rules.answer`、`rules.update { id, text?, status?: active | disabled, scope? }`、`rules.create { task?, text, scope?, plugin? }`（直接生效）、`rules.remove { id }`；手机可以看、答复、停用，新建、改文字、重新启用、删除只限本人级。变化推送 `changed { kind: 'rule' }`。

**监测与触发**。触发器由插件声明（清单 `triggers`，每个启用它的工作区各一份，只能暂停）或按工作区新建（agent 的 `ws_trigger { op: 'create' | 'list' | 'remove', title, glob | url | tool, every?, say }`，或网关 `triggers.create { task, title, watch, say }`）：

| watch | 检查 | 间隔 |
|---|---|---|
| `{ glob: "评审意见/*.docx" }`（清单里也可写 `file`） | 在工作区所在的机器上取快照（大小、时间、sha256；只回传哈希，内容不过中继），比出新增 / 修改 / 删除；只 touch 不算；电脑离线时跳过，上线后与离线前比较 | 默认 60 秒（`hub.agent.triggers.pollSeconds`） |
| `{ tool: "price_watch", every: "1h" }` | 插件的 read / compute 工具，输入 `{ trigger, previous, workspace }`，输出 `{ changed, summary, data? }`（data 下次作为 previous）；工作区新建时写 `<插件>__<工具>` | 默认 1 小时 |
| `{ url: "https://…", every: "1d" }` | GET，带 ETag / Last-Modified（304 为没变），按可读文字比较，摘要列出新增的行；走出站代理，SSRF 防护同 `web_fetch`（`hub.agent.web.allowPrivate` 放开） | 不少于 1 小时，默认 6 小时 |

第一次检查只建基线。变化时：对话里一张 `trigger` 卡片（`{ trigger, title, summary, kind, plugin? }`），并以“[触发] 标题：摘要” + `say` 叫醒工作区 agent（计入没有你的消息时的连续自动叫醒上限，每天的唤醒上限与预算照常）；同一变化只触发一次；agent 还没处理上一次触发时这个触发器不再检查，之后的变化合并到下一次。没有启用工作区 agent 时改为通知你。网关：`triggers.list { task? }`、`triggers.pause / resume { id }`（手机也可）、`triggers.create`、`triggers.remove`（本人级；插件声明的不能删）；变化推送 `changed { kind: 'trigger' }`。

**客户端怎么显示**：产出上显示 `status` 与 `gate` 徽标（草稿 / 已交付 / 关卡不通过 / 仍然交付），`gate` 卡片可展开为 `artifacts.get` 的 `gates`（每道关卡、每一项的结论与依据）；“交代”页的“工作规则”一组列 `rules.list`，提议中的显示接受 / 改写 / 拒绝；触发器列表显示上次检查、上次触发与错误。

### 4.17 修改已有文档与数据集（D48）

ao-desk `design/plugins.md` §3 C5、C9。

**修改已有文档**（内置插件 core-docs 0.2.0 的新工具，agent 里为 `core_docs__<工具>`；依赖同 4.15，固定版本）：

| 工具 | 输入 → 输出 | 风险 |
|---|---|---|
| `docx_revise` | `{ path, out?, inPlace?, edits: [{ find, replace, occurrence?: N \| "all", where?: { heading?, after?, paragraph? }, comment? }], author?: "ao agent", initials?, trackChanges?: true }` → `{ out, backup?, track_changes, author, applied, comments, edits: [{ index, status: applied \| not_found \| ambiguous \| unchanged, count, location?: { paragraph, heading?, offset, text }, locations?, hint? }] }` | write |
| `docx_changes` | `{ path, maxItems? }` → `{ changes: [{ type: insert \| delete \| format, id, author, date, text, paragraph, heading? }], comments: [{ id, author, initials?, date, text, anchor, paragraph?, heading? }], counts, authors, truncated }` | read |
| `xlsx_patch` | `{ path, out?, inPlace?, changes: [{ sheet?, cell, value, note? }], highlight?: true, log?: true }` → `{ out, backup?, changed: [{ sheet, cell, old, old_value?, new, note? }], skipped, log_sheet? }` | write |
| `review_parse` | `{ path, maxItems? }`（.docx / .xlsx / .txt / .md）→ `{ style, count, comments: [{ id, text, page?, section?, source }], truncated }` | read |
| `review_reply` | `{ comments?: [{ id?, text, page?, section? }] \| path?, changes: [{ comment: id \| 序号, action, note?, location?, before?, after? }], out?, title?, project? }` → `{ xlsx, docx, rows, unhandled, counts }` | write |

- **修订痕迹**：每处修改是标准的 WordprocessingML 修订——`<w:del w:id w:author w:date><w:r><w:delText>…` 加 `<w:ins w:id w:author w:date><w:r>…<w:t>…`（ID 接在文档已有的 ID 之后，日期为 UTC `YYYY-MM-DDTHH:MM:SSZ`），Word / WPS 显示为修订、可逐条接受或拒绝，ao-desk 的 Word 预览（docx-preview `renderChanges`）显示为绿色插入、红色删除。`find` 是一个段落里的原文，可以跨格式不同的几个 run（先把涉及的 run 拆成单一内容，再按字符位置切开）；只把真正不同的部分标为修订（共同的开头和结尾按词边界保留，例如“100”→“120”整体替换而不是只换一个数字）；新文字沿用第一个被改动的 run 的格式（rPr）。表格单元格、内容控件、超链接、已有修订里的文字都能改；图片、域代码等是边界，匹配不能跨过它们；删除线里的文字不参与匹配。
- **定位**：段落锚点与 doc_read 相同（正文 `p12`；表格单元格里的段落 `t2r3c1p1`，`where.paragraph: "t2r3"` 指整行）；`where.heading` 只在标题文字包含它的章节里找（样式 Heading N / 标题 N 或大纲级别）；`where.after` 只在包含这段文字的第一个段落之后找。找到多处又没给 `occurrence` 时不改（`ambiguous`，列出位置）；找不到时 `not_found`，忽略空白与全角半角能找到时 `hint` 指出段落。
- **批注**：`edits[].comment` 给这处修改加 Word 批注（python-docx 建 `comments.xml`、关系与内容类型；范围 `commentRangeStart` / `commentRangeEnd` 包住删除与插入，后面跟 `commentReference`）。
- **输出**：默认 `输出/<原名>-修订.docx` / `输出/<原名>-修改.xlsx`（只能在 `输出/` 或 `outputs/` 下，重名加序号），原文件不动；`inPlace: true` 改原文件并先复制 `<原名>.bak`。`trackChanges: false` 直接改文字。
- **Excel**：openpyxl 打开（`.xlsm` 保留宏），其他公式、样式、合并单元格保留，改过的单元格加浅黄底纹（`FFF2CC`，其余格式不变），“修改记录”表（没有就新建，有就追加）记 工作表、单元格、原值、新值、说明、时间；原值为公式时 `old_value` 是文件里缓存的结果。工作簿设为打开时重算（openpyxl 不写公式缓存）。
- **doc_read 读修订稿**：Word 里有修订时按接受修订后的文字读（插入的算、删除的不算）；`docx_changes` 列出修订与批注（评审人在 Word 里标注过的文档）。
- **评审意见**：`review_parse` 先找意见表（表头含“意见 / 问题 / 内容”，“序号 / 页码 / 章节”列可选），否则按编号拆文字（1. / 1、/ （1）/ ① / 第1条；“一、”作章节；紧跟一条且从 1 开始的另一种编号视为它的小项；页码取“第 12 页 / P.12 / 12 页”）。`review_reply` 只排版：序号、评审意见、处理情况（action + 说明）、修改位置、修改前、修改后，同时生成 `.xlsx`（表头加粗底纹、冻结、横向）与 `.docx`（横向、表头每页重复）；没对应修改的意见标“（待处理）”并列在 `unhandled`。
- **技能文档**：`skills/评审意见修改.md`（不常驻，列在插件说明里，`ws_skill read` 读）：review_parse → doc_read 定位 → docx_revise（修订 + 批注）→ xlsx_patch → 需要时重算 → review_reply → `ws_artifact file` 交付。

**数据集**（hub 侧、用户级、跨工作区）：决算指标库、设备价格库、各省政策参数表这类参考数据。

- **存储**：登记表 `datasets` 在 `hub.db`（`{ id, title, description?, plugin?, agentWritable, schema, rows, createdAt, updatedAt, createdBy }`），数据在 `<home>/datasets/<id>.sqlite`（node:sqlite，WAL）。`schema = { columns: [{ key, label, type: text | number | date | bool, unit? }], key?: [列…] }`：列 key 为字母（可中文）开头的标识符，不区分大小写唯一；`key` 为主键列（upsert 与导入按它更新已有行，主键列不能为空）。取值按列类型规整：数字（去千分位，`12%` 为 0.12）、日期（`2024/6/3` → `2024-06-03`，也接受 `2024-06`、`2024`）、是否（是 / 否、true / false、1 / 0）；不合格时整批不写，错误指出行与列。
- **插件声明**：`plugin.json` 的 `datasets: [{ id, title, description?, schema, seed?: "data/x.csv", agentWritable? }]`（清单校验同其他字段）。安装的插件、以及至少在一个工作区启用了的内置插件，在 hub 启动、`plugins.install`、`plugins.enable` 时建立（第一次建立时导入 seed）；插件升级加的列会补上；同 id 已被用户或别的插件占用时不动（记日志）。插件还在时不能删除它声明的数据集。
- **agent 工具 `ws_dataset`**（pi 与 classic 两种工具集都有）：`{ op: list | describe | query | stats | create | upsert | delete, id?, where?, select?, orderBy?, limit?, offset?, column?, groupBy?, rows?, title?, description?, columns?, key?, cite? }`。查询是结构化的，不接受 SQL：`where` 为 `{ 列: 值 }`（相等，null 为空）、`{ 列: [值…] }`（in）、`{ 列: { op, value } }`（op 为 `= != > < >= <= like in`；like 不含 `%` 时按包含）或同一列的条件数组（范围）；`orderBy` 为 `"列"`、`"-列"`、`"列 desc"` 或数组；`limit` 默认 200、最多 2000。`stats { column, where?, groupBy? }` 给数字列的个数、空值数、最小、P25、中位数、平均、P75、最大、标准差（分位数同 Excel PERCENTILE.INC），`groupBy` 时按组（最多 50 组）——用于对标。结果以文字表格交给模型（≤ 24000 字符）。
- **风险**：list / describe / query / stats 直接做；create / upsert / delete 同 spend——用户在场、引用了用户刚说的话（cite）、或有授权 `dataset.write`（“改写数据集（新建、入库、删除行）”）时直接做，否则发审批卡（批准后执行）；插件声明 `agentWritable: true` 的数据集写入直接做（新建仍要确认）。delete 必须带 where。写入在对话里记一张 `dataset` 卡片 `{ type: 'dataset', dataset, op, inserted?, updated?, deleted?, rows }`。
- **网关**（list / get / export 手机也可；create / import / remove 只限本人级，手机 -32003）：
  - `datasets.list {}` → `Dataset[]`；
  - `datasets.get { id, limit?, offset?, where?, orderBy? }` → `{ dataset, rows, total, offset, limit }`；
  - `datasets.create { id, title, description?, schema }` → `Dataset`；
  - `datasets.import { id, path? | csv?, mode?: append | replace }` → `{ id, inserted, updated, rows }`（CSV 表头为列 key、列名或“列名（单位）”；UTF-8 或 GB18030；`path` 为 hub 机器上的绝对路径；append 时空单元格不覆盖原值；≤ 32 MB、20 万行）；
  - `datasets.export { id, where? }` → `{ id, csv, rows }`（表头为列名，CRLF，不带 BOM——存文件给 Excel 时加 UTF-8 BOM）；
  - `datasets.remove { id }` → `{ ok, id }`（插件声明的、插件还在时 -32009）；
  - 变化推送 `changed { kind: 'dataset', id }`。

**客户端怎么显示**：Word 预览打开 `renderChanges` 显示修订（插入 / 删除）与批注；`plugin-tool` 卡片之外，回复表与修订稿作为 `file` 产出展示。“设置 › 数据”列 `datasets.list`，点开用 `datasets.get` 分页看行（列名后带单位），可导入 CSV（`datasets.import`）、导出（`datasets.export`，加 BOM 保存）、删除；收到 `changed { kind: 'dataset' }` 时刷新。对话里的 `dataset` 卡片显示入库 / 删除了几行。


### 工作区文件（客户端）

`tasks.create` 不给 `project` 时：终端里的 pi 会话用它的当前目录；图形客户端与手机在工作区所在的机器（`exec`，本机、ssh 或主动连出的电脑）上建 `<用户目录>/ao-desk/<标题>`（标题去掉文件名里不能用的字符，重名加 `(2)`…；经 `exec.agent.home` 与 `exec.agent.fs.*`）。没有文件夹的旧工作区，`files.*` 给出中文说明。

`files.list { task, dir? }` 列出工作区文件夹（或子目录）的内容；`files.upload { task, dir?, name, data(base64), overwrite?, part?, parts? }` 把文件放进去（图形客户端的拖放添加、“添加文件”按钮）。都在工作区所在的机器上执行（本机、ssh、主动连入的电脑），路径限定在工作区文件夹内；重名自动改名；大文件分段上传（经中继时每段 ≤ 4 MB），最后一段完成后对话里记一行“添加了文件”，agent 看得到。上传只对本人级调用方（pi、本机图形客户端、主设备）。

### 4.18 平台能力与领域插件

平台是通用产品，领域内容（新能源技经、某个院的模板……）都在插件里，**默认不装、不启用**；参考插件见 ao-desk `examples/plugins/power-econ/` 与 `docs/plugin-guide.md`。

- **平台内置插件**：清单写了 `"x-platform": true` 的内置插件（目前是 core-docs 0.3.0）是平台能力：每个工作区都启用（不看 `plugin_tasks`），`plugins.disable` 拒绝（-32602），安装同 id 的插件被拒绝（不能覆盖），`plugins.list` 默认不列出（`{ includeHidden: true }` 时列出并带 `platform: true`）。工具名不变（`core_docs__*`）。安装的插件写 `x-platform` 不生效。
- **工具的 model 声明**（`plugin.json` 的 `tools[].model`，只给 read / compute 工具）：`{ "inputs": [{ "path": "params.price", "label": "单价", "unit"?, "default"? }], "outputs": [{ "path": "indicators.profit", "label": "利润", "unit"?, "better"?: "higher" | "lower", "scale"? }] }`。路径为输入 / 输出 JSON 里点分隔的路径；`default` 为输入里没有这个值时的基准值；`scale` 为显示时乘的系数（小数存的比例写 100、unit 写 %）。
- **平台工具**（hub 侧计算，工作区 agent 在 pi 与 classic 两种工具集里都有，直接做；`title` 存为表格 / 图表产出、`save` 存成 `输出/` 下的 JSON；经 `agent.wsAct { kind: 'platform', op, args }`）：
  - `ws_params`（op `params_table`）`{ schema?: "<插件>/<schema id>", fields?, values, base?, required?, save?, title?, artifact? }`：字段来自插件的数据结构（`title`、`x-unit`、`x-group`、`x-kind: "rate"`、`required` / `x-required`；缺 x-unit / x-group 时从 description 的“单位：…”“分组｜…”取）或给出的 fields；单位换算（金额、功率、电量、时长、质量、面积、比例；`元/W` → `元/kW` 这类复合单位）、枚举与必填核对、每个值的来源 → 表格产出的 `TableData.sources`；`save: true` 为 `输出/参数表.json`（`{ params: { 键: { value, source? } } }`）。
  - `ws_compare`（`compare`）`{ a, b, a_label?, b_label?, key?, columns?, threshold?, sheet?, save?, title? }`：a / b 为行数组或工作区里的 .json / .csv / .xlsx（xlsx 经 core-docs xlsx_read）；按键、规整后的名称、包含依次对齐；偏差额、偏差率、超过阈值与一边缺项标出，合计行。
  - `ws_benchmark`（`benchmark`）`{ dataset, where?, metrics: [{ column, value, label? }] | values: { 列: 值 }, save?, title? }`：直接查数据集，P25 / 中位数 / P75、分位、超出四分位标出。
  - `ws_sensitivity`（`sensitivity`）`{ tool: "<插件>__<工具>", base, variables?, range?, outputs?, target?: { output, threshold: 数字 | 输出路径 }, search?, save?, title? }`：对声明了 model 的工具反复运行（`exec.tool.run`，并发 4、每次分析最多 300 次、相同输入只算一次），单因素变化表、敏感系数、龙卷风图（ChartSpec bar）；target 时从 0 起按 5% 一步向两边找变号、二分到 1e-5，得临界变化与临界取值（产出另有“（临界值）”表）。
  - `ws_scenarios`（`scenarios`）`{ tool, base, axes: [{ path, values, labels? }], outputs?, target?, save?, title? }`：最多 4 个轴、120 个组合的输出矩阵。
- **core-docs 新工具**：`fill_mapped`（按 `*.map.json` 把 JSON 结果填进 Excel / Word 模板；`plugin_template: "<插件>/<模板 id>"` 时 hub 在执行时补上模板字节与映射，工作区模板旁放同名 .map.json；返回 `tag` 供交付关卡）、`data_values`（从 xlsx / csv 取单元格或按 key 取一列）。
- **数值阈值触发器**：`watch: { value: "价格库/*.xlsx", column: "单价", key?: ["设备", "规格"], latest?: "日期", cell?: "Sheet1!C3", sheet?, threshold: 0.05, every? }`（`ws_trigger` 的 value / cell / column / key / latest / threshold 参数，`triggers.create` 同）：按 every（默认 1h）用 data_values 读值，任一值相对基线变化超过阈值触发一次；没触发时基线不动（只补新行），触发后以当前值为基线。插件自己的检查工具（`watch.tool`）照旧。

### 4.19 Windows 本机模式（桌面应用内置）

ao-desk 的 Windows 安装包自带引擎（hub + exec + 网关），不需要 WSL。约定：

- **运行时目录**：`dist\` + `node_modules\`（只含运行需要的依赖）+ `package.json`，由 `scripts/runtime-pack.mjs` 生成（要用 **Windows 的 node** 运行，这样装进来的是 win32 的包）：
  ```bat
  node scripts\runtime-pack.mjs --out C:\build\engine-runtime [--no-feishu]
  ```
  它构建 dist、`npm ci --omit=dev --ignore-scripts`、删掉运行时不用的部分（esbuild、@xterm、类型声明、source map、README），写 `RUNTIME.json`。实测 Node 22 / Windows x64：约 69 MB（dist 7.6 MB + node_modules 61 MB，修剪前 147 MB）。
- **启动**：`node.exe <runtime>\dist\runtime\cli.mjs daemon --home %LOCALAPPDATA%\ao-desk\engine --log`（`--log` 把输出追加写到 `<home>\logs\daemon.log`；不加时写 stdout，调用方要自己接）。已经在运行时第二个实例因单实例锁退出（退出码 1）；也可以用 `start`（没在运行才拉起，打印 daemon 信息）与 `stop`。被强行结束后，下一次启动接管残留的锁并重写 `gateway.json`（残留的 `gateway.json` 以其中的 pid 是否存活为准）。子进程（作业、shell、uv、taskkill）都不弹窗口。
- **网关**：`<home>\gateway.json`（url、token、pid）；`tasks.create` 不给 project 时文件夹是 `%USERPROFILE%\ao-desk\<标题>`。本机 RPC 是命名管道 `\\.\pipe\pi-ao-<home 小写后的哈希>-<角色>`。
- **工作区 agent 的命令**：有 Git for Windows 时用它的 `bash.exe`（从 PATH 上的 git.exe 推出安装目录，或 `Program Files\Git`；`System32\bash.exe` 是 WSL 启动器，不用）；没有时用 Windows PowerShell 5.1（`-NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand`，输出 UTF-8）。`AO_SHELL=powershell | bash | <路径>` 可以指定。工具名仍是 `bash`，工作区输入里的 `<shell kind="powershell">` 告诉模型要写 PowerShell；风险分级按 PowerShell 的词法与别名（`Remove-Item -Recurse`、`Stop-Process`、`iwr | iex`、`Set-ExecutionPolicy`、`reg add`、`format`、`schtasks`、`netsh` …），见 `src/kernel/hub/shell-policy.ts`。
- **路径**：工作区工具只接受带盘符的路径（大小写不敏感，`/` 与 `\` 都行）；UNC（`\\server\share`）与设备路径（`\\?\`）一律拒绝。
- **作业**：字符串命令经 `cmd /d /s /c` 运行，先 `chcp 65001` 再嵌一层 cmd，内建命令的输出也是 UTF-8；Python 子进程默认 `PYTHONUTF8=1`。`job.stop` 用 `taskkill /T` 结束整棵进程树。
- **uv**：依次找 `AO_UV`（桌面应用设为自带的 uv.exe）、PATH、`<home>\bin`、`%LOCALAPPDATA%\ao-desk\bin\uv.exe`。
- **凭据**：`secrets.env` 在 Windows 上没有权限位可查，靠 `%LOCALAPPDATA%` 的用户 ACL。
- **端到端检查**：`node scripts\windows-smoke.mjs --home <空目录> [--runtime <运行时目录>] [--shell powershell]`——daemon 启停与锁、网关建任务与上传、作业的日志 / 退出码 / 结束进程树、工作区工具与路径限制、shell、core-docs（doc_read 读 PDF、docx_fill）、docs 批处理（ao-batch，假模型服务）、后台 agent（pi-durable）回答，最后打印 SUCCEEDED / FAILED。

## 5. 速查

### pi 命令

```
/ao                                    面板（也可以按 shift+down；建 <home>/no-shortcut 可关掉快捷键）
/ao list [all] · show <id> · logs <id> [源] · stop <id> · forget <id>
/ao approvals · approve <id> [选项] · deny <id>
/ao matrix [<id> [pause|resume]]
/ao task [new <标题> [--worktree] | use <id> [--takeover] | leave | list [all] | close [id]]
/ao sessions · timers [all] · briefs · peers · status
/ao notify [critical|important|all] [--present on|off] · idle <分钟> · restart（换成当前安装的 daemon 版本）
/ao away [--autonomy] · back
/ao agent [status | ask <问题> | move <机器> [--fresh]]
/ao autonomy [status | confirm | off]
/ao members [digest | review <名字> | assign <名字> <内容> | done <编号>]   群成员：工作树、成员动态、审阅、分工（docs/feishu.md §6.6）
```

面板按键：`Tab` 切换范围或日志源，`Enter` 详情，`l` 日志，`a` 审批，`r` 刷新，`?` 调试信息；审批视图里 `y` 同意、`n` 拒绝、`1`–`9` 选择第 N 个选项（如“续跑 / 从头重跑”）。

### 给 agent 的工具

| 工具 | 用途 |
|---|---|
| `ao_run` | 提交作业（`launcher`: local / sbatch / 模板名），`attach` 跟踪已有 Slurm 作业，`matrix` 逐格提交 |
| `ao_inspect` | 列出作业、看摘要（状态、判定、失败证据、指标）、读有界的日志片段 |
| `ao_stop` | 停止作业（自己任务的作业直接停；停别人提交的调度器作业要你审批） |
| `ao_request_approval` | 请你批准一件重要的事（白话四行；可带一个作业，批准后由 hub 提交） |
| `ao_brief` | 交代单：创建、更新、查看；`action=start` 启动多阶段流水线 |
| `ao_timer` | 定时叫醒：`in: "2h"` 或 `cron: "0 9 * * *"`；加 `command` + `cwd`（可选 `exec`）则到点运行命令 |
| `ao_autonomy` | 起草夜间自主配置（只起草，你确认后才生效） |

通常不需要记这些：直接用自然语言告诉 agent 你要什么。

### 命令行

```bash
ao status                 # 各角色是否在跑、连接了哪些 exec
ao setup [--check | --add-scopes]   # 扫一次码接好飞书；--check 只检查不改；--add-scopes 补缺的权限
ao start | stop           # 后台启动 / 停止（stop 会等进程退出）
ao daemon                 # 前台运行（调试用）
ao notify-test [文字] [--topic]   # 给所有通知渠道发一条测试消息
ao agent doctor [--probe] # 检查本机能否当后台 agent 宿主
ao agent install --hub <ssh>      # 本机作为 agent 宿主连到远端 hub，并注册开机自启
ao gateway [--token]      # 本机网关地址和调试页链接（需开启 gateway）
ao devices pair [--exec <名字>] [--default]   # hub：配对手机或电脑执行节点（§4.13）
ao devices list | devices revoke <id>
ao exec join '<配对码>' [--name <名字>]      # 电脑：作为执行节点加入 hub 并启动
ao exec status
```

### 从 pi-background-tasks 迁移

| 旧插件 | pi-always-on |
|---|---|
| `bg_run` 长命令 | `ao_run`（`launcher: local`，或在远端 `exec` 上跑；需要给 `category`） |
| `bg_run kind=slurm` 跟踪已有作业 | `ao_run` 的 `attach: {slurmJobId, files}`，并指定作业所在的 `exec`（如 moon） |
| `bg_status` / `bg_logs` | `ao_inspect`（不带 id 列表；带 id 看摘要；`view: logs` 读日志） |
| `bg_kill` | `ao_stop` |
| `bg_schedule` | `ao_timer` 的 `command` 模式 |
| `bg_forget` | `/ao forget <id>` |
| `<background-task-notification>` | `<ao-events>`：结束事件作为消息送回对话，失败时叫醒 agent |
| shift+down 面板 | `/ao` 或 shift+down（卸载旧插件，或建 `<home>/no-shortcut` 关掉 ao 的快捷键） |

旧插件的 resource_session 任务监视暂不迁移，等 resource_session 改成 ao 的运行目录契约后再接入。

## 6. 配置参考

配置文件：`~/.pi/always-on/config.json`（可用环境变量 `PI_AO_HOME` 换目录）。改完执行 `ao stop; ao start`。凭据放 `~/.pi/always-on/secrets.env`（`KEY=VALUE`，权限 600）。

```jsonc
{
  "origin": "lab",                  // 本机名字，默认主机名
  "roles": ["hub", "exec"],         // hub：汇总和通知；exec：跑和跟踪作业；agent：后台 agent 宿主
  "exec": {
    "maxActiveSchedulerJobs": 8,    // 同时在排队或运行的 Slurm 作业上限
    "launchers": {                  // 模板 launcher：{jobId} {cwd} 会被替换
      "rs": { "argv": ["rs-run", "{jobId}", "--cwd", "{cwd}", "--"], "handle": { "slurmJobId": "{jobId}" } }
    }
  },
  "hub": {
    "defaultExec": "moon",
    "peers": { "moon": { "ssh": "moon", "home": "~/.pi/always-on", "cwd": "/mnt/home/me/project" } }, // cwd：没给 cwd 的作业在这台机器上的目录
    "quietHours": { "start": "23:30", "end": "08:00" },        // 期间只发失败和审批，其余早上合并成一条
    "reports": { "daily": "30 8 * * *", "weekly": "0 17 * * 5" }, // 早报、周报（cron），null 关闭
    "idleAwayMinutes": 30,                                     // 多久没输入视为离开（0 = 不自动离开）
    "workspaceDirName": "ao-desk",                             // 产品设置：没给文件夹的工作区建在 <用户目录>/<这个名字>/<标题>（默认 ao-desk）
    "notify": { "level": "important", "whenPresent": true }, // 通知层级 critical / important / all；在场时是否也推送（默认 true）
    "channels": { "console": true, "feishu": { "userOpenId": "ou_…", "topics": "group", "groupChatId": "oc_…" } },
    "agent": {
      "enabled": false,
      "tools": "pi",                                           // 工作区 agent 的工具集（§4.11，D46）："pi"（默认）或 "classic"
      "model": { "provider": "deepseek", "model": "deepseek-reasoner", "thinking": "medium" },  // 不写：沿用 docs 模型
      "toolPolicy": { "bashPresent": "allow", "bashAway": "ask-risky", "timeoutSec": 120, "maxTimeoutSec": 3600, "writes": "allow" },
      "extraRoots": ["/data/shared"],                          // 工作区文件夹之外也允许 agent 访问的目录
      "web": { "provider": "duckduckgo", "allowPrivate": false }, // tavily / brave / exa 用 keyEnv，searxng 用 baseUrl
      "triggers": { "pollSeconds": 60, "minUrlMinutes": 60 }     // 监测与触发（§4.16）：文件轮询间隔、网址的最小间隔（不能小于 60 分钟）
    }
  },
  "gateway": { "enabled": false },
  "packs": ["research", "docs"],    // 加载的领域包（§4.12a），默认这两个；[] 只有内核
  "extensions": { "remote-compute": { "enabled": true } },  // 可选扩展（§4.12），默认关闭；不写时按老配置迁移规则推断
  "proxy": "socks5h://127.0.0.1:7890",  // 出站代理：hub 连中继、调用模型接口（含后台 agent）、批量处理都经它；http:// 或 socks5(h)://，可带 user:pass@；
                                        // "direct" 表示不用代理；不写时看 HTTPS_PROXY / ALL_PROXY，NO_PROXY 照常生效，本机地址始终直连  // 本机网关：给 ao-desk 等图形客户端用（127.0.0.1 + 令牌），见 design/gateway.md
  "relay": { "url": "wss://relay.example.com/v1" },  // 可选：手机中继（§4.9）；不写则不连中继
  "client": { "hub": { "ssh": "lab-desktop" } }   // 只在“本机不跑 hub、连别处的 hub”时写
}
```

远端（如 moon）上的 `~/.pi/always-on/config.json` 只需要 exec 部分：

```jsonc
{ "roles": ["exec"], "origin": "moon", "exec": { "maxActiveSchedulerJobs": 8, "launchers": { "rs": { "argv": ["rs-run", "{jobId}", "--cwd", "{cwd}", "--"], "handle": { "slurmJobId": "{jobId}" } } } } }
```

## 7. 让程序输出可读的日志

不改程序也能用：exec 会读 stdout/stderr。想让面板和早报显示进度、阶段、指标，有两种方式：

- 用 research-experiment-code 模板的 runkit：无需改动，exec 直接读 `run_meta.json`、`records.jsonl`。
- 用随包分发的零依赖日志库（作业里 `$PI_AO_LOG_LIB` 指向它，或 `uv add <本仓库>/lib/python`）：

```python
from ao_log import Run
with Run("train", params=cfg) as run:
    with run.phase("train"):
        for step in run.progress(range(n), total=n):
            run.metric(step=step, loss=loss)
    run.result("succeeded", summary="acc=0.81")
```

```bash
source "$PI_AO_LOG_LIB/bash/ao_log.sh"    # 需要 bash ≥ 4.2
ao_start eval "model=$M"; ao_phase eval; …; ao_result succeeded "acc=0.81"; ao_end
```

## 8. 排查

| 现象 | 看哪里 |
|---|---|
| pi 里提示连不上 hub | `ao status`；日志 `~/.pi/always-on/logs/daemon.log` |
| 改了配置没生效 | `ao stop; ao start`（扩展更新后同样需要） |
| 远端 exec 没连上 | `ao status` 里的 peers；日志里的 `[deploy]`、`[peer]` 行；确认 `ssh moon` 能免密登录 |
| 作业状态和实际不符 | `/ao show <id>` 看交叉核对的证据；面板里按 `?` 看调试信息 |
| 飞书收不到 | 见 [docs/feishu.md 排查](docs/feishu.md#排查)；`ao notify-test` |

## 开发

```bash
npm install
npm run check        # tsc + 全部测试
npm run build        # dist/runtime/{cli,ao-exec}.mjs
```

| 路径 | 内容 |
|---|---|
| `design/` | 决策记录、设计方案、科研需求、演示动画 |
| `src/kernel/` | 通用内核：存储、锁、RPC、hub、定时器、渠道接口 |
| `src/packs/research/` | 科研包：exec、launcher、适配器、矩阵、监控、hub 规则 |
| `src/agent-host/` | 后台 agent（pi-durable），唯一引用 pi-durable 的目录 |
| `src/adapter/pi/` | pi 扩展、`/ao` 面板 |
| `src/runtime/` | daemon、CLI、ao-exec |
| `vendor/always-on/` | always-on SDK 协议层的固定副本（网关协议 schema、中继线上协议、命名），只经 `src/sdk/*.ts` 引用。**不要直接改**：先改 SDK → 在 SDK 里运行 `scripts/vendor-into-engine.mjs <本仓库>` → 提交 vendor 更新；`tests/vendor-sdk.test.ts` 检查没有本地改动 |
| `lib/` | ao_log.py / ao_log.sh |

## 实现状态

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
| 飞书渠道（D18、D33） | ✅ 代码与假接口测试；**未连真实飞书**。接入教程见 [docs/feishu.md](docs/feishu.md) |
| 本机网关 G1（design/gateway.md）：WebSocket、令牌与 Host/Origin 校验、`gateway.json`、`/demo` 调试页 | ✅ G2–G6 进行中 |
| 手机中继 G6（design/gateway.md §9）：hub 身份、设备配对与确认码、remote-device 白名单、密封通知与 wake、吊销、重启恢复 | ✅ 进程内假中继测试；**未连真实中继与真机** |
| 设备角色 T1（design/gateway.md §9.4）：owner / member、主设备经中继的完整方法与通知、重连与闲置清理、`devices pair --owner` CLI、约 2 MB 消息 | ✅ 进程内假中继测试；二次验证暂缓 |
| 工作区 W2（ao-desk workspace.md）：常设授权、审批超时策略、值守、任务对话、离开摘要 | ✅ 单元与契约测试 |
| 工作区 W3：对话驱动的后台 agent、工作区工具与风险判定（在场 / cite / 授权 / 审批）、国内模型（OpenAI 兼容） | ✅ faux 模型端到端（真实 exec、ao-batch 作业）与契约测试；**未连真实厂商** |
| V3 产出（引擎）：`artifacts.list/get`、`ws_artifact`（表格、文档、图表、网页、代码，版本，`输出/` 副本）、批次结束自动生成表格产出 | ✅ 单元、契约（含手机只读）与 faux 模型端到端（批改结束 → 表格产出 → 叫醒；模型改正不合法的图表） |
| 文件产出（D43）：`ws_artifact` 生成 docx / xlsx / pptx（自写 OOXML + ZIP）、展示文件夹里已有的文件（`exec.fileReadBase64`，≤ 8 MB） | ✅ 生成器结构与 XML 检查、CJK、数字、越界与上限、经中继读 5 MB 文件与写回 docx、契约；装有 LibreOffice 时转 PDF（否则跳过；开发时用 LibreOffice 7 转换并目检过三种样例） |
| pi 工具集（D46）：工作区 agent 的 read / bash / edit / write / grep / find / ls / web_search / web_fetch（`exec.agent.*` 原语，本机 / ssh / 中继）、bash 分级与审批（授权 `shell.risky`）、SSRF 防护、`agent.model.get/set` 与默认 thinking | ✅ 分级器、原语、web（DuckDuckGo 样例页、本地 HTTP 服务、SSRF）单元测试；faux 模型端到端（读改写、命令、越界、审批批准 / 拒绝、授权、web_fetch、thinking=medium 到 pi-ai）；经中继的电脑上读写、大文件与命令；契约；**未连真实搜索服务与真实厂商的 thinking 参数** |
| P3 交付关卡、规则记忆、监测与触发（D47，§4.16）：工具 / 模型清单关卡、“仍然交付”审批、规则提议与系统提示、文件 / 插件工具 / 网址触发器（`exec.agent.fs.snapshot`） | ✅ 单元、契约与 faux 模型端到端（关卡拦截与放行、清单检查、规则进提示与停用、触发叫醒一次、阈值、ETag 与 SSRF、连续叫醒上限）；中继电脑上的文件触发；**未连真实厂商** |
| P4 修改已有文档与数据集（D48，§4.17）：docx_revise（修订 + 批注）/ docx_changes / xlsx_patch / review_parse / review_reply；数据集（`<home>/datasets/*.sqlite`、插件声明与 seed、`ws_dataset` 结构化查询与 stats、`datasets.*`、`dataset.write` 授权） | ✅ Python 工具测试（跨 run 的修订 XML、表格单元格、批注部件、not_found / ambiguous、修订稿续改、xlsx 公式保留与修改记录、意见拆条、回复表两种格式）；数据集单元、清单、风险判定（审批 / 授权 / cite / agentWritable）、手机只读、契约；faux 模型端到端（经插件工具在本机 exec 上修订 Word、ws_dataset 对标）；**生成的 docx 未用 Word / WPS / LibreOffice 实际打开核对** |
| 平台与领域插件分工（§4.18）：平台内置插件（x-platform：总启用、隐藏、不能停用 / 覆盖）、model 声明、平台工具 ws_params / ws_compare / ws_benchmark / ws_sensitivity / ws_scenarios、core-docs fill_mapped / data_values、数值阈值触发器、tasks.create 默认文件夹 | ✅ 单元（单位换算、参数表、对比、二分临界值与缓存、清单）、本机 exec 上的 Node 模型工具与 Python 工具（uv）端到端、经中继在电脑上建默认文件夹、契约、faux 模型调用 ws_sensitivity；**power-econ 参考插件的数值对照在 ao-desk 插件测试里** |
| V2 agent 连续性：批次 / 作业 / 审批 / 授权结束叫醒工作区 agent（`ws_batch get` 读结果）、连续自动叫醒上限、agent 模型调用走代理 | ✅ faux 模型端到端（批改 → 成绩表、空转上限、审批唤醒、用户自己的批次不叫醒）、经 HTTP CONNECT 代理的流式模型调用；**未连真实厂商** |
| V4 扩展开关：`extensions.list/set`、“远程计算”扩展（`research.*`、`peers.add`、`ws_run` 远程执行端的门控）、老配置迁移 | ✅ 单元、daemon 与契约测试（含手机不能改开关） |
| T3 执行节点主动连出（§4.13）：`devices pair --exec` / `exec join`、中继上的 exec 会话（分段、会话号、心跳）、离线 -32005 与离线队列、不需要“远程计算” | ✅ 两个真实 daemon + 进程内假中继（配对、作业、批次、大文件、离线排队与补跑、断网重连、hub 重启、吐销），打包后的命令行实测配对；**未连真实中继与 Windows** |
| docs 包 F1（ao-desk framework.md）：`ao-batch` 工具、批次作业与续跑、审阅状态、模型设置 | ✅ 假模型服务测试；**未连真实厂商** |
| Windows / macOS | ✅ 三平台 CI（Ubuntu / macOS / Windows × Node 22 / 24）全绿；Windows 上跳过只适用于 POSIX 的用例（sbatch、进程组信号、bash 日志库等） |
| Windows 本机模式（§4.19）：Windows 原生 daemon（无 WSL）、PowerShell / Git Bash shell 与分级、UTF-8 输出、uv 固定 Python、运行时打包 | ✅ 真实 Windows 11 + Node 22.23.5（win-x64 zip）：`scripts/windows-smoke.mjs` 8 个阶段全过（PowerShell 与 Git Bash 各一遍，修剪后的运行时目录也跑过）；测试套件在 Windows 上 362 过 / 34 跳过 / 0 失败 |

仓库外的改动（已执行，记录在 `design/patches/`）：
- moon：`~/Workspace/tools/resource_session/rs-run`（模板 launcher 用的一次性入口，权限 700；README 已补说明）。
- research-experiment-code 模板：`tools/matrix.py --retry-failed`（单格补跑）。
