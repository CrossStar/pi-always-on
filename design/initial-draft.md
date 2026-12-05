# pi-background-tasks 3.0 设计方案

状态：草案（Draft）  
基线：2.8.0  
参考：Anthropic, *Building always-on agents*（William Hu, 2026-11-13）

## 0. 决策记录

| 编号 | 决策 | 状态 |
|---|---|---|
| D1 | 版本号使用 3.0；daemon 协议升级到 3；数据 schema 升级到 v3 | 已定 |
| D2 | 包含 P4：会话离线时由 daemon 拉起 headless pi 消费事件 | 已定 |
| D3 | 元数据存储使用 `node:sqlite`；日志正文仍为文件 | 已定 |
| D4 | 保留 Windows 支持（一等平台，与 POSIX 同等测试） | 已定 |
| D5 | attestation 改为可选插件 `plugins/attest`（方案 A） | **待确认** |
| D6 | `anthropic-attribution` 与 update-check 移出本包 | 建议 |

## 1. 目标与非目标

### 目标

1. 把插件从“后台任务管理器”重构为 **pi 的 always-on 底座**。它要实现文章提出的五个原语：事件收件箱（Inbox）、定时器（Timers）、记忆（Memory）、权限（Permissions）、发件箱（Outbox）。
2. **daemon 负责状态，pi 会话只当 worker。** 所有唤醒 agent 的路径都经过持久化的收件箱，具备去重、合并、单 worker 认领和可恢复的特性。
3. 消除 2.x 的工程债：
   - 拆掉巨型文件；
   - 改用显式状态机；
   - 校验、退避、原子写各只保留一份实现；
   - 移除与后台任务无关的功能。
4. 本地、SSH 远端、POSIX、Windows 共用同一套领域模型和 daemon 实现。

### 非目标

- 机器重启后不自动重跑任务。行为与 2.x 一致：状态无法验证时记为 `lost`，不会重放。
- 不提供密码学意义上的运行证明。
- 不把日志正文写进数据库。

## 2. 2.x 问题摘要

| 问题 | 证据 |
|---|---|
| 事件来源直接调用 agent | `registry.ts:2865-2931` 中的 `notifyCompletion` 直接调用 `sendMessage(triggerTurn)`。几个任务同时完成时会多次唤醒；重试 5 次后事件丢失 |
| 投递与生命周期状态分散 | 约 10 个 WeakMap/Set（`registry.ts:775-818` 等），以及 `BgTask` 上的 7 个以上标志位 |
| 巨型文件 | `registry.ts` 3181 行，`extension.ts` 1368 行，`anthropic-attribution.ts` 1983 行 |
| 概念重叠 | task、monitor、schedule run、managed、attested 共用 `BgTask`；`resource_session` 借用 `slurm` 字段 |
| 重复实现 | attach/keyPattern 校验 4 处，退避 3 处，原子写 3 套 |
| 缺少 follow-up 定时器和任务记忆 | agent 无法“N 分钟后叫醒我”；被唤醒时不知道当初启动任务的意图 |
| 无人值守时缺少权限模型 | 定时任务可以执行任意命令 |
| 文档门禁过重 | `scripts/docs/lib.mjs` 2393 行，`manifest.json` 1481 行，还约束了代码写法 |

## 3. 总体架构

```
┌──────────────── pi 会话（交互式或 headless） ───────────────┐
│ adapter/pi : tools · commands · renderer · UI               │
│ InboxWorker: lease 认领 → 拉取 pending → 合并 → 唤醒 → ack   │
└──────────────────▲───────────────────────┬──────────────────┘
                   │ IPC（协议 3，JSON-RPC）│
┌──────────────────┴───────────────────────▼──────────────────┐
│ daemon（每个 service root 一个；本地、远端各一个）           │
│  Store (node:sqlite)  jobs · events · timers · outbox ·     │
│                        notes · leases · policy_audit        │
│  Executors   process │ watch(slurm, resource_session) │ agent│
│  Scheduler   到期 timer → events                             │
│  Waker (P4)  无 lease 的 pending 收件箱 → headless pi        │
│  Dispatcher  outbox → footer / OS 通知 / webhook             │
│  Supervisor  每个 job 一个分离进程（沿用 2.x 模型）          │
└─────────────────────────────────────────────────────────────┘
```

