# pi-always-on 设计方案

状态：设计稿（决策见 `decisions.md`，本文以 D 编号引用；科研需求见 `research-needs.md`）
版本：开发期 0.x，GA 发 1.0.0（D8）
参考：Anthropic, *Building always-on agents*（William Hu, 2026-11-13）

## 1. 目标与非目标

### 目标

1. **面向科研的 always-on 值班系统**。你不在时（夜里、周末、开会），它替你盯住集群上的实验：合并通知、分类失败、补位提交、监控指标、提醒闲置资源、写早报和周报（`research-needs.md`）。
2. 实现文章中的五个原语：事件收件箱（Inbox）、定时器（Timers）、记忆（Memory）、权限（Permissions）、发件箱（Outbox）。
3. **确定性规则交给 daemon，判断和写作交给 LLM。** 补位、重试计数、矩阵统计、阈值告警都不需要模型；失败诊断、摘要、报告才交给后台 agent。
4. **后台 agent 由 pi-durable 托管**（D21），与你终端里的 pi 分工：终端 pi 和你一起思考、改代码；后台 agent 值班、记录、汇报，不改代码、不改实验设置。
5. 实验结果必须可复现：任何自动动作都不改变实验含义，并且留下可追溯的记录。
6. 本地、SSH 远端、POSIX、Windows 共用同一套领域模型和 daemon 代码（D4）。

### 非目标

- 不兼容 pi-background-tasks，不迁移历史数据，不提供 `bg_*` 别名（D1）。
- 机器重启后不自动重跑任务。状态无法验证时记为 `lost`，不重放。
- 不做 attestation（D15）。
- 不把日志正文写进数据库。
- 不管理 SSH 凭据（D13）。
- 后台 agent 不改代码、不改 `question.md`、`config.py`、`core/`、`conf/matrix/`，也不做研究判断。

### 与旧插件的关系

旧插件 2.8.0 不再开发，等在途任务结束后归档。两者并存期间，工具前缀（`ao_*` 和 `bg_*`）、命令、环境变量和 service root 都互不冲突（D9）。旧仓库里调通过的模块可以拷贝过来作为起点（§20），但不 import 旧包。

## 2. 旧插件的教训（设计约束）

| 问题 | 本项目的约束 |
|---|---|
| 事件来源直接调用 `sendMessage(triggerTurn)`：并发完成时多次唤醒，重试耗尽后事件丢失 | 唤醒只有一条路径：先写事件日志，再由消费者按游标认领 |
| 投递和生命周期状态散落在 WeakMap/Set 和十几个标志位里 | 状态只放在 SQLite 中，由显式状态机推进 |
| 巨型文件、概念重叠（task/monitor/schedule/managed/attested 共用一个类型） | 按角色和层拆分；job 的 kind 与 launcher 正交 |
| 校验、退避、原子写各有多份实现 | 每样只保留一份（§4.11） |
| 依赖外部工具的私有状态文件（`last_task.json`） | 插件定义契约，由外部工具来适配（D16） |
| 用 headless pi 接管交互会话文件 | pi 的 session 文件没有锁，会导致会话树分叉（§23.2）；后台 agent 改用 pi-durable 自己的存储 |
| 测试开关混进生产代码（`options.spawn`、`PI_BG_TEST_*`） | 通过构造函数注入 Clock、Spawner、Store、Transport |

## 3. 总体架构：三个角色（D22）

同一份代码，每台机器在配置中声明自己担任哪些角色：

| 角色 | 职责 | 需要 LLM | 典型位置 |
|---|---|---|---|
| **exec** 执行 | 提交和跟踪作业、运行目录、ao-exec、交叉核对；项目适配器；失败分类；矩阵补位；重试策略；指标阈值；资源检查 | 否 | moon 登录节点；需要本地运行时也在常开机器上 |
| **hub** 枢纽 | 汇总所有 exec 的事件并持久保存；路由给会话或 agent；审批；定时器；发件箱和飞书；所有 pi 会话的连接入口；值班令牌 | 否 | 常开机器（D17） |
| **agent** 宿主 | 运行 pi-durable 后台 agent：诊断、写实验记录、写报告、回答追问 | 是 | 可配置，默认与 hub 同机，可迁移（D21） |

```
 笔记本 pi ─┐                          ┌──────────── moon ────────────┐
 moon 上 pi ┼──SSH──▶ hub（常开机器） ◀─SSH── exec（登录节点）          │
 常开机 pi ─┘         │   ▲             │   sbatch / rs-run / ao-exec  │
                      │   │ 事件(seq)    └──────────────────────────────┘
          事件(seq) ▼   │ 工具调用
                 agent 宿主（pi-durable，任意配置好的机器）
```

### 3.1 原则

- **每个角色各自持有自己的数据库，单写者。** 进程之间只通过 RPC 和事件流通信，不共享数据库文件。
- **事件优先。** 作业终态、结构化日志事件、指标告警、定时器到期、审批回复、外部事件，全部先写进产生方的事件表（带单调递增的 `seq`），消费者按游标拉取。
- **hub 一直在线，agent 可以离线。** agent 离线期间 hub 照常收事件、照常发飞书；agent 上线后按 seq 补拉。只靠规则就能完成的事（补位、限次重跑、告警）不依赖 agent。
- **执行与投递解耦。** exec 只管执行与判定；hub 只管投递、审批、通知。
- **证据判定。** 终态来自运行记录与调度器记录的交叉核对（§7.5）。

### 3.2 连接

- 所有连接都是 SSH 上的 JSON-RPC（D13），协议对称，**哪一方发起都可以**：
  - hub 主动连 exec（moon），因为 moon 可达；
  - 笔记本上的 pi 主动连 hub，因为笔记本经常不在线，也可能在 NAT 后面；
  - agent 宿主和 hub 之间：配置中指定由哪一方发起。
- 同机时用本地 IPC（Unix socket，Windows 用命名管道），不走 SSH。
- 任何 pi 会话都连 hub，包括在 moon 上直接打开的 pi。因此不管在哪台机器上打开 pi，看到的都是同一套状态和同一个后台 agent。

### 3.3 Service root 与单实例锁

| 项 | 默认 | 覆盖 |
|---|---|---|
| service root | `~/.pi/always-on` | `PI_AO_HOME` |
| 角色数据库 | `<serviceRoot>/<role>.db` | `PI_AO_DB_DIR` |
| runsRoot（exec） | `<serviceRoot>/runs`，必须在执行节点可见的共享盘 | 配置 `runsRoot` 或单次 `runDir`（D12） |
| agent 存储 | `<serviceRoot>/agent/durable.sqlite`，**必须在本地盘** | 配置 `agent.storageDir` |
| runtime bundle | `<serviceRoot>/runtime/<sha256>/` | — |
| 日志库 | `<serviceRoot>/lib/<version>/` | — |

每个角色进程有一个单实例锁。**锁的实现不能依赖 flock/fcntl**：moon 的 BeeGFS 配置了 `tuneUseGlobalFileLocks = false`，文件锁只在本节点生效（§23.5）。具体做法：

- 用 `O_CREAT|O_EXCL` 创建 `<role>.lock`，内容为 `hostname + pid + token`。这是元数据操作，由 BeeGFS 元数据服务器保证跨节点原子。
- 进程每 10 秒更新一次锁文件的 mtime。
- 锁已存在时：持有者在本机，就用 pid 加 token 判断它是否存活；在异机，就看锁的 mtime 是否超过 60 秒未更新，超过才视为失效。接管失效锁时，先把旧锁 rename 走，再重新 `O_EXCL` 创建。
- SQLite 自己的 EXCLUSIVE 锁只负责屏蔽同节点的其他进程。

### 3.4 内核与领域包（D31）

系统分为**通用内核**和**领域包**两层。目前只实现科研包，但内核从第一天起就不含科研概念，以后可以接入面向非专业人士的生活助理等其他领域。

| 层 | 内容 |
|---|---|
| 内核 `kernel` | 事件日志、路由、定时器、审批、发件箱、委托（Duty）、用户与在场、值班令牌、agent 宿主、模型配置，以及下面 6 个扩展接口 |
| 科研包 `packs/research` | exec 角色、launcher、运行目录契约、项目适配器、作业、矩阵、阶段、失败分类、监控预设、科研交代单字段、科研工具、科研硬约束 |

**扩展接口**

```ts
interface EventSource {          // 事件来源：exec 是科研包提供的一种
  name: string;
  subscribe(sinceSeq: number): AsyncIterable<AoEvent>;
}
interface Channel {              // 双向渠道：飞书是第一个实现
  send(card: Card): Promise<SentRef>;
  onAction(cb: (ref: SentRef, action: string) => void): void;     // 卡片按钮
  onMessage(cb: (user: UserId, text: string) => void): void;      // 用户发来的话，本身就是事件
}
interface Client {               // 能看摘要、审批、对话的界面：pi 扩展、飞书机器人、将来的网页面板
  user: UserId;
  presence(): Presence;
  deliver(batch: AoEvent[]): Promise<void>;
}
interface DutySchema {           // 委托的扩展字段由领域包定义；科研交代单是科研包的 DutySchema
  pack: string; fields: JsonSchema; validate(duty: Duty): string[];
}
interface ToolPack {             // agent 的工具由领域包注册，每个工具声明风险等级
  pack: string; tools: { name: string; risk: Risk; schema: JsonSchema }[];
}
type Risk = 'read' | 'notify' | 'reversible' | 'spend' | 'irreversible' | 'external';
```

**约定**

- **扩展开关（V4，D39）**：领域包可以声明所属的扩展（`HubPack.extension`），详见 §3.5。
- **事件类型带包名前缀**：例如 `research.job.terminal`、`research.matrix.done`。内核只认识 `kernel.timer.due`、`kernel.approval.answer`、`kernel.user.message` 这类通用事件。
- **内核按风险等级判定权限**（§13.0），领域包把自己的动作映射到风险等级上。领域专有的底线由包以硬约束的形式注册，例如科研包的作业数上限、不取消分配；内核保证硬约束不能被策略放宽。
- **用户、在场与客户端**：在场状态挂在用户上，不挂在某个 pi 会话上。pi 扩展、飞书机器人都是客户端。不用 pi 的人可以只通过飞书完成全部交互：发一句话创建委托、点卡片按钮审批、收摘要。
- **委托可以从任何客户端创建**：agent 根据你的一句话起草委托，在同一个客户端里给你看，你确认后才生效。研究类决定仍要求在 pi 中确认，这是科研包的规则，不是内核的规则。
- **外部服务凭据**：内核只存凭据引用，实际密钥放在操作系统钥匙串里（macOS Keychain、Linux Secret Service、Windows Credential Manager），由需要它的领域包在运行时读取。科研包目前只用到 SSH，它仍由系统 ssh 管理（D13）。
- **用户标识**：所有表都带 `user` 字段。当前只有一个用户，但字段先留出来，避免以后修改表结构。多用户本身不在当前范围内。

### 3.5 扩展开关（V4，D39）

ao-desk plan-v2 §1：基础功能人人都有，进阶能力是**可选扩展**，默认关闭。扩展 = 引擎包 + agent 工具 + 客户端面板，三部分一起开关。

- **注册与状态**（`src/kernel/hub/extensions.ts`）：内核只有已知扩展的 ID、名字、说明（`KNOWN_EXTENSIONS`）和开关状态（`Extensions`），不依赖具体的包。目前只有 `remote-compute`（远程计算：SSH 机器、Slurm 集群、实验矩阵与作业监控）。
- **配置**：`config.extensions = { "<id>": { "enabled": bool } }`。`resolveExtensions`（`src/kernel/common/config.ts`）给出初值：写了的为准；`remote-compute` 没写时，配置明显在用远程计算（有 roles 省略或含 exec 的 peer、`hub.defaultExec` 不是本机、有 `exec.launchers` 或 `exec.maxActiveSchedulerJobs`）就开启；其余待定，由 hub 启动时问属于这个扩展的包（`HubPack.inUse`：科研包看有没有矩阵、流水线阶段、自主模式档案），都没有则关闭。daemon 下一次写 `config.json`（`extensions.set`、`setup.proxy.set`、`peers.add`）时把当前开关一并写入。
- **门控**（全部在 hub，宿主绕不过去）：
  - 包的 RPC 方法：`HubPack.extension` 对应的扩展关闭时返回 -32004（`RpcErrorCode.notEnabled`）`扩展“<名字>”未启用`；`HubPack.ungatedMethods` 例外（科研包的 `research.autonomy.off`，解除自主模式始终可用）。包的 tick、onEvent、describeEvent 等钩子照常运行：已有的作业、矩阵、流水线继续推进与监控，关闭不停止任何东西。
  - 工作区 agent：`run.submit` 的执行端不是本机（`localExec` 或别名 `local`；hub 没有本机 exec 时都不算本机）或 launcher 不是 `local` 时，扩展关闭就报同一个错；开启时执行端必须是已配置的远程机器。`WorkspaceInfo.machines` 只在开启时给出，宿主据此在 `<ao-workspace>` 里加 `<machines>` 一行；`ws_run` 的工具说明不提远程机器。
  - `peers.add`（ssh 机器）：关闭时拒绝。已配置的 peer 照常连接（监控已有作业）。
- **网关**：`extensions.list {}` → `{ id, name, description, enabled, restartRequired }[]`；`extensions.set { id, enabled }` → 更新后的那一项。set 先原子写 `config.json`（写失败则不改）再生效，推送 `changed`（kind = `extension`，id = 扩展 ID）。set 属主人级配置：local-ui 与 pi 可用，不在手机白名单 `REMOTE_DEVICE_METHODS`；list 手机可读。所有门控即时生效，`restartRequired` 目前恒为 false（包始终注册，只是按开关放行）。
- 测试与内嵌使用时 `HubConfig.extensions` 省略表示不做门控；daemon 总是传入。

## 4. 领域模型（内核在 `src/kernel/domain/`，科研包在 `src/packs/research/domain/`；纯逻辑，不做 IO）

### 4.1 Job

```ts
type JobKind = 'run' | 'watch';
type JobCategory = 'prep' | 'check' | 'smoke' | 'formal' | 'analysis' | 'explore';   // §4.9（D27、D28）
type JobState = 'admitting' | 'running' | 'exiting'
              | 'completed' | 'failed' | 'killed' | 'lost';

interface Job {
  id: string;                     // j_<ulid>
  exec: string;                   // exec 角色所在 peer 名
  kind: JobKind;
  category: JobCategory;
  spec: RunSpec | WatchSpec;
  state: JobState;
  stopReason?: 'user' | 'timeout' | 'shutdown' | 'io_error';
  verdict?: Verdict;              // §7.5
  failure?: FailureClass;         // §8
  runDir?: string;
  project?: ProjectRef;           // §6：项目适配器识别结果
  matrix?: { id: string; cell: string };   // §9
  attempt: number;                // 重跑序号，从 1 开始
  responsible: Responsible;       // §11.2
  briefId?: string;               // §4.5 值班交代单
  createdAt: number; startedAt?: number; endedAt?: number;
}

interface RunSpec {
  command: string[] | string;     // 经 domain/shell.ts
  cwd: string; env?: Record<string, string>;
  launcher: 'local' | 'sbatch' | string;     // string = 已注册模板名
  launcherArgs?: Record<string, string>;
  sbatch?: { partition?, gres?, time?, extra?: string[] };
  timeoutSeconds?: number;
}
interface WatchSpec {                         // attach 模式（D7）
  slurm?: { jobId: string; arrayTaskId?: number };
  runDir?: string;                            // 接管已有的运行目录（ao 或 runkit）
  manifest?: string;                          // 接管 matrix.py 的 manifest（§9.2）
  files?: string[];
  keyPattern?: string;                        // 只作用于原始文本日志
}
```

### 4.2 Job 状态机

```
admitting ──launch ok──▶ running ──证据到齐──▶ exiting ──事务落盘──▶ completed|failed|killed
    │                       │
    └─launch 失败─▶ failed   └─执行环境消失且没有退出记录（超过 lostAfter）──▶ lost
```

进入终态时，`jobs` 的状态更新和 `events(type='job.terminal')` 的写入放在同一个 SQLite 事务里。

### 4.3 Event

```ts
type EventType =
  | 'job.terminal' | 'job.alert'        // 终态；指标告警、停滞（§10）
  | 'job.log'                           // 结构化日志中的 error、result 等
  | 'matrix.progress' | 'matrix.done'   // §9
  | 'resource.reminder'                 // §10.3
  | 'timer.due'
  | 'approval.request' | 'approval.answer'
  | 'agent.report'                      // 后台 agent 产出的摘要或建议
  | 'external';

interface AoEvent {
  seq: number;              // 产生方内单调递增
  id: string;               // e_<ulid>；跨角色唯一，用作去重键
  origin: string;           // 产生方 peer 名
  dedupeKey: string;        // UNIQUE(origin, dedupeKey)
  type: EventType;
  severity: 'info' | 'warn' | 'error' | 'approval';
  subject: { job?: string; matrix?: string; brief?: string; timer?: string };
  payload: unknown;         // 只放摘要和指针，不放日志正文
  createdAt: number;
}
```

- 事件本身不可变。投递状态记在 hub 的投递表里，按“事件 × 消费者”记录（§11）。
- 命名空间（§3.4）：上面的 `job.*`、`matrix.*`、`resource.*`、`agent.report` 由科研包产生，实际类型名带 `research.` 前缀；`timer.due`、`approval.*`、`external` 属于内核，实际类型名带 `kernel.` 前缀；内核另有 `kernel.user.message`，表示用户从任一渠道发来的话。本文其余部分为简洁起见省略前缀。

### 4.4 Verdict 与 FailureClass

```ts
type Verdict = 'consistent' | 'self_reported_failure' | 'exit_contradicts_result'
             | 'scheduler_only' | 'allocation_gone_without_exit' | 'exec_vanished';
type FailureClass = 'infra' | 'resource' | 'numeric' | 'code' | 'unknown';   // §8
```

### 4.5 Brief（值班交代单，即任务记忆）

