# pi-always-on

**pi 的常驻后台。** 你关掉终端、合上笔记本、去睡觉，实验照常有人盯着：作业结束了把结果送回 pi 对话；失败了先分清是代码问题还是集群问题，能重跑的按你的规则重跑；需要你拍板的发到飞书；第二天早上给你一份早报。

它替代 pi-background-tasks，设计参考 Anthropic 的 *Building always-on agents*：事件收件箱、定时器、记忆、权限、发件箱五个原语。状态：0.x，开发中，见 [docs/status.md](docs/status.md)。

```bash
pi install git:github.com/CrossStar/pi-always-on    # 然后在 pi 里 /reload
```

不需要单独启动服务：pi 会话启动时自动连接本机的 daemon，没有就在后台拉起。

---

## 核心观念

### 1. 一个常开的 hub，你随时来去

![架构：你从 pi、飞书、客户端连到常开的 hub，hub 连接各处的 exec 和可选的后台 agent](docs/images/architecture.svg)

- **hub** 跑在一台常开的机器上，保存所有作业、任务、审批和事件。它不需要模型，只做确定的事；状态都在 SQLite 里，重启不丢。
- **exec** 负责真正跑作业：本机、moon 的登录节点（提交 Slurm），或者经中继主动连出的你自己的电脑。
- **你**从任何地方连进来：笔记本或 moon 上的 pi、飞书、ao-desk 客户端看到的是同一套状态。
- **后台 agent**（可选）在你不在时接手判断类的工作，它的每个动作都要经过 hub 的审查。

同一份代码，每台机器在配置里声明自己担任哪些角色。

### 2. 事件先落盘，再按你在不在场投递

![事件路由：所有事件先写进事件日志，再根据你是否在场，进入 pi 对话、推送飞书、交给后台 agent 或攒成摘要](docs/images/event-routing.svg)

作业结束、监控告警、定时器到期、审批答复……所有事件都先写进带序号的事件日志，再由消费者按游标认领。pi 会话关掉、daemon 重启都不会丢事件，也不会重复唤醒。

投递只看一件事：**你在不在场**（底栏 `● 在线` / `○ 离开`，30 分钟没打字自动算离开）。
- 在场时，事件直接进 pi 对话，agent 接着处理；
- 离开时，需要你的推到飞书，有交代单的交给后台 agent，其余攒成摘要，等你回来或写进早报。

### 3. 规则管确定的事，模型只做判断

![作业生命周期：提交、托管、交叉核对、失败分类由规则完成，诊断和写作交给模型](docs/images/job-lifecycle.svg)

- **提交后不傻等。** agent 用 `ao_run` 提交后就结束这一轮，结果作为 `<ao-events>` 消息送回来。
- **成功要有证据。** 退出码、程序自报的结果、Slurm 记录三方一致才算成功，不一致会明确标出来。
- **失败先分类。** 只有基础设施故障（节点挂了、被抢占）才可能按你的规则自动重跑；代码错误、OOM、超时不重跑，带着证据交给模型。
- 补位、重试计数、矩阵统计、阈值告警都不需要模型。任何自动动作都不改变实验的含义，并且留下记录。

### 4. 任务是管理的单位

![任务：作业、定时器、交代单和未读事件都挂在任务上，任何 pi 会话都可以接管](docs/images/tasks.svg)

一个任务是一条工作线，比如“GRPO 消融”。作业、矩阵、定时器、交代单、未读事件都挂在任务上，而不是某个 pi 会话上：
- 换会话、换电脑，`/ao task use <id>` 接着干，未读事件都还在；
- 同一任务同时只有一个“主驾驶”会话收事件，避免两个 agent 抢着处理同一个失败；
- 在飞书里，每个任务是一个话题。

### 5. 只有重要的事才问你

提交作业、修错重跑、基础设施故障后的重跑都不问。会问你的只有：停止别人提交的作业、新的研究方向或明显很贵的实验、后台 agent 的有风险命令和对外发送。审批卡只有四行白话：要做什么、为什么要你批、代价、不批会怎样。只有你本人能批，在 pi 面板或飞书卡片上都行。

离开前可以用**交代单**说清楚“这批实验是干什么的、什么算成功、失败了怎么办”，用**常设授权**提前允许某类动作（例如“今晚基础设施失败最多自动重跑 3 次”）。

---

## 五分钟上手

1. **让 agent 跑一个长作业。** 在 pi 里说：“用 ao_run 在后台跑 `python train.py --epochs 3`，名字叫 demo”。作业由 daemon 托管，退出 pi 也照样跑。
2. **看看它。** `/ao` 打开面板（或按 shift+down），选中作业按 `l` 看日志。
3. **等它结束。** 结果会作为一条消息送回对话：成功就汇报指标，失败就带着退出码、失败类别和日志末尾分析原因。
4. **离开。** `/ao away`（或 30 分钟不打字）。失败和审批推到飞书，其余等你回来（`/ao back`）一次送到。

接飞书只要一分钟：在运行 hub 的机器上执行 `/ao setup`，用飞书 App 扫一次码，见 [docs/feishu.md](docs/feishu.md)。

## 文档

| 文档 | 内容 |
|---|---|
| [docs/guide.md](docs/guide.md) | **使用指南**：安装与依赖、概念细节、在 moon 上跑作业、矩阵、交代单、多会话、后台 agent、夜间自主模式、命令速查、配置参考、日志库、排查 |
| [docs/feishu.md](docs/feishu.md) | 飞书接入、话题模式、项目群与成员、卡片与云文档 |
| [docs/feishu-member-guide.md](docs/feishu-member-guide.md) | 给项目群成员看的说明 |
| [docs/approvals.md](docs/approvals.md) | 审批的完整规则 |
| [docs/engine.md](docs/engine.md) | 给 ao-desk 客户端用的引擎能力：文档批处理、手机中继、工作区与工作区 agent、插件、数据集、Windows 本机模式 |
| [docs/status.md](docs/status.md) | 各里程碑的实现与验证状态 |
| [design/](design/) | 设计方案（`design.md`）与决策记录（`decisions.md`） |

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