### 原则

- **单写者**：只有 daemon 进程打开 SQLite。扩展、remote-bridge、supervisor 都通过 IPC 读写。
- **事件优先**：任务终态、关键行命中、定时器到期、审批回复、外部 EventBus 事件，**全部先写入 `events` 表**。之后唤醒 agent 只有一条路径，就是 InboxWorker 认领。
- **执行与投递解耦**：`jobs` 只描述执行，`events` 和 `outbox` 只描述投递。
- **远端同构**：远端 daemon 与本地 daemon 是同一份代码。本地扩展通过 `RemoteClient`（SSH bridge）以相同的接口访问远端。

## 4. 领域模型（`src/domain/`，纯逻辑，不做 IO）

### 4.1 Job

```ts
type JobKind = 'process' | 'watch' | 'agent';
type Executor = 'session' | 'local' | 'remote';
type JobState =
  | 'admitting' | 'running' | 'exiting'
  | 'completed' | 'failed' | 'killed' | 'lost';

interface Job {
  id: string;                 // j_<ulid>
  owner: string;              // pi session id 或 private-*
  executor: Executor;
  kind: JobKind;
  spec: ProcessSpec | WatchSpec | AgentSpec;
  state: JobState;
  stopReason?: 'user' | 'timeout' | 'shutdown' | 'io_error';
  exitCode?: number | null;
  sources: LogSourceRef[];    // 指针：文件路径、Slurm 输出路径
  intent?: string;            // 记忆：为什么启动
  onDone?: string;            // 记忆：完成后打算做什么
  notify: 'wake' | 'notify' | 'failure' | 'none';
  timerId?: string; runIndex?: number;
  createdAt: number; startedAt?: number; endedAt?: number;
}
```

- `WatchSpec = { system: 'slurm' | 'resource_session', jobId, arrayTaskId?, logDirectory?, taskNumber?, keyPattern? }`。这样就不再借用 `slurm` 字段。
- `AgentSpec = { provider?, model?, prompt, thinking?, telemetry: boolean, attest?: AttestOptions }`。
- `lost` 是新增的终态，表示 supervisor 不可达且无法验证状态。2.x 中这类情况记为 unknown，不改变状态，也不会进入收件箱。

### 4.2 Job 状态机

```
admitting ──spawn ok──▶ running ──exit/term──▶ exiting ──metadata durable──▶ completed|failed|killed
    │                      │
    └─REQUEST_NOT_SENT─▶ (删除)   └─supervisor 不可达且超过 lostAfter──▶ lost
```

- 只有进入终态时才写入 `events(type='job.terminal')`。这一步和 `jobs` 的状态更新放在**同一个 SQLite 事务**里。2.x 用 gate 和 promise 保证“先发布终态再通知”，3.0 改由事务保证原子性。

### 4.3 Event（Inbox）

```ts
type EventType =
  | 'job.terminal' | 'job.keyline'
  | 'timer.due'
  | 'approval.answer'
  | 'external';               // EventBus / webhook
type EventStatus = 'pending' | 'claimed' | 'delivered' | 'done' | 'dead';

interface InboxEvent {
  id: string;                 // e_<ulid>
  owner: string;
  dedupeKey: string;          // 例如 job:<id>:terminal；UNIQUE(owner, dedupeKey)
  type: EventType;
  payload: unknown;
  status: EventStatus;
  claimedBy?: string;         // lease id
  attempts: number;
  createdAt: number; deliveredAt?: number;
}
```

- `delivered` 表示消息已发进会话；`done` 表示 receipt 已确认，也就是会话树中出现了对应的 `custom_message`。
- 超过 `maxAttempts`（默认 20）或 TTL（默认 7 天）后变为 `dead`。dead 事件会显示在 UI 里，不会静默丢弃。