```ts
interface Brief {
  id: string;                    // b_<ulid>
  project: string;               // 项目根路径（exec 上）
  goal: string;                  // 这批实验要验证什么
  success: string;               // 怎样算成功
  onFailure: Partial<Record<FailureClass, string>>;   // 各类失败的处理说明
  retryInfra?: 'ask' | 'auto';   // 覆盖 D20 的默认策略
  maxRetriesPerCell?: number;
  allowAutoResume?: boolean;     // D26：显式允许从 checkpoint 自动续跑，默认 false
  // 以下为结构化字段（D23），用于确定性检查
  targets?: { metric: string; value: number; tolerance: number; source: string }[];
                                 // source：论文表号或 question.md 假设编号
  deviations?: { item: string; reason: string; approved: boolean }[];
  stages?: { name: string; after?: string[]; matrix?: string; command?: string }[];  // §9.5
  watchPreset?: string;          // 如 'rl-training'，展开为 §10.1 的规则
  watch?: WatchRule[];           // 在预设基础上覆盖
  notes: string[];               // agent 或你追加的进度说明
  createdBy: 'session' | 'user';
  status: 'active' | 'closed';
}
```

- 终端 pi 在提交实验时通过 `ao_run` 或 `ao_brief` 写入。
- 后台 agent 每次处理相关事件时都先读它；渲染给终端 pi 的事件也会附上它。
- 只存指针（运行目录、作业号），不复制日志内容。
- `targets` 让与论文或假设的对比变成确定性计算，结果数字只经项目的 `results` 能力取得（§6.4）；agent 只负责解释差距。
- `deviations` 在所有报告中自动列出；未批准的偏差会阻止登记正式实验。

### 4.6 Matrix

```ts
interface Matrix {
  id: string;                    // m_<ulid>
  briefId: string;
  mode: 'ao' | 'external';       // ao：插件逐格提交；external：matrix.py 驱动（§9）
  cells: Cell[];                 // 每格：key（如 model=Qwen,dataset=NQ,seed=0）、jobId、state、attempts
  concurrency: number;           // 同时运行的上限（还受 §7.7 全局上限约束）
  commit?: string;               // 正式矩阵要求的干净 commit
  status: 'active' | 'paused' | 'done';
}
```

### 4.7 Timer、Approval、Outgoing

```ts
interface Timer {
  id: string; target: Target;    // 会话或 agent
  type: 'followup' | 'schedule';
  dueAt: number; cron?: string; tz?: string;
  action: { wake: string } | { report: ReportKind } | { check: CheckKind };
  status: 'active' | 'paused' | 'done' | 'deleted';
}
interface Approval {
  id: string;                    // a_<ulid>
  risk: Risk;                    // §3.4：内核按风险等级判定
  kind: 'ops' | 'research';      // 科研包的细分（D23）：运维类可在飞书批准；研究类只通知，必须回终端处理
  action: ApprovalAction;        // 重跑、续跑、停止、冒烟运行、无人值守提交等
  requestedBy: 'rule' | 'agent' | 'session';
  evidence: string[];            // 日志位置、记录行
  status: 'pending' | 'approved' | 'denied' | 'expired';
  answeredVia?: 'feishu' | 'pi';
}
interface Outgoing {
  id: string; channel: 'feishu' | 'footer' | 'os';
  severity: 'info' | 'warn' | 'error' | 'approval';
  body: string; dedupeKey: string; status: 'pending' | 'sent' | 'held' | 'dropped';
}
```

### 4.8 Responsible（谁负责处理事件）

```ts
type Responsible = { kind: 'session'; sessionId: string } | { kind: 'agent' } | { kind: 'digest' };
```

见 §11.2。

### 4.9 作业类别（D23、D27）

| 类别 | 例子 | 失败重试 | 失败路由 | 无人值守提交 | 计入矩阵 |
|---|---|---|---|---|---|
| `prep` | 下载模型或数据、建环境 | 网络类失败可以自动，默认最多 3 次 | 会话，否则进摘要 | allow | 否 |
| `check` | `review.py`、notebook 执行、变异测试、等价测试 | 不重试 | **只交回提交它的会话** | ask | 否 |
| `smoke` | 冷烟、校准、试参数 | 不重试 | 会话或 agent | ask | 否 |
| `formal` | 正式实验 | 按 §8 与 `retry.infra` | 会话或 agent | 按 brief | 是 |
| `analysis` | 汇总、评估、画图 | 不重试 | 会话或 agent | 白名单内 allow | 否 |
| `explore` | L3 自主探索生成的实验，或基于自主分支的运行（§13.3） | 按自主等级 | agent | 仅在自主窗口和探索范围内 allow | 否；结果写入 `outputs/agent/<日期>/`，永不进入 `experiments/` |

- 类别由项目适配器按命令推断，例如 `tools/matrix.py <名称>` 不带 `--smoke` 推断为 formal、`tools/review.py` 推断为 check。提交时可以用 `category` 显式覆盖。
- 推断不出、也没有显式给出时，拒绝提交，并要求指明类别。
- 显式覆盖为 `formal` 时，同样要过项目的 `gate`（§6.4）。

### 4.10 在场状态（D24）

```ts
type Presence = 'present' | 'away';
```

- 在场状态属于用户（§3.4），由该用户的客户端汇报；对 pi 来说，每个已连接的会话都会汇报。`/ao away`、`/ao back` 手动切换；超过闲置阈值（默认 30 分钟，可配置）没有你的输入，自动变为 away；你一输入就回到 present。
- away 时会话仍然在线、仍然接收事件并继续工作（例如 tmux 里自主写代码的 pi），但：
  - 它发起的提交和动作按无人值守策略判定（§13.1）；
  - error 和 approval 级别的事件同时推送飞书。

### 4.11 共享工具（各只保留一份）

`domain/validate.ts`、`domain/backoff.ts`、`domain/shell.ts`（全平台 shell 启动）、`domain/ids.ts`、`domain/cron.ts`、`store/atomic-file.ts`（运行目录与 sidecar 的“临时文件 → fsync → rename”写入）。

## 5. 存储：`node:sqlite`（D3）

### 5.1 打开方式

- 每个角色只由自己的进程打开自己的数据库，单实例锁保证单写者（§3.3）。
- 启动时检测数据库目录的文件系统：
  - 本地文件系统：`journal_mode=WAL`，`synchronous=NORMAL`。
  - 网络或并行文件系统（BeeGFS/NFS/Lustre/CIFS）：`journal_mode=DELETE`，`locking_mode=EXCLUSIVE`，`synchronous=FULL`。
  - 检测方式：Linux 用 `statfs` 的 f_type，Windows 用 `GetDriveTypeW`。BeeGFS 的 magic 是 `0x19830326`，`stat -f` 显示为旧名 `fhgfs`。实现时以 magic 为准。
- Node ≥ 22.13；agent 角色因 pi-durable 要求 ≥ 22.19。本机 v22.23.4，moon v24.16.0（D11）。
- moon 实测（2026-12-06，`design/checks/sqlite-fs-check.mjs`，§23.1）：BeeGFS 上单事务 p50 约 16ms、p95 约 28ms，约 55 txn/s；kill -9 后能恢复。
- **写入批量化**：
  - 同一 tick（默认 200ms）内的写入合并为一个事务；终态与对应事件仍在同一事务里。
  - 日志游标每 5 秒落盘一次。崩溃后最多重读 5 秒的日志，事件靠 dedupeKey 去重。
  - 会话连接状态只放在内存中，不写数据库。

### 5.2 各角色的表

**exec**

```sql
CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE jobs(id TEXT PRIMARY KEY, kind TEXT, category TEXT, spec TEXT, state TEXT, stop_reason TEXT,
  verdict TEXT, failure TEXT, run_dir TEXT, project TEXT, matrix_id TEXT, cell TEXT,
  attempt INTEGER, responsible TEXT, brief_id TEXT, sched_handle TEXT,
  supervisor_pid INTEGER, supervisor_token TEXT,
  created_at INTEGER, started_at INTEGER, ended_at INTEGER, forgotten_at INTEGER);
CREATE TABLE job_sources(job_id TEXT, source TEXT, path TEXT, offset INTEGER,
  PRIMARY KEY(job_id, source));
CREATE TABLE job_metrics(job_id TEXT PRIMARY KEY, last TEXT, updated_at INTEGER);  -- 最新进度与指标，供面板和阈值
CREATE TABLE matrices(id TEXT PRIMARY KEY, brief_id TEXT, mode TEXT, spec TEXT,
  concurrency INTEGER, commit_sha TEXT, status TEXT, created_at INTEGER);
CREATE TABLE cells(matrix_id TEXT, key TEXT, job_id TEXT, state TEXT, attempts INTEGER,
  resumed_from TEXT, PRIMARY KEY(matrix_id, key));
CREATE TABLE stages(brief_id TEXT, name TEXT, after TEXT, target TEXT, state TEXT,
  PRIMARY KEY(brief_id, name));                                                    -- §9.5
CREATE TABLE events(seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, dedupe_key TEXT UNIQUE,
  type TEXT, severity TEXT, subject TEXT, payload TEXT, created_at INTEGER);
CREATE TABLE pending_actions(id TEXT PRIMARY KEY, approval_id TEXT, action TEXT, status TEXT);
```

**hub**

```sql
CREATE TABLE peers(name TEXT PRIMARY KEY, roles TEXT, transport TEXT, cursor_seq INTEGER,
  state TEXT, last_ok_at INTEGER, last_error TEXT);
CREATE TABLE events(seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, origin TEXT,
  type TEXT, severity TEXT, subject TEXT, payload TEXT, created_at INTEGER);  -- 汇总后的事件日志
CREATE TABLE deliveries(event_id TEXT, consumer TEXT, status TEXT, batch_id TEXT,
  attempts INTEGER, updated_at INTEGER, PRIMARY KEY(event_id, consumer));
CREATE TABLE briefs(id TEXT PRIMARY KEY, data TEXT, status TEXT, updated_at INTEGER);
CREATE TABLE timers(id TEXT PRIMARY KEY, target TEXT, type TEXT, due_at INTEGER, cron TEXT,
  tz TEXT, action TEXT, failures INTEGER, status TEXT);
CREATE TABLE approvals(id TEXT PRIMARY KEY, action TEXT, requested_by TEXT, evidence TEXT,
  status TEXT, answered_via TEXT, created_at INTEGER, answered_at INTEGER);
CREATE TABLE outbox(id TEXT PRIMARY KEY, channel TEXT, severity TEXT, body TEXT,
  dedupe_key TEXT, status TEXT, created_at INTEGER, sent_at INTEGER, UNIQUE(channel, dedupe_key));
CREATE TABLE agent_duty(singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
  host TEXT, token INTEGER, cursor_seq INTEGER, state TEXT, budget_day TEXT, spent TEXT);
CREATE TABLE seen(session TEXT, event_id TEXT, PRIMARY KEY(session, event_id));
```

**agent**：pi-durable 自己的 SQLite（`openNodeSqliteStorage`），外加一张小表记录值班令牌和已消费的 hub 游标。

### 5.3 留在文件里的内容

运行目录（§7.1）、本地 job 的 `output.log`、`supervisor.log`。supervisor 和 ao-exec 都不写数据库；daemon 重启后，从运行目录和 `supervisor-exit.json` 对账。

### 5.4 保留策略

- 终态 job 元数据：默认 500 个或 30 天；仍有未投递完事件的不清理。
- 运行目录与元数据分开（D12）：默认 90 天，可配置，可以按 job 设置 `keep: true`。只删除 runsRoot 下由 daemon 创建的目录；`runDir` 覆盖产生的目录、项目自己的 `outputs/` 和 `experiments/` 永远不删。
- hub 事件日志：所有消费者都确认后保留 30 天。

## 6. 运行记录与项目适配器

研究项目已经有自己的运行记录。exec 通过**项目适配器**读取这些记录，统一转换为事件和指标，不要求研究代码改用本插件的日志库。

### 6.1 适配器

| 适配器 | 识别方式 | 读取内容 |
|---|---|---|
| `runkit` | 运行目录中有 `run_meta.json`（research-experiment-code 模板的 `engine/runkit/`） | `run_meta.json`：状态（running/complete/failed/interrupted）、commit、是否有未提交改动、配置哈希、用时、峰值内存；`records.jsonl`：指标；`run.log`：人读日志 |
| `matrix` | 项目有 `tools/matrix.py` 和 manifest | manifest：每格状态与目录；`job-<id>.log` |
| `ao-log` | 运行目录中有 `events.jsonl`（`ao.log.v1`） | 结构化事件 |
| `plain` | 以上都没有 | 原始文本日志，可选 `keyPattern` |

- 识别结果记在 `jobs.project`。同一个运行可以叠加使用：外层 ao-exec 的 `exit.json`，加上内层 runkit 的 `run_meta.json`。
- runkit 的 `run_meta.json` 和 `records.jsonl` 是权威记录。适配器只读不写。
- 适配器接口：`detect(runDir) → bool`；`poll(runDir, cursor) → { events, metrics, selfReport?, cursor }`。其中 `selfReport` 是 §7.5 的证据 B。
- 适配器还负责推断作业类别（§4.9），并声明项目能力（§6.4）。

### 6.2 `ao.log.v1`（D6、D14）：没有 runkit 时的通用日志库

日志库在运行目录（或独立运行时的 `./logs/<name>-<时间>/`）写两份输出：

- `run.log`：人读日志，同时 tee 到终端，格式符合 `~/.pi/agent/script-logging.md`：开头一行摘要，正文 `HH:MM:SS [阶段] 内容`，结尾 `=== <name> SUCCEEDED|FAILED | <摘要> | total <耗时> ===`。
- `events.jsonl`：每行一条事件。

```json
{"v":1,"seq":12,"ts":"2026-12-05T19:03:16.560+08:00","elapsed":83.2,
 "type":"phase.end","phase":"train","level":"info","msg":"train done","data":{"duration":3721.4}}
```

| type | 含义 |
|---|---|
| `run.start` / `run.end` | 摘要信息；总耗时与最终状态 |
| `phase.start` / `phase.end` | 阶段开始和结束（结束时带耗时） |
| `progress` | `done/total`、速率、ETA（只更新最新值，不进事件日志） |
| `metric` | step 与指标 |
| `log` | 普通日志行，level 为 debug/info/warn/error |
| `source` | 声明子进程日志文件，daemon 自动接入（D7） |
| `result` | 程序自报结果，即 §7.5 的证据 B |

- 库：`ao_log.py`（只依赖标准库，有 `rich`/`tqdm` 时自动使用）和 `ao_log.sh`，都是单文件。随 runtime bundle 分发，安装到 `<serviceRoot>/lib/<version>/`，提交时注入 `PI_AO_LOG_LIB`。Python 项目也可以用 `uv add <本地路径>` 引入（D14）。
- 没有 `PI_AO_RUN_DIR` 时，库独立工作，写到本地 `./logs/`。

### 6.3 面板

适配器读到的记录在 pi 中的展示方式见 §18.3。

### 6.4 项目能力声明（D23）

适配器除了读记录，还声明项目提供的能力。插件只调用这些声明过的命令，不自己重新实现项目规则，也不绕过它们。

| 能力 | research-experiment-code 中的对应 | 用途 |
|---|---|---|
| `gate()` | 读 `review/status.md`（检查全绿、没有待批的 D 编号决定）；实验已列在 `question.md` 第 8 节；网格在 `conf/matrix/<名称>.yaml`；`src`、`conf`、`tools` 没有未提交改动 | 登记或补跑正式实验前强制检查，不满足就拒绝并列出原因 |
| `results` | 调用 `formal_runs()` 的白名单脚本 | **所有结果数字的唯一来源**；后台 agent 不得自己解析 `experiments/` |
| `reportCheck` | `uv run python -m prose_check --llm -` | 书面报告交付前的固定一步 |
| `retryCell` | `tools/matrix.py` 的“只补跑失败或未完成格子”入口（D25，需修改模板） | external 矩阵的单格补跑 |
| `resume` | 项目声明的续跑参数与 checkpoint 位置 | §8.3 |
| `categorize(command)` | 如 `matrix.py` 不带 `--smoke` 为 formal、`review.py` 为 check | §4.9 |
| `engineParams` | `engine/` 侧不影响结果的配置字段（micro-batch 与梯度累积的组合、worker 数、设备放置等），以及它们之间必须保持的等式（如等效 batch 不变） | L2 自主调度只能改这些字段（§13.3） |

- 插件核心保持通用：research-experiment-code 的知识全部放在它的适配器里。换一个项目模板，只需要换适配器。
- 没有声明某项能力时，对应的自动化动作不可用，改为报告给你。

## 7. 运行（提交模式）与 launcher（D7、D16）

### 7.1 运行目录契约 `ao.run.v1`

```
<runsRoot>/<runId>/            权限 700
  spec.json      插件写：提交参数、launcher、brief、matrix/cell、attempt
  start.json     ao-exec 写：host、pid、开始时间、SLURM_* 等环境标识
  stdout.log     ao-exec 写（tee）
  stderr.log     ao-exec 写（tee）
  alive          ao-exec 每 30 秒 touch 一次（心跳）
  exit.json      ao-exec 写：exitCode、signal、结束时间
  （程序自己的记录：runkit 的输出目录，或 ao_log 的 run.log / events.jsonl）
```

注入的环境变量：`PI_AO_RUN_DIR`、`PI_AO_RUN_ID`、`PI_AO_LOG_LIB`。runkit 项目可以把自己的输出目录设在 `$PI_AO_RUN_DIR` 下，也可以单独声明，由适配器关联。

### 7.2 `ao-exec`

```
ao-exec --run <runDir> -- <cmd...>
```

执行步骤：

1. 注入环境变量，写 `start.json`。
2. 启动子进程，tee 输出，每 30 秒 touch 一次 `alive`。收到 SIGTERM/SIGINT 时转发给子进程组；Windows 上用 windows-tree 终止进程树。
3. 子进程结束后写 `exit.json`，再原样传回退出码。

约束：

- `start.json` 和 `exit.json` 都用“同目录临时文件 → fsync → rename”写入。BeeGFS 上的 rename 是元数据操作，读端要么看不到文件，要么看到完整文件。
- 收到 SIGTERM 后，必须在 4 秒内写出 `exit.json`，因为有的调度方式会在 5 秒后补发 SIGKILL（例如 resource_session 的 stop-task）。
- BeeGFS 配置为 `tuneFileCacheType = buffered`，并关闭了全局 append 锁。所以读端只消费到最后一个 `\n` 为止，并容忍内容延迟可见；一个日志文件只允许一个节点写入。
- 执行节点必须能访问 Node（moon 上 `~/.local/node` 在共享盘）。不能访问时，按主机配置 `execNode`。

### 7.3 launcher

