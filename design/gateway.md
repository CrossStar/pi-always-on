# 本地网关与客户端协议（gateway）

状态：设计稿，2026-12-06。对应新项目 `ao-desk`（跨平台桌面/移动客户端，见该仓库 `design/client.md`）。

本文定义 pi-always-on 对**图形客户端**暴露的接口：怎么连、怎么鉴权、能调用什么、怎么收事件、怎么完成首次配置。客户端只通过这份协议和引擎打交道，不读写 `config.json`、数据库或运行目录。

---

## 1. 目标与非目标

**目标**
- 让一个不会写配置、不会用终端的用户，只靠图形界面完成：添加计算资源、填模型 API key、提交实验、看进度和日志、处理审批、和 agent 对话。
- 图形客户端和 pi 终端看到的是**同一个 hub**：同一套任务、作业、审批。
- 协议版本化、有机器可读的 schema。客户端和引擎可以各自发布。
- 引擎能以**单个可执行文件**的形式被客户端内置（sidecar），用户不需要装 Node。

**非目标**
- 不对局域网或公网开放。网关只监听回环地址；远程访问（手机）走中继，见 §9。
- 不做多用户。一个 hub 属于一个人，和现在一样。
- 不替代 pi 的 RPC。pi 扩展继续走 Unix socket 或命名管道；网关是同一套 handler 的另一个入口。

## 2. 传输

| 项 | 选择 | 理由 |
|---|---|---|
| 地址 | `127.0.0.1:<随机端口>`，启动时选空闲端口 | 不与其他程序冲突；只接受本机连接 |
| 协议 | WebSocket 上的 JSON-RPC 2.0（与现有 `RpcPeer` 同一帧格式）；另有 `GET /healthz` | 双向：客户端调用，hub 推送事件；直接复用 `RpcPeer` |
| 实现 | 自写最小 WebSocket 服务端（RFC 6455：握手、文本帧、ping/pong、关闭；约 200 行），不加依赖 | 依赖最少原则；只服务本机，不需要扩展和压缩 |
| 发现 | 启动后写 `<home>/gateway.json`（权限 600）：`{ "url": "ws://127.0.0.1:53817/v1", "token": "…", "pid": 1234, "api": 1 }` | 客户端读这个文件就能连上；文件权限即访问控制 |
| 启用 | `config.json` 的 `gateway: { enabled: true }`；sidecar 模式（§8）默认开启 | pi 用户不需要时不监听任何端口 |

## 3. 鉴权与信任等级

### 3.1 连接鉴权

- WebSocket 握手必须带 `Authorization: Bearer <token>`（浏览器环境不能设置头，可改用首条消息 `auth.hello { token }`，否则 5 秒内断开）。
- token 是 32 字节随机数，每次 hub 启动时重新生成，写进 `gateway.json`。
- **防 DNS 重绑定**：`Host` 必须是 `127.0.0.1:<port>` 或 `localhost:<port>`。
- **防网页跨站**：`Origin` 必须在白名单里，即 Tauri 的 `tauri://localhost`、`http://tauri.localhost`、`https://tauri.localhost`，网关自己的来源（`/demo` 调试页），以及 `config.gateway.allowedOrigins`（开发时用，例如 `http://localhost:1420`）。不满足就拒绝握手。
- 浏览器一定会带 `Origin`；原生客户端（Node、Rust）可以不带，此时只靠令牌。
- 无论是否用请求头鉴权，连接都要先调用 `auth.hello` 声明类别；在此之前只有 `auth.hello` 可用，其他方法返回“方法不存在”。令牌错误时返回拒绝并以 1008 关闭。

### 3.2 客户端类别

每条连接在 `auth.hello` 时声明类别，hub 按类别决定权限：

| 类别 | 来源 | 权限 |
|---|---|---|
| `local-ui` | 本机桌面客户端（持有 `gateway.json` 中的 token） | 与 pi 终端相同：所有查询、提交、停止、两类审批、确认自主配置、修改配置 |
| `remote-owner` | 经中继接入、配对时选为主设备（owner）的设备（§9.4） | 与 `local-ui` 相同，只有 `daemon.shutdown` 与 agent 宿主协议除外 |
| `remote-device` | 经中继接入的普通设备（member，手机） | 与飞书相同：查询、运维类审批、**收紧**权限（如关闭自主模式）、提问。研究类审批、放宽权限、修改配置一律拒绝 |

“放宽只能由本人”（D33，T1 后为 D41）：本人级调用方是 pi 终端、本机桌面客户端和主设备；代码里统一用 `src/kernel/common/caller.ts` 的 `isOwnerLevel`。

## 4. 会话、在场与事件