### 4.4 Timer

```ts
interface Timer {
  id: string;                 // t_<ulid>
  owner: string;
  type: 'followup' | 'schedule';
  dueAt: number;              // 下一次触发
  cron?: string; tz?: string; // 仅 schedule
  action: { wake: string } | { run: JobSpecInput };
  overlap: 'skip';            // 沿用 2.x：先认领再执行，重叠则跳过
  failures: number;           // 连续 5 次失败自动暂停
  status: 'active' | 'paused' | 'done' | 'deleted';
}
```

### 4.5 Note（任务记忆）与 reported 账本

- `notes(subject_type, subject_id, intent, next_steps, updated_at)`：记录 job 或 timer 的意图与后续计划。
- `reported(owner, dedupe_key, channel, at)`：记录已向 agent 或用户报告过的内容，防止重复播报。

### 4.6 Outgoing（Outbox）

```ts
interface Outgoing {
  id: string; owner: string;
  channel: 'footer' | 'os' | 'webhook';
  severity: 'info' | 'warn' | 'error' | 'approval';
  body: string; dedupeKey: string;
  status: 'pending' | 'sent' | 'dropped';
}
```

### 4.7 共享工具（各只保留一份）

`domain/validate.ts`（attach、keyPattern、spec），`domain/backoff.ts`，`store/atomic-file.ts`（只用于日志与 sidecar）。

## 5. 存储：`node:sqlite`

### 5.1 位置与打开方式

- 数据库路径：`<serviceRoot>/state.db`。本地 service root 为 `~/.pi/background-tasks`，远端为 `~/.pi/background-tasks-remote`。可用 `PI_BG_DB_DIR` 覆盖。
- **只有 daemon 打开数据库。** daemon 已经有单实例锁，因此自然满足单写者条件。
- 启动时检测数据库所在目录的文件系统：
  - 本地文件系统（ext4/xfs/btrfs/NTFS/APFS）：`journal_mode=WAL`，`synchronous=NORMAL`。
  - 网络或并行文件系统（BeeGFS/NFS/Lustre/CIFS，通过 `statfs` 的 magic 判断，Windows 用 `GetDriveType`）：`journal_mode=DELETE`，`locking_mode=EXCLUSIVE`，`synchronous=FULL`。同时给出建议：设置 `PI_BG_DB_DIR` 指向节点本地盘。
- Node 版本要求 ≥ 22.13（`node:sqlite` 无需 flag）。本机为 v22.23.4。**待确认**：moon 登录节点的 Node 版本。如果不满足，远端 bundle 需要自带 Node 运行时。

### 5.2 Schema（v3）