launcher 就是一个命令前缀：exec 执行“前缀 + ao-exec 包装后的命令”。**launcher 退出只代表命令已送出，不代表完成。** launcher 可以给出调度器句柄。

| launcher | 行为 | 句柄 |
|---|---|---|
| `local` | 由 supervisor 直接启动 | supervisor pid/token |
| `sbatch` | `sbatch --parsable --output=<runDir>/stdout.log --error=<runDir>/stderr.log --export=ALL,PI_AO_RUN_DIR=...`，脚本体是 ao-exec 包装后的命令 | Slurm 作业号 |
| 模板 | 用户在 exec 配置 `launchers` 中注册的命令模板 | 模板声明的句柄 |

```jsonc
"launchers": {
  "rs": {
    "argv": ["rs-run", "{jobId}", "--cwd", "{cwd}", "--"],
    "handle": { "slurmJobId": "{jobId}" },
    "stop": null
  }
}
```

### 7.4 分配与任务两层

- **分配（slot）**：例如 resource_session 起的 Slurm 作业，用来占住节点。不包装、不建运行目录、不收 holder 日志，只记作业号，用于判断存活和闲置提醒（§10.3）。
- **任务（run）**：放进分配里执行的命令，用 ao-exec 包装，遵守 §7.1。
- resource_session 只需提供一次性 CLI `rs-run <jobId> [--cwd D] -- argv`。这项改动在 tools 目录中进行，需要另行授权。可行性已只读核查（§23.4）：
  - 可以实现为 `srun --jobid=$J --overlap -N1 -n1 python3 session.py --dir /tmp/resource-session-$UID-$J run --cwd D -- argv`。
  - 任务由分配内的 serve 进程启动，srun 客户端 step 退出不会带走任务；serve 启动任务前会结束 holder，任务结束后再重新拉起 holder。
  - 一个会话一次只跑一个任务；已有任务时 launch 失败，直接记为 failed，exec 不会为了让路而发 stop-task。
- 不经过 resource_session 时，也可以注册 `srun --jobid={jobId} --overlap` 作为 launcher。

### 7.5 完成判定（交叉核对）

| 证据 | 来源 |
|---|---|
| A. `exit.json` | ao-exec |
| B. 程序自报 | runkit `run_meta.json` 的状态，或 ao_log 的 `result` |
| C. 调度器 | sbatch：`sacct` 的 State/ExitCode；模板：分配是否存活；local：supervisor |

| 情况 | 终态与 verdict |
|---|---|
| A 存在，B 缺失或与 A 一致，C 不矛盾 | 按 A 记 completed 或 failed，`consistent` |
| A 为 0，但 B 为 failed，或 runkit 状态不是 complete | failed，`self_reported_failure` |
| A 非 0，但 B 为 succeeded/complete | failed，`exit_contradicts_result` |
| A 缺失，C 显示作业已结束（sbatch） | 按 C 判定，`scheduler_only`，写明原因（OOM、TIMEOUT、NODE_FAIL 等） |
| A 缺失，分配已消失（模板） | lost，`allocation_gone_without_exit` |
| A 缺失，C 存活，但 `alive` 超过 3 分钟未更新 | lost，`exec_vanished` |
| A 缺失，C 存活，`alive` 正常 | 继续等待 |

A 出现后，再等一个落盘窗口（默认 10 秒）读完最终日志，然后才进入终态。verdict 和失败类别（§8）一并写进 `job.terminal`。

### 7.6 停止

- `local`：supervisor 终止进程树。
- `sbatch` 和模板：停止会取消作业或任务，**一律审批**（对应 moon 底线），交互会话也不例外。
- `watch`：只停止观察，不会 scancel。
- 任何路径都不执行 shutdown，也不取消分配。

### 7.7 作业数上限

- 每个 exec 配置 `maxActiveSchedulerJobs`（moon 为 8）。每次 sbatch 前用 `squeue -u $USER -h` 计数，计数包含插件外的作业，作业数组计为一个。达到上限时拒绝提交，矩阵进入等待（§9）。这条规则不能被策略放宽。
- 模板 launcher 把任务放进已有分配，不占新的作业数。

## 8. 失败分类与重试策略（D20）

### 8.1 规则分类（exec，确定性）

| 类别 | 判定依据（按顺序匹配） |
|---|---|
| `infra` | sacct State 为 `NODE_FAIL`、`PREEMPTED`、`BOOT_FAIL`；分配消失且无退出记录；`exec_vanished` 并且节点已下线 |
| `resource` | `OUT_OF_MEMORY`、`TIMEOUT`、CUDA OOM 文本特征、`No space left on device` |
| `numeric` | 结构化指标出现 NaN/Inf；`result` 的摘要标为数值异常 |
| `code` | 退出非零并且日志中有 Python traceback 或 bash 报错，且不属于以上类别 |
| `unknown` | 以上都不满足 |

- 文本特征表可以按项目扩展。分类结果和证据（命中的行号）都写进事件。
- 后台 agent 可以对 `unknown` 补充诊断，写成 `agent.report`，但**不会改写规则给出的类别**。

### 8.2 重跑策略

- 只有 `infra` 类失败可以原样重跑：同 commit、同配置、同 launcher，`attempt + 1`。
- `retry.infra`：
  - `ask`（默认）：生成审批，飞书卡片上点“同意”后由 exec 执行；
  - `auto`：在每格次数上限内（默认 2）由 exec 直接执行，事后通知。
- 生效顺序：brief > 矩阵 > 项目 > 全局。其他类别**不能**配置为 auto，代码里写死。
- 重跑前，exec 检查项目在 exec 机器上的工作树：commit 必须与原运行一致，并且没有未提交改动（正式运行要求）。不满足时转为审批，并说明原因。
- external 矩阵（§9.2）的单格重跑通过项目的 `retryCell` 能力执行（D25）；项目没有声明这个能力时，失败一律报告给你。
- `prep` 类作业的网络失败有自己的自动重试（§4.9），不受 `retry.infra` 约束。

### 8.3 从 checkpoint 续跑（D26）

- `resume_from_checkpoint` 是独立动作，与原样重跑分开。前提：项目声明了 `resume` 能力（§6.4），并且存在可用的 checkpoint。
- 默认审批。即使 `retry.infra = auto`，也不会自动续跑，除非 brief 中 `allowAutoResume = true`。
- 审批卡片上并列两个选项：“从 step N 续跑”和“从头原样重跑”，并附上已消耗的时间。
- 续跑得到的格子在 cell 中记 `resumedFrom`，并在所有报告和结果表中标出。

## 9. 矩阵与排队补位

### 9.1 `ao` 模式：插件逐格提交

- 适用于“每格一个 sbatch 作业”的矩阵。终端 pi 用 `ao_run({ matrix: { cells, concurrency }, ... })` 一次登记全部格子，并绑定 brief。
- exec 按顺序提交，保证 `活动作业数 ≤ min(concurrency, 全局上限剩余量)`。有格子结束时立即补位，不需要 LLM。
- 正式矩阵登记时记录 commit，之后每次补位前都检查工作树仍在该 commit 且干净，不满足就暂停矩阵并通知你。
- 每格的状态：未开始 / 排队 / 运行 / 完成 / 失败 / 等待审批。

### 9.2 `external` 模式：matrix.py 驱动

- 适用于 research-experiment-code 的 `tools/matrix.py <名称> --jobs N`：它在一个分配或作业里自己并行跑各格，写 manifest。
- 插件把整个 matrix.py 进程当作一个 run 提交（或 attach 到已有 manifest），由 `matrix` 适配器读取 manifest，把每格状态映射为 cells。
- 插件不替 matrix.py 调度，也不改它的参数；补位由 matrix.py 自己负责。
- 单格失败的补跑走 `retryCell`（D25），调用 research-experiment-code skill 自带的 `tools/matrix.py --retry-failed`（只补跑失败或未完成的格子）。补跑仍然要求同一 commit、工作树干净，并且不覆盖已完成的格子。

### 9.3 完成与汇总

- 每格状态变化时产生 `matrix.progress`（不唤醒，只进摘要）。全部格子到达终态时产生 `matrix.done`。
- 可以配置完成后运行的只读汇总命令（例如项目的分析脚本），作为普通 run 提交。结果表路径写进事件。
- 和基线对比、标出异常格子属于判断，交给后台 agent（§12）。

### 9.4 面板

矩阵视图：网格表（行列取自 cell key 的两个维度），每格显示颜色状态、attempt、用时；点击进入 job 详情。

### 9.5 阶段依赖（D23）

- brief 的 `stages` 描述一条简单流水线，例如：训练矩阵 → 评测矩阵 → 汇总命令。
- 只支持一种依赖：`after` 列出的阶段全部完成后，启动本阶段。不支持条件分支和循环，不做通用工作流引擎。
- 前一阶段有失败格子时，默认不启动下一阶段，而是产生事件等你决定；brief 可以设 `partialOk: true`，允许只对完成的格子继续。
- 各阶段在登记 brief 时一并登记，视为你已经批准。所以无人值守时自动推进不需要再次审批；各阶段仍受作业数上限和项目 `gate` 约束。

## 10. 运行中监控与资源提醒（exec，确定性）

### 10.1 指标阈值

规则写在 brief 或项目配置中，作用于适配器读到的指标：

```jsonc
"watch": [
  { "metric": "loss", "rule": "nonfinite" },
  { "metric": "loss", "rule": "plateau", "window": "2h", "minDelta": 0.001 },
  { "metric": "throughput", "rule": "drop", "ratio": 0.5, "window": "30m" }
]
```

触发时产生 `job.alert`。alert 只建议停止，停止仍需审批（§7.6）。

**监控预设**：brief 的 `watchPreset` 展开为一组规则，再由 `watch` 局部覆盖。首个预设 `rl-training` 覆盖 GRPO 类训练的常见健康指标：

| 指标 | 规则 |
|---|---|
| reward 均值 | nonfinite；长时间平台 |
| KL | nonfinite；相对滑动均值突增 |
| entropy | 跌到阈值以下（策略塌缩） |
| 回答长度 | 突然变得极短或触及上限 |
| 裁剪比例 | 长时间过高 |
| rollout 吞吐 | 骤降；生成阶段超时（挂起） |

指标名称由项目适配器映射到 `records.jsonl` 中的实际字段；阈值可以在实际使用中调整。

### 10.2 停滞检测

日志源和指标都超过 N 分钟没有更新（默认 30 分钟，可按 brief 设置），并且作业仍在运行时，产生 `job.alert(stalled)`。

### 10.3 资源检查（定时，默认每小时）

| 检查 | 事件 |
|---|---|
| 已登记的分配（launcher 句柄）连续 N 小时（默认 6）没有正在运行的任务 | `resource.reminder(idle_allocation)`，只提醒，不 scancel |
| 磁盘配额超过阈值（BeeGFS 配额查询或 `df`） | `resource.reminder(quota)` |
| 运行目录状态为 running，但作业已不存在 | `resource.reminder(stale_run)` |

### 10.4 时限预警（D23）

- exec 用最新的进度（done/total 和速率，或 runkit 进度条的估计）算出预计结束时间，与 `squeue` 给出的作业剩余时限比较。
- 预计结束时间超过时限减去安全余量（默认 10%）时，产生 `job.alert(walltime)`，并附上两个时间。这样可以提前决定：是让它跑到头、在时限前保存 checkpoint 并续跑，还是另做安排。
- 只在进度估计稳定后才判断（默认运行 15 分钟以后），同一个作业只告警一次，除非情况明显恶化。

## 11. 事件枢纽与投递（hub）

### 11.1 汇总

- hub 通过各 exec 的 `events.subscribe(sinceSeq)` 拉取事件：先补发历史，再接收推送。导入到 hub 事件表与游标前移在同一个事务里，按事件 `id` 去重。
- 断线后退避重连，从游标续传。

### 11.2 路由：谁负责处理

每个事件按 job 的 `responsible` 和当时的在线情况路由到一个或多个消费者：

| 情况 | 投递给 |
|---|---|
| 作业类别是 `check` | 只交回提交它的会话；会话离线就进摘要，不交给 agent |
| 作业所属任务的主驾驶会话在线（未绑定任务时为提交它的会话；不论在场还是 away） | 该会话（像旧插件一样唤醒终端 pi；见 §11.4） |
| 会话离线，job 绑定了 brief，并且 agent 已启用 | 后台 agent |
| 其他情况 | 进入摘要，下次打开 pi 时显示，或写进早报 |
| severity 为 error 或 approval，并且负责的会话不在场或已离线 | 同时发飞书（§14） |

- 会话离线超过宽限期（默认 10 分钟）后，它负责的 job 自动转为 agent 负责，并写一条交接记录。你回来后，`/ao take <brief>` 可以把责任收回终端会话。
- 一个事件只会唤醒一个 LLM 消费者：要么终端 pi，要么后台 agent，不会两边都处理。

### 11.3 终端会话的投递

- 扩展连上 hub 后注册会话，在 hub 内存中保持连接状态（心跳 10 秒）。
- 在空闲时刻按游标认领该会话的事件，合并成一条 `<ao-events>` 消息，用 `sendMessage(…, {deliverAs:'followUp', triggerTurn})` 发出；有事件要求唤醒时才触发一轮。receipt 确认会话树中出现该批次后再 ack。
- 认领后长时间未 ack 的事件回退为待投递。
- **开场摘要**：会话连上时，hub 把离线期间发生的事整理成一段摘要：需要你决定的事排最前，其余只给数量和指针。摘要只显示，不触发一轮。

```xml
<ao-events batch="b_..." count="2">
  <event type="job.terminal" job="j_..." name="eval-NQ-qwen" exec="moon"
         state="failed" verdict="scheduler_only" failure="infra" attempt="1">
    <brief goal="在 4×4 矩阵上比较新方法与基线">节点故障：可以申请原样重跑</brief>
    <evidence>sacct State=NODE_FAIL node42</evidence>
  </event>
  <event type="matrix.progress" matrix="m_..." done="11" failed="1" running="4" total="16"/>
</ao-events>
```

### 11.4 任务（工作线）与多会话（D34、D35）

用户会同时开多个 pi（同一或不同文件夹），各推进一件事。会话的生命周期很短（`/new`、重启、`/fork` 都会换 ID），所以管理单位是**任务**：

```
任务（工作线）  例：复现 GRPO          持续几天到几周
  └ 交代单（批次）例：第一轮 4×4 评测
      └ 作业 / 矩阵
```

- **绑定**：每个会话最多绑定一个任务（`/ao task new <标题> [--worktree]`、`/ao task use <任务>`）。会话 ID 与任务的绑定记在 hub；resume 同一会话时自动恢复绑定；新会话进入一个有进行中任务的目录时，提示绑定。
- **归属与路由**：绑定任务后提交的作业，其 owner 是任务 ID；事件发给**当前绑定该任务的会话**。会话换了也不丢事件，重新绑定即可接上。未绑定任务时 owner 是会话 ID（适合临时查询）；提交 formal 作业时提示先建任务。
- **主驾驶唯一**：同一时刻一个任务只有一个主驾驶会话。另一个会话绑定时询问是否接管；接管后，先前的会话收到通知并变为只读观察，不再被唤醒。
- **视图范围**：状态栏、小部件、面板、`ao_inspect` 默认只看**本任务**；面板按 Tab 在“本任务 / 本项目 / 全部”之间切换。状态栏同时显示共享的集群占用（例如“集群 7/8（本任务 3）”）。
- **代码隔离**：同一文件夹并行多个任务时，`--worktree` 会建一个分支和工作目录（`git worktree add`），任务的项目目录即该 worktree。检测到两个任务的主驾驶会话位于同一工作树时提醒：并行改同一份代码会互相覆盖，也会让正式实验的 gate 失败。
- **通知与后台 agent**：飞书卡片标题带任务名（“[复现 GRPO] …”）；飞书话题、后台 agent 对话按任务划分（取代 §12.2 的“每个项目一个对话”、§14.3 的“每个委托一个话题”）。任务没有在线的主驾驶时，事件交给该任务的后台 agent 对话或进摘要；下次绑定时显示摘要。
- **资源**：8 个作业的上限由所有任务共享；提交被拒时说明各任务的占用。

### 11.5 EventBus

对外提供 `ao:v1` 通道：`capabilities | run | status | logs | stop | event.publish | timer.* | brief.* | forget`。`event.publish` 必须带 dedupeKey。

### 11.6 工作区视图：值守、对话、离开摘要（D36）

一个任务就是 ao-desk 的一个工作区：交代单 + 授权 + 还在进行的事 + agent 对话。hub 提供三个视图（gateway 方法，手机也可用）：

- **值守** `tasks.watch { task }` → 值守项列表 `{ id, kind, title, state, next, onTrouble?, progress?, ref }`。`kind`：`waiting`（待审批，`state = needs-you`，`onTrouble` 为超时策略）、`batch`（docs 批次，条目计数）、`matrix`（科研矩阵，格子计数）、`job`（其余进行中的作业：有 ETA 时 `next` 写预计完成时间，否则进度或已运行时长）、`monitor`（attach 的监控）、`timer`（下次触发时间）。批次与矩阵由包经 `HubPack.watchItems` 给出，并声明涵盖的作业 ID，内核不再单列。`onTrouble` 来自适用的授权，否则来自交代单。`tasks.list` 的每个任务另有 `approvals`（待审批数）和 `activity`（`idle` / `running` / `needs-you`；只查 hub 的表，不问 exec）。
- **对话** `agent_messages(task, role user|agent|system, text, card?, at)`：记录 `agent.ask` 与渠道话题里的问答、`agent.post` 的留言、系统行（主驾驶会话在场状态变化：“你离开了（闲置）”“你回来了”，以及授权新建、撤销），以及 agent 做了事的卡片——事件描述带 `card` 的都记（审批请求、依据授权的自动处理、授权用完、docs 批次开始与结束）。`agent.history { task, before?, limit? }` 分页读取；`agent.post { task, text }` 是用户发给任务 agent 的消息：后台 agent 启用时异步回答，否则留言进任务收件箱（`kernel.user.message`）并回一条系统说明。新消息以 `agent.message { task, message }` 推给订阅了全部或该任务事件的图形客户端，并经中继推给手机。
- **离开摘要** `tasks.away { task, since? }` → `{ since, until, entries: [{ icon: done|redo|wait|timer|fail, text, ref?, at }] }`。`since` 默认为对话里最近一次“离开”；内容是这段时间任务名下事件的中文描述（包经 `HubPack.describeEvent` 描述自己的事件，返回 null 表示不列，例如批次作业自己的结束由批次结束代表），末尾列出仍在等待的审批。超过 60 条时完成类合并成一行计数。