### 4.1 客户端也是会话，但不消费队列

- 图形客户端连接后调用 `session.hello { kind: 'ui', clientId, name }`，在 `/ao sessions` 里显示为“桌面客户端”。
- **它不认领任务队列**（不调用 `events.claim`）。任务事件仍由 pi 主驾驶会话或后台 agent 处理；客户端是观察者，只订阅并展示。这样就避免了“客户端开着就把事件吞掉、agent 收不到”。
- 如果用户没有 pi 会话，也没启用后台 agent，任务事件进摘要，客户端在看板上显示为“未读”。

### 4.2 在场

客户端按窗口状态上报 `session.presence`：
- 窗口在前台、且最近 `idleAwayMinutes` 内有操作：`present`；
- 最小化到托盘或长时间无操作：`away`。

hub 计算某个 owner 是否在场时，同一用户的任何 `present` 会话都算在场（与现在一致）。所以用户盯着桌面客户端时，不会再收到手机推送。

### 4.3 订阅

```
events.subscribe { scope: 'all' | { task } | { job }, sinceSeq? }  → { subscription, seq }
  ← notify 'event'   { subscription, event: AoEvent }
  ← notify 'changed' { kind: 'job' | 'task' | 'approval' | 'matrix' | 'agent' | 'peer', id }
events.unsubscribe { subscription }
```

- `event` 是原始事件（`research.job.terminal` 等，类型见 `src/kernel/domain/event.ts`）。客户端用它渲染时间线。
- `changed` 只说“哪个对象变了”。客户端收到后调用对应的 `*.get` 重新拉取，这样不需要在协议里定义一套增量格式。
- `sinceSeq`：断线重连后补发错过的事件（hub 事件表已有单调 seq）。

### 4.4 日志跟随

```
logs.follow { job, source, fromOffset? } → { stream }
  ← notify 'logs.chunk' { stream, offset, text }   // 每块 ≤ 16 KB，至多每 500 ms 一次
logs.unfollow { stream }
```

底层复用 `logs.read` 的有界读取，hub 端按偏移量轮询 exec。远端日志不整份传输。

## 5. 方法清单（v1）

现有 handler 原样暴露。下表列出客户端会用到的，并标出需要新增的。

| 组 | 方法 | 说明 |
|---|---|---|
| 会话 | `auth.hello` **新** · `session.hello` · `session.presence` · `hub.info` | |
| 任务 | `tasks.list` · `tasks.create` · `tasks.close` · `tasks.get` **新** | `tasks.get` 返回任务详情、作业、待审批、未读数 |
| 工作区（W2） | `tasks.watch` · `tasks.away` · `grants.actions/list/create/update/revoke` · `agent.history` · `agent.post`；通知 `agent.message` | 值守项、离开摘要、常设授权、任务对话（design.md §11.6、§13.4）。`tasks.list` 每项带 `approvals` 与 `activity`。授权的新建与放宽只限 pi 与 `local-ui` |
| 作业 | `jobs.list` · `jobs.get` · `run.submit` · `run.attach` · `job.stop` · `job.forget` · `logs.read` · `logs.follow` **新** | |
| 矩阵 | `research.matrix.list/get/pause/resume` · `research.pipeline.status` | |
| 审批 | `approvals.list` · `approvals.answer` | 信任等级在 `approvals.answer` 内检查 |
| 交代单 | `duties.list/get/create/update` | 表单向导生成交代单 |
| 定时器 | `timers.list/create/cancel` | |
| 产出（V3） | `artifacts.list` · `artifacts.get`；通知 `changed { kind: 'artifact', id }` | 工作区 agent 交付的表格、文档、图表、网页、代码与文件（design.md §12.8、D40、D43）；list 每项为最新版本、不带内容（file 不带 `data`）；get 的 file 类带 `file.data`（base64，每版 ≤ 8 MB）；手机只读 |
| agent | `agent.status` · `agent.ask` · `agent.history` · `agent.post` | 按任务的对话记录用于客户端的聊天界面（W2）。W3：启用后台 agent 时 `agent.post` 的消息交给该工作区的 agent，它用工作区工具做事，回复与卡片（`batch`、`job`、`timer`、`file`、`artifact`、`approval`、`grant`）经 `agent.message` 推送；宿主侧另有 `agent.wsInfo/wsMessages/wsSay/wsFiles/wsAct/wsBatch/wsArtifacts`（带值班令牌，风险判定在 hub，design.md §12.8） |
| 自主 | `research.autonomy.status/draft/confirm/off` | `confirm` 只允许 `local-ui` |
| 文档批处理 | `docs.files.list/read` · `docs.batch.create/list/get/resume` · `docs.review.set` · `docs.models.providers/get/set/test` | docs 包（framework.md F1）；包的方法名以包名为前缀；`docs.models.*` 是 docs 包自己的模型设置（国内 OpenAI 兼容厂商，key 写 `secrets.env`），与后台 agent 的 `setup.models.*` 分开；没有单独配置 agent 模型时，后台 agent 借用这里设的模型（W3） |
| 早报 | `digest.get` · `reports.latest` **新** | |
| 配置 | `setup.*` **新**，见 §6 | 只允许 `local-ui` |
| 协议 | `api.describe` **新** | 返回 api 版本、方法列表和 schema 哈希 |