```sql
CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT);          -- schema_version 等
CREATE TABLE jobs(
  id TEXT PRIMARY KEY, owner TEXT NOT NULL, executor TEXT, kind TEXT,
  spec TEXT NOT NULL, state TEXT NOT NULL, stop_reason TEXT, exit_code INTEGER,
  sources TEXT, notify TEXT, timer_id TEXT, run_index INTEGER,
  supervisor_pid INTEGER, supervisor_token TEXT,
  created_at INTEGER, started_at INTEGER, ended_at INTEGER, forgotten_at INTEGER);
CREATE INDEX jobs_owner_state ON jobs(owner, state);
CREATE TABLE events(
  id TEXT PRIMARY KEY, owner TEXT NOT NULL, dedupe_key TEXT NOT NULL,
  type TEXT NOT NULL, payload TEXT, status TEXT NOT NULL, claimed_by TEXT,
  attempts INTEGER DEFAULT 0, created_at INTEGER, delivered_at INTEGER, done_at INTEGER,
  UNIQUE(owner, dedupe_key));
CREATE INDEX events_pending ON events(owner, status, created_at);
CREATE TABLE timers(
  id TEXT PRIMARY KEY, owner TEXT NOT NULL, cwd TEXT, type TEXT, due_at INTEGER,
  cron TEXT, tz TEXT, action TEXT, failures INTEGER DEFAULT 0, status TEXT,
  created_at INTEGER, updated_at INTEGER);
CREATE INDEX timers_due ON timers(status, due_at);
CREATE TABLE timer_runs(timer_id TEXT, run_index INTEGER, job_id TEXT, fired_at INTEGER,
  outcome TEXT, PRIMARY KEY(timer_id, run_index));
CREATE TABLE outbox(id TEXT PRIMARY KEY, owner TEXT, channel TEXT, severity TEXT,
  body TEXT, dedupe_key TEXT, status TEXT, created_at INTEGER, sent_at INTEGER,
  UNIQUE(owner, channel, dedupe_key));
CREATE TABLE notes(subject_type TEXT, subject_id TEXT, intent TEXT, next_steps TEXT,
  updated_at INTEGER, PRIMARY KEY(subject_type, subject_id));
CREATE TABLE reported(owner TEXT, dedupe_key TEXT, channel TEXT, at INTEGER,
  PRIMARY KEY(owner, dedupe_key, channel));
CREATE TABLE leases(owner TEXT PRIMARY KEY, holder TEXT, kind TEXT,  -- interactive|headless
  expires_at INTEGER, heartbeat_at INTEGER);
CREATE TABLE approvals(id TEXT PRIMARY KEY, owner TEXT, action TEXT, request TEXT,
  status TEXT, answer TEXT, created_at INTEGER, answered_at INTEGER);
CREATE TABLE seen(owner TEXT, job_id TEXT, PRIMARY KEY(owner, job_id));
CREATE TABLE forgotten(identity_hash TEXT PRIMARY KEY, at INTEGER);  -- 取代 monitor-exclusion 文件
```

### 5.3 文件仍然保留的部分

- `tasks/<jobId>/output.log`、各个 source 日志、`supervisor.log`、attestation 的 sidecar。
- supervisor 不直接写数据库。它通过 IPC 上报状态；daemon 不可达时写 `supervisor-exit.json` 作为兜底，daemon 重启后据此对账。

### 5.4 保留策略

- 终态 job 最多保留 `retention.jobs`（默认 500 个或 30 天）。仍有未完成 event 的 job 不清理。
- 日志目录随 job 记录一起清理。2.x 中 `.pi/tasks/<session>-<pid>` 只增不减的问题由此解决：会话型 job 的日志也改到 service root 下统一管理。

### 5.5 从 2.x 迁移

daemon 首次以 v3 启动时：

1. 扫描 `tasks/*/record.json`（recordVersion 2）和 `schedules/*`，导入 `jobs`、`timers`、`timer_runs`。
2. 处理 2.x 中 `notified=false` 的终态任务：为其生成 `job.terminal` 事件，dedupeKey 与 2.x 的任务 id 保持一致，避免重复通知。
3. 原始文件移到 `legacy-v2/` 保存，不删除；在 `meta` 中记录 `migrated_from=2`。
4. 协议 2 的旧 daemon 沿用 2.x 已有的 takeover 机制替换。

## 6. Inbox 与 Worker

### 6.1 Lease

- 交互式 pi 会话启动或重新绑定时，调用 `lease.acquire(owner, kind='interactive', ttl=30s)`，每 10 秒发一次心跳。
- 交互式 lease 优先于 headless lease：交互式会话上线后，daemon 通知 headless worker 在本轮结束后退出（见 §9）。
- lease 替代了 2.x 的 `Symbol.for` 进程全局单例和 reload 交接协议。`/reload` 时新实例直接重新获取 lease 即可。

### 6.2 认领与投递循环（InboxWorker，运行在扩展中）