## 12. 后台 agent（agent 角色，pi-durable）（D21）

### 12.1 边界

- 只有 `src/agent-host/` 可以 import pi-durable，用 lint 规则强制；pi-durable 版本锁定，不用 `^`。
- 对系统其余部分只暴露一个接口：

```ts
interface BackgroundAgent {
  deliver(events: AoEvent[]): Promise<void>;          // hub 转来的事件
  answerApproval(id: string, decision: 'approved' | 'denied'): Promise<void>;
  ask(question: string, from: 'session' | 'feishu'): Promise<string>;   // 你的追问
  watch(): AsyncIterable<AgentUpdate>;                // /ao agent chat 查看对话
  checkpoint(): Promise<void>;                        // 迁移前停下
}
```

- agent-host 单独打包成一个 bundle，只在担任 agent 角色的机器上加载。moon 上的 exec 不带它。

### 12.2 对话组织

- 每个项目对应一个长期存在的 pi-durable 对话。每启动一个新 brief，就 reset 一次上下文，旧内容仍保存在存储中。
- 事件以 `submit({type:'input', requestId: event.id})` 提交：同一事件重复提交时，pi-durable 按 requestId 去重，所以“至少一次”的投递就变成了“恰好一次”的处理。
- 对话忙时新事件自动排队，设置 `followUpMode: "all"`，让排队的事件在下一轮一起处理。
- 系统提示只放稳定内容：项目的 `AGENTS.md` 或 `question.md` 摘要、moon 底线、本插件的权限边界、写报告的格式。brief 随事件一起提交。

### 12.3 工具（agent 能用的全部能力）

| 工具 | 作用 | 落点 |
|---|---|---|
| `ao_inspect` | 查看 job、矩阵、指标、日志片段 | 经 hub 转到 exec 的只读 RPC |
| `ao_read` | 读项目文件（只限 brief 的项目根，只读） | exec 的只读 RPC |
| `ao_ledger_append` | 向项目实验记录（默认 `EXPERIMENTS.md`）追加一段，带 `agent` 标记和证据指针 | exec，只能追加，只能写指定文件 |
| `ao_report` | 产出摘要、结果表、周报草稿，写到报告目录 | exec |
| `ao_request` | 申请需要审批的动作：重跑、停止、冒烟运行、运行白名单分析脚本 | hub 生成审批；工具调用会挂起（park），等审批结果作为信号送回后再继续 |
| `ao_notify` | 给你发飞书消息 | hub 发件箱 |
| `ao_note` | 在 brief 中追加进度说明 | hub |

- **没有**通用的 bash、write、edit 工具。agent 只能通过上表的工具影响外部。工具层是第一道过滤，最终判定在 hub 和 exec 上（§16.4），所以宿主放在哪台机器都不改变权限边界。
- 运行分析脚本也走 `ao_request`：脚本以普通 run 的形式在 exec 上执行，脚本路径必须在项目的白名单中。

### 12.4 值班令牌与迁移

- hub 的 `agent_duty` 表记录当前宿主和一个单调递增的令牌编号。agent 宿主每次连上 hub，都要用令牌换取事件；hub 只接受令牌编号最新的宿主的请求。
- `/ao agent move <机器>` 的流程：
  1. 旧宿主执行 `checkpoint()` 后停下，hub 令牌编号加 1；
  2. 通过 SSH 把 pi-durable 的数据库复制到新机器，并校验；
  3. 新宿主用新令牌启动，从记录的游标继续拉取。
  
  也可以选择 `--fresh`，在新机器上开一个新对话。
- 宿主要求：Node ≥ 22.19；存储在本地盘（启动时检测，发现是 BeeGFS 等网络文件系统就拒绝）；能访问 LLM API；有凭据。放在 moon 登录节点时，访问外网要走代理，存储要放在节点本地盘。

### 12.5 预算与护栏

| 护栏 | 默认值 |
|---|---|
| 每日模型调用花费上限 | 可配置；超出后只做规则处理，事件进入摘要 |
| 每个 brief 每日唤醒次数 | 48 |
| 单轮运行时长 | 20 分钟 |
| 连续失败 | 3 次后暂停 agent 并发飞书 |
| 不唤醒 agent 的事件 | `matrix.progress`、info 级别的完成通知，只进摘要 |

### 12.6 从终端 pi 使用

- `/ao agent chat`：查看后台对话（订阅 pi-durable 的对话视图），也可以直接向它提问。
- `/ao agent status`：宿主位置、在线状态、今日花费、待处理事件数。
- 在飞书中回复机器人消息，也能向后台 agent 提问。

### 12.8 工作区对话与工作区工具（W3，D37）

ao-desk 的工作区（design/workspace.md）= 一个任务。用户在工作区对话里说一句话就可以离开，后台 agent 继续做事。

- **投递**：`agent.post` 存下用户消息后发一条 `kernel.agent.post` 事件，只交给 `agent` 队列（不进 pi 的任务收件箱）。宿主离线时留在队列里，上线后认领；hub 回一条系统行“暂时不在线”。宿主在 `pumpOnce` 里把这类事件分出来，进该任务的**工作区对话**（每个任务一条 pi-durable 对话，chat 角色的模型），输入里带工作区概况（文件夹、用户在不在、有效授权、交代单）、上次以来的对话记录（含卡片与系统行）和新消息；requestId = 事件 ID，按 SeenDoc 去重。agent 设的提醒（`ws_timer` 的 followup / cron）到点时同样发 `kernel.agent.post` 叫醒它。
- **回答**：一轮结束时宿主把回答经 `agent.wsSay` 记进 `agent_messages`，hub 推 `agent.message` 给订阅的界面，并经中继密封推给手机；没能回答时记一条系统行。预算用完、唤醒次数到上限、宿主暂停时不调用模型，每天每种原因在对话里说明一次。
- **工具**（`src/agent-host/host.ts`，都经 `agent.ws*` 调 hub）：`ws_files`（列目录 / 读文字）、`ws_batch`（start / resume / redo；fields → JSON schema）、`ws_run`（submit 需 category / stop）、`ws_timer`（create / cancel，可带命令）、`ws_write`（只写 `<文件夹>/输出/` 或 `outputs/`）、`ws_brief`（read / propose），外加只读的 `ao_inspect`。
- **风险判定全在 hub**（`src/kernel/hub/agent-actions.ts`，宿主绕不过去）：

| 动作 | 风险 | 规则 |
|---|---|---|
| 列目录、读文件、读交代与授权 | read | 直接做；路径限工作区文件夹，或用户在对话里给过的绝对路径（或其至少两级的上级目录） |
| 开始 / 续跑批量处理、提交作业、设定时、取消定时 | spend | 用户在场（主驾驶在场或图形客户端在前台）→ 直接做；否则 cite 有效 → 直接做；否则走审批：先找授权（`docs.batch`、`submit.<类别>`、`timer.create`），有就用掉一次并记 `kernel.grant.used`，没有就发审批卡 |
| 只重做失败项 | reversible | cite 有效 → 直接做；否则审批（授权 `docs.redo`） |
| 停止作业 | irreversible | 只看授权 `stop`，否则审批；在场与 cite 都不算；只能停本工作区的作业 |
| 写文件 | reversible | 只写进输出目录，扩展名 txt/md/csv/tsv/json，≤ 2 MB；exec 按真实路径核对（拒绝指出去的符号链接），`wx` 打开，重名加“ (1)” |
| 提议授权 | 放宽 | 总是发研究类审批（只能在 pi / 桌面批，手机不能放宽）；批准后建授权并在对话里记一行 |
| 对外发送 | external | 暂无工具；以后的一律每次问 |

  **cite**：agent 引用一条用户消息（ID + 原话片段）。hub 核对：属于本任务、role 为 user、在窗口内（默认 30 分钟，`hub.agent.requestWindowMinutes`）、片段确实在原文里、这条消息还没被用来做过同一类动作。“是否正好是这件事”由模型判断（系统提示要求用户没有明确要求时不要 cite），hub 只核对能核对的部分，依据记为 `via = request:<消息 ID>`。
  提交作业即使在场或 cite 有效也照样过包的准入（无人值守的正式作业仍要审批）。所有执行都走 `hub.executeAction`——与审批通过、授权自动批准同一条路径——执行后在对话里记卡片：`job`、`timer`、`file`、`batch`（续跑；开始批次的卡片来自 `docs.batch.started` 事件），审批卡来自 `kernel.approval.request` 事件。
- **完成事件叫醒 agent（V2，D38）**（`src/kernel/hub/agent-wake.ts`）：hub 在路由事件时把与 agent 有关的结束事件变成一条 `kernel.agent.post`（`payload.notice` 为给 agent 的中文系统消息、`kind` 为 batch / job / approval / grant），与用户消息、提醒到点同一条路，宿主把它渲染成 `<ao-system-notice>` 放进工作区对话，并让它对照用户原来的要求接着做。
  - 归属：`hub.executeAction` 执行工作区动作（直接做、审批通过、依据授权）后登记返回的批次 / 作业 ID → 任务（`agent-work`），批次背后的作业记为“由批次代表”（`agent-cover`）。包经 `HubPack.agentNotice(event)` 认领自己的结束事件并给出 `{ ref, text }`，hub 只在 ref 是 agent 发起的对象时叫醒；docs 包在依据授权自动重做失败项时返回 null（等重做结束）。内核自己处理 `research.job.terminal`（ws_run 提交的作业）、agent 发起的工作区审批的答复（`action.ws` 为本任务；批准时附执行结果）、授权结束（只限用过工作区 agent 的任务）。
  - 防重复与防空转：通知的 dedupeKey 为 `agent-post:<源事件 ID>`；已经交给工作区 agent 的源事件（agent 的作业、批次作业的结束，agent 自己的审批请求与答复）在 `agent.claim` 时直接确认，值班对话不另跑一轮。没有用户新消息时连续自动叫醒最多 `hub.agent.maxAutoWakes` 次（默认 5，`agent-auto` 计数，`agent.post` 清零），到上限时在对话里记一行 `agent-paused` 卡片并通知一次。提醒到点不计入。宿主侧每日唤醒上限、预算、暂停照常生效（拒绝时说明“后台工作的结果通知没有交给模型”）。
  - 读结果：`ws_batch get`（`agent.wsBatch` → `HubPack.workspaceRead(task, 'batch', id)`）返回计数、字段和每份的状态与生效输出（含审阅修改；长字段截断，总长度默认 24000 字符，超出的计入 omitted），只能读本任务的批次。
- **产出（V3，D40）**（`src/kernel/hub/artifacts.ts`）：表 `artifacts(id, version, task, type, title, payload, note, at, path, batch)`，主键 `(id, version)`，payload 为 `{ content?, language?, chart?, table? }` 的 JSON；ID 为 `art_<ulid>`。对外形状与客户端共享包 `packages/artifacts/src/types.ts` 一致（`Artifact`、`ChartSpec`、`TableData`），`createdAt` 为第 1 版的时间，`versions` 为全部版本的 `{ version, at, note? }`。
  - 方法：`artifacts.list { task }` 返回每个产出的最新版本（按最近更新倒序，不带 content / chart / table）；`artifacts.get { id, version? }` 返回完整内容。两者在 remote-device 白名单里（手机只读）。新建与更新都推 `changed { kind: 'artifact', id }`，对话里记卡片 `{ type: 'artifact', artifact, version, title, artifactType }`。
  - 工具：`ws_artifact`（`op = create | update | list | get`）。create / update 走 `agent.wsAct`（`artifact.create` / `artifact.update`，gate 为 direct、风险 reversible），在 hub 里先核对：图表的 kind、每个 series 与 x 等长且为有限数、scatter 的 x 为数字、y.min < y.max；表格的列 key 唯一、行以列 key 为键（值转成文字 / 数字 / null）、最多 5000 行 100 列；每版序列化后 ≤ 1 MB；同工作区同类型同名不能重复 create（提示用 update）。list / get 走只读的 `agent.wsArtifacts`。执行经 `hub.executeAction`：先存版本，再用 `docs.files.write` 动作写副本到 `<文件夹>/输出/`（doc → .md，html → .html，code → 按 language 或 filename，table → 带 BOM 的 .csv，chart → .chart.json；exec 侧扩展名白名单随之放宽到这些类型，ws_write 在 hub 侧仍只许 txt/md/csv/tsv/json）。新建按不覆盖规则（重名加序号）；更新以 `replace` 原子替换这个产出上一版记录的路径。副本写不成时产出保留，结果带 `fileError`。
  - 文件产出（D43）：类型 `file`，payload 为 `{ file: { name, mime, size }, source }`，字节存在同一行新增的 `data BLOB` 列（迁移只加一列；`list` / 版本核对只读不含 data 的列）。`source.kind` 为 `path`（工作区文件夹里已有的文件）或 `docx` / `xlsx` / `pptx`（引擎生成，source 存 Markdown / 工作表 / 幻灯片，update 不给内容时沿用）。ws_artifact create 的 `type` 多了 `docx | xlsx | pptx | file`，前三种存为 file。生成器在 `src/kernel/hub/office/`：`zip.ts`（本地文件头 + 中央目录，deflateRaw，CRC-32 查表，UTF-8 文件名；附测试用的解包）、`opc.ts`（内容类型、根关系、文档属性）、`markdown.ts`（GFM 子集的块解析）、`xml.ts`（转义、行内 Markdown、标签平衡检查）、`docx.ts`、`xlsx.ts`、`pptx.ts`；生成后 > 8 MB 拒绝。生成的文件副本经 `docs.files.write { encoding: 'base64' }` 写到 `输出/<标题>.<扩展名>`（exec 侧 docx / xlsx / pptx 只接受 base64 写入），更新时 replace 自己的副本。`path` 来源：hub 先按工作区文件夹解析并拒绝越界，再调 `exec.fileReadBase64 { project, path, maxBytes }`（研究包 exec，与 `exec.fileRead` 同样的 `resolveInProject` 真实路径检查，超过上限不读直接报错），走工作区所在的 exec（中继链路自动分段、ssh 为普通 JSON 行）；不写副本，`path` 即给定的相对路径。`artifacts.get` 带 `file.data`（base64），`list` 不带；agent 的 `agent.wsArtifacts` get 不带字节，生成的文件把来源放在 `content`。对话卡片另带 `fileName / mime / size`。
  - 自动表格：`AgentWake` 在发出批次结束的通知之前调用 `hub.beforeNotice` → `HubPack.resultTable(task, kind, ref)`；docs 包用批次的输出 schema 生成列（第一列“文件”，`x-column` 或 `title` 作列名，number / integer 为数字列）、成功条目（含审阅修改）为行。同一批次已有产出时生成新版本（`byBatch`）。通知末尾附上产出 ID 与“不要再做一份同样的表格”；到连续叫醒上限不再叫醒时产出照样生成。用户自己开始的批次不生成。
- **代理（V2）**：pi-ai 的每个请求接受 `options.fetch`；pi-durable 的 stream 设置会进检查点、不能放函数，所以宿主把 `Models` 包一层（`src/agent-host/net.ts`），只给 agent 的模型请求注入 `fetchVia(() => process.env.AO_PROXY)`，不改全局 fetch。daemon 把 `config.proxy` / `setup.proxy.set` 的设置放在 `AO_PROXY`（独立 agent 角色同样按本机 `config.proxy` 设置）。`proxyFetch` 的响应体改为流式交出（SSE 边到边读），并解开 gzip / deflate / br。
- **模型**：pi-ai 内置 deepseek、moonshotai(-cn)（Kimi）、qwen-token-plan(-cn)、zai / zai-coding-cn（智谱）、minimax-cn 等 provider，key 取各自的环境变量；内置目录里没有的 OpenAI 兼容服务用 `hub.agent.providers`（`createProvider` + `openai-completions`）注册。没有配置 `hub.agent.models` 时，hub 下发的宿主配置借用 `docs.models.set` 设的模型（provider 名 `ao-docs`，key 仍在宿主环境变量 `AO_LLM_API_KEY_<厂商>` 里，不随配置下发）。

### 12.9 插件（D44；ao-desk design/plugins.md §3 C1、C2）

插件是一个目录（`plugin.json` + `skills/`、`tools/`、`schemas/`、`templates/`、`data/`）。与 V4 的扩展是两回事：扩展是内置包的开关（`extensions.*`），插件是可以单独安装、按工作区启用的内容（`plugins.*`）。代码在 `src/kernel/plugins/`（内核模块，不依赖领域包）：