### 5.1 版本规则

- 路径带主版本：`/v1`。`gateway.json` 的 `api` 字段是引擎支持的最高主版本。
- 同一主版本内只做**加法**：新方法、新的可选字段、新的事件类型。客户端必须忽略不认识的字段和事件。
- 删除或改变语义时升主版本，旧版本至少保留一个发布周期。
- 客户端连接时调用 `api.describe`，按 schema 哈希判断是否需要提示用户更新。

### 5.2 Schema 导出

- 所有方法的参数和返回值、网关推送的通知用 TypeBox 定义（pi 扩展已在用），定义在 always-on SDK 的 `@always-on/protocol`（`METHODS`、`NOTIFICATIONS`），引擎用它的固定副本 `vendor/always-on/protocol/`，经 `src/sdk/protocol.ts` 引用；改协议先改 SDK 再同步（`vendor/always-on/README.md`）。内核不引用它：daemon 把 `PROTOCOL_V1` 注入网关，`api.describe` 的 `schemaHash` 是 `{ api, methods, notifications }` 规范 JSON（键排序）的 sha256 前 16 位。
- 构建时生成 `dist/protocol/gateway.v1.schema.json`（`{ api, schemaHash, $defs, methods: { 名: { params, result } }, notifications }`）。`NAMED_SCHEMAS` 里的共用结构（`Job`、`Approval`、`AoEvent` 等）放进 `$defs`，用到处换成 `$ref`，客户端生成的是具名类型；展开后与原 schema 完全一致（`tests/protocol-doc.test.ts`），哈希按展开形式计算。SDK 的 `packages/client` 从同一份定义生成类型，不手抄；引擎不另出 `.d.ts`。
- 结果对象不设 `additionalProperties: false`：同一主版本可以加字段，客户端忽略不认识的字段。
- 测试：每个方法的真实返回值都要通过 schema 校验（契约测试 `tests/gateway-contract.test.ts`），网关方法表与 schema 必须一一对应，防止实现和文档漂移。

## 6. 配置即 API（`setup.*`）

向导的每一步都是一个 RPC。引擎负责写配置、校验和回滚，客户端只负责界面。所有 `setup.*` 方法都是幂等的，返回的是**完整的当前状态**，而不是只返回差量。

### 6.0 场景包

客户端面向的不只是研究者（画像分析见 ao-desk `design/personas.md`）。向导的步骤由启用的场景包决定：

```
setup.scenarios.list   → [{ id: 'research' | 'office' | 'teaching', title, enabled, steps: ['models', 'compute', 'devices', …] }]
setup.scenarios.enable { id, enabled }
```

- 每个 pack 声明自己的向导步骤、权限规则和界面术语；`setup.status.nextStep` 按已启用的包计算。
- `setup.compute.*`（SSH、Slurm）只属于 research 包。只启用 office 或 teaching 的用户，exec 只跑本机，界面上不会出现集群相关内容。
- office、teaching 包尚未设计，v1 只实现 research，但接口按多场景预留。

### 6.1 总览

```
setup.status → {
  roles, origin,
  models:   { configured: boolean, providers: [{ id, model, ok?, checkedAt? }] },
  compute:  [{ name, kind: 'local' | 'ssh', host?, state, scheduler?: 'slurm' | 'none', gpus?, problems: string[] }],
  notify:   { desktop: boolean, devices: [{ id, name, lastSeen }], feishu: boolean },
  ready: boolean, nextStep?: 'models' | 'compute' | 'devices'
}
```

### 6.2 模型（用户自带 API key）

| 方法 | 作用 |
|---|---|
| `setup.models.providers` | 可选的 provider 及其常用模型，来自 pi-ai 的模型目录（OpenAI、Anthropic、DeepSeek、Google、OpenRouter 等），附“去哪里申请 key”的链接 |
| `setup.models.set { provider, apiKey, model? }` | 写入 `<home>/secrets.env`（权限 600），设置 `hub.agent.models.default`，启用后台 agent |
| `setup.models.test { provider }` | 发一次 1 token 的请求（复用 `agent doctor --probe`），返回成功/失败和可读原因（key 无效、余额不足、网络不通） |
| `setup.models.remove { provider }` | 删除 key |