```
on idle (agent 不在运行，且无排队消息):
  events = inbox.claim(owner, leaseId, limit=20)        -- pending → claimed（原子）
  if empty: return
  msg = render(events)                                   -- 合并为一条 <background-events>
  pi.sendMessage(msg, {deliverAs:'followUp', triggerTurn: any(e.wake)})
  inbox.markDelivered(ids)
  receipt 确认会话树中存在 details.batchId → inbox.ack(ids) → done
on agent running:
  新事件保持 pending；本轮结束后的 idle 时刻统一投递（foldPolicy=next）
```

- `foldPolicy`：`next`（默认）、`interrupt`（失败类事件立刻打断当前轮次）、`steer`（作为 steering 消息注入当前轮次）。可在设置中按事件 severity 配置。
- 每个批次的 wake 决策：只要有一条事件要求 wake，就触发一轮；其余事件只作为通知附带。
- `claimed` 状态超过 lease 失效时间未 ack 的事件，会回退为 `pending`。

### 6.3 消息渲染

```xml
<background-events batch="b_..." count="3">
  <event type="job.terminal" job="j_..." name="train-sft" state="failed" exit="1">
    <intent>验证 lr=3e-5 是否稳定</intent>
    <on-done>若 loss NaN 则回滚到 ckpt-3 并降 lr</on-done>
    <tail source="digest">...</tail>
  </event>
  <event type="timer.due" timer="t_..." wake="检查 job 12345 的评测结果"/>
  ...
</background-events>
```

### 6.4 EventBus（对外 API v2）

- 在 v1 的 `capabilities|run|status|logs|kill` 之外，新增 `event.publish`（外部系统向 inbox 投递事件，必须带 dedupeKey）、`timer.*`、`forget`。
- v1 通道保留一个大版本，作为兼容层。

## 7. Timers 与调度器

- 调度器运行在 daemon 中，每 1 秒执行一次：`SELECT ... WHERE status='active' AND due_at<=now`。在同一个事务内：
  - follow-up：`status='done'`。
  - schedule：用 `cron.next(now, tz)` 更新 `due_at`；遇到 DST 和错过的触发时合并为一次（沿用 2.x 的 coalescing 规则）。
  - `action.wake`：写入 `events(type='timer.due')`。
  - `action.run`：先经过权限检查（§10），通过后创建 job，并在 `timer_runs` 中登记；正在运行时 skip。
- 限额：每个 owner 最多 64 个 active timer；单个 cwd 最多 32 个 schedule（沿用 2.x）。
- `/bg-scheduler off` 只暂停调度器，不删除定义（沿用 2.x）。

## 8. Memory

- `bg_run`、`bg_timer` 支持 `intent` 和 `onDone` 参数，写入 `notes`。agent 也可以用 `bg_note` 更新进度。
- 渲染事件时自动附上对应的 note（§6.3）。
- 只存指针（日志路径、Slurm id），不复制日志内容。
- 写入 `reported` 账本的时机：事件 `done`，或 outbox `sent`。
- 范围控制：不实现用户画像或用户笔记，这些已由 pi 的 AGENTS.md 和 skills 体系承担。本包只负责“任务进度”这一类记忆。

## 9. P4：headless 唤醒（Waker）

### 9.1 触发条件（daemon 每 5 秒检查一次）

- 某个 owner 存在需要 wake 的 `pending` 事件，并且：
- 该 owner 没有有效 lease，并且：
- policy 中 `headless.enabled=true`，且该 owner（会话）已经**显式登记**：用户在会话中执行 `/bg always-on on`，或 `bg_timer` 设置了 `headless:true`。默认不会给任何会话开启。
- 预算检查通过（§9.3）。

### 9.2 执行方式

- daemon 先以 `kind='headless'` 获取 lease，再启动：
  `pi -p --session <sessionFile> --mode json --extension <self>`，以及 policy 中配置的 `--tools` 白名单和模型参数。
- headless pi 中的本扩展检测到 `PI_BG_HEADLESS_LEASE=<id>` 后，以 worker 身份运行：认领事件，投递一次，等 agent 结束后 ack，然后退出。
- headless 运行本身也作为一个 `kind='agent'` 的 job 记录在 `jobs` 中，可以在 UI 中查看和停止。它自己不会产生 `job.terminal` 唤醒事件，避免形成递归循环；失败时只写 outbox。
- Windows 下通过 `pi-launch.ts` 解析可执行文件路径，并遵守 32,767 字符的命令行上限；prompt 改用文件传递。