- `manifest.ts`：清单类型与严格校验（hub 安装 / 加载时、exec 运行前各做一次）。路径一律是插件目录内的相对路径，按真实路径检查符号链接；工具名 snake_case 且唯一；`run` 为 `{ python, deps?, python_version? }` 或 `{ node }`，`deps` 只接受包名加版本约束（不能以 `-` 开头，免得变成 uv 的选项）；`input` 必须是 `type: object` 的 JSON Schema；`gates` / `triggers` 只保存（P3）。`pluginFiles(dir)` 给出文件清单与内容哈希（跳过 `.git`、`node_modules`、`__pycache__`、`*.pyc`；总量 ≤ 64 MB、≤ 2000 个文件），hub 与 exec 用同一算法核对。agent 里的工具名 `agentToolName(id, tool) = <id 的 - 换成 _>__<tool>`（≤ 62 字符，各家模型 API 都接受；id 不含 `_`，所以不会撞名）。
- `store.ts`（hub）：`PluginStore`。内置插件来自 `HubConfig.plugins.builtinDirs`（daemon 传 `runtimePaths().pluginsDir`：bundle 的 `plugins/`，开发时仓库的 `plugins/`；`scripts/build.mjs` 把仓库 `plugins/` 整体复制到 `dist/plugins/`）；安装的在 `<home>/plugins/<id>/<version>/`，同 id 优先于内置。安装源：绝对路径目录、`.zip`（`office/zip.ts` 的 `unzip`，拒绝 `..` 与绝对路径条目，≤ 64 MB）、git 地址（`git clone --depth 1`，120 秒超时）。先在临时目录复制并再次校验，再原子改名到位，删掉同 id 的旧版本。启用记录在 `plugin_tasks(task, plugin, settings, at)`（`CREATE TABLE IF NOT EXISTS`，不占迁移序号）。
- `runtime.ts`（exec）：`PluginRuntime`，方法 `exec.plugin.status { plugin, hash }`、`exec.plugin.put { plugin, hash, upload, files: [{ path, data(base64) }], done? }`（分批写进 `.up-<upload>/`，done 时按哈希核对后改名为 `<exec home>/plugins/<id>/<hash>/`）、`exec.tool.run`。daemon 把这三个方法并进 exec 的 handler 表，所以本地 exec、ssh bridge、中继执行节点都有；hub 端 `ensureOn(exec, id)` 每个（exec, 哈希）只上传一次（并发运行共用一次上传；exec 上目录丢了会重传重试一次），每批 ≤ 4 MB 原始字节，中继链路按 `CHUNK_CHARS` 再分段。
- **运行**：Python → `uv run --no-project --quiet [--python v] --with dep… python <file>`（uv 先找 PATH、再找 `<home>/bin/uv`；`UV_CACHE_DIR=<home>/cache/uv`，`UV_PYTHON_INSTALL_DIR` 默认 `<home>/python`，都在 home 下，不改系统环境）；Node → exec 配置的 node。子进程在 POSIX 上是新进程组的组长，超时 `kill(-pid, SIGKILL)` 杀整棵树（Windows 用 `taskkill /T /F`）。stdout ≤ 8 MB，解析整段或最后一个非空行为 JSON；退出码非 0、超时、输出不合 `output` schema（typebox/schema 校验）时 `ok: false`，output 仍带回；stderr 全文（≤ 1 MB）写日志文件，返回末尾 4000 字节。环境变量白名单 + `UV_*` + `AO_WORKSPACE` / `AO_PLUGIN_DIR` / `AO_SETTINGS`；`AO_PROXY` 是 URL 时转成 `HTTPS_PROXY` 等给 uv 用。hub 调 `exec.tool.run` 的 RPC 超时为工具超时 + 120 秒（首次运行装依赖），宿主的 `agent.wsAct` 超时相应放宽到 65 分钟。
- **工作区 agent**：`agent.wsInfo` 多 `plugins`（每个工具的 agent 名、标题、说明、input schema、风险）与 `pluginPrompt`（插件一览 + always 技能全文，总长 ≤ 12000 字符，超出截断并提示用 ws_skill 读；其余技能列出 plugin / file / when）。宿主把所有见过的插件工具登记在同一个扩展 `ao-plugins` 里（注册表 install 原地替换），每次唤醒工作区对话时用 `conv.configure({ extensions: [ao-tools, ao-workspace, ao-plugins], tools: [...工作区工具, ...本工作区启用的插件工具] })` 只开放本工作区的那些（工具集合没变就不提交）；`ao-plugins` 的提示段按对话所属工作区渲染 `pluginPrompt`。工具调用 → `agent.wsAct { kind: 'plugin.tool', plugin, tool, input }`：hub 核对已启用、工作区有文件夹、输入符合 `input` schema；`read` / `compute` 的 gate 为 direct，`write` 的 gate 为 spend（风险 reversible；在场或 `_cite` 有效 → 直接做；否则授权 `plugin.write`，否则审批卡）。执行在 `executeAction`（`type: 'plugin.tool'`），与审批通过、授权自动批准同一条路径；工具失败时 `wsAct` 返回 `failed`，文字带错误与 stderr 末尾。compute / write 在对话里记 `{ type: 'plugin-tool', plugin, tool, ok, durationMs }` 卡片。`ws_skill { op: read | list }` 读启用插件里清单声明过的技能文档（`agent.wsSkill`）。
- **权限**：`plugins.list / get` 在 remote-device 白名单里；`install / remove / enable / disable` 在 hub 的 handler 里要求本人级调用方（`isOwnerLevel`，手机 -32003）。电脑离线时插件工具与其他查询一样返回 -32005（不排队：工具调用是同步的）。
- **限制**：不自动下载 uv；执行节点上旧哈希目录不清理；`gates` / `triggers` 没有行为；插件工具不进离线队列；内置插件的文件哈希每个进程算一次（升级 bundle 后重启 daemon 生效）。

### 12.10 读资料、带来源的抽取与模板填写（D45；ao-desk design/plugins.md §3 C3、C4）

- **内置插件 `plugins/core-docs/`**：`doc_read`、`doc_inventory`、`xlsx_fill`、`docx_fill`、`xlsx_read`（Python，uv 按清单装固定版本的 PyMuPDF / openpyxl / python-docx / python-pptx / docxtpl）。公共部分 `tools/aocommon.py`：stdin JSON → stdout JSON（失败为 `{"error"}` + 退出码 1），日志只写 stderr；路径按真实路径限制在 `AO_WORKSPACE` 内，填写结果只写 `输出/` 或 `outputs/`、不覆盖。PluginStore 的 `defaultEnabled`（daemon 传 `['core-docs']`）让每个工作区第一次用到插件时自动启用一次（`plugin_defaults` 表记下，停用后不再自动启用）。
- **不做本地 OCR**：扫描页 / 图片渲染成 PNG 或 JPEG（约 150 dpi，长边 ≤ 1600 px，≤ 约 1.5 MB）缓存在工作区 `.ao/pages/`；靠多模态模型读。工作区 agent 调 `core_docs__doc_read` 时，`WorkspaceActions` 对插件输出里 `pages[].image.path` 的图片经 `exec.fileReadBase64` 读出字节附上（≤ 8 张、8 MB），宿主在当前模型 `input` 含 `image` 时把它们作为图片内容交给模型（`docReadOutput`）。
- **批量处理的读取**（`src/packs/docs/reader.ts`、`pytool.ts`）：txt / md / docx 仍用引擎自带的提取；pdf / 图片 / xlsx / pptx 由 ao-batch 在执行节点上直接运行 bundle 里的 `plugins/core-docs/tools/doc_read.py`（以文件所在目录为工作区；uv 先找 `AO_UV`、PATH、`<home>/bin`、`~/.local/bin`，缓存 `<home>/cache/uv`，与 `exec.tool.run` 共用）。ao-batch 是独立进程、不经 hub，所以不走 P1 的哈希同步。用户消息按页分段（`[第 N 页]` / `[工作表 X]`），扫描页插入图片部分（每份 ≤ 30 张）；模型 `vision` 不为 true 时这份直接失败（`errorKind: 'vision'`）。
- **来源**（`src/packs/docs/sources.ts`）：`x-source` 字段在发给模型与校验时换成 `{ value, source: { page, quote } | null }`；通过后拆回值，来源存 `ItemResult.sources`。核对：NFKC + 去空白后在所引页的文字里找，找不到再找其他文字页（改正页码），都没有时若相关页是图片页为 `null`，否则 `false`。`docs.batch.get` 的条目带 `sources`（审阅改过的字段除外），`ws_batch get` 带摘要，结果表（`ResultTable.sources` → `TableData.sources`）带平行的单元格来源。
- **模型接口格式**（`src/packs/docs/llm.ts`、`models.ts`）：`chatJson` 按 `api` 构造请求与解析回复（chat-completions / responses / anthropic-messages），图片为统一的 `ContentPart`；JSON 提取容忍代码块与前后说明文字（取第一个能解析的配平对象）。厂商决定 `api` 与 `vision`：内置预设固定，用户自定义厂商在 `docs.customProviders`（`docs.models.providers.save / remove`），选中的模型 `docs.model` 只记 `{ provider, model }`（另存解析结果便于人读），读取时以厂商为准；旧版 `custom` + baseUrl 读取时迁成 id 为 `custom` 的自定义厂商。agent 宿主（`agent-host/providers.ts`）把 `api` 映射到 pi-ai 的 `openai-completions` / `openai-responses` / `anthropic-messages`（Anthropic 的 baseUrl 去掉末尾 `/v1`，pi-ai 自己加），`vision` 时 `input: ['text', 'image']`。
- **还没做**：续跑沿用批次创建时的模型（换了能看图的模型后要新建批次才生效）；LibreOffice 重算的路径在本机没有 LibreOffice，未实测；单位统一换算留给领域插件。

### 12.11 pi 工具集（D46）

动机：工作区 agent 原来只有约 8 个窄工具（`ws_files` 读 ≤ 32k 字符、`ws_write` 只能新建、命令只能当作业提交、没有 edit / grep / find / web），一轮最多 24 个回合，模型借用不带 thinking 的 docs 批处理模型，明显不如终端里的 pi。D46 给它 pi 的完整工具集，并保留常驻的安全模型。

**位置**。agent 宿主在 hub 上（常是服务器），文件在工作区所在的 exec 上（`workspaceExec(task)`）。所以工具不碰宿主的文件系统：
- exec 侧原语（`src/kernel/exec/agent-tools.ts`，并入 exec 的方法表，与科研包、docs 包、插件运行时同一张表）：`exec.agent.fs.stat / read（offset、length ≤ 4 MB，base64）/ write（原子、mkdir -p、可追加，≤ 16 MB）/ mkdir / list / find / grep`，`exec.agent.shell.start / poll / kill`。每个调用都带 hub 给的 `roots`，exec 按真实路径（符号链接、`..`）再核对一次；预期内的失败返回 `{ ok: false, code, message }`。命令用 bash（Windows 上 Git Bash，没有时 cmd.exe），POSIX 上独立进程组，超时或 kill 时结束整个进程树；输出在 exec 上最多积压 1 MB，由 poll（长轮询 ≤ 20 秒）分块取走，因此本机、ssh bridge 与中继链路（分段帧）都一样工作。
- hub 侧（`src/kernel/hub/agent-tools.ts` 的 `WorkspaceTools`，经 `agent.wsFs / wsShell / wsWeb`）：解析路径（相对路径按工作区文件夹；只允许文件夹与 `hub.agent.extraRoots`；按文件夹写法区分 posix / win32）、bash 策略与审批、web；写、改、命令与 web 在对话里记 `{ type: 'tool', tool, … }` 卡片。
- 宿主侧：`WsExecEnv`（`src/agent-host/exec-env.ts`）实现 pi-durable 的 `ExecutionEnv`，由 `HarnessOptions.env` 按对话构造（只有 pi 模式的工作区对话有）；pi-durable 自带的 `read` / `edit` / `write` 直接跑在它上面（read 的分段与按行扫描：≤ 8 MB 的文件一次取回缓存，更大的按 4 MB 一段读，≤ 128 MB 可按行扫描）。`bash`、`grep`、`find`、`ls`、`web_search`、`web_fetch` 在 `src/agent-host/pi-tools.ts`。没有用 pi-coding-agent 的工具工厂：宿主跑在 pi-durable 上（工具是 pi-durable 的 `ToolRegistration`，可挂起、可持久），而 pi-coding-agent 不在 agent 宿主的依赖里（`AGENT_PACKAGES`）。

**bash 的审批**。`agent.wsShell start` 时 hub 分级（`shell-policy.ts`，词法拆分 `; && || | &`、展开 `bash -c` 与 `$( )`、跳过 `env` / `nohup` / `timeout` 等前缀）：在场按 `toolPolicy.bashPresent`（默认 allow），不在按 `bashAway`（默认 ask-risky；还有 ask-all、allow、deny）。需要审批时发运维审批（动作 `shell.allow { ws, command, cwd, reasons }`，风险 irreversible，超时按交代单或默认拒绝）：有授权 `shell.risky` 时当场批准；否则返回 `{ status: 'approval' }`，bash 工具像 `ao_request` 一样挂起在审批信号上（最长 24 小时）。批准后工具带着审批 ID 再调 start，hub 核对审批属于本工作区、命令逐字相同、已批准、没用过（每个审批只运行一次）；拒绝或过期时工具返回错误，提示不要换写法绕过。这类审批不再作为结果通知叫醒 agent（它正挂起等这个答复），也不让值班对话另跑一轮。

**web**。在 hub 上执行（`src/kernel/net/web.ts`），`fetchVia` 走出站代理。抓取：http(s)、≤ 5 MB、20 秒、手动跟随 ≤ 5 次重定向，每一跳先解析域名，拒绝回环、私网（含 100.64/10、198.18/15）、链路本地（含 169.254.169.254）、组播、IPv6 ULA / 链路本地、映射的 IPv4 与 `localhost` / `*.local` / `*.internal`；经代理且本机解析不了时放行给代理解析。已知局限：检查与连接之间的 DNS rebinding。HTML 转文字优先 `<main>` / `<article>`，保留标题（`#`）、列表、表格（`| a | b |`）、链接（`[文字](绝对地址)`）。DuckDuckGo 解析 `html.duckduckgo.com` 的 `.result__a`（`uddg` 跳转参数解码）与 `.result__snippet`，跳过广告；202 / 验证页给出明确错误。

**模型与 thinking**。`hub.agent.model { provider, model, baseUrl?, thinking }`（`src/runtime/agent-model.ts`）：没有 provider 时沿用 docs 模型（`ao-docs`）；`hub.agent.providers` 的 id 直接用；docs 的厂商（预设与用户自定义的，经 `DocsHubPack.resolveModel`）注册成 `ao-agent`（接口格式、vision、请求头与 key 同 docs；chat-completions 按厂商设 `thinkingFormat`：deepseek、qwen、zai）；docs 不认识的当作 pi-ai 内置 provider。`hub.agent.models`（按角色的完整配置）仍然优先。thinking 不写时宿主按模型目录的 `reasoning`（自己登记的模型按名字认出常见推理模型，或写 `reasoning: true`）默认 medium，否则 off；工作区对话每次唤醒时核对工具集、模型与 thinking，变了就 `configure`。网关 `agent.model.get {}` → `{ provider, model, thinking, thinkingAuto, reasoning, inherited, tools, legacy?, error? }`，`agent.model.set { provider?, model?, baseUrl?, thinking? }`（null 清除）写 config.json，并经 `host.reconfigure` 让在线的宿主用新配置重启（返回 `applied`）；两者是本人级（主设备可以，手机不行）。pi 模式一轮最多 80 个回合；自己登记的模型默认 128k / 16k。

### 12.12 交付关卡、规则记忆、监测与触发（D47；ao-desk design/plugins.md §3 C6–C8）

**交付关卡**（`src/kernel/hub/gates.ts`）。产出的每个版本多三列（迁移）：`status`（新版本写 `draft`；关卡之前的行为 NULL，读出时视为 `delivered`）、`gates`（最近一次关卡报告）、`delivery`（`{ at, by, overridden?, tags? }`）。交付入口三个：`ws_artifact deliver`（WsAction `artifact.deliver`，direct）、create / update 的 `deliver: true`（先存版本再交付）、客户端 `artifacts.deliver { id, override?, tags? }`（本人级）。交付时取本工作区启用的插件里 `on` 匹配的关卡：`deliver` 匹配一切，`deliver:<键>` 的键是产出类型、文件扩展名、Office 来源（docx / xlsx / pptx）或交付时的 tags。工具关卡经 `PluginStore.runTool` 在工作区所在的 exec 上运行，输入 `{ artifact: { id, version, type, title, status, path?, file?, source?, content?, table?, chart?, tags? }, workspace, gate }`；模型关卡把清单 Markdown 与产出文字（表格转 TSV、Office 来源、文字类文件的字节；二进制只给文件名）交给 agent 宿主的 `host.complete`（triage 模型，一次性补全，不进对话，预算用完时拒绝），从回答里取第一个 JSON 对象。输出统一为 `{ passed, items: [{ id, title, passed: true | false | null, detail?, evidence? }] }`；有任何一项 false 即不通过；检查出错（工具失败、形状不对、没有模型）按不通过并带 `error`，不悄悄放行。拦截的关卡不通过时不交付：agent 拿到 failed 与逐项原因（改了再交）；同时 hub 发运维审批“仍然交付「X」？”（动作 `artifact.deliver { id, version, override: true }`，同一版本只发一张，不接受授权自动批准），批准时沿用那份报告、记 `overridden`；审批里的版本已被新版本取代时拒绝执行。对话里每次交付一张 `gate` 卡片；用户不在且有不通过的关卡、又没有发审批时通知一次。

**规则记忆**（`src/kernel/hub/rules.ts`，表 `rules`）。`{ id, task | null, plugin?, text, scope?, reason?, source { kind, messageId? }, status: proposed | active | disabled | rejected, createdBy, approval? }`。agent 用 `ws_rule propose`（WsAction `rule.propose`）→ 存为 proposed，发运维审批（动作 `rule.accept`，7 天，不走授权，答复不叫醒 agent），对话里一张 `rule` 卡片；批准 → active；拒绝或过期（`approval.answered` 信号）→ rejected。`rules.answer { id, accept, text? }` 与审批卡同步（有待批的审批就走审批的回答路径）。系统提示：`WorkspaceInfo.rulesPrompt`（本工作区的 + 全局的 + 启用插件的 active 规则，≤ 4000 字符），宿主把它和插件说明放进同一个 `ao-plugins` 提示段，每次唤醒刷新。权限：规则不放宽风险，手机可以 list / answer / 停用；新建、改文字或范围、重新启用、删除只限本人级（`rules.update` 在 hub 侧判断）。

**监测与触发**（`src/kernel/hub/triggers.ts`，表 `triggers`）。触发器 `{ id, task, plugin?, declId?, title, kind, watch, say, everyMs, status: active | paused, lastCheckAt, lastFiredAt, lastError, fires }`，状态（快照、上次数据、ETag、正文哈希、待处理的唤醒事件）存在 `state` 列。插件清单里的触发器在每个启用它的工作区各物化一行（ID 由任务、插件、声明 ID 哈希得出；清单变了同步；停用插件后删除；只能暂停）。hub 的 tick 里检查到点的触发器（同一个不并发，不阻塞 tick）：
- glob：新的 exec 原语 `exec.agent.fs.snapshot { path, roots, pattern, known }` 在执行节点上遍历、对与上次大小和时间不同的文件算 sha256（≤ 64 MB；不跟随符号链接），只回传 `{ path, size, mtimeMs, hash }`，内容不过中继；与上次比出新增 / 修改 / 删除，只 touch 不算；电脑离线时跳过，上线后的第一次与离线前比较。
- tool：插件的 read / compute 工具，输入 `{ trigger, previous, workspace }`，输出 `{ changed, summary, data? }`，data 存起来下次作为 previous。
- url：`webPoll`（`src/kernel/net/web.ts`）带 If-None-Match / If-Modified-Since，304 为没变；否则按可读文字的哈希比较，摘要列出新增的行；SSRF 规则同 web_fetch，走出站代理；间隔不少于 1 小时（默认 6 小时）。
第一次检查只建基线。触发时：对话里 `trigger` 卡片；`AgentWake.wakeFor` 以 `kernel.agent.post`（payload.notice = “[触发] 标题：摘要” + say）叫醒工作区 agent，计入没有用户消息时的连续自动叫醒上限（宿主照常计每日唤醒上限与预算）；同一变化（签名相同）只触发一次；事件对 agent 还没处理完（`deliveries` 为 pending / claimed）时不再检查这个触发器，之后的变化在下一次检查里合并成一条。没有工作区 agent 时改为通知用户。