- key 只存在本机，不经过中继，也不会出现在日志和 `setup.status` 的返回值里（只返回末 4 位）。
- macOS 和 Windows 以后可以改存系统钥匙串（Keychain / Credential Manager），接口不变。

### 6.3 计算资源（SSH）

非专业用户最难的一步是 SSH 免密登录，由引擎全程代办：

| 方法 | 作用 |
|---|---|
| `setup.compute.addLocal` | 把本机登记为 exec（默认已有） |
| `setup.compute.addSsh { name, host, port?, user, password?, jumpHost? }` | 见下方流程 |
| `setup.compute.probe { name }` | 探测：能否登录、Node 能否部署、有无 Slurm（`sinfo`/`sbatch`）、GPU（`nvidia-smi`）、家目录文件系统类型与剩余空间、登录节点是否允许常驻进程（读集群说明，无法确定时提示用户确认） |
| `setup.compute.remove { name }` | 停掉远端 exec，删除登记；可选保留远端运行记录 |

`addSsh` 的流程：
1. 本机没有专用密钥时，用 `ssh-keygen -t ed25519 -N ''` 在 `<home>/ssh/` 生成一把（不碰用户已有的 `~/.ssh`）。
2. 用户提供一次密码，引擎用它把公钥追加到远端的 `~/.ssh/authorized_keys`。
   - 系统 `ssh` 不能从参数读密码，需要用 `SSH_ASKPASS` + `SSH_ASKPASS_REQUIRE=force`，指向一个从环境变量读一次性密码的小助手（OpenSSH ≥ 8.4，Windows 10 自带的 OpenSSH 也支持）。
   - 密码只在内存中停留，用完即弃，不落盘。
3. 用新密钥验证免密登录成功，在 `<home>/ssh/config` 里写一个 Host 条目（`IdentitiesOnly yes`）；hub 连远端时用 `ssh -F <home>/ssh/config`。
4. 调用 `probe`，返回结果。
5. 需要短信或 OTP 二次验证的集群：流程照常，在第 2 步的 askpass 里逐个转交提示，客户端把提示原样展示给用户。

`jumpHost` 和已有 `~/.ssh/config` 别名（高级用户）也支持：后者直接 `host: '<别名>'`，跳过第 1–2 步。

### 6.4 通知

| 方法 | 作用 |
|---|---|
| `setup.notify.desktop { enabled }` | 桌面系统通知（由客户端弹，hub 只决定发不发） |
| `setup.devices.pair` | 生成配对二维码内容（§9.2），等待手机扫码 |
| `setup.devices.list` / `setup.devices.revoke { id }` | 管理已配对设备 |
| `setup.notify.test` | 等价于 `ao notify-test`，发往所有渠道 |

### 6.5 高级项

`setup.config.get` / `setup.config.patch { jsonPatch }`：给高级用户的原始配置编辑。先校验，失败则拒绝；成功后热重载能热重载的部分，其余提示“需要重启引擎”。

## 7. 桌面通知渠道 `desktop`

新增一个和 `console`、`feishu` 平级的渠道：
- hub 把要发的通知推给所有 `local-ui` 连接（`notify 'notification'`），由客户端调用系统通知 API。
- 没有客户端连着时，在内存里保留最近 20 条，下一个客户端连上时补发，更早的合并成一条计数（G2 实现；引擎重启后不保留，手机和飞书渠道不受影响）。
- 安静时段、在场判断、合并规则与飞书完全一致（复用 outbox）。

## 8. Sidecar 打包

| 项 | 方案 |
|---|---|
| 形态 | Node SEA（single executable application）：`node --experimental-sea-config` 把 `dist/runtime/cli.mjs` 及其分块注入 Node 可执行文件 |
| 平台 | `x86_64` / `aarch64` × Linux / macOS / Windows，在三平台 CI 上分别构建 |
| 依赖 | `pi-durable`、`pi-ai` 打进 bundle（不再作为外部依赖）；飞书 SDK 仍是可选的外部依赖，sidecar 不带 |
| 约束 | SEA 只支持单个 CommonJS 入口脚本：esbuild 为 sidecar 另出一份单文件 CJS 构建（`dist/sidecar/main.cjs`），动态 import 的分块在这份构建里内联 |
| 启动 | `ao-sidecar daemon --home <客户端指定> --gateway`：前台运行，客户端管理其生命周期（退出时发 `daemon.shutdown`，等进程退出，与 `ao stop` 相同） |
| 与 pi 共存 | 同一台机器上 pi 用户也装了插件时，两者共用同一个 `<home>` 和同一个 hub（单实例锁保证只有一个）；客户端发现 hub 已由别人启动时直接连 `gateway.json`，不再拉起自己的 sidecar |
| 远端 exec | 现在的部署方式不变：hub 通过 ssh 推送 bundle，远端用集群上的 Node 运行。集群没有 Node 时，部署一个与远端架构匹配的 SEA（新增“自带运行时”部署路径） |
| 签名 | 由客户端安装包整体签名（macOS 公证、Windows Authenticode），sidecar 作为其中一个二进制 |