### 9.3 护栏

| 护栏 | 默认值 |
|---|---|
| 每个 owner 每日 headless 运行次数上限 | 24 |
| 单次运行超时 | 20 分钟 |
| 全局并发 headless 运行数 | 1 |
| 工具白名单 | read、bash（受 policy 约束）、bg_*（不含 stop/forget）、send_user |
| 连续失败 | 3 次后对该 owner 自动关闭 always-on，并写 outbox |
| 交互会话上线 | headless 在本轮结束后释放 lease；不会被强制 kill |

### 9.4 会话一致性

- 同一个 session 文件同时只允许一个持有者：headless 运行期间，交互式 pi 打开同一会话时，扩展显示“后台代理运行中”并等待 lease 释放。
- **待确认**：pi 是否支持两个进程对同一 session 文件的并发保护。如果不支持，lease 就是唯一的保护手段。

## 10. Permissions

### 10.1 策略文件

位置：`<serviceRoot>/policy.json`，按 owner 或 cwd 覆盖。

```jsonc
{
  "unattended": {                       // 定时器 run、headless 运行适用
    "commands": { "allow": ["^sbatch ", "^python scripts/"], "ask": [".*"] },
    "stopRemote": "deny",               // 不允许无人值守地停止远端任务
    "maxActiveJobsPerOwner": 8          // 例如 moon 作业上限
  },
  "headless": { "enabled": false, "dailyRuns": 24, "timeoutSeconds": 1200,
                "tools": ["read", "bash", "bg_run", "bg_inspect", "bg_timer", "bg_note", "send_user"] },
  "outbox": { "os": true, "webhook": null, "quietHours": "23:00-08:00" }
}
```

- 决策只有 `allow`、`ask`、`deny` 三种；底线规则（watcher 从不 `scancel`）写死在代码里，不能被策略放宽。

### 10.2 Deferred 审批

1. 判定为 `ask` 的动作写入 `approvals`，并生成一条 `outbox(severity='approval')`。
2. 交互 UI 显示审批卡片，也可以用 `/bg approve|deny <id>` 处理。
3. 用户的回答写入 `events(type='approval.answer')`，在下一轮唤醒 agent 时附带原请求上下文，并执行（或拒绝）原动作。
4. 审批等待期间，worker 继续处理其他事件。

## 11. Outbox 与 Dispatcher

- 渠道：
  - `footer`：badge，seen 状态持久化在 `seen` 表。
  - `os`：Linux 用 `notify-send`，macOS 用 `osascript`，Windows 用 toast。
  - `webhook`：通用 JSON POST，飞书、Slack 用模板适配。
- 节奏：按 owner 和渠道限速；quietHours 内非 error 级别的消息延后发送；同一个 dedupeKey 只发一次。
- 默认“安静”：成功完成只更新 footer；失败、审批、agent 主动 `send_user` 的消息才发往 os 和 webhook。
- 新工具 `send_user(body, severity)`：headless 运行时向用户报告结果的唯一途径。

## 12. 执行器（Executors）

```ts
interface ExecutorDriver {
  admit(spec, ctx): Promise<AdmitResult>;      // 返回 supervisor 句柄
  stop(job, reason): Promise<void>;
  probe(job): Promise<ProbeResult>;            // 对账用
}
```

| executor | 说明 |
|---|---|
| `local` | 本地 daemon 加 supervisor（2.x 的分支 B），默认用于 process 和 watch |
| `remote` | 远端 daemon，经 SSH bridge 访问；同一套接口（2.x 的分支 A） |
| `session` | 生命周期绑定会话的子进程：带 telemetry 的 agent job、旧式 `spawn` provider（2.x 的分支 C） |