**取舍**。关卡、规则、触发器都只用已有的审批、通知、唤醒路径，没有新的推送通道；模型关卡借用 agent 宿主（宿主离线时模型关卡不通过）而不是在 hub 里另接模型；`host.complete` 的花费不计入宿主的每日花费统计（只在调用前检查预算）。文件监测按轮询而不是文件系统事件：中继电脑、ssh 机器与本机一套做法，代价是最长一个间隔的延迟。

### 12.13 修改已有文档与数据集（D48；ao-desk design/plugins.md §3 C5、C9）

**Word 修订**（`plugins/core-docs/tools/docx_revise.py`、`docxrev.py`）。不引入新的 Python 依赖：python-docx 1.2 打开文档，修订直接改 OOXML（lxml 元素），批注部件（`comments.xml`、关系、内容类型）用 python-docx 1.2 的 `Comments.add_comment` 建，范围标记自己放。步骤：
1. 遍历正文段落（`p<n>`，与 doc_read 编号一致）、表格单元格里的段落（`t<表>r<行>c<列>p<段>`，按 XML 的 `w:tc`，不重复合并单元格）、正文内容控件（`sdt<n>p<段>`），同时维护标题栈（样式名 Heading N / 标题 N、样式或段落的 `outlineLvl`）。
2. 段落的可见文字 = 段落里（含 `w:hyperlink`、`w:ins`、`w:smartTag`、`w:customXml`、`w:fldSimple`、`w:sdt`）各 `w:r` 的文字，`w:del` / `w:moveFrom` 不算；`w:tab` 为 `\t`，`w:br` 为 `\n`，其他非文字内容为占位符 U+FFFC（匹配跨不过去，避免删掉半个域代码或图片）。
3. 找到匹配后：把这个段落里含多个内容元素的 run 拆成每个 run 一个内容元素（格式照抄，丢掉 `lastRenderedPageBreak`），再在匹配的起止字符位置把文字 run 切开；范围内的 run 移进 `w:del`（相邻的同父 run 共用一个 `w:del`），`w:t` 改为 `w:delText`、`w:instrText` 改为 `w:delInstrText`；新文字的 run（复制第一个被改 run 的 rPr，去掉 rPrChange）放进 `w:ins`，紧跟最后一个 `w:del`（纯插入时跟在插入点前一个 run 后）。
4. 只标真正不同的部分：find 与 replace 的共同前缀、后缀，按词边界（ASCII 字母数字、`.`、`%` 不从中间切）后退。
5. ID：从文档里已有 `w:id` 的最大值加一开始编（修订与批注范围分开编号也不冲突）；同一次调用里所有修订共用一个 UTC 时间。
6. 多处匹配按“段落顺序、位置”倒序应用，前面的位置不受影响；每处应用前重新核对原文。

`docx_changes` 反向读：`w:ins` / `w:del`（段落标记的修订、`rPrChange` / `pPrChange` 算 format）与批注（批注范围里未删除的文字为 anchor）。doc_read 的 Word 读取改用同一套可见文字（接受修订后的样子），修订稿可以继续 doc_read → docx_revise。

**Excel 修改**（`xlsx_patch.py`）沿用 xlsx_fill 的单元格解析与合并单元格规则；另开一份 `data_only` 的工作簿取公式的缓存结果作为 `old_value`。修改记录里的公式文字按字符串保存（`data_type = 's'`），不在记录表里计算。

**评审意见**（`review_parse.py`、`review_reply.py`）：解析与排版都是确定性的；处理意见的内容由 agent 给（工具不判断采纳与否）。

**数据集**（`src/kernel/datasets/schema.ts`、`store.ts`）。登记表在 `hub.db`；每个数据集一个 SQLite 文件（`rows(_id INTEGER PRIMARY KEY, _updated, <每列一个 SQL 列>)`，number 为 REAL、bool 为 INTEGER、text 与 date 为 TEXT；主键列建唯一索引）。列名以双引号转义作标识符，值全部参数化；where 只接受已声明的列与固定运算符（`= != > < >= <= like in`），orderBy 只接受列名与方向——模型给不出 SQL 片段。upsert 与导入在一个事务里，任何一行不合格都回滚；有主键时按主键查已有行再 UPDATE（只改给出的列）或 INSERT。stats 在 JS 里算（取出该列的值排序，线性插值分位数）。插件数据集由 `HubService.syncDatasets()` 在启动、安装、启用时建立（`PluginStore.declaredDatasets()`：安装的插件，或在某个工作区启用了的内置插件），清单变了只补列、更新标题与 agentWritable，不删列。

**agent 动作**：WsAction `{ kind: 'dataset', op, … }`；读为 direct，写为 spend（授权映射 `dataset.write`，facts `{ dataset, op }`）；`agentWritable` 的插件数据集写入为 direct。hub 执行时（`#datasetAction`）先 `syncDatasets()`，写入后推送 `changed { kind: 'dataset' }`，`resultCard` 给 `dataset` 卡片。宿主的 `ws_dataset` 自己渲染结果（查询为 `|` 分隔的表格、stats 为一行摘要加分组），不走通用的 1500 字符 JSON 摘要。

**取舍**。修订只在测试里按 XML 结构核对（标准元素与属性、ID 唯一、批注部件齐全），没有在 Word / WPS 里实际打开；页眉页脚、脚注、文本框里的文字不在修改范围内；跨段落的 find 不支持（报 not_found 并提示）。数据集不做表结构的删列与改类型（插件升级只加列）；导出不带 BOM（由客户端保存时加）。

### 12.7 LLM 参与点与模型可替换（D30）

**系统中只有以下几处调用 LLM，其余全部是确定性代码：**

| # | 参与点 | 谁调用 | 角色名 | 典型要求 |
|---|---|---|---|---|
| 1 | 终端 pi 本身（和你一起工作、away 时自主写代码） | pi coding agent | `session` | 由 pi 自己的模型选择决定 |
| 2 | 事件诊断：unknown 失败、告警、交接后的失败处理 | 后台 agent | `triage` | 读日志、读指标、可靠地调用工具 |
| 3 | 实验记录：向 EXPERIMENTS.md 追加诊断与进度 | 后台 agent | `ledger` | 写作简洁、准确引用证据 |
| 4 | 报告：早报与周报润色、目标对比的差距解释、复现报告 | 后台 agent | `report` | 长文写作 |
| 5 | 问答：`/ao agent chat`、飞书里的追问 | 后台 agent | `chat` | 响应快 |
| 6 | L3 探索规划：从探索范围中挑选下一批组合 | 后台 agent | `explore` | 推理较强 |
| 7 | 长对话压缩（pi-durable 的 compaction） | pi-durable | `compaction` | 便宜即可 |
| 8 | 项目自带的 LLM 工具，例如 `prose_check --llm` | 项目 | — | 由项目自己配置 |

不调用 LLM 的部分包括：执行与判定、失败分类、矩阵补位、阶段推进、阈值告警、时限预警、资源检查、路由、规则版早报和周报、飞书发送、审批。LLM 不可用时，这些照常运行；早报和周报退回规则版，需要诊断的事件进入摘要等你处理。

**模型配置：按角色设置，可以随时更换**

```jsonc
// hub 配置（由 hub 下发给 agent 宿主）
"models": {
  "default": { "model": "anthropic/claude-sonnet-x", "thinking": "medium" },
  "roles": {
    "triage":     { "model": "anthropic/claude-sonnet-x", "thinking": "medium" },
    "ledger":     { "model": "openai/gpt-x-mini" },
    "report":     { "model": "anthropic/claude-opus-x", "thinking": "high" },
    "chat":       { "model": "openai/gpt-x-mini" },
    "explore":    { "model": "anthropic/claude-opus-x", "thinking": "high" },
    "compaction": { "model": "openai/gpt-x-mini" }
  },
  "fallback": ["openai/gpt-x", "local/qwen-x"],      // 主模型出错或额度用完时依次尝试
  "night": { "roles": { "triage": { "model": "openai/gpt-x-mini" } } },  // 自主窗口内的覆盖（可选）
  "session": { "away": "anthropic/claude-sonnet-x" }  // 终端 pi 进入 away 时切换的模型（可选）
}
```

（模型名只是占位，实际值来自 agent 宿主上 pi-ai 可用的模型列表。）

- **一处配置，全部生效**：所有模型都以 `provider/model` 加 thinking 等级描述，经 pi-ai 的模型注册解析。云端 API、OpenRouter、自建的 OpenAI 兼容服务（例如 llama.cpp、vLLM）都按 provider 接入。凭据只在 agent 宿主上。
- **在不同角色之间切换模型，不打乱值班对话**：
  - 值班主对话（§12.2）固定使用 `triage` 角色的模型，保证上下文和提示缓存连续；
  - `report`、`explore`、`ledger` 这类重任务作为 pi-durable 的子对话或子任务运行，各自使用自己角色的模型，结果再交回主对话；
  - `chat` 是一个独立对话，你随时提问都不会打断值班。
- **更换方式**：
  - `/ao agent model <角色> <provider/model> [--thinking <等级>]`；
  - 直接编辑 hub 配置；
  - 在飞书中让机器人列出当前模型，但更换只能在终端进行。
  
  更换在**下一次运行**生效，不影响正在进行的一轮。切换前会校验三件事：该模型在宿主上可用、支持工具调用、能看图（如果该角色需要读曲线图）。任何一项不满足就拒绝切换，并说明原因。
- **终端 pi 的模型**：仍由 pi 自己管理（`/model`、Ctrl+P）。扩展只做一件事：配置了 `session.away` 时，进入 away 用 `pi.setModel()` 切换，`/ao back` 时切回原来的模型。
- **项目自带的 LLM 工具**：由项目配置。项目声明了模型参数（例如环境变量）时，适配器可以在 `reportCheck` 中传入 `models.roles.report`；没声明就不干预。
- **回退**：主模型报错、超时或额度用完时，按 `fallback` 依次尝试；全部失败时，本轮放弃，事件留在队列中，并发飞书通知。回退不会绕过权限和预算。
- **留痕**：决策日志、实验记录的 agent 标记、报告页脚，都记录“哪个模型、哪个 thinking 等级、哪一轮”做出的判断。换模型后，你仍能分清每条结论出自哪个模型，这是科研可追溯性的一部分。
- **预算按模型计价**：用 pi-ai 提供的单价估算花费，可以按角色设置子预算，例如 `explore` 每晚最多 ¥15。
- **提示词不依赖特定厂商**：系统提示和工具 schema 只用 pi-durable 和 pi-ai 的通用能力，不写任何厂商专有的提示技巧，保证换模型后行为一致。测试中用 faux provider 跑同一套用例；正式启用一个新模型前，可以用 `/ao agent eval <provider/model>` 回放一组历史事件，对比它的诊断与原模型的差异。

## 13. Permissions

### 13.0 内核的风险等级（D31）

| 风险等级 | 例子 | 默认决策 |
|---|---|---|
| read | 查日志、查价格、读文件 | allow |
| notify | 给用户本人发消息 | allow |
| reversible | 写记录、提交可以撤销的作业 | 按委托 |
| spend | 花钱、占用付费或配额资源 | ask |
| irreversible | 停止作业、删除、不可撤销的操作 | ask |
| external | 以用户名义对外发消息、下单 | ask |

下面 §13.1 是科研包把自己的动作映射到这些等级后的结果，以及科研包注册的硬约束。

### 13.1 动作与默认决策（科研包）

| 动作 | 终端会话，你在场 | 无人值守（规则、agent，或 away 状态的会话） |
|---|---|---|
| 读日志、记录、项目文件 | allow | allow |
| 写实验记录、报告 | allow | allow（只追加，带标记） |
| prep 类作业 | allow | allow |
| check 类作业 | allow | ask（away 会话提交自己的检查时为 allow） |
| 提交新的正式实验、登记矩阵或 brief | allow（D10，仍须过 `gate`） | ask |
| 矩阵补位、按 brief 推进阶段 | allow | allow（已登记、过 `gate`） |
| 原样重跑 infra 失败 | allow | `retry.infra`（D20，默认 ask） |
| 从 checkpoint 续跑 | ask | ask（除非 brief 显式允许，D26） |
| 冒烟运行 | allow | ask |
| 白名单分析脚本 | allow | allow |
| 停止作业或分配内任务 | ask | ask |
| 修改代码、实验定义、矩阵配置 | 由终端 pi 正常进行 | agent：**deny**（没有这类工具）；away 会话：可以改代码，但研究语义决定只能记为待批 |
| scancel 分配、shutdown | deny | deny |

- 策略文件 `<serviceRoot>/policy.json`，可以按项目覆盖。
- **底线写死在代码里，策略不能放宽**：作业数上限；停止一律审批；watch 不取消作业；不执行 shutdown，不取消分配；非 infra 失败不能自动重跑。

### 13.2 审批流程

1. `ask` 动作写入 `approvals`，产生 `approval.request` 事件。审批分两类（D23）：
   - **运维类**（`ops`）：重跑、续跑、停止、冒烟、无人值守提交。发一张带按钮的飞书卡片（§14）。
   - **研究类**（`research`）：D 编号决定、`question.md` 修改、预算、偏差。飞书只发通知和证据链接，**没有批准按钮**，必须回到终端 pi 处理。
2. 你可以在飞书卡片上点按钮，也可以在终端用 `/ao approve|deny <id>` 处理。
3. 回答记录为 `approval.answer`：
   - 规则发起的动作，由 exec 执行；
   - agent 发起的动作，hub 把结果作为信号送回挂起的工具调用。
4. 审批默认 24 小时过期。过期时按审批的**超时策略**（D36）处理：`deny` 视为拒绝（默认）；`pause` 暂停相关的对象（科研包：动作涉及的矩阵不再补位新格子），审批保持等待，回答后矩阵恢复；`remind` 到期再提醒一次并延长一次（时长同原超时），再到期按拒绝处理。策略取请求里给出的，其次是所属交代单或任务名下有效交代单的 `onTimeout`（及 `approvalTimeoutMs`），再其次 `deny`。审批对象带 `onTimeout`、`timeoutMs`、`reminded`、`timedOutAt`。
5. **常设授权**（D36）：发起运维审批前（包括准入的无人值守提交、停止、重跑、续跑），hub 先请各包把动作映射成授权类别（`HubPack.grantFor`），再找适用的有效授权；找到就用掉一次，审批直接记为已批准（`answerVia = grant:<id>`）并执行，记一条 `kernel.grant.used`。研究类决策从不自动批准。详见 §13.4。

### 13.3 自主等级（D28、D29）

自主权是一份**有范围的授权**：由等级、时间窗口、预算、队列和探索范围组成，由你在终端确认后生效。它只作用于无人值守路径，窗口结束自动回到 L0。

| 等级 | 名称 | 在 §13.1 的基础上自动允许 |
|---|---|---|
| L0 | 值守（默认） | 无 |
| L1 | 自动运维 | infra 失败原样重跑；从 checkpoint 续跑；**夜间队列自动补位**（队列内容由你预先批准） |
| L2 | 自主调度 | 队列优先级排序；按 `sinfo` 选择允许的分区和节点；OOM 时只改项目声明的 `engineParams` 并保持其等式；把短任务放进空闲的已登记分配 |
| L3 | 自主探索 | 队列跑空后，在探索范围内生成 `explore` 实验；配置允许时，可以停止**自己创建的**、明显发散的探索作业，腾出资源 |

配置示例：

```jsonc
"autonomy": {
  "level": "L3",
  "window": "23:00-08:30",
  "budget": { "gpuHours": 120, "llmCost": "¥30", "maxConcurrent": 8 },
  "queue": [
    { "brief": "b_12", "matrix": "m_5", "priority": 1 },
    { "brief": "b_13", "command": "tools/matrix.py ablation-kl", "priority": 2 }
  ],
  "explore": {
    "project": "~/Workspace/Research/grpo-repro", "commit": "a1b2c3",
    "space": { "lr": [1e-6, 3e-6, 1e-5], "kl_coef": [0.0, 0.01, 0.04], "group_size": [8, 16] },
    "maxRuns": 12, "stopOwnIfDiverged": true
  },
  "partitions": ["highend", "normal"],
  "wakeMeIf": ["budget_exhausted", "formal_failure_non_infra", "quota_90%"]
}
```

- **预算**：GPU 小时按已提交作业的申请量乘以运行时间累计；用尽后不再主动提交，已在运行的作业不受影响。模型花费用尽后，回退到只用规则的 L1。
- **探索范围**：agent 只能在 `space` 列出的取值里选组合，只能基于指定 commit。研究问题的定义仍然是你的，agent 只决定先试哪几组。
- **停止授权**：`stopOwnIfDiverged` 是你对 scancel 的显式授权，仅覆盖 agent 在本窗口内创建的 `explore` 作业。其他作业的停止仍按 §7.6 审批。
- **睡前空转预测**（确定性）：窗口开始前 10 分钟，hub 根据队列和预计时长算出“几点以后 GPU 会空闲多久”，提醒你补充队列或开启 L3。
- **自主改代码**（D29）：只由 away 状态的终端 pi（`/ao away --autonomy L3`）在独立的 git worktree 和分支 `agent/<日期>-<主题>` 上进行；基于该分支的运行一律是 `explore`。主分支、`question.md`、`core/` 的语义保持不变，合并由你审阅决定。后台 agent 仍然没有写代码的工具。
- **决策日志**：窗口内每个自主决定都记录动作、证据、消耗的 GPU 小时与花费。早报附上这份日志，以及“值得采纳”的清单（例如某组超参数建议加入正式矩阵）。是否采纳是研究决定，由你做。
- **不因等级放宽的底线**：作业数上限；不碰非 agent 创建的作业；不取消分配、不 shutdown；正式实验必须过 gate；`explore` 结果永不进入 `experiments/`；不删除任何结果。