## 9. 中继渠道 `relay`（阶段 2，概要）

完整设计在 ao-desk 的 `design/relay.md`，这里只定引擎侧的边界。

### 9.1 引擎侧

- hub 维持一条到中继的**出站** WebSocket（不需要公网 IP）。
- 中继看到的只有：hub 的公开 ID、设备的公开 ID、密文、以及“要推一条通知”的信号。
- 来自中继的请求在 hub 内按设备角色当作 `remote-owner`（主设备）或 `remote-device`（普通设备）类别的连接，走同一套 handler 和权限检查（§3.2、§9.4）。

实现（G6，`src/kernel/relay/`）：
- `protocol/`：从 ao-desk `packages/relay-protocol` 原样复制的协议代码（WebCrypto；线上格式逐字节一致，改动先改 ao-desk）。
- `identity.ts`：hub 身份 `<home>/relay/identity.json`（StoredIdentity，权限 600，首次使用时生成）。
- `devices.ts`：`hub.db` 的 `relay_devices` 表（id、名称、平台、公钥、会话密钥原文、收发序号、配对/最近在线/吊销时间）。会话密钥要在重启后继续用，所以和身份文件一样只放在权限 700 的 `<home>` 下；吊销时清空。
- `hub-relay.ts`（`RelayHub`）：出站连接与退避重连；配对（`setup.devices.pair/confirm/list/revoke`，只在 pi 与 local-ui 的 handler 表里）；每台设备一个 `RpcPeer`，底层流的每一行是一条密封信封：解开后是 JSON-RPC 请求，回复和通知密封后发回，于是所有现有 handler（会话、通知）不用改。每台设备在 hub 里有一个观察者会话 `device:<id>`（kind ui、离开，不会让 hub 以为用户在电脑前）。白名单 `REMOTE_DEVICE_METHODS`：`hub.info`、`api.describe`、`jobs.list/get`、`logs.read`、`tasks.list`、`approvals.list/answer`、`docs.batch.list/get`、`docs.files.read`、`docs.review.set`、`digest.get`、`research.autonomy.status/off`、`agent.ask`、`extensions.list`（V4，只读；`extensions.set` 不在白名单）；其余 -32003。`approvals.answer` 只接受运维类，研究类拒绝，via 记为 `phone`。收发按设备串行，序号持久化，重放（seq ≤ 已收）被拒绝。
- `channel.ts`（`RelayChannel`）：发件箱渠道 `relay`。每台设备一条密封的 JSON-RPC 通知 `notification`（与桌面渠道同一结构），再发 `wake { to, badge, preview }`；`preview` 是用设备会话密钥、附加数据 `aodesk-relay-v1|preview|<to>|<from>` 密封的 `{ title, severity }`，不占信封序号（以后并入 relay-protocol）。
- 配对后的第一条密封消息是 `{ type: 'paired', hub: { id, name } }`（ao-desk 手机端据此完成配对）。
- 测试：`tests/relay-pairing.test.ts`（进程内假中继 `tests/fixtures/fake-relay.ts`，与 ao-desk 的中继同一线上协议）。

### 9.2 配对与加密

- 配对：`setup.devices.pair` 生成一次性的配对码，二维码里包含中继地址、hub 公钥和一次性密钥，10 分钟有效。手机扫码后双方做 ECDH P-256 密钥交换（与一次性密钥一起经 HKDF 派生），建立设备专属的会话密钥，双方显示同一个 6 位确认码；之后每条消息都用 AES-256-GCM 加密（实现时由 X25519/chacha20 改为 P-256/AES-GCM，原因见 ao-desk `design/relay.md` §3.3）。
- 推送内容：APNs / FCM 的负载里只放“有 N 条需要你处理”这类无敏感信息的提示；具体内容由手机端经加密通道向 hub 拉取。iOS 上可以用 Notification Service Extension 在本地解密后显示标题。
- 吊销：`setup.devices.revoke` 后，hub 拒绝该设备的密钥，并通知中继删除路由。

### 9.3 hub 离线时