- `kind` 与 `executor` 正交。watch 只是 supervisor 中的一种 runner（`slurm-watch`），不再搭在 shell admission 上。
- 外部 provider 发现机制（`sydney-kit:bg-execution:v1`）保留，作为 `remote` 和 `session` executor 的注册来源。
- 遥测 wrapper 从模板字符串改为独立文件 `runtime/pi-telemetry-wrapper.cjs`，随 bundle 发布。

## 13. Windows

- 保持 2.x 的全部行为：`cmd /d /s /c` 策略、`taskkill /T` 后接 `/F`、命名管道 IPC、`pi-launch` 的路径限定。
- 2.x 中 `registry.ts:2400-2812` 的 Windows kill 状态机移到 `executors/windows-tree.ts`，由 `ProcessRunner` 统一调用。
- 修正 2.x 的问题：`bg_schedule` 在 `extension.ts:822` 写死了 `/bin/sh -c`。3.0 中所有 shell 启动都经过 `domain/shell.ts`。
- `node:sqlite` 在 Windows 上可用；文件系统检测使用 `GetDriveTypeW`（网络驱动器按网络文件系统处理）。
- CI 中 `windows-latest` 运行 unit、daemon 集成和 Windows 专项测试。

## 14. 插件

| 插件 | 内容 | 状态 |
|---|---|---|
| `plugins/attest` | 2.x 的 `bg_run_pi_attested` 逻辑；通过 `bg_run({kind:'agent', attest:{reportPath,...}})` 启用；校验和 sidecar 不变 | 待确认（D5） |
| `plugins/telemetry` | agent job 的 token、工具、模型统计 | 内置，默认开启 |

- attestation 原先会强制给 Anthropic 子进程加载 `anthropic-attribution`。3.0 不再内置这一依赖，改为 `attest.extraExtensions` 配置项，由用户自行指定。

## 15. 工具与命令

### 15.1 工具

| 3.0 工具 | 参数要点 | 兼容别名 |
|---|---|---|
| `bg_run` | `kind`、`command`/`watch`/`agent`、`executor?`、`intent?`、`onDone?`、`notify?`、`keyPattern?`、`logs?`、`timeoutSeconds?` | `bg_run`（`isAgent`、`attach` 等旧参数可识别）、`bg_run_pi_attested` |
| `bg_inspect` | `id?`（job 或 timer）、`source?`、`maxBytes?`、`tail?`；不带 id 时列出全部 | `bg_status`、`bg_logs` |
| `bg_stop` | `id` | `bg_kill` |
| `bg_forget` | `id`（完整 id）、`force?` | — |
| `bg_timer` | `action`、`in`/`at`/`cron`、`tz?`、`do:{wake}`或`do:{run}`、`headless?` | `bg_schedule` |
| `bg_note` | `id`、`intent?`、`nextSteps?` | — |
| `send_user` | `body`、`severity` | —（仅 headless 或可选启用） |

别名保留整个 3.x 周期，调用时会附带弃用提示。系统提示中只列出新名称。

### 15.2 命令

`/bg [list|logs <id>|stop <id>|forget <id>|timers|approve <id>|deny <id>|always-on on|off|status|settings]`，以及 Task Manager 浮层（shift+down）。2.x 的 14 个命令保留为别名。

## 16. 代码结构

```
src/
  domain/        job.ts event.ts timer.ts note.ts policy.ts validate.ts backoff.ts shell.ts ids.ts
  store/         db.ts（打开、PRAGMA、文件系统检测）migrations/ repo/*.ts atomic-file.ts
  daemon/        main.ts server.ts scheduler.ts waker.ts dispatcher.ts reconcile.ts
  runtime/       supervisor.ts runners/{process,slurm-watch,resource-session}.ts log-sources.ts
                 windows-tree.ts pi-telemetry-wrapper.cjs
  client/        daemon-client.ts local.ts remote-ssh.ts bridge.ts protocol.ts
  adapter/pi/    extension.ts（薄层）session-controller.ts worker.ts receipt.ts
                 tools/*.ts commands.ts renderer.ts eventbus-v2.ts compat-v1.ts
  ui/            manager/ footer/ log-view/ approvals/
  plugins/       attest/ telemetry/
```