### 13.4 常设授权（D36）

用户事先说“这类事以后不用问我”，带范围和限度。表 `grants`（hub 数据库）：`id`、`owner`（任务或会话）、`action`（类别）、`scope`（`{ task }` / `{ matrix }` / `{ project }`）、`condition`（可选，事实需相等，例如 `{ "failure": "infra" }`、`{ "errorKind": "format" }`）、`maxUses`、`used`、`expiresAt`、`createdBy`（`pi` / `local-ui` / 设备 ID）、`createdAt`、`revokedAt`、`note`。

- **类别**：内核定义 `retry.infra`、`retry.format`、`resume.checkpoint`、`stop`、`submit.formal`、`docs.redo`、`external.send`（`src/kernel/hub/grants.ts` 的 `GRANT_ACTIONS`）；包经 `HubPack.grantActions` 增加（科研包：`submit.smoke`、`submit.explore`）。
- **匹配**：类别按请求给出的顺序优先，其次范围越具体越优先（矩阵 > 任务 > 项目），再次先到期的优先。已撤销、已到期、已用完的不匹配。使用是原子的（`used < maxUses` 时才加一）。
- **与已有策略的衔接**：科研包 infra 失败（D20）先按交代单与自主模式决定 auto / ask；要问时先找 `retry.infra` 授权（可续跑时先 `resume.checkpoint`，再 `retry.infra` 原样重跑），找到就改为自动。交代单 `retryInfra = auto`、`allowAutoResume` 与自主窗口（D28）视作隐含授权：行为不变，额外记一条 `kernel.grant.used`（`implicit: true`，`grant` 为 `brief:<id>` 或 `autonomy`）。没有交代单的作业原来只通知，现在有适用授权时也会自动处理。docs 包：批次正常结束但有失败条目时，失败全是格式错误则找 `retry.format`，否则 `docs.redo`，找到就只重做失败项（每批最多 3 个作业，防止循环）。
- **记录与通知**：`kernel.grant.used { grant, action, label, text, used, remaining?, maxUses? }`，时间线据此写“依据授权 g_3 自动原样重跑「train」（剩 2 次）”。用完或使用中到期时发 `kernel.grant.ended` 并通知一次。
- **权限**：`grants.create` 与放宽（加次数、延期）只限 pi 与 local-ui；remote-device（手机）只能 `grants.list`、收紧（`grants.update` 减次数、提前到期）与 `grants.revoke`。

## 14. Outbox 与飞书（D18、D33）

### 14.1 渠道

- `feishu`：主要渠道，实现内核的 `Channel` 接口（§3.4）；
- `footer`：终端 pi 的状态栏与小部件（§18.3）；
- `os`：桌面通知，可选。

### 14.2 原则

1. **一件事一张卡，状态变化就原地更新这张卡**：审批卡批准后变为“✓ 已同意”；每个矩阵只有一张进度卡，持续刷新。
2. **手机上只放摘要与证据片段**，不放原始日志；每张卡附一条可以复制的 pi 命令（如 `/ao show j_41`）。
3. **收紧权限可以在任何客户端做，放宽权限只能在 pi 终端做**：暂停自主、拒绝、暂停 agent 在飞书上一键完成；修改自主配置、提高等级、批准研究决定必须回到终端。唯一的例外是“复用已确认的自主配置”（§14.4）。
4. **只有你本人能操作**：hub 校验点击者和发消息者的 open_id 在白名单内；按钮带一次性令牌，过期或已处理后失效。

### 14.3 组织方式（D33）

- 与机器人单聊。**每个委托一个话题**：同一实验的卡片和对话集中在话题里；总览类卡片（早报、周报、系统状态、睡前提醒）放在话题外。
- 单聊中机器人能否以话题形式回复尚未确认（§14.7）。不可用时自动改用备选方案：hub 创建一个只有你和机器人的私有话题群，每个委托对应一个话题；总览类卡片发在单聊里。
- 委托关闭后，话题末尾追加一张总结卡。

### 14.4 卡片类型

| 卡片 | 颜色 | 按钮 | 内容 |
|---|---|---|---|
| 运维审批 | 橙 | 同意 / 拒绝；续跑时为“从 step N 续跑 / 从头重跑 / 拒绝” | 事件、证据、动作、代价（GPU 小时与剩余预算）、所属委托、过期时间；处理后原地显示结果与执行回执 |
| 失败、告警 | 红 / 黄 | 无 | 分类、命中行、规则或 agent 的判断、接下来的处理方式 |
| 研究决定通知 | 紫 | **无批准按钮** | 待批事项列表，提示在 pi 中处理的命令 |
| 矩阵进度 | 蓝 | 无 | 文字网格（如 `GRPO ✓✓▶  对照 ✓▶▶ · 4/6 · ETA 06:10`）；只在阶段切换、出现失败、全部完成时更新 |
| 早报、周报 | 绿 | 展开决策日志 | 需要你决定 / 进展 / 夜间事件 / 消耗 |
| 睡前提醒 | 蓝 | **按上次确认的配置开启** / 不用了 | 空转预测；只能复用你在 pi 中确认过的自主配置（同一个配置的哈希），修改须回 pi |
| 系统状态 | 灰 / 红 | 视情况提供“暂停自主”“暂停 agent” | agent 离线、预算用尽、hub 与 exec 断线、自主窗口结束（附本晚决策摘要） |

曲线图优先用飞书卡片的图表组件；不可用时由 hub 生成 PNG 上传（实现时验证）。

### 14.5 对话（D33）

- 你发给机器人的消息成为 `kernel.user.message` 事件，由 agent 的 `chat` 角色回答；数字只来自项目的 `results`。
- 固定短语由 hub 直接处理，不经过 LLM：`状态`（总览卡）、`暂停自主`（立即回到 L0）、`暂停 agent`。
- **可以发起运维申请**：例如你说“帮我重跑 seed 1”，agent 生成一张运维审批卡，你点同意后才执行。它不能直接执行任何动作，也不能发起研究类决定。

### 14.6 节奏与加急（D33）

- 安静时段（默认 23:00–08:00）内只即时推送 error 和 approval，其余合并进早报。
- 同类事件 10 分钟内合并为一张；同一个 dedupeKey 只发一次；遵守飞书机器人的发送频率限制。
- **重要事项加急**：安静时段内也会用飞书的应用内加急提醒你。默认列表（可配置）：
  - 正式实验出现非 infra 失败；
  - 自主预算即将用尽（剩余不足 10%）或已经用尽；
  - hub 与 exec 断线超过 30 分钟，或后台 agent 在有待诊断事件时离线。
  
  同一类加急每小时最多一次。默认只用免费的应用内加急；短信和电话加急需要你在配置中显式开启。
- 默认很“安静”：成功完成只进摘要。

### 14.7 技术核实（2026-12-06，飞书开放平台文档）

| 技术点 | 结论 | 对设计的影响 |
|---|---|---|
| 长连接接收卡片按钮回调 | **支持**。回调 `card.action.trigger` 可以选择“使用长连接接收回调”，只需能访问公网，不需要公网 IP 或域名；Node SDK 用 `Lark.WSClient` 加 `EventDispatcher`。限制：只支持**企业自建应用**；旧版“消息卡片回传交互”不支持长连接；每个应用最多 50 个连接；收到回调后必须在 **3 秒内**响应；推送是**集群模式**，同一应用有多个客户端时只有随机一个能收到 | 需要一个**专用的企业自建应用**，只由 hub 建立一条长连接，不能和其他程序共用同一个应用。hub 收到点击后先写审批记录，并在 3 秒内响应（toast 或立即更新卡片）；重跑等动作异步执行，结果再更新卡片 |
| 卡片原地更新 | **支持**，有两种方式：<br>① `PATCH /im/v1/messages/:message_id` 直接更新：只能更新 **14 天内**发送、未撤回的共享卡片（前后都要 `update_multi: true`），单条消息每秒最多更新 5 次，卡片请求体不超过 30KB；<br>② 回调后延时更新：凭回调里的 token，在 30 分钟内最多更新 2 次。<br>另外：卡片回调交互的有效期是 30 天，14–30 天内仍可点击但不能更新卡片 | 审批卡 24 小时过期，不受影响。矩阵进度卡运行超过 13 天时，补发一张新卡接替旧卡，旧卡标为“已迁移”。所有卡片节流更新，远低于每秒 5 次 |
| 卡片 JSON 2.0 | 需要飞书客户端 7.20 及以上，只支持共享卡片，每张卡最多 200 个元素或组件 | 统一用 JSON 2.0；元素上限决定了矩阵网格、决策日志在卡内要截断，超出部分提示到 pi 查看 |
| 图表组件 | **支持**。基于 VChart，提供折线、面积、柱状等图表；建议每张卡最多 5 个；不支持 JavaScript 语法；部分 VChart 属性在移动端会加载失败 | reward/KL 等曲线直接用图表组件，只用折线图的基础属性。生成 PNG 上传的方式保留为备选 |
| 应用内加急 | **支持**，接口为 `PATCH /im/v1/messages/:message_id/urgent_app`。只能加急机器人自己发出的消息；被加急用户的未读加急总数不能超过 200 条；需要开通“发送应用内加急消息”权限（`im:message.urgent`，标为高级权限，可能需要企业管理员审批）。短信、电话加急是另外的接口 | 默认只用应用内加急；短信、电话加急须在配置中显式开启。加急前先查是否有未处理的加急，避免累积 |
| 发送频率 | 向同一用户发送消息每秒最多 5 次；应用整体每分钟 1000 次、每秒 50 次；超限返回错误码 230020 | 发件箱按用户节流，遇到 230020 时退避重试 |
| 单聊中按话题组织 | **未能确认**。飞书客户端允许用户在单聊中使用话题，回复消息接口也有 `reply_in_thread` 参数；但公开资料中没有找到机器人在单聊里以话题形式回复的实测记录（几个开源项目都只在群聊中使用），接口还有“该会话不支持话题回复”的错误码（230071） | 实现时先做冒烟测试。如果不行，改用备选方案：hub 创建一个**只有你和机器人的私有话题群**，每个委托对应一个话题。群聊中的话题回复已有多方实践验证 |

依据：飞书开放平台文档《使用长连接接收回调》《处理回调（Node.js SDK）》《卡片回传交互回调》《处理卡片回调》《更新已发送的消息卡片》《延时更新消息卡片》《卡片 JSON 2.0 结构》《图表》《发送应用内加急》《发送消息》《回复消息》《话题概述》。

## 15. Timers

- 调度器在 hub 中运行，每 1 秒检查到期的定时器。在同一事务中：follow-up 置为 done；schedule 按 `cron.next(now, tz)` 推进，错过的多次触发合并为一次。
- 定时器动作：
  - `wake`：给会话或 agent 发 `timer.due`；
  - `report`：生成早报或周报。数据由规则汇总；agent 在线且预算允许时由它润色，否则发送规则版本；
  - `check`：触发 §10.3 的资源检查。
- 内置定时器：早报（默认 08:30）、周报（默认周五 17:00）、资源检查（每小时），都可以关闭或调整时间。
- agent 自己的“等一会儿再看”由 pi-durable 的持久 sleep 实现，不占用 hub 的定时器。

## 16. 部署与连接

### 16.1 配置

```jsonc
// 常开机器 ~/.pi/always-on/config.json
{
  "roles": ["hub", "agent"],
  "peers": {
    "moon": { "roles": ["exec"], "ssh": "moon", "node": "auto" }
  },
  "agent": { "host": "self", "storageDir": "~/.pi/always-on/agent" },
  "feishu": { "appIdEnv": "AO_FEISHU_APP_ID", "appSecretEnv": "AO_FEISHU_APP_SECRET", "chat": "..." }
}
// 笔记本：只是客户端
{ "hub": { "ssh": "lab-desktop" } }
```

### 16.2 部署

- hub 连接 exec 或 agent 宿主时，先比较 bundle 的 sha256；不一致就通过同一条连接推送到 `<serviceRoot>/runtime/<sha256>/` 并校验。
- 对端角色进程不存在时，由 bridge 以分离进程（`setsid`）启动，进程不依赖 SSH 连接存活。
- 远端 Node 路径按 peer 配置；默认通过 `bash -lc` 解析（moon 上是 `~/.local/node/bin/node`）。
- transport 可插拔：`{ open(peer): Duplex }`。默认用系统 ssh；接口通用，不为任何特定扩展设计。
- 不使用 pi-env：它会在连接断开时杀掉自己启动的所有进程，和“断线后任务继续运行”的要求相反；它的 SSH 策略也和 D13 冲突。

### 16.3 按需读取

`logs.read`、`run.events`、`matrix.status`、`files.read` 都是对 exec 的 RPC。终端 pi 和后台 agent 都通过 hub 转发，不在本地落盘镜像。

### 16.4 把 agent 宿主部署到另一台机器

**目标机器需要什么**

| 需要 | 说明 |
|---|---|
| Node ≥ 22.19 | pi-durable 的要求 |
| 本地盘 | 存放 pi-durable 的 SQLite；启动时检测，网络文件系统拒绝启动（§12.4） |
| LLM 凭据与网络 | 复用该机器上 pi 的认证（`pi auth login`）或环境变量中的 API key；能访问 `models` 配置中用到的 provider，需要代理时由该机器的环境提供 |
| 与 hub 的 SSH 连通 | 至少一个方向可达（见下文两种模式） |
| 时钟同步 | pi-durable 的定时 sleep 以本机时钟为准；与 hub 的时钟偏差超过 5 秒时拒绝接任 |

**目标机器不需要**：项目代码、Slurm、moon 的访问权限、飞书凭据。agent 读日志、读项目文件、提交动作，全都是经 hub 转发到 exec 的 RPC（§16.3）。

**两种连接模式**

| 模式 | 适用 | 配置 | 启动与保活 |
|---|---|---|---|
| A：hub 连 agent | 目标机器能被 hub 用 SSH 访问，例如实验室另一台服务器、moon 登录节点 | hub 配置：`peers.<名>.roles = ["agent"]`，`agent.host = "<名>"` | hub 推送 agent bundle 并以分离进程启动；连接时发现进程不在就重新拉起 |
| B：agent 连 hub | 目标机器在 NAT 后面或经常离线，例如笔记本 | 在目标机器上执行 `pi-always-on agent install --hub <hub 的 ssh 名>`，写入 `{ "roles": ["agent"], "hub": { "ssh": "..." } }` | 注册开机自启的用户服务（systemd --user 加 linger / launchd LaunchAgent / Windows 计划任务）；bundle 通过同一条连接从 hub 获取并校验 sha256 |

两种模式的协议完全相同，区别只在于谁发起连接。hub 会拒绝协议版本不一致的宿主。

**部署或迁移的步骤**

1. 在目标机器上准备 Node 和凭据（`pi auth login`）。B 模式还要执行 `agent install`。
2. 在终端 pi 中执行 `/ao agent move <机器>`（沿用原对话）或 `/ao agent move <机器> --fresh`（新开对话）。
3. hub 先对目标运行 **`agent doctor`**，任何一项不通过就停止，旧宿主继续值班：
   - Node 版本；
   - 存储所在的文件系统类型与剩余空间；
   - `models` 中每个角色的模型可用，并用一次极小的调用验证凭据和网络；
   - 与 hub 的时钟偏差；
   - pi-durable 版本与 bundle 锁定的版本一致。
4. 旧宿主 `checkpoint()` 后停下。hub 用 SQLite 的一致性快照（`VACUUM INTO`）导出对话数据库，不直接复制正在写入的文件；通过 SSH 传到目标机器，并校验 sha256。
5. hub 将值班令牌编号加 1，目标宿主用新令牌启动，从记录的游标继续拉取事件。
6. 第 3–5 步中任何一步失败都会回滚：令牌没有递增之前，旧宿主随时可以恢复值班。
7. 执行 `/ao agent status` 确认：宿主位置、令牌编号、游标、各角色模型状态。

**宿主离线时**

- hub 照常接收事件、发送飞书；需要 LLM 的事件留在队列中。
- 离线超过 15 分钟（可配置）时，hub 发飞书提醒“后台 agent 离线”，需要诊断的事件改为进入摘要。
- 宿主恢复后按游标补拉。pi-durable 按事件 ID 去重，不会重复处理。

**安全边界**

- 权限的最终判定在 hub 和 exec 上，不在 agent 宿主上。agent-host 的工具层只是第一道过滤；即使宿主配置有误或被篡改，它发出的每个动作仍然要经过 hub 的策略、审批、作业数上限和底线检查（§13）。
- agent 宿主只持有 LLM 凭据。SSH 密钥、飞书凭据都不在它上面；B 模式下它只拥有连到 hub 的那一条 SSH 权限。

## 17. Windows（D4）

- 沿用旧插件已验证的行为：`cmd /d /s /c` 策略、`taskkill /T` 后接 `/F`、命名管道 IPC、pi-launch 的路径限定。
- 所有 shell 启动都经过 `domain/shell.ts`。
- ao-exec 在 Windows 上用 windows-tree 终止进程树。
- Windows 机器可以担任 hub、agent 或客户端；sbatch 和模板 launcher 只在 POSIX 的 exec 上使用。
- CI 中 `windows-latest` 跑 unit、daemon 集成和 Windows 专项测试。

## 18. 工具与命令（D9）

### 18.1 终端 pi 的工具

| 工具 | 参数要点 |
|---|---|
| `ao_run` | `command`、`cwd?`、`exec?`、`category?`（覆盖推断）、`launcher?`、`launcherArgs?`、`sbatch?`、`runDir?`、`attach?`、`matrix?`（cells、concurrency、mode）、`brief?`（新建或引用）、`notify?`、`keyPattern?`、`timeoutSeconds?`、`name` |
| `ao_brief` | 新建或更新值班交代单：goal、success、onFailure、retryInfra、watch 规则 |
| `ao_inspect` | `id?`（job、矩阵、brief、定时器）、`view?`、`source?`、`maxBytes?`、`tail?` |
| `ao_stop` | `id`（走审批） |
| `ao_forget` | `id` |
| `ao_timer` | `action`、`in`/`at`/`cron`、`tz?`、`do` |
| `ao_handoff` | 把某个 brief 的处理责任交给后台 agent，或者收回 |
| `ao_autonomy` | 起草自主配置（等级、窗口、预算、队列、探索范围）；只生成草稿，必须由你在终端确认才生效 |

### 18.2 命令