hub 所在电脑睡眠时，手机连不上：
- 手机显示“你的电脑已离线，上次在线 xx 分钟前”。
- 中继只能告诉手机“hub 离线”，不能代答任何内容。
- 根本办法是把 hub 放到常开的地方（例如集群登录节点，见 ao-desk `design/client.md` 的“常开问题”）。

### 9.4 设备角色（T1，D41）

ao-desk `design/topology.md` §2：值守放在常开的服务器上，电脑和手机都经中继连接，按设备授权。

- **角色**：`owner`（主设备）或 `member`（普通设备）。`setup.devices.pair { role? }`（默认 member）决定对方配对成功后的角色；`setup.devices.list` 显示 `role`；`setup.devices.update { id, role }` 改角色，设备当前会话按新角色重建。`relay_devices.role` 列，T1 之前配对的设备迁移为 member。
- **谁能发起**：`setup.*` 只对本人级调用方开放（pi、local-ui、主设备），所以只有它们能发起（主设备）配对、确认、改角色、吊销。`devices.pairing { slot, device, name, platform, code, role }` 发给 local-ui 和在线的主设备；`setup.devices.wait { slot, timeoutMs? }` 长轮询同一内容（给 CLI 用）。
- **第一台主设备（无界面的服务器）**：`pi-always-on devices pair --owner` 打印 `aodesk://pair?…` 链接（暂不画二维码），等设备扫码，显示确认码，终端里 y/N 确认；无终端时用 `--yes-code <code>`（不一致就拒绝）。`devices list`、`devices revoke <id 或唯一前缀>`、`devices role <id> owner|member`。走本机 hub socket（pi 级）。
- **主设备（`remote-owner`）**：完整 handler 表，与 local-ui 相同；例外（-32003 `only available on the hub machine`）：`daemon.shutdown`（停了就无法远程拉起）与 agent 宿主协议（`agent.*` 中除 `agent.status/ask/history/post/move` 外，例如 `agent.hello/attach/claim/config/fileRead/snapshotRead/ws*`：这是宿主进程的通道，其中几项会读值守机器上的模型配置与文件）。研究类审批可以回答，via 按平台记为 `desk` 或 `phone`。不存在的方法返回 -32601（与本机网关相同）；普通设备仍一律 -32003。
- **客户端约定**（电脑客户端在中继上用与本机网关相同的 GatewayClient）：
  - `auth.hello { token, client, name }` 可选，令牌忽略（中继链路已用设备密钥认证），返回与本机网关相同的结构 `{ api, client: 'remote-owner' | 'remote-device', hub }`。它表示“客户端新开了一次连接”：hub 关掉这台设备的旧会话（旧连接的事件订阅、日志跟随、会话在场状态），换一条新的。普通设备上同样可用（无害）。
  - 主设备自己发 `session.hello { sessionId, kind: 'ui', name, presence }`（例如 `ui:desktop-<deviceId>`）和 `session.presence`；hub 不再替它建“离开”的观察者会话（手机仍是 `device:<id>`、离开）。查询以外的方法需要先 `session.hello`。
  - `events.subscribe { scope, sinceSeq }`（含断线补发）、`logs.follow` 与本机相同，`changed`、`event`、`logs.chunk/error`、`session.presence`、`agent.message` 都密封后经中继推送；`notification` 由 relay 渠道发给每台设备（与桌面渠道同一结构）。已订阅事件的设备会话从订阅收到 `agent.message`，relay 广播跳过它（不重复）；没订阅的设备（手机）照旧收到广播。
  - **闲置**：中继不告诉 hub 设备何时下线。主设备 10 分钟（`OWNER_IDLE_MS`）没有发来任何信封时，hub 关掉它的会话（订阅、日志跟随清理，会话离线），以免向离线设备的信箱持续推送。客户端在打开期间至少每 2–3 分钟发一条请求（例如 `hub.info` 或 `session.presence { input: false }`）；重连中继后重新 `auth.hello` → `session.hello` → `events.subscribe { sinceSeq }`。
- **消息大小**：引擎侧没有额外上限：RpcPeer 单行 16 MB，本机 WebSocket 实现 16 MB；密封后的帧约为 JSON 的 4/3（base64）再加几十字节。约 2 MB 的请求与回复经中继往返有测试；中继帧上限（ao-desk relay `maxFrameBytes`）需 ≥ 1.4 × 最大消息，4 MB 的 JSON 约 5.4 MB 帧。中继另有每连接 10 秒 200 帧的限速，hub 只有一条连接，主设备的日志跟随与事件推送都计入其中。
- **TODO（暂缓）二次验证**：设计要求主设备在放宽权限、研究类决定、修改配置前做一次新鲜的二次验证（系统密码或生物识别，电脑上为系统密码）。目前只按角色授权；实现时需要设备端签名的短时凭据（例如对 `{method, params 哈希, 时间}` 用设备签名密钥签名，hub 用配对时的 `signPub` 验证并限定有效期），并在 `isOwnerLevel` 之外加 `requiresStepUp(method)`。
- 测试：`tests/relay-owner.test.ts`。

