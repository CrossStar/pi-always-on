# pi-always-on 使用指南

在 pi 里使用 pi-always-on 的完整说明：安装、上手、概念、常见用法、速查、配置与排查。项目概览见 [README](../README.md)；ao-desk 客户端用到的引擎能力（工作区、插件、数据集、手机、Windows）见 [engine.md](engine.md)；飞书见 [feishu.md](feishu.md)。

**目录**
1. [安装](#1-安装)
2. [五分钟上手](#2-五分钟上手)
3. [几个概念](#3-几个概念)
4. [常见用法](#4-常见用法)
5. [速查](#5-速查)
6. [配置参考](#6-配置参考)
7. [让程序输出可读的日志](#7-让程序输出可读的日志)
8. [排查](#8-排查)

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

**接飞书（可选，一分钟）**：在运行 hub 的那台常开机器上运行 `ao setup feishu`（或在 pi 里 `/ao setup feishu`），用飞书 App 扫一次码。它会新建一个专用的机器人应用（装了官方 `lark-cli` 时也可以复用它配置的应用），写好凭据和配置，建一个只有你和机器人的私有话题群，重启 daemon，最后发一条消息、等你回一句来验证收发。之后 `ao setup feishu --check` 只检查不改，缺权限时 `ao setup feishu --add-scopes` 再扫一次码补上。细节和手动配置见 [feishu.md](feishu.md)。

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
- 失败和需要你决定的事会发到通知渠道（配置了[飞书](feishu.md)就发飞书，否则只写日志）；
- 其他事件（成功完成、监控告警、进度）攒成摘要，你回来（`/ao back` 或在 pi 里打字）时一次性送到对话里，早上 08:30 的早报里也有。

就这些。下面是让它真正有用的几个概念。

## 3. 几个概念

**作业（job）**：一个托管的长命令。可以跑在本机，也可以跑在远端（例如 moon）。每个作业有运行目录（`~/.pi/always-on/runs/<id>/`），里面是 stdout/stderr、退出状态和事件流。结束后 exec 会做交叉核对：退出码、程序自报的结果、Slurm 记录三方一致才算成功；不一致会标出来（例如“退出码 0，但程序自己报告失败”）。失败会被分类：代码错误、OOM、超时、节点故障、被抢占……只有基础设施类故障（节点挂了、被抢占）才可能自动重跑。

**任务（task）**：一条工作线，比如“GRPO 消融实验”。在 pi 里 `/ao task new GRPO 消融` 把当前会话绑定到一个任务。之后这个会话提交的作业都归这个任务：
- 换一个 pi 会话、换一台电脑，`/ao task use <id>` 就能接着干，未读事件都还在；
- 在 pi 里 `/fork`、`/clone`，或用其他扩展把会话搬到别的目录（新会话文件头部的 `parentSession` 指向原会话）时，新会话会问你它算哪个任务：接着原任务（接管主驾驶）、新建一个任务（输入标题），或先不绑定。原会话的绑定不变，`/resume` 回去还是原任务；
- 同一任务同时只有一个“主驾驶”会话收事件，其他会话只读观察，避免两个 agent 抢着处理同一个失败；
- 在飞书里，每个任务是一个独立的话题（见 [feishu.md §6](feishu.md#6-话题模式)）。

不绑定任务也能用，事件只是归属于当前会话。

**在场 / 离开与通知层级**：决定事件发给谁。底栏常驻显示 `● 在线` / `○ 离开`。
- 在场（在 pi 里、或桌面客户端在前台）时，事件直接进对话，不推送飞书和手机；`/ao idle <分钟>` 设置多久没输入算离开（默认 30，0 表示只有 `/ao away` 才算），`/ao away`、`/ao back` 手动切换。
- 离开时按通知层级推送，`/ao notify <层级>` 选择：
  - `critical`：只推审批、失败和需要你处理的提醒；
  - `important`（默认）：再加正式实验成功、矩阵结束、批处理完成、触发器、agent 发给你的消息；
  - `all`：再加所有作业的开始和结束、监控告警（异动）。
- 例外：早报、周报、你在飞书里主动要的回复总是推送；审批超时提醒在场也推。默认在场时也推送（`whenPresent: true`）；`/ao notify --present off` 改成只在离开后推送。
- 安静时段内只有失败和审批立即推送，其余早上合并成一条。

**审批**：只有重要的事才要你点头，要不要批只看这件事本身，不看你在不在。会问你的：停止**别人**提交的作业（停自己任务的作业直接停）、pi 用 `ao_request_approval` 主动请你定的事（新的研究方向、明显很贵的新实验、改评测方式、推翻已经定好的计划）、后台 agent 的有风险命令和对外发送、工作规则提议、“仍然交付？”。提交作业、修错重跑、基础设施失败后的重跑与续跑都不再问。每张审批卡只有四行白话：要做什么、为什么要你批、代价、不批会怎样（命令和证据留在 `/ao approvals` 里）。只有你能批：pi 面板里按 `y`/`n`，或飞书卡片上点按钮（研究类也有按钮，紫色）。详细规则见 [approvals.md](approvals.md)。

**交代单（brief）**：离开前告诉它“这批实验是干什么的、什么算成功、失败了怎么处理”。由 agent 用 `ao_brief` 创建，作业提交时带上 `brief=<id>`。基础设施故障默认在次数上限内自动重跑或从 checkpoint 续跑；交代单写 `retryInfra: "ask"` 时先问你，指标越界按监控规则告警。

**定时器**：`ao_timer` 让 agent 在“2 小时后”或“每天 9 点”被叫醒检查某件事；也可以到点直接运行一条命令（例如每小时同步一次 Trackio），这时成功只记录、失败才叫醒 agent，上一次没跑完就跳过这一次。daemon 重启也不会丢。

## 4. 常见用法

### 4.1 在 moon 上跑作业

> SSH 机器、Slurm / launcher、矩阵、流水线与夜间自主模式属于可选扩展“远程计算”（[engine.md §5](engine.md)），默认关闭；已经登记了远程机器或 launcher 的老配置自动保持开启。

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

`--worktree` 要求仓库至少有一次提交（否则 worktree 是空的，会直接拒绝）。同名任务再建一次时复用已有的 worktree；目录被别的东西占了会拒绝并说明。

在笔记本上用、hub 在实验室台式机上：笔记本的 config 写 `{"client": {"hub": {"ssh": "lab-desktop"}}}`，笔记本上的 pi 会经 ssh 连到台式机的 hub，看到的是同一套作业和任务。

### 4.5 飞书

失败、审批、早报发到飞书；在飞书里能点按钮处理审批（只有你能批）、发 `status` 查进度、在任务话题里留言。配置：`ao setup feishu`（或 pi 里 `/ao setup feishu`）扫一次码；默认建一个私有话题群，每个任务一个话题。话题模式的用法和手动配置见 **[feishu.md](feishu.md)**。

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

模型凭据用环境变量里的 API key（可以写进 `~/.pi/always-on/secrets.env`）；不支持 pi 的 OAuth 登录。用国内模型见 [engine.md §4](engine.md)。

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

## 5. 速查

### pi 命令

输入 `/ao ` 后会自动弹出补全（也可按 Tab）：子命令、下一级子命令、`--` 开关，以及作业、审批、任务、矩阵、机器的 ID（从 hub 实时取，可按作业名过滤）。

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
/ao members [digest | review <名字> | assign <名字> <内容> | done <编号>]   群成员：工作树、成员动态、审阅、分工（feishu.md §6.6）
```

面板大约占半屏，内容更多时在面板里滚动：`↑↓` 逐行，`PgUp`/`PgDn` 翻页，全屏模式（pi 默认）下也可以用鼠标滚轮。按键：`Tab` 切换范围或日志源，`Enter` 日志，`d` 详情，`a` 审批，`r` 刷新，`?` 调试信息；审批视图里 `y` 同意、`n` 拒绝、`1`–`9` 选择第 N 个选项（如“续跑 / 从头重跑”）。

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
ao setup feishu [--check | --add-scopes]   # 扫一次码接好飞书；--check 只检查不改；--add-scopes 补缺的权限
ao start | stop           # 后台启动 / 停止（stop 会等进程退出）
ao daemon                 # 前台运行（调试用）
ao notify-test [文字] [--topic]   # 给所有通知渠道发一条测试消息
ao agent doctor [--probe] # 检查本机能否当后台 agent 宿主
ao agent install --hub <ssh>      # 本机作为 agent 宿主连到远端 hub，并注册开机自启
ao gateway [--token]      # 本机网关地址和调试页链接（需开启 gateway）
ao devices pair [--exec <名字>] [--default]   # hub：配对手机或电脑执行节点（[engine.md §7](engine.md)）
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
    "channels": { "console": true, "feishu": { "userOpenId": "ou_…", "topics": "group", "groupChatId": "oc_…" } },  // console 以外都是可选渠道（现在有 feishu，用 ao setup feishu 写好）；认不出的键只记日志
    "agent": {
      "enabled": false,
      "tools": "pi",                                           // 工作区 agent 的工具集（[engine.md §4](engine.md)，D46）："pi"（默认）或 "classic"
      "model": { "provider": "deepseek", "model": "deepseek-reasoner", "thinking": "medium" },  // 不写：沿用 docs 模型
      "toolPolicy": { "bashPresent": "allow", "bashAway": "ask-risky", "timeoutSec": 120, "maxTimeoutSec": 3600, "writes": "allow" },
      "extraRoots": ["/data/shared"],                          // 工作区文件夹之外也允许 agent 访问的目录
      "web": { "provider": "duckduckgo", "allowPrivate": false }, // tavily / brave / exa 用 keyEnv，searxng 用 baseUrl
      "triggers": { "pollSeconds": 60, "minUrlMinutes": 60 }     // 监测与触发（[engine.md §10](engine.md)）：文件轮询间隔、网址的最小间隔（不能小于 60 分钟）
    }
  },
  "gateway": { "enabled": false },
  "packs": ["research", "docs"],    // 加载的领域包（[engine.md §6](engine.md)），默认这两个；[] 只有内核
  "extensions": { "remote-compute": { "enabled": true } },  // 可选扩展（[engine.md §5](engine.md)），默认关闭；不写时按老配置迁移规则推断
  "proxy": "socks5h://127.0.0.1:7890",  // 出站代理：hub 连中继、调用模型接口（含后台 agent）、批量处理都经它；http:// 或 socks5(h)://，可带 user:pass@；
                                        // "direct" 表示不用代理；不写时看 HTTPS_PROXY / ALL_PROXY，NO_PROXY 照常生效，本机地址始终直连  // 本机网关：给 ao-desk 等图形客户端用（127.0.0.1 + 令牌），见 design/gateway.md
  "relay": { "url": "wss://relay.example.com/v1" },  // 可选：手机中继（[engine.md §2](engine.md)）；不写则不连中继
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
| 飞书收不到 | 见 [feishu.md 排查](feishu.md#排查)；`ao notify-test` |