- `daemon` 和 `runtime` 用 TypeScript 编写，经 esbuild 打包成 `dist/runtime/*.mjs`，作为运行时 bundle（按 sha256 安装，沿用 2.x 机制）。
- `adapter/pi/session-controller.ts` 承担 2.x `extension.ts` 中的闭包状态，每个会话一个实例，用显式的 `dispose()` 代替 generation 计数器。
- 依赖方向固定为 `adapter → client → (IPC) → daemon → store/domain`；`domain` 不依赖其他任何层。用 lint 规则禁止依赖倒流和循环依赖。

## 17. 移出本包的内容

- `anthropic-attribution`（含 `/claude-cache`）移到独立仓库，从 `pi.extensions` 中删除。
- 删除 update-check 和 `/bg-update`。如果以后需要更新提示，改为指向 CrossStar 自己的源。
- 删除 `managed task`（只有测试在用）。
- 文档门禁改为：根据工具和命令 schema 自动生成参考文档，再加链接检查。删除 `manifest.json`、`attestations.json` 和 AST 注册约束。

## 18. 测试策略

| 层 | 方式 |
|---|---|
| domain | 纯单元测试，加上状态机和调度的属性测试（fast-check） |
| store | 内存 SQLite 与文件 SQLite；迁移测试使用 2.x 的样本目录 |
| daemon/runtime | 真实进程集成测试：kill 和重启 daemon、supervisor 丢失、对账、P4 waker |
| adapter | scripted-provider 端到端：合并唤醒、receipt、lease 交接、审批回路 |
| 平台 | Linux、macOS、Windows 三平台 CI；PTY 测试保留 |

测试缝统一改为构造函数注入 `Clock`、`Spawner`、`Store`，生产代码中不再出现 `PI_BG_TEST_*` 环境变量。

## 19. 里程碑

| 阶段 | 内容 | 完成标准 |
|---|---|---|
| P0 清理 | 移出 attribution 和 update-check；抽出 `domain/`；registry 按 executor 拆分；Windows kill 独立 | 2.x 现有测试全部通过；对外行为不变 |
| P1 存储与 Inbox | `node:sqlite` store、迁移器、协议 3；终态写入 events；InboxWorker 合并唤醒和 lease；EventBus v2 | 同时完成的 N 个任务只触发 1 次唤醒；daemon 被 kill 后不丢事件 |
| P2 Timers 与 Memory | `bg_timer`（follow-up 和 schedule）、notes、`bg_note`、reported 账本、`bg_inspect` | follow-up 到期后唤醒消息中带有 intent |
| P3 Permissions 与 Outbox | policy、approvals、dispatcher（os/webhook）、`send_user`、seen 持久化 | `ask` 动作完整走通审批回路 |
| P4 Headless | waker、headless worker、护栏、交互会话交接 | 会话离线时定时器能唤醒 agent 并通过 outbox 报告；预算护栏生效 |
| GA | 文档、迁移指南、别名弃用提示 | 三平台 CI 全绿 |

## 20. 风险与待确认事项

1. **moon 登录节点的 Node 版本**：需要 ≥ 22.13；否则 bundle 要自带 Node，或者远端暂缓迁到 SQLite。
2. **BeeGFS 上的 SQLite**：以单写者加 EXCLUSIVE 锁模式运行；需要在 moon 上实测 daemon 被 kill -9 后数据库能否恢复。
3. **pi session 文件的并发访问**（P4）：需要确认 pi 对同一会话被多个进程同时打开的行为。
4. **headless 成本**：护栏的默认值需要在 dogfood 阶段调整。
5. **attestation 去留**（D5）。
6. 外部 provider（sydney-kit）需要同步升级到协议 3。在此之前，2.x 协议的 provider 降级为 `session` executor 使用。