### 9.5 执行节点主动连出（T3，D42）

hub 放在常开的服务器上时（ao-desk `design/topology.md`），用户的电脑在 NAT 后面，hub 不能用 ssh 连过去。电脑上的 exec 以**设备**身份连中继（中继协议不变，仍是 `role: 'device'`），在端到端层上跑一条 exec 链路，作为 hub 的 exec peer 的传输。

实现（`src/kernel/relay/`）：
- **配对**：`setup.devices.pair { kind: 'exec', name?, makeDefault? }` 开配对槽，配对码末尾加 `&x=exec`；电脑的 join（密封）里带 `kind: 'exec'`。槽的 kind 与 join 的 kind 不一致时 hub 忽略请求，电脑也拒绝不带 `x=exec` 的码。确认码、会话密钥派生、`route.add` 与手机完全相同。hub 把它登记在 `relay_devices`（新列 `kind`，旧库自动补列），名字即 exec 名；确认后的第一帧是 `{ x: 'paired', hub, name }`。电脑端状态存 `<home>/relay/exec-node.json`（600：身份、hub 公钥、会话密钥、序号；发送序号按 1000 预留后落盘，意外退出后不会被 hub 当作重放）。命令行：hub 上 `devices pair --exec <名字>`（`devices.pairing` 通知也发给 hub socket 上的客户端），电脑上 `exec join '<码>'`。
- **帧**（`exec-link.ts`）：信封里是 `{ x, s, … }`。电脑每次连上中继生成新的会话号 `s` 并发 `hello`；hub 为该会话建 RpcPeer（hub 端 handler 表为空），回 `welcome`。JSON-RPC 行装在 `m` 帧里，超过 32 000 字符切段（`id/i/n`），接收方重组（单条上限 64 M 字符）；每段加密后远小于中继离线信箱的 256 KB。会话号不对的帧丢弃：中继信箱里发给旧会话的请求不会在电脑开机后执行。hub 每 15 秒 `ping`，45 秒没有任何帧就关闭会话；电脑正常退出发 `bye`；hub 重启或重连中继后给离线的电脑发 `probe`，电脑 60 秒没有收到 hub 的帧也会重新 `hello`。
- **hub 端**（`hub-execs.ts`、daemon）：每台电脑是 kind 为 `relay` 的 exec（`HubService.registerExec`），PeerLink 的 opener 取当前会话的 RpcPeer；离线时不轮询，`call` 直接得到 -32005（`PeerLinkOptions.offlineError`），上线（`hello`）时由组装层调用 `start`。已配对的电脑在 hub 启动时先于 `hub.start()` 登记，到点的定时器能认出它们。hub 没有本机 exec 时第一台电脑成为默认 exec，`exec: "local"` 也解析到默认 exec。
- **电脑端**（`exec-node.ts`）：exec 角色的 daemon 发现 `exec-node.json` 就启动 `ExecNode`，出站 WebSocket 断线指数退避重连；handler 表 = exec 的全部方法 + `daemon.info`（与 ssh bridge 相同，去掉 `daemon.shutdown`）。只接受 `from` 为配对 hub 的信封。收到 `unrouted`（被吐销）后停止重连。
- **扩展门控**：`HubService.isOwnMachine`（本机或 relay exec）不属于“远程计算”；`remoteExecs()`（工作区的 `<machines>`）不含它们。ssh peer 与 `peers.add` 不变。
- **离线队列**（`kernel/hub/exec-queue.ts`，表 `exec_queue`）：`run.submit`、`executeAction`（内核认识 `submit`，其余问包的 `HubPack.deferrable`；docs 包给 `docs.batch.create/resume` 与 `docs.files.write`）、网关的 `docs.batch.create/resume`（`PackContext.deferIfOffline`）、到点的 command 定时器（按定时器去重）在目标是离线的 relay exec 时入队，返回 `DeferredWork`。PeerLink 变为 connected 时按先后派发，在任务对话与通知里写“因电脑离线，…推迟到 HH:MM 执行”（hub 时区）；派发中再次离线的放回队列。查询类调用不排队，返回 -32005 `电脑离线：结果在电脑上，电脑开机后可查看`。
- **协议**：`Device.kind`、`devices.pairing.kind`、`setup.devices.pair` 的参数与 `kind/name`、`peers.list` 的 `kind`（`local | ssh | socket | relay`）与 `queued`、`run.submit` 与 `docs.batch.create/resume` 的 `DeferredWork` 分支；peer 状态变化推送 `changed { kind: 'peer' }`。
- 测试：`tests/exec-relay.test.ts`。
- 未做：电脑离线时中断的批次不自动续跑（作业由电脑上的 exec 重启后对账）；模型 key 在电脑上的设置流程属于 T4；Windows 开机自启由桌面安装包负责。