`/ao [list | logs <id> | matrix <id> | stop <id> | forget <id> | approve <id> | deny <id> | briefs | take <brief> | away [--autonomy L1|L2|L3] | back | autonomy [show|confirm|off] | queue | timers | peers | status | settings]`

`/ao agent [chat | status | model [<角色> <provider/model> [--thinking <等级>]] | eval <provider/model> | move <机器> [--fresh] | pause | resume]`

以及 `/ao` 面板（§18.3）。

### 18.3 展示界面（D32）

**分层**：一眼看状态 → 有事再展开 → 需要时才看原始日志。会话记录里永远不刷进度。

| 层 | pi 接口 | 内容 | 何时出现 |
|---|---|---|---|
| 状态栏 | `ctx.ui.setStatus` | 一行计数：hub 连接、运行数、待审批、失败、agent 状态、在场状态 | 始终 |
| 小部件 | `ctx.ui.setWidget`（编辑器上方） | 最多 3 行：正式矩阵进度与 ETA、待审批、告警 | **有事才显示**：有正式实验在跑、有待审批或告警时；没有就清除 |
| 会话记录 | 工具渲染器（`renderCall` / `renderResult`）、消息渲染器 | `ao_*` 调用与结果；事件批次；开场摘要 | 事件批次**默认折叠**为一行，可展开；失败和审批即使折叠也高亮 |
| `/ao` 面板 | `ctx.ui.custom()` | 任务管理器：列表 → 详情 → 原始日志；审批页；agent 页 | `/ao`；快捷键 **shift+down** |
| 弹出提示 | `ctx.ui.notify` | 只用于紧急事项（需要你在场处理的审批、正式实验的非 infra 失败） | 少用 |

快捷键：沿用 shift+down。旧插件尚未归档、同时加载时会冲突，所以扩展启动时检测这个快捷键是否已被占用：被占用就不绑定，并提示改用 `/ao` 或在设置中改键；旧插件归档后自动生效。快捷键可以在设置中修改。

**草图**

```
状态栏   ao ● hub  ▶ 5 运行  ⚠ 1 待审批  ✗ 1 失败  agent 休眠  ◌ 离开

小部件   ao │ m_5 复现 GRPO · 训练 ▰▰▰▰▱▱▱▱ 4/6 · ETA 06:10（在时限内）
            │ ⚠ 待审批 a_7：GRPO/seed 1 原样重跑（infra · NODE_FAIL）   /ao approve a_7

会话记录 ◆ 后台事件 ×3   ✗ GRPO/seed 1 失败（infra）  ✓ 冒烟完成  ⚠ KL 告警   [展开]
```

```
┌ ao ─ 需要你(2) │ 运行中(6) │ 最近完成 │ 全部 ──────────────────── / 搜索 ┐
│ 委托 b_12 复现 GRPO · 目标 MATH500 51.2±2      准备✓ 冒烟✓ 训练▶ 评测 汇总 │
│  ⚠ a_7   GRPO/seed 1  待审批：原样重跑      infra NODE_FAIL      23:40   │
│  ▶ j_41  GRPO/seed 0  formal  训练 47%  ETA 第2天 14:20 ✓时限  moon/node42 │
│  ▶ j_42  GRPO/seed 2  formal  训练 45%  ⚠ KL 告警               moon/node40 │
│  ✓ j_32  冒烟         smoke   完成 12m31s  consistent                     │
└ ↑↓ 选择 · Enter 详情 · a 审批 · f 过滤 · ? 调试信息 · Esc 关闭 ────────────┘

GRPO/seed 0   j_41 · formal · 第 1 次 · 运行中 2h14m
位置   exec@moon · Slurm 53412 · node42 · highend 4×A800
来源   commit a1b2c3（干净）· config 7f3e… · 委托 b_12 · 矩阵 m_5[GRPO, seed 0]
进度   训练 ▰▰▰▰▱▱▱▱▱▱ 1410/3000 · 41s/步 · ETA 第2天 14:20 · 时限剩 4d21h ✓
指标   reward 0.62 ▁▂▃▅▆▆   KL 0.031 ▁▁▂▂▂▂   entropy 1.40 ▇▆▆▅▅▅   len 412
判定   （失败时）failed · self_reported_failure
证据   A exit.json exit=0 · B runkit status=failed · C sacct COMPLETED
类别   numeric · records.jsonl:1203  loss=nan step=1200
[概览]  事件  原始日志  矩阵  委托  决策
```

**面板结构**

- 列表页：按委托分组；排序为“需要你处理”优先（待审批 > 非 infra 失败 > 告警 > 运行中 > 完成）；可以过滤、搜索。终端较窄时依次省略节点、ETA、类别列。
- 详情页标签：

  | 标签 | 内容 |
  |---|---|
  | 概览 | 位置、来源（commit、未提交改动、配置哈希、委托与矩阵格）、进度与 ETA 对比时限、阶段时间线、监控预设中的指标与迷你曲线、判定与三方证据、失败类别与命中行、日志源、运行目录 |
  | 事件 | 结构化事件，按级别、类型过滤，统一格式 `HH:MM:SS [阶段] 内容` |
  | 原始日志 | 按日志源切换、跟随最新输出、搜索、跳到第一个错误、行号；`\r` 进度条刷新合并成一行（复用 terminal-log-view 与 log-search） |
  | 矩阵 | 网格：状态、第几次运行、用时、是否续跑、是否改过引擎参数 |
  | 委托 | 目标与当前结果（只来自项目的 `results`）、偏差清单、阶段、监控规则、自主配置 |
  | 决策 | 每一条自动决定：谁做的（规则 / agent 加模型名与 thinking 等级 / 你）、动作、证据、时间、消耗 |

- 审批页：运维类可以直接批准或拒绝；研究类只能查看证据，并跳到相关详情。
- agent 页：宿主位置与在线状态、各角色模型、今日预算用量、最近的报告、进入 `/ao agent chat`。

**向你暴露什么**

| 类别 | 内容 |
|---|---|
| 展示 | 需要你做什么（始终排在第一）；状态、进度、ETA 与时限；判定与证据；失败类别与命中行；来源（commit、未提交改动、配置哈希、委托、矩阵格）；目标、偏差、阶段；谁做了什么决定（agent 决定附模型名）；GPU 小时与模型花费 |
| 按 `?` 才显示 | 事件序号、游标、投递状态、值班令牌编号；supervisor 进程号、launcher 完整命令、bundle sha256、锁信息；原始 JSON 载荷 |
| 永不显示 | 任何凭据；环境变量的值（只显示变量名）；飞书密钥 |

ID 默认显示短形式（如 `j_41`），复制时给出完整 ID。

**给 agent 的内容**

`ao_inspect` 的返回面向模型，控制 token 用量：先给摘要（状态、判定、失败类别、最多 20 行证据、各指标最新值、文件指针）；原始日志只有在明确指定日志源和行范围时才返回，并有字节上限。人看面板，agent 看摘要，两者来自同一份数据。

## 19. 代码结构

```
src/
  kernel/                         ← 通用内核：不出现任何科研概念（lint 强制）
    domain/     event.ts duty.ts timer.ts approval.ts risk.ts user.ts presence.ts policy.ts
                routing.ts validate.ts backoff.ts shell.ts ids.ts cron.ts
    interfaces/ event-source.ts channel.ts client.ts duty-schema.ts tool-pack.ts secrets.ts
    store/      db.ts（打开、PRAGMA、文件系统检测、批量提交）schema/hub.ts repo/ atomic-file.ts
    hub/        main.ts ingest.ts routing.ts delivery.ts approvals.ts timers.ts reports.ts
                outbox.ts duty.ts clients.ts packs.ts
    channels/   feishu/
    common/     server.ts peers.ts lock.ts bundle-deploy.ts
  agent-host/   index.ts harness.ts tool-packs.ts duty-prompt.ts guards.ts duty-client.ts   ← 唯一 import pi-durable
  packs/
    research/                     ← 科研包
      domain/   job.ts category.ts brief-schema.ts stages.ts matrix.ts failure.ts verdict.ts
      exec/     main.ts runs.ts launchers/{local,sbatch,template}.ts slurm.ts reconcile.ts
                adapters/{runkit,matrix,ao-log,plain,research-experiment-code}.ts
                presets/{rl-training}.ts classify.ts matrix.ts stages.ts watch-rules.ts
                walltime.ts resources.ts files.ts
      store/    schema/exec.ts
      tools/    agent 工具包（ao_inspect、ao_ledger_append、ao_request……，带风险等级）
      policy.ts 动作到风险等级的映射与硬约束
  runtime/      supervisor.ts ao-exec.ts bridge.ts log-sources.ts windows-tree.ts
  client/       hub-client.ts protocol.ts transport/{ssh,local,registry}.ts
  adapter/pi/   extension.ts session-controller.ts delivery-worker.ts receipt.ts
                tools/*.ts commands.ts renderer.ts digest.ts eventbus.ts
  ui/           manager/ footer/ log-view/ matrix-view/ approvals/
lib/
  python/ao_log.py   bash/ao_log.sh
```

- `roles/*`、`runtime/` 和 `agent-host/` 用 esbuild 分别打包：exec bundle（发到 moon）、hub bundle、agent bundle（包含 pi-durable）。
- 依赖方向：`adapter → client →（RPC）→ kernel/hub、packs/*/exec → store/domain`；`agent-host → client`；`packs/* → kernel`，**`kernel` 不得依赖任何 pack**。用 lint 禁止依赖倒流、循环依赖、kernel 中出现 pack 的概念，以及 `agent-host` 以外的代码 import pi-durable。
- 发布时仍是一个 npm 包，`pi install` 一次即可。

## 20. 从旧仓库拷贝的起点

只拷贝、改写，不 import 旧包。

| 旧文件 | 新位置 | 改写要点 |
|---|---|---|
| `src/persistent/supervisor.mjs` | `runtime/supervisor.ts` | 状态通过 RPC 上报；去掉测试开关 |
| `src/core/windows-taskkill.ts`、`src/persistent/windows-tree.mjs` | `runtime/windows-tree.ts` | 合并为一份 |
| `src/core/pi-launch.ts` | `runtime/pi-launch.ts` | 用于解析 pi 可执行文件（例如启动对端时） |
| `src/persistent/slurm-watch.mjs` | `roles/exec/slurm.ts` | 只保留 squeue/sacct 查询和解析；去掉 resource_session 分支 |
| `src/persistent/log-sources.mjs`（SourceCursor） | `runtime/log-sources.ts` | 游标持久化到 `job_sources` |
| `src/persistent/cron.mjs` | `domain/cron.ts` | 纯函数化 |
| `src/core/completion-receipt.ts` | `adapter/pi/receipt.ts` | 以 batchId 为单位 |
| `src/ui/terminal-log-view.ts`、`src/ui/log-search.ts` | `ui/log-view/` | 增加 Overview/Events 视图 |

不带入：anthropic-attribution、update-check、文档门禁、managed task、attestation、headless pi 启动逻辑、`options.spawn`、`PI_BG_TEST_*`。

## 21. 测试策略

| 层 | 方式 |
|---|---|
| domain | 纯单元测试；状态机、verdict 判定表、失败分类、路由表、cron 用属性测试 |
| store | 内存与文件 SQLite；DELETE+EXCLUSIVE 的崩溃恢复；批量提交 |
| 适配器 | runkit、matrix.py 的真实样例目录（从模板生成）作为 golden；`ao.log.v1` 的 Python/Bash 一致性 |
| exec | 真实进程集成测试；用假的 `sbatch`/`sacct`/`squeue` 覆盖 §7.5 与 §8 的全部情况；矩阵补位在上限下的行为 |
| hub | 多个 exec 的事件汇总、断线续传、路由切换（会话离线、交接、收回）、审批过期 |
| agent-host | 用 pi-durable 的 MemoryStorage 和 faux provider：requestId 去重、工具挂起等审批、令牌失效后拒写、迁移 |
| 飞书 | 渠道接口用假实现；真实连通性做手动冒烟 |
| adapter | scripted-provider 端到端：合并唤醒、receipt、开场摘要 |
| 平台 | Linux、macOS、Windows 三平台 CI |
| moon 实测 | 一次真实 sbatch、一次分配内任务、一个 3 格的小矩阵；作业数不超过上限，不执行 scancel |

测试缝统一通过构造函数注入 `Clock`、`Spawner`、`Store`、`Transport`、`Notifier`，生产代码中没有测试专用的环境变量。

## 22. 里程碑（按 D19 的场景顺序）

| 阶段 | 内容 | 完成标准 |
|---|---|---|
| M0 骨架 | domain、store、角色进程与单实例锁、RPC、SSH transport、bundle 部署、扩展连 hub | hub 与 moon exec 断线重连后不丢事件 |
| M1 作业值守（A） | 运行目录、ao-exec、local/sbatch/模板 launcher、交叉核对、runkit 与 ao-log 适配器、**作业类别与推断**、失败分类、事件汇总与路由、**在场状态**、终端投递与开场摘要、飞书通知（**审批两分**）、**brief 结构化字段**、规则版早报 | 同时完成的 N 个作业只唤醒 1 次；夜里失败时飞书收到分类后的通知；away 的会话提交正式实验时触发审批；早上收到早报 |
| M2 矩阵（C） | Matrix、ao 模式补位、external 模式（manifest）、**阶段依赖**、**项目能力 `gate` / `results` / `retryCell`**、重跑策略、**续跑**、飞书审批卡片 | 30 格矩阵在 8 个作业上限下自动跑完；infra 失败按 `retry.infra` 处理；训练矩阵完成后自动进入评测阶段；`status.md` 有待批决定时拒绝登记正式矩阵 |
| M3 监控与资源（B、D） | 指标阈值、**`rl-training` 预设**、停滞检测、**时限预警**、闲置分配、配额、stale 运行、规则版周报 | 人为制造的 NaN、停滞和超时风险能触发告警 |
| M4 后台 agent | agent-host、pi-durable、工具与权限、值班令牌、交接、`/ao agent chat`、预算、**目标对比解释、偏差进报告、`reportCheck`** | 会话离线时失败事件由 agent 诊断并写入实验记录；agent 离线再上线后不漏、不重复；对比报告的数字全部来自 `results` |
| M5 自主模式 | 自主等级 L1–L3、窗口与预算、夜间队列与空转预测、`engineParams`、探索范围与 `explore` 标记、决策日志、自主分支（D29） | 一整晚队列跑空后 GPU 继续被探索实验占满且不超预算；窗口结束自动回到 L0；早报列出全部自主决定 |
| M6 迁移与打磨 | `/ao agent move`、`agent doctor`、`agent install`（B 模式与自启服务）、一致性快照迁移、宿主离线提醒、Windows、面板、文档 | 宿主在两台机器之间迁移，对话历史保留 |
| 1.0 | 三平台 CI 全绿、旧插件归档 | — |

M1–M3 不依赖 pi-durable，可以先做先用。

## 22.1 实现记录（与设计的差异）

| 位置 | 实现 | 原因 |
|---|---|---|
| §12.2 | 每批事件合并成一次提交（requestId 取批次首个事件），已处理事件 ID 与提交写在同一次 commit，按单个事件去重 | 每个事件单独提交会让第一条单独跑一轮、其余再跑一轮，唤醒与花费翻倍 |
| §12.4、§16.4 | 迁移时快照经 hub 中转（旧宿主 → hub → 新宿主），sha256 校验，不直接 SSH 复制 | 两端不一定互相可达；hub 与两端都有连接 |
| §16.2 | bundle 用代码分割：agent 宿主与飞书 SDK 是按需加载的分块，`@earendil-works/*`、飞书 SDK 作为外部依赖；远端 agent 角色在 `<home>/runtime/node_modules` 补装依赖 | 执行节点（exec）的 bundle 不依赖 pi-durable |
| §16.2 | 构建先输出到临时目录，再逐个文件原子 rename 到位 | 并发构建或更新时，正在启动的 ao-exec 曾因 dist 被删除而退出 |
| §7.3 | sbatch 的输出写到运行目录的 `slurm.out`，ao-exec 设 `PI_AO_EXEC_ECHO=0` 不回显 | 避免与 ao-exec 抢写 stdout.log |
| §13.3 | 自主配置一次确认只对当晚窗口布防；睡前提醒以运维审批卡片提供“按上次确认的配置开启” | 与 D33“飞书只能复用已确认配置”一致 |

## 23. 风险核查结果（2026-12-06）与剩余风险

| # | 风险 | 结果 | 处理 |
|---|---|---|---|
| 1 | BeeGFS 上的 SQLite | **通过**：DELETE+EXCLUSIVE 单事务 p50 16ms、p95 28ms；5 轮 kill -9 后完整性检查通过，事务原子；第二个进程被正确挡住，持有者被杀后锁会释放 | 写入批量化（§5.1）；按 magic 识别 BeeGFS（显示名为 `fhgfs`） |
| 2 | pi session 文件并发 | **确认没有任何锁**：两个进程同时写会导致会话树分叉 | 不再启动 headless pi；后台 agent 用 pi-durable 自己的存储（D21） |
| 3 | 后台运行成本 | 无法提前验证 | 预算护栏（§12.5）；在实际使用中调整默认值 |
| 4 | `rs-run` 可行性 | **可行**（只读核查 `session.py`、`serve.sh`、`submit.sh`） | 需要授权后在 tools 目录实现；在此之前可以用 `srun --overlap` 模板，或 attach |
| 5 | 共享家目录下的锁 | **BeeGFS 关闭了全局文件锁和全局 append 锁**（home 和 data 两个挂载点都是） | 锁用 O_EXCL 加 mtime 心跳（§3.3）；日志读端只消费完整行；一个文件只允许一个节点写入 |
| 6 | pi-durable 是实验性 API | 已知 | 隔离在 `agent-host/`、锁定版本、只暴露自定义接口（§12.1） |
| 7 | 飞书长连接接收按钮回调 | **已由文档确认支持**（§14.7）；单聊话题回复未能确认 | 使用专用的企业自建应用，只由 hub 建立一条长连接；M1 前做冒烟测试，覆盖按钮回调、卡片更新、单聊话题；单聊话题不可用时改用私有话题群 |
| 8 | 仓库之外的依赖 | 已具备 | resource_session 的 `rs-run`（tools 目录）；research-experiment-code skill 的 `tools/matrix.py --retry-failed`（D25，skill 自带）。没有时对应能力不可用，改为报告给你 |