## 10. 里程碑

| 编号 | 内容 | 验收 |
|---|---|---|
| G1 ✅ | WebSocket 网关、`auth.hello`、`gateway.json`、信任等级；现有 handler 暴露 | 调试页 `GET /demo`（`pi-always-on gateway --token` 打印链接）连上，列出作业、回答审批；Host/Origin/令牌错误都被拒绝。实现：`src/kernel/gateway/`，测试 `tests/gateway.test.ts`。本机网关只接受 `local-ui`，`remote-device` 留给 G6 的中继渠道 |
| G2 ✅ | `events.subscribe` / `logs.follow` / `changed` 通知 / 断线补发；`desktop` 渠道 | 端到端测试：提交作业 → 网页实时看到状态和日志 → 失败时收到通知 |
| G3 ✅ | TypeBox 协议定义、schema 导出、契约测试、`api.describe` | 每个 v1 方法都有 schema，测试校验真实返回值。实现：`src/protocol/v1.ts`（现为 SDK 的 `@always-on/protocol`，引擎 vendor 副本；`METHODS` 71 个、`NOTIFICATIONS` 12 个），`scripts/build.mjs` 导出 `dist/protocol/gateway.v1.schema.json`，`tests/gateway-contract.test.ts` 经网关跑完整流程并检查方法表与 schema 一一对应 |
| G4 | `setup.*`：模型、计算资源（含 askpass 装密钥）、探测、配置补丁 | 在一个只开了密码登录的测试 sshd（Docker）上，从零完成添加、探测、提交 |
| G5 | Sidecar：单文件 CJS 构建 + Node SEA，三平台 CI 产出可执行文件 | 下载产物后不装 Node，`ao-sidecar daemon --gateway` 能跑通 G2 的测试 |
| G6 ✅ | `relay` 渠道与设备配对（阶段 2，与 ao-desk 的中继一起做） | 见 ao-desk。实现：`src/kernel/relay/`（§9.1），`setup.devices.*` 四个方法与 `devices.pairing` 通知；测试 `tests/relay-pairing.test.ts` 用进程内假中继和模拟手机走完配对、白名单、审批等级、密封通知与 wake、吊销、重启恢复、重放拒绝 |
| T1 ✅ | 设备角色（ao-desk topology.md §6）：owner / member、主设备经中继拿到完整方法与通知、`devices pair --owner` CLI | §9.4；测试 `tests/relay-owner.test.ts`（角色迁移、主设备完整方法与通知、普通设备白名单、只有本人级能发起主设备配对、重连与闲置清理订阅、约 2 MB 消息、CLI 配对流程）。二次验证暂缓 |
| T3 ✅ | 执行节点主动连出（ao-desk topology.md §6）：电脑上的 exec 经中继拨入 hub、离线 -32005 与离线队列、`devices pair --exec` / `exec join` CLI | §9.5；测试 `tests/exec-relay.test.ts`（两个真实 daemon + 假中继：配对、作业、大文件、docs 批次、扩展门控、离线排队与补跑、断网重连、hub 重启、吊销） |

| W2 ✅ | 工作区的引擎部分（ao-desk workspace.md）：常设授权、审批超时策略、值守、任务对话、离开摘要 | 实现：`src/kernel/hub/grants.ts`、`conversation.ts`、`workspace.ts`，科研包与 docs 包的 `grantFor`/`describeEvent`/`watchItems`；测试 `tests/workspace.test.ts`，契约测试覆盖新方法与 `agent.message`，`tests/relay-pairing.test.ts` 覆盖手机端的授权权限 |

G1–G3 是客户端开工的前提；G4、G5 可以和客户端的界面开发并行。

## 11. 待定问题

1. 集群登录节点是否普遍允许常驻轻量进程。这决定“hub 放在集群上”能不能作为常开方案的默认推荐；需要在 `probe` 里给出依据，并让用户确认。
2. Windows 上 `SSH_ASKPASS` 的行为差异：需要在 CI 的 Windows 运行器上实测。
3. Node SEA 对 `node:sqlite` 的支持：Node 22.19+ 应可用，需在 G5 的三平台 CI 上验证。如果不行，退回“内置一份 Node + bundle 目录”的方案（体积更大，但等价）。
