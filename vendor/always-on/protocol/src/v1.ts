// vendored from always-on 687e1b0b9980 (packages/protocol/src/v1.ts); edit in the SDK, then re-sync.
// 不要在这里修改：先改 always-on SDK，再运行它的 scripts/vendor-into-engine.mjs，引擎提交 vendor/ 的更新（见 vendor/always-on/README.md）。
// 网关协议 v1 的机器可读定义（gateway.md §5、§5.2，里程碑 G3）。
// 每个暴露给 local-ui 客户端的方法都有 params / result 的 TypeBox schema，网关推送的通知也有。
// 这里是唯一来源（always-on SDK 的 @always-on/protocol；引擎 pi-always-on 用 vendor/always-on/ 下的固定副本）：
// 引擎 api.describe 的 schemaHash、引擎构建导出的 dist/protocol/gateway.v1.schema.json、
// SDK 客户端生成的类型、契约测试都从这里取。
//
// 同一主版本内只做加法（§5.1）：结果对象允许出现 schema 未列出的字段，客户端必须忽略不认识的字段。
// 因此对象 schema 不设 additionalProperties: false。服务端省略的可选字段（JS 里的 undefined）
// 在 JSON 中不出现，用 Optional 表示；明确返回 null 的字段用 Nullable 表示。

import { Type, type TSchema } from 'typebox';
import { canonicalJson, schemaHash } from './canonical-json.ts';

export const PROTOCOL_API_VERSION = 1;

// ---------------------------------------------------------------------------
// 小工具

const Str = Type.String();
const Int = Type.Integer();
const Bool = Type.Boolean();
/** 毫秒时间戳（Date.now()）。 */
const Ms = Type.Integer({ description: 'epoch milliseconds' });
const Opt = <T extends TSchema>(t: T) => Type.Optional(t);
const Nullable = <T extends TSchema>(t: T) => Type.Union([t, Type.Null()]);
const StrList = Type.Array(Str);
/** 开放对象：值的形状由领域包或调用方决定。 */
const OpenObject = Type.Record(Type.String(), Type.Unknown());
const Lits = <const T extends readonly string[]>(values: T) => Type.Union(values.map((v) => Type.Literal(v)));
const Ok = Type.Object({ ok: Bool });
const Empty = Type.Object({});

// ---------------------------------------------------------------------------
// 共用的数据形状（与引擎的 src/kernel/hub/store.ts、src/kernel/domain/event.ts、科研包 exec 的存储一致）

export const Severity = Lits(['info', 'warn', 'error', 'approval'] as const);
export const Presence = Lits(['present', 'away'] as const);
export const Scope = Lits(['task', 'session', 'project', 'all'] as const);
export const Risk = Lits(['read', 'notify', 'reversible', 'spend', 'irreversible', 'external'] as const);
export const ApprovalStatus = Lits(['pending', 'approved', 'denied', 'expired'] as const);
export const ApprovalKind = Lits(['ops', 'research'] as const);
export const JobState = Lits(['admitting', 'running', 'exiting', 'completed', 'failed', 'killed', 'lost'] as const);
export const JobCategory = Lits(['prep', 'check', 'smoke', 'formal', 'analysis', 'explore'] as const);
export const Verdict = Lits([
  'consistent',
  'self_reported_failure',
  'exit_contradicts_result',
  'scheduler_only',
  'allocation_gone_without_exit',
  'exec_vanished',
  'launch_failed',
  'stopped',
] as const);
export const FailureClass = Lits(['infra', 'resource', 'numeric', 'code', 'unknown'] as const);
export const ChangedKind = Lits(['job', 'task', 'approval', 'matrix', 'agent', 'peer', 'grant', 'extension', 'artifact', 'plugin', 'rule', 'trigger', 'dataset'] as const);
/** 审批超时策略（W2）。 */
export const OnTimeout = Lits(['deny', 'pause', 'remind'] as const);

export const EventSubject = Type.Object({
  job: Opt(Str),
  matrix: Opt(Str),
  brief: Opt(Str),
  timer: Opt(Str),
  approval: Opt(Str),
});

export const AoEvent = Type.Object({
  seq: Int,
  id: Str,
  origin: Str,
  dedupeKey: Str,
  /** 带包名前缀，例如 research.job.terminal；同一主版本内会新增类型。 */
  type: Str,
  severity: Severity,
  subject: EventSubject,
  payload: OpenObject,
  owner: Str,
  user: Str,
  createdAt: Ms,
});

/** 作业规格：run 为 RunSpec，watch 为 WatchSpec；客户端常用的字段列出，其余开放。 */
export const JobSpec = Type.Object({
  command: Opt(Type.Union([Str, StrList])),
  cwd: Opt(Str),
  launcher: Opt(Str),
  env: Opt(Type.Record(Type.String(), Str)),
  launcherArgs: Opt(Type.Record(Type.String(), Str)),
  sbatch: Opt(OpenObject),
  timeoutSeconds: Opt(Type.Number()),
  logs: Opt(StrList),
  resumedFrom: Opt(Type.Object({ jobId: Str, runDir: Opt(Str) })),
  watch: Opt(Type.Array(OpenObject)),
  slurm: Opt(Type.Object({ jobId: Str, arrayTaskId: Opt(Int) })),
  runDir: Opt(Str),
  files: Opt(StrList),
  keyPattern: Opt(Str),
});

const JobProps = {
  id: Str,
  name: Str,
  kind: Lits(['run', 'watch'] as const),
  category: JobCategory,
  spec: JobSpec,
  state: JobState,
  verdict: Opt(Verdict),
  failure: Opt(FailureClass),
  failureEvidence: Opt(Str),
  runDir: Opt(Str),
  handle: Opt(Type.Record(Type.String(), Type.Union([Str, Type.Number()]))),
  attempt: Int,
  owner: Str,
  user: Str,
  brief: Opt(Str),
  matrix: Opt(Type.Object({ id: Str, cell: Str })),
  createdAt: Ms,
  startedAt: Opt(Ms),
  endedAt: Opt(Ms),
  exitCode: Opt(Int),
  summary: Opt(Str),
  stopRequested: Bool,
};
export const Job = Type.Object(JobProps);
/** jobs.list 里的作业：多一个 owner 的显示名。 */
export const JobListItem = Type.Object({ ...JobProps, ownerLabel: Str });

export const JobDetail = Type.Object({
  exec: Str,
  job: Job,
  metrics: Opt(
    Type.Object({
      progress: Opt(Type.Unknown()),
      metrics: Opt(Type.Unknown()),
      phase: Opt(Str),
      selfReport: Opt(Type.Unknown()),
      updatedAt: Ms,
    }),
  ),
  sources: Type.Array(Type.Object({ source: Str, path: Str, kind: Str })),
  adapters: StrList,
  runFiles: StrList,
});

export const LogRead = Type.Object({
  source: Str,
  path: Str,
  text: Str,
  nextOffset: Int,
  size: Int,
  eof: Bool,
});

export const Approval = Type.Object({
  id: Str,
  kind: ApprovalKind,
  risk: Risk,
  title: Str,
  /** 通过后执行的动作（由领域包解释）。 */
  action: OpenObject,
  evidence: StrList,
  requestedBy: Str,
  owner: Str,
  user: Str,
  duty: Opt(Str),
  status: ApprovalStatus,
  answerVia: Opt(Str),
  result: Opt(Type.Unknown()),
  createdAt: Ms,
  expiresAt: Ms,
  answeredAt: Opt(Ms),
  /** 超时策略：deny 按拒绝处理；pause 暂停相关矩阵并保持等待；remind 再提醒一次并延长一次。 */
  onTimeout: Opt(OnTimeout),
  timeoutMs: Opt(Int),
  /** remind：已提醒并延长过。 */
  reminded: Opt(Bool),
  /** pause：超时时间；之后保持 pending。 */
  timedOutAt: Opt(Ms),
});

export const Duty = Type.Object({
  id: Str,
  pack: Str,
  title: Str,
  owner: Str,
  user: Str,
  fields: OpenObject,
  notes: Type.Array(Type.Object({ at: Ms, by: Str, text: Str })),
  status: Lits(['active', 'closed'] as const),
  task: Opt(Str),
  createdAt: Ms,
  updatedAt: Ms,
});

export const Timer = Type.Object({
  id: Str,
  owner: Str,
  user: Str,
  kind: Lits(['followup', 'schedule', 'report'] as const),
  dueAt: Ms,
  cron: Opt(Str),
  tz: Str,
  /** followup/schedule：叫醒说明；report：daily | weekly。 */
  text: Str,
  status: Lits(['active', 'paused', 'done'] as const),
  createdAt: Ms,
});

export const Digest = Type.Object({
  since: Int,
  latest: Int,
  pendingApprovals: Type.Array(Type.Object({ id: Str, kind: ApprovalKind, title: Str, risk: Risk })),
  terminalCounts: Type.Record(Type.String(), Int),
  failures: Type.Array(Type.Object({ job: Opt(Str), name: Opt(Type.Unknown()), failure: Opt(Type.Unknown()), evidence: Opt(Type.Unknown()) })),
  alerts: Type.Array(Type.Object({ job: Opt(Str), msg: Opt(Type.Unknown()) })),
});

const TaskViewProps = {
  id: Str,
  title: Str,
  project: Opt(Str),
  /** 工作区文件所在的机器（exec 名）。 */
  exec: Opt(Str),
  worktree: Bool,
  branch: Opt(Str),
  status: Lits(['active', 'closed'] as const),
  driver: Opt(Str),
  driverOnline: Bool,
  driverLabel: Opt(Str),
  /** 任务队列里未读的事件数。 */
  pending: Int,
  /** 待审批数（W2）。 */
  approvals: Opt(Int),
  /** 汇总状态（W2）：有待审批为 needs-you，有进行中的作业为 running，否则 idle。 */
  activity: Opt(Lits(['idle', 'running', 'needs-you'] as const)),
  createdAt: Ms,
};
export const TaskView = Type.Object(TaskViewProps);
/** 会话绑定任务后的结果（tasks.create / tasks.use / session.hello 恢复绑定）。 */
export const TaskBinding = Type.Object({ ...TaskViewProps, observer: Bool, warnings: StrList, digest: Opt(Digest) });

export const FsInfo = Type.Object({ kind: Lits(['local', 'network'] as const), name: Str });

const SnapshotMeta = Type.Object({ id: Str, sha256: Str, size: Int });

export const MoveResult = Type.Object({
  ok: Bool,
  stage: Opt(Lits(['precheck', 'doctor', 'checkpoint', 'snapshot', 'transfer', 'verify', 'takeover'] as const)),
  error: Opt(Str),
  from: Opt(Str),
  to: Str,
  token: Int,
  fresh: Bool,
  snapshot: Opt(SnapshotMeta),
  doctor: Opt(Type.Object({ ok: Bool, host: Str, time: Ms, checks: Type.Array(Type.Object({ name: Str, ok: Bool, detail: Str, skipped: Opt(Bool) })) })),
  rolledBack: Opt(Bool),
  takenOver: Opt(Bool),
});

export const AgentDutyInfo = Type.Object({
  host: Nullable(Str),
  token: Int,
  state: Lits(['active', 'granted', 'moving'] as const),
  online: Bool,
  offlineSince: Nullable(Ms),
  digestMode: Bool,
  candidates: StrList,
  moving: Bool,
  lastMove: Nullable(MoveResult),
});

export const MatrixCounts = Type.Object({ pending: Int, running: Int, completed: Int, failed: Int, lost: Int, killed: Int, total: Int });

const MatrixProps = {
  id: Str,
  name: Str,
  exec: Str,
  owner: Str,
  user: Str,
  brief: Opt(Str),
  category: JobCategory,
  base: JobSpec,
  concurrency: Int,
  status: Lits(['active', 'paused', 'done'] as const),
  pausedReason: Opt(Str),
  stage: Opt(Str),
  createdAt: Ms,
  mode: Lits(['ao', 'external'] as const),
  extJob: Opt(Str),
  counts: MatrixCounts,
};
export const Matrix = Type.Object(MatrixProps);
export const MatrixCell = Type.Object({
  matrixId: Str,
  key: Str,
  ord: Int,
  def: Type.Object({ key: Str, command: Opt(Type.Union([Str, StrList])), env: Opt(Type.Record(Type.String(), Str)) }),
  state: Lits(['pending', 'running', 'completed', 'failed', 'lost', 'killed'] as const),
  jobId: Opt(Str),
  attempts: Int,
  resumedFrom: Opt(Str),
});
export const MatrixDetail = Type.Object({ ...MatrixProps, cells: Type.Array(MatrixCell) });
export const PipelineStage = Type.Object({ name: Str, def: OpenObject, state: Str, matrixId: Opt(Str) });

/** 自主授权（D28）；结构由科研包校验，这里只列出关键字段。 */
export const AutonomyProfile = Type.Object({
  level: Lits(['L0', 'L1', 'L2', 'L3'] as const),
  window: Str,
  budget: Type.Object({ gpuHours: Type.Number(), maxConcurrent: Opt(Int) }),
  queue: Opt(Type.Array(OpenObject)),
  engineParams: Opt(Type.Array(OpenObject)),
  explore: Opt(OpenObject),
  wakeMeIf: Opt(StrList),
  owner: Opt(Str),
});

/** run.submit 的规格（RunSpec）。 */
export const RunSpecParams = Type.Object({
  command: Type.Union([Str, StrList]),
  cwd: Str,
  launcher: Str,
  env: Opt(Type.Record(Type.String(), Str)),
  launcherArgs: Opt(Type.Record(Type.String(), Str)),
  sbatch: Opt(OpenObject),
  timeoutSeconds: Opt(Type.Number()),
  logs: Opt(StrList),
});

/** research.matrix.create 的基础规格：external 模式下 command、launcher 可省略。 */
export const MatrixSpecParams = Type.Object({ ...RunSpecParams.properties, command: Opt(Type.Union([Str, StrList])), launcher: Opt(Str) });


// docs 包（framework.md §2–§5）：文件、批次、条目结果、审阅、模型设置

/** 单元格来源（D45）：verified true 文字层里核对到，false 没核对到，null 来自页面图片（无法机器核对，显示“来自图片”）。 */
export const CellSource = Type.Object({ file: Str, path: Opt(Str), page: Opt(Nullable(Int)), quote: Opt(Str), verified: Opt(Nullable(Bool)) });
/** vision：资料是扫描件 / 图片，而选中的模型不能看图（D45）。 */
export const DocsErrorKind = Lits(['format', 'auth', 'quota', 'rate', 'network', 'model', 'unsupported', 'missing', 'vision'] as const);
/** 模型接口格式（D45）：由厂商决定。 */
export const ModelApi = Lits(['chat-completions', 'responses', 'anthropic-messages'] as const);
export const DocsReviewStatus = Lits(['pending', 'accepted', 'edited', 'rejected'] as const);
export const DocsFileEntry = Type.Object({ name: Str, path: Str, isDir: Bool, size: Int, mtime: Ms, supported: Bool });
const DocsModelChoice = Type.Object({ provider: Str, model: Str, baseUrl: Str, api: Opt(ModelApi), vision: Opt(Bool) });
const DocsModelParams = Type.Object({ provider: Opt(Str), model: Opt(Str), baseUrl: Opt(Str) });
export const DocsBatch = Type.Object({
  id: Str,
  exec: Str,
  name: Str,
  template: Opt(Str),
  owner: Str,
  user: Str,
  createdAt: Ms,
  jobIds: StrList,
  dir: Str,
  total: Int,
});
const DocsUsage = Type.Object({ promptTokens: Opt(Int), completionTokens: Opt(Int), totalTokens: Opt(Int) });
/** ao-batch 写的条目结果（items/<序号>.json）。 */
export const DocsItemResult = Type.Object({
  index: Int,
  path: Str,
  label: Str,
  ok: Bool,
  output: Opt(OpenObject),
  error: Opt(Str),
  errorKind: Opt(DocsErrorKind),
  chars: Int,
  truncated: Bool,
  ms: Int,
  usage: Opt(DocsUsage),
  /** x-source 字段的来源（D45）。 */
  sources: Opt(Type.Record(Type.String(), CellSource)),
  /** 交给模型的页面图片数。 */
  images: Opt(Int),
});
export const DocsReview = Type.Object({ status: DocsReviewStatus, edits: Opt(OpenObject), updatedAt: Ms });
export const DocsItem = Type.Object({
  index: Int,
  path: Str,
  label: Str,
  status: Lits(['pending', 'ok', 'failed'] as const),
  result: Opt(DocsItemResult),
  review: Opt(DocsReview),
  /** 模型输出合并审阅修改后的值（导出用它）。 */
  effective: Opt(OpenObject),
  /** 来源（审阅改过的字段除外，D45）。 */
  sources: Opt(Type.Record(Type.String(), CellSource)),
});
export const DocsBatchDetail = Type.Object({
  ...DocsBatch.properties,
  instruction: Str,
  schema: OpenObject,
  model: DocsModelChoice,
  job: Nullable(Type.Object({ id: Str, state: Str, startedAt: Opt(Ms), endedAt: Opt(Ms), exitCode: Opt(Int), summary: Opt(Str) })),
  counts: Type.Object({
    total: Int,
    ok: Int,
    failed: Int,
    pending: Int,
    review: Type.Object({ pending: Int, accepted: Int, edited: Int, rejected: Int }),
  }),
  items: Type.Array(DocsItem),
});
export const DocsModelInfo = Type.Object({
  configured: Bool,
  provider: Opt(Str),
  model: Opt(Str),
  baseUrl: Opt(Str),
  /** 接口格式与能否看图：由厂商决定（D45）。 */
  api: Opt(ModelApi),
  vision: Opt(Bool),
  keyEnv: Opt(Str),
  keyPresent: Bool,
  /** key 的末 4 位（例如 …abcd）；完整 key 从不返回。 */
  keyHint: Opt(Str),
  /** 'agent'：批量处理跟随工作区 agent 的模型（上面的字段是解析结果）。 */
  inherit: Opt(Type.Literal('agent')),
});

/** 厂商最近一次测试的结果（只在 key 没换过时返回）。 */
export const DocsProviderTest = Type.Object({ ok: Bool, at: Ms, model: Str, latencyMs: Int, errorKind: Opt(DocsErrorKind) });

/** 模型厂商（D45）：内置预设（custom false，api 固定）或用户自定义（custom true）。 */
export const DocsProvider = Type.Object({
  id: Str,
  name: Str,
  api: ModelApi,
  baseUrl: Str,
  /** 默认模型。 */
  model: Str,
  /** 自定义厂商的模型列表（第一个为默认）。 */
  models: Opt(StrList),
  vision: Bool,
  custom: Bool,
  keyEnv: Str,
  keyPresent: Bool,
  /** key 的末 4 位（…abcd）。 */
  keyHint: Opt(Str),
  lastTest: Opt(DocsProviderTest),
});

// 工作区（W2）：常设授权、值守项、离开摘要、任务对话

export const GrantScope = Type.Union([Type.Object({ task: Str }), Type.Object({ matrix: Str }), Type.Object({ project: Str })]);
export const GrantAction = Type.Object({ id: Str, label: Str });
export const Grant = Type.Object({
  id: Str,
  owner: Str,
  /** 类别：retry.infra、retry.format、resume.checkpoint、stop、submit.formal、docs.redo、external.send，及包增加的。 */
  action: Str,
  actionLabel: Str,
  scope: GrantScope,
  condition: Opt(OpenObject),
  maxUses: Opt(Int),
  used: Int,
  remaining: Opt(Int),
  expiresAt: Opt(Ms),
  /** pi | local-ui | 设备 ID。 */
  createdBy: Str,
  createdAt: Ms,
  revokedAt: Opt(Ms),
  note: Opt(Str),
  status: Lits(['active', 'exhausted', 'expired', 'revoked'] as const),
});
const Ref = Type.Object({ type: Str, id: Str });
export const WatchItem = Type.Object({
  id: Str,
  kind: Lits(['job', 'batch', 'matrix', 'timer', 'monitor', 'waiting'] as const),
  title: Str,
  state: Lits(['running', 'queued', 'paused', 'scheduled', 'needs-you'] as const),
  /** 下一步（中文）。 */
  next: Str,
  /** 出问题时会怎么处理（来自授权或交代单）。 */
  onTrouble: Opt(Str),
  progress: Opt(Type.Object({ done: Int, total: Int })),
  ref: Ref,
});
export const AwayEntry = Type.Object({ icon: Lits(['done', 'redo', 'wait', 'timer', 'fail'] as const), text: Str, ref: Opt(Ref), at: Ms });
/** 消息附件：工作区文件夹里的文件（path 相对文件夹、/ 分隔）。 */
export const MessageAttachment = Type.Object({ path: Str, name: Str, size: Opt(Int), mime: Opt(Str) });
export const AgentMessage = Type.Object({
  id: Int,
  task: Str,
  role: Lits(['user', 'agent', 'system'] as const),
  /** 用户只发了附件时为空串。 */
  text: Str,
  /** 用户消息附带的文件（agent.post 的 attachments，已核对在工作区文件夹里）。 */
  attachments: Opt(Type.Array(MessageAttachment)),
  /** agent 回答的思考文字（推理模型的 reasoning 摘要 / thinking；最多 20k 字）与大致耗时（毫秒）。 */
  thinking: Opt(Type.Object({ text: Str, ms: Opt(Int) })),
  /** 卡片：type 为 approval、grant、grant-ended、grant-created、grant-revoked、batch、presence、job、timer、file、artifact 等。 */
  card: Opt(OpenObject),
  at: Ms,
});

/**
 * agent 一轮的实时片段：parts 按序号 i 指向这一轮里的第 i 段（thinking 思考 / text 回答 / tool 工具步骤）。
 * delta 追加到该段的文字；title 是工具步骤的说明（整体替换）；reset 表示从这一段起作废重来（模型重试）。
 * done 表示这一轮结束，最终回答随后经 agent.message 到达（带 thinking）。
 */
export const AgentStream = Type.Object({
  task: Str,
  turn: Str,
  parts: Type.Array(
    Type.Object({ i: Int, kind: Lits(['thinking', 'text', 'tool'] as const), delta: Opt(Str), title: Opt(Str), reset: Opt(Bool) }),
  ),
  done: Opt(Bool),
});

const Batch = Type.Object({ batchId: Str, events: Type.Array(AoEvent) });

// 产出（V3；与 ao-desk-app 的 packages/artifacts/src/types.ts 字段一致）
export const ArtifactType = Lits(['table', 'doc', 'chart', 'html', 'code', 'file'] as const);
/** ws_artifact create 的类型：存储类型加上 Office 生成器（docx / xlsx / pptx，存为 file，D43）。 */
const ArtifactInputType = Lits(['table', 'doc', 'chart', 'html', 'code', 'file', 'docx', 'xlsx', 'pptx'] as const);
/** file 类产出的文件：data（base64，每版不超过 8 MB）只在 artifacts.get 里有。 */
export const FileData = Type.Object({ name: Str, mime: Str, size: Int, data: Opt(Str) });
export const ChartSpec = Type.Object({
  kind: Lits(['line', 'bar', 'scatter', 'heatmap'] as const),
  title: Opt(Str),
  x: Type.Object({ label: Opt(Str), values: Type.Array(Type.Union([Str, Type.Number()])) }),
  series: Type.Array(Type.Object({ name: Str, values: Type.Array(Type.Number()) })),
  y: Opt(Type.Object({ label: Opt(Str), min: Opt(Type.Number()), max: Opt(Type.Number()) })),
});
export const TableData = Type.Object({
  columns: Type.Array(Type.Object({ key: Str, label: Str, kind: Opt(Lits(['number', 'text'] as const)) })),
  rows: Type.Array(Type.Record(Type.String(), Type.Union([Str, Type.Number(), Type.Null()]))),
  /** 与 rows 平行的单元格来源：第 i 项为第 i 行 { 列 key: CellSource }，没有来源的行为 null（D45，可选）。 */
  sources: Opt(Type.Array(Nullable(Type.Record(Type.String(), CellSource)))),
});
/** 交付关卡的检查结果（P3 C6）：每道关卡一项，items 为逐项结论（passed null = 无法判断）。 */
export const GateResult = Type.Object({
  gateId: Str,
  plugin: Str,
  title: Str,
  block: Bool,
  passed: Bool,
  items: Type.Array(Type.Object({ id: Str, title: Str, passed: Nullable(Bool), detail: Opt(Str), evidence: Opt(Str) })),
  error: Opt(Str),
  at: Ms,
});
export const Artifact = Type.Object({
  id: Str,
  type: ArtifactType,
  title: Str,
  version: Int,
  versions: Type.Array(Type.Object({ version: Int, at: Ms, note: Opt(Str) })),
  content: Opt(Str),
  language: Opt(Str),
  chart: Opt(ChartSpec),
  table: Opt(TableData),
  path: Opt(Str),
  batch: Opt(Str),
  file: Opt(FileData),
  createdAt: Ms,
  /** 这个版本的交付状态（P3 C6）：新版本为 draft；关卡之前就有的产出为 delivered。 */
  status: Lits(['draft', 'delivered'] as const),
  /** 最近一次关卡检查的完整报告（只在 artifacts.get 里）。 */
  gates: Opt(Type.Array(GateResult)),
  /** 关卡摘要（徽标）：全部通过、不通过的关卡数、其中拦截的数。 */
  gate: Opt(Type.Object({ passed: Bool, failed: Int, blocked: Int, at: Ms })),
  /** 交付记录：overridden 表示关卡不通过、由用户“仍然交付”。 */
  delivery: Opt(Type.Object({ at: Ms, by: Str, overridden: Opt(Bool), tags: Opt(StrList) })),
});
/** artifacts.deliver 的结果。 */
export const DeliverResult = Type.Object({
  id: Str,
  version: Int,
  title: Str,
  delivered: Bool,
  already: Opt(Bool),
  overridden: Opt(Bool),
  passed: Bool,
  gates: Type.Array(GateResult),
  blocking: StrList,
  approval: Opt(Str),
});

/** 工作规则（P3 C7）。task 为 null 表示所有工作区（带 plugin 时：启用了该插件的工作区）。 */
export const Rule = Type.Object({
  id: Str,
  task: Nullable(Str),
  plugin: Opt(Str),
  text: Str,
  scope: Opt(Str),
  reason: Opt(Str),
  source: Type.Object({ kind: Lits(['conversation', 'demonstration', 'manual'] as const), messageId: Opt(Int) }),
  status: Lits(['proposed', 'active', 'disabled', 'rejected'] as const),
  createdAt: Ms,
  updatedAt: Ms,
  createdBy: Str,
  approval: Opt(Str),
});

/** 触发器（P3 C8）：watch 为 { glob } / { tool } / { url }，可带 every。 */
/** 数据集（P4 C9）：用户级、跨工作区；数据在 <home>/datasets/<id>.sqlite。 */
export const DatasetColumn = Type.Object({ key: Str, label: Str, type: Lits(['text', 'number', 'date', 'bool'] as const), unit: Opt(Str) });
export const DatasetSchema = Type.Object({ columns: Type.Array(DatasetColumn), key: Opt(StrList) });
export const DatasetValue = Type.Union([Str, Type.Number(), Bool, Type.Null()]);
export const Dataset = Type.Object({
  id: Str,
  title: Str,
  description: Opt(Str),
  /** 声明它的插件；插件在时不能删除。 */
  plugin: Opt(Str),
  /** agent 写入不用审批（插件声明）。 */
  agentWritable: Bool,
  schema: DatasetSchema,
  rows: Int,
  createdAt: Ms,
  updatedAt: Ms,
  createdBy: Str,
});
/** 结构化的条件：{ 列: 值 | 值数组（in）| { op: = != > < >= <= like in, value } | [条件…] }。 */
const DatasetWhere = OpenObject;
const DatasetOrderBy = Type.Union([Str, StrList]);

export const Trigger = Type.Object({
  id: Str,
  task: Str,
  plugin: Opt(Str),
  declId: Opt(Str),
  title: Str,
  kind: Lits(['glob', 'tool', 'url', 'value'] as const),
  watch: Type.Union([
    Type.Object({ glob: Str, every: Opt(Str) }),
    Type.Object({ tool: Str, every: Opt(Str) }),
    Type.Object({ url: Str, every: Opt(Str) }),
    // 数值阈值（平台能力）：数据文件里的单元格或列（key 区分行）相对基线变化超过 threshold（小数）时触发
    Type.Object({ value: Str, threshold: Type.Number(), cell: Opt(Str), column: Opt(Str), key: Opt(StrList), latest: Opt(Str), sheet: Opt(Str), every: Opt(Str) }),
  ]),
  say: Str,
  everyMs: Int,
  status: Lits(['active', 'paused'] as const),
  createdBy: Str,
  createdAt: Ms,
  updatedAt: Ms,
  lastCheckAt: Opt(Ms),
  lastFiredAt: Opt(Ms),
  lastError: Opt(Str),
  fires: Int,
});

// 工作区（W3）
const AgentMessageLine = Type.Object({ id: Int, role: Lits(['user', 'agent', 'system'] as const), text: Str, card: Opt(OpenObject), at: Ms });
const WorkspaceInfo = Type.Object({
  task: Str,
  title: Str,
  project: Opt(Str),
  exec: Str,
  present: Bool,
  grants: Type.Array(Type.Object({ id: Str, action: Str, label: Str, remaining: Opt(Int), expiresAt: Opt(Ms) })),
  duties: Type.Array(Type.Object({ id: Str, title: Str, fields: OpenObject })),
  requestWindowMinutes: Int,
  outputDirs: StrList,
  /** “远程计算”扩展启用时才有（V4）。 */
  machines: Opt(StrList),
  /** 本工作区启用的插件（D44）；工具在 agent 里名为 <插件 id 的 - 换成 _>__<工具名>。 */
  plugins: Opt(
    Type.Array(
      Type.Object({
        id: Str,
        name: Str,
        version: Str,
        description: Opt(Str),
        tools: Type.Array(Type.Object({ name: Str, tool: Str, title: Str, description: Str, input: OpenObject, risk: Lits(['read', 'compute', 'write'] as const) })),
        skills: Type.Array(Type.Object({ file: Str, title: Str, always: Bool, when: Opt(Str) })),
      }),
    ),
  ),
  /** 插件说明与常驻技能文档（进系统提示，总长 ≤ 12000 字符）。 */
  pluginPrompt: Opt(Str),
  /** 生效的工作规则（P3 C7，进系统提示，总长 ≤ 4000 字符）。 */
  rulesPrompt: Opt(Str),
});
const Command = Type.Union([Str, StrList]);
const WsAction = Type.Union([
  Type.Object({ kind: Type.Literal('batch.create'), name: Str, instruction: Str, schema: OpenObject, dir: Opt(Str), files: Opt(StrList) }),
  Type.Object({ kind: Type.Literal('batch.resume'), batch: Str, onlyFailed: Opt(Bool) }),
  Type.Object({ kind: Type.Literal('run.submit'), name: Str, category: JobCategory, command: Command, cwd: Opt(Str), launcher: Opt(Str), exec: Opt(Str) }),
  Type.Object({ kind: Type.Literal('job.stop'), job: Str }),
  Type.Object({
    kind: Type.Literal('timer.create'),
    text: Str,
    in: Opt(Str),
    at: Opt(Ms),
    cron: Opt(Str),
    tz: Opt(Str),
    command: Opt(Type.Object({ command: Command, cwd: Opt(Str), category: Opt(Lits(['prep', 'check', 'analysis'] as const)) })),
  }),
  Type.Object({ kind: Type.Literal('timer.cancel'), timer: Str }),
  Type.Object({ kind: Type.Literal('file.write'), path: Str, content: Str }),
  Type.Object({
    kind: Type.Literal('artifact.create'),
    type: ArtifactInputType,
    /** file 可省略（默认文件名）。 */
    title: Opt(Str),
    content: Opt(Str),
    language: Opt(Str),
    chart: Opt(Type.Unknown()),
    table: Opt(Type.Unknown()),
    sheets: Opt(Type.Unknown()),
    slides: Opt(Type.Unknown()),
    path: Opt(Str),
    filename: Opt(Str),
    note: Opt(Str),
    /** 做完直接交付（先过检查关卡，P3 C6）。 */
    deliver: Opt(Bool),
    tags: Opt(StrList),
  }),
  Type.Object({
    kind: Type.Literal('artifact.update'),
    id: Str,
    type: Opt(ArtifactInputType),
    title: Opt(Str),
    content: Opt(Str),
    language: Opt(Str),
    chart: Opt(Type.Unknown()),
    table: Opt(Type.Unknown()),
    sheets: Opt(Type.Unknown()),
    slides: Opt(Type.Unknown()),
    path: Opt(Str),
    note: Opt(Str),
    deliver: Opt(Bool),
    tags: Opt(StrList),
  }),
  Type.Object({ kind: Type.Literal('artifact.deliver'), id: Str, tags: Opt(StrList) }),
  Type.Object({ kind: Type.Literal('grant.propose'), action: Str, maxUses: Opt(Int), expiresIn: Opt(Str), condition: Opt(OpenObject), reason: Str }),
  Type.Object({ kind: Type.Literal('plugin.tool'), plugin: Str, tool: Str, input: OpenObject }),
  // 规则记忆与触发器（P3 C7、C8）
  Type.Object({ kind: Type.Literal('rule.propose'), text: Str, scope: Opt(Str), reason: Str, source: Opt(Lits(['conversation', 'demonstration'] as const)), message: Opt(Int) }),
  Type.Object({ kind: Type.Literal('rule.list') }),
  Type.Object({ kind: Type.Literal('trigger.create'), title: Str, watch: OpenObject, say: Str }),
  Type.Object({ kind: Type.Literal('trigger.list') }),
  Type.Object({ kind: Type.Literal('trigger.remove'), id: Str }),
  // 数据集（P4 C9）
  Type.Object({
    kind: Type.Literal('dataset'),
    op: Lits(['list', 'describe', 'query', 'stats', 'create', 'upsert', 'delete'] as const),
    id: Opt(Str),
    where: Opt(DatasetWhere),
    select: Opt(StrList),
    orderBy: Opt(DatasetOrderBy),
    limit: Opt(Int),
    offset: Opt(Int),
    rows: Opt(Type.Array(OpenObject)),
    title: Opt(Str),
    description: Opt(Str),
    schema: Opt(OpenObject),
    column: Opt(Str),
    groupBy: Opt(Str),
  }),
  // 平台通用工具：参数表、两表对比、对标、敏感性、情景（args 按 op，见引擎 src/kernel/hub/platform.ts）
  Type.Object({ kind: Type.Literal('platform'), op: Lits(['params_table', 'compare', 'benchmark', 'sensitivity', 'scenarios'] as const), args: OpenObject }),
]);
/** 工作区 agent 的模型（D46）。 */
export const ThinkingLevel = Lits(['off', 'minimal', 'low', 'medium', 'high'] as const);
const AgentModelInfo = Type.Object({
  provider: Nullable(Str),
  model: Nullable(Str),
  thinking: ThinkingLevel,
  thinkingAuto: Bool,
  reasoning: Bool,
  inherited: Bool,
  tools: Lits(['pi', 'classic'] as const),
  legacy: Opt(Bool),
  error: Opt(Str),
});

const WsActResult = Type.Object({
  status: Lits(['done', 'approval', 'denied', 'failed'] as const),
  text: Str,
  via: Opt(Str),
  result: Opt(Type.Unknown()),
  approval: Opt(Str),
});
const PendingApproval = Type.Object({ pendingApproval: Str });

// ---------------------------------------------------------------------------
// 方法

const ProxyStatus = Type.Object({
  proxy: Nullable(Str),
  source: Lits(['config', 'env', 'none'] as const),
  env: Nullable(Str),
  relayOverride: Nullable(Str),
  effectiveForRelay: Nullable(Str),
});

// 插件（D44；ao-desk design/plugins.md §3 C1）
const PluginRisk = Lits(['read', 'compute', 'write'] as const);
const PluginSetting = Type.Object({ key: Str, title: Str, type: Lits(['string', 'number', 'boolean', 'enum'] as const), options: Opt(StrList), default: Opt(Type.Unknown()) });
export const Plugin = Type.Object({
  id: Str,
  name: Str,
  version: Str,
  description: Opt(Str),
  /** 随引擎发布的内置插件（不能删除）。 */
  builtin: Bool,
  /** 平台能力（例如 core-docs）：每个工作区都启用、不能停用；只在 plugins.list { includeHidden: true } 里出现。 */
  platform: Opt(Bool),
  tools: Type.Array(Type.Object({ name: Str, title: Str, risk: PluginRisk })),
  skills: Type.Array(Type.Object({ file: Str, title: Str, always: Bool, when: Opt(Str) })),
  schemas: Type.Array(Type.Object({ id: Str, title: Str })),
  templates: Type.Array(Type.Object({ id: Str, title: Str })),
  /** 插件声明的数据集（P4 C9；装上 / 启用时建立，见 datasets.list）。 */
  datasets: Opt(Type.Array(Type.Object({ id: Str, title: Str }))),
  settings: Type.Array(PluginSetting),
  /** 启用了它的工作区（任务 ID）。 */
  enabledIn: StrList,
});

/** 扩展（V4）：id、名字、说明、是否启用；restartRequired 为 true 时改动要重启 daemon 才完全生效（目前恒为 false）。 */
export const Extension = Type.Object({ id: Str, name: Str, description: Str, enabled: Bool, restartRequired: Opt(Bool) });

export interface MethodSchema {
  params: TSchema;
  result: TSchema;
  description?: string;
}

/** 设备角色（T1）：owner 主设备（与本机图形客户端同等），member 普通设备（白名单）。 */
export const DeviceRole = Lits(['owner', 'member'] as const);
/** 配对的是客户端（device：手机、电脑客户端）还是主动连出的执行节点（exec，T3；name 即 exec 名，role 恒为 member、无意义）。 */
export const DeviceKind = Lits(['device', 'exec'] as const);

/** 已配对的设备与执行节点（中继渠道，gateway.md §9）；不含任何密钥。 */
export const Device = Type.Object({
  id: Str,
  kind: DeviceKind,
  name: Str,
  platform: Str,
  role: DeviceRole,
  pairedAt: Ms,
  lastSeenAt: Nullable(Ms),
  revokedAt: Nullable(Ms),
});

/** 电脑离线时排队的工作（T3）：电脑上线后自动执行，并在任务对话 / 通知里说明推迟到了几点。 */
export const DeferredWork = Type.Object({ deferred: Type.Literal(true), queued: Str, exec: Str, title: Str, message: Str });
/** exec 的连接方式：local 同进程、ssh、socket（本机另一个 home）、relay（用户电脑经中继主动连出，T3）。 */
export const ExecKind = Lits(['local', 'ssh', 'socket', 'relay'] as const);

/** 群成员的分工（members.*）。 */
const MemberAssignment = Type.Object({
  task: Str,
  no: Int,
  assignee: Str,
  assigneeName: Str,
  text: Str,
  by: Str,
  status: Type.Union([Type.Literal('open'), Type.Literal('done')]),
  createdAt: Int,
  doneAt: Opt(Int),
  doneBy: Opt(Str),
});

const m = (params: TSchema, result: TSchema, description?: string): MethodSchema => (description === undefined ? { params, result } : { params, result, description });

/** 方法名 → { params, result }。params 全部字段可选时，客户端也可以不传 params。 */
export const METHODS = {
  // 协议与鉴权（网关自身）
  'auth.hello': m(
    Type.Object({ token: Opt(Str), client: Opt(Str), name: Opt(Str) }),
    Type.Object({ api: Int, client: Lits(['local-ui', 'remote-owner', 'remote-device'] as const), hub: Type.Object({ version: Opt(Str), host: Opt(Str), origin: Opt(Str), pid: Opt(Int) }) }),
    '首条消息；本机网关上未在 Authorization 头里带令牌时必须带 token。经中继的设备也可以发（令牌忽略，链路已用设备密钥认证），表示客户端新开了一次连接：hub 关掉这台设备的旧会话（订阅、日志跟随、在场状态）',
  ),
  'api.describe': m(Empty, Type.Object({ api: Int, methods: StrList, schemaHash: Str })),

  // daemon
  'daemon.info': m(Empty, Type.Object({ role: Str, version: Str, host: Str, pid: Int, home: Str, roles: StrList })),
  'daemon.shutdown': m(Empty, Ok),

  // hub 与 peer
  'hub.info': m(
    Empty,
    Type.Object({ host: Str, pid: Int, execs: StrList, localExec: Opt(Str), defaultExec: Str, agentEnabled: Bool, channels: StrList, fs: FsInfo, time: Ms }),
  ),
  'peers.list': m(
    Empty,
    Type.Array(Type.Object({ name: Str, cursor: Opt(Int), state: Str, lastOkAt: Opt(Ms), lastError: Opt(Str), connected: Bool, kind: Opt(ExecKind), queued: Opt(Int) })),
    'kind relay = the user\'s computer dialing out through the relay (T3); queued = work waiting for it to come online',
  ),
  'peers.add': m(
    Type.Object({ name: Str, ssh: Str, home: Opt(Str), node: Opt(Str), makeDefault: Opt(Bool) }),
    Type.Object({ ok: Bool, saved: Bool, error: Opt(Str), default: Opt(Bool) }),
  ),
  // agent 的提问（rpiv-ask-user-question）：pi 扩展转来问题、终端里关闭、外部回答的结论（questions.ts）
  'questions.open': m(
    Type.Object({ toolCallId: Str, questions: Type.Array(Type.Object({ question: Str, header: Opt(Str), multiSelect: Opt(Bool), options: Opt(Type.Array(Type.Object({ label: Str, description: Opt(Str) }))) })) }),
    Type.Object({ id: Str, status: Str }),
    '你离开时推到飞书等渠道；在那里回答后经 question.answer 通知发回提问的会话',
  ),
  'questions.closed': m(Type.Object({ toolCallId: Str }), Type.Object({ ok: Bool, pending: Opt(Bool) })),
  'questions.result': m(
    Type.Object({ toolCallId: Str, requestId: Str, ok: Bool, code: Opt(Str), reason: Opt(Str) }),
    Type.Object({ ok: Bool }),
  ),
  // 通知层级、在场时是否推送、闲置多久算离开（/ao notify、/ao idle）；set 写回 config.json 并立即生效
  'session.reply': m(Type.Object({ text: Str, aborted: Opt(Bool), messages: Opt(StrList) }), Type.Object({ ok: Bool, private: Opt(Bool) }), '把 agent 对飞书消息的回复发回飞书（这个会话的任务话题或绑定群）；messages 是这一轮回答的飞书消息 ID（换“完成”表情、替换进度卡）'),
  'session.progress': m(Type.Object({ text: Str, messages: Opt(StrList) }), Type.Object({ ok: Bool }), 'pi 处理飞书消息时的最新一步（渠道配置了进度卡时显示）'),
  'session.subagent': m(
    Type.Object({
      id: Str,
      state: Lits(['running', 'completed', 'failed'] as const),
      description: Opt(Str),
      type: Opt(Str),
      durationMs: Opt(Int),
      toolUses: Opt(Int),
      tokens: Opt(Int),
      error: Opt(Str),
      steps: Opt(Int),
      activity: Opt(Str),
    }),
    Type.Object({ ok: Bool }),
    'pi 会话里子 agent（pi-subagents）的状态：开始（running）、完成、失败；hub 在任务话题或绑定群里显示一张原地更新的状态卡。steps、activity 用于状态卡实时显示子 agent 进展。会话没有任务时 ok=false',
  ),
  'session.share': m(
    Type.Object({ name: Str, data: Str, as: Opt(Type.Union([Type.Literal('file'), Type.Literal('doc')])), caption: Opt(Str), images: Opt(Type.Array(Type.Object({ ref: Str, name: Str, data: Str }))) }),
    Type.Object({ ok: Bool, place: Str }),
    'pi 分享文件（ao_share）：发到这个会话任务的话题或绑定群；as=doc 时做成飞书云文档（文字文件）；最大 20 MB。images（可选，只用于 as=doc）：Markdown 里引用的本地图片，ref 是 Markdown 里写的路径原文，data 为 base64，渠道上传后替换文档里对应的图片块',
  ),
  'media.read': m(Type.Object({ id: Str }), Type.Object({ data: Str, mime: Str, size: Int }), '读取飞书发来的图片 / 文件（base64，只限本会话任务的，最大 8 MB）'),
  // 群成员协作（引擎 docs/feishu.md §6.6“汇总、审阅与分工”）：本会话任务的开发成员工作树、成员动态、审阅、分工。task 省略时用本会话绑定的任务
  'members.list': m(
    Type.Object({ task: Opt(Str) }),
    Type.Object({
      task: Str,
      ownerBranch: Opt(Str),
      members: Type.Array(
        Type.Object({
          member: Str,
          name: Str,
          role: Opt(Str),
          branch: Str,
          folder: Str,
          ahead: Opt(Int),
          behind: Opt(Int),
          files: Opt(Int),
          lastCommitAt: Opt(Int),
          lastActivity: Int,
          lastRequest: Opt(Str),
          review: Opt(Type.Object({ id: Str, status: Str })),
          error: Opt(Str),
        }),
      ),
      assignments: Type.Array(MemberAssignment),
    }),
    '每个开发成员的工作树：权限、分支 member/<slug>、相对主人当前分支的超前 / 落后提交数、改动文件数、最近活动、进行中的审阅；以及这个任务的分工',
  ),
  'members.digest': m(Type.Object({ task: Opt(Str) }), Type.Object({ title: Str, text: Str, since: Int }), '成员动态（主人完整版，含待处理的审阅与冲突）；不推进定时日报的游标'),
  'members.review': m(
    Type.Object({ task: Opt(Str), name: Str }),
    Type.Object({ ok: Bool, message: Str, review: Opt(Str) }),
    '把某个成员（名字或分支）的改动做成审阅卡私下发给主人（【合并】【退回】），群里发一句已提交审阅；没有新提交时 ok = false',
  ),
  'members.assign': m(Type.Object({ task: Opt(Str), name: Str, text: Str }), MemberAssignment, '分工：name 是授权过或有工作树的成员的名字；群里也会收到'),
  'members.done': m(Type.Object({ task: Opt(Str), no: Int }), MemberAssignment, '把编号为 no 的分工标记完成'),
  'members.log': m(
    Type.Object({ member: Opt(Str), limit: Opt(Int) }),
    Type.Object({ name: Opt(Str), member: Opt(Str), entries: Type.Array(OpenObject), text: Str }),
    '本会话任务的群成员审计记录（/ao member log [名字]）：请求、工具调用、分享、提交、合并主线、沙箱出站请求、额度拒绝；member 为名字或渠道 ID 前缀，省略时整个任务；保留 30 天',
  ),
  'settings.get': m(Empty, Type.Object({ notifyLevel: Str, notifyWhenPresent: Bool, idleAwayMinutes: Int })),
  'settings.set': m(
    Type.Object({ notifyLevel: Opt(Str), notifyWhenPresent: Opt(Bool), idleAwayMinutes: Opt(Int) }),
    Type.Object({ notifyLevel: Str, notifyWhenPresent: Bool, idleAwayMinutes: Int }),
    'notifyLevel: critical | important | all；idleAwayMinutes 0 表示不自动离开',
  ),
  // 扩展开关（V4）：list 手机也可读；set 只限 local-ui / pi。扩展未启用时，属于它的方法返回 -32004“扩展“…”未启用”
  'extensions.list': m(Empty, Type.Array(Extension)),
  'extensions.set': m(Type.Object({ id: Str, enabled: Bool }), Extension, '写进 config.json 并立即生效；关闭只拒绝新的请求，已有作业照常运行与监控'),
  // 插件（D44）：list / get 手机也可读；install / remove / enable / disable 只限本人级调用方（pi、本机图形客户端、主设备）
  'plugins.list': m(
    Type.Object({ includeHidden: Opt(Bool) }),
    Type.Array(Plugin),
    '默认不列平台能力（core-docs 等：每个工作区都启用、不能停用，不当作插件给用户看）；includeHidden: true 时一并列出（platform: true）',
  ),
  'plugins.get': m(
    Type.Object({ id: Str }),
    Type.Object({ ...Plugin.properties, manifest: OpenObject, skillTexts: Type.Array(Type.Object({ file: Str, title: Str, text: Str })) }),
    '清单原文与全部技能文档',
  ),
  'plugins.install': m(
    Type.Object({ source: Str }),
    Plugin,
    'source：hub 机器上的插件目录（绝对路径）、.zip 文件或 git 地址（git clone --depth 1）；校验清单后放进 <home>/plugins/<id>/<version>/，同一 id 的旧版本被替换；与内置插件同 id 时安装的优先',
  ),
  'plugins.remove': m(Type.Object({ id: Str }), Type.Object({ ok: Bool, id: Str, builtinRemains: Bool }), '内置插件不能删除；同 id 不再有插件时各工作区的启用记录一并删除'),
  'plugins.enable': m(
    Type.Object({ task: Opt(Str), id: Str, settings: Opt(OpenObject) }),
    Type.Object({ ...Plugin.properties, task: Str, settings: OpenObject }),
    '按工作区启用；再次调用可改设置（给出的键覆盖，值为 null 删除）；结果里的 settings 是生效的设置（含默认值）',
  ),
  'plugins.disable': m(Type.Object({ task: Opt(Str), id: Str }), Type.Object({ ok: Bool, wasEnabled: Bool }), '平台能力不能停用（-32602）'),
  // 网络代理（local-ui / pi）
  'setup.proxy.get': m(Empty, ProxyStatus),
  'setup.proxy.set': m(Type.Object({ proxy: Nullable(Str) }), ProxyStatus, 'proxy: http:// / socks5:// / socks5h:// 地址，"direct" 表示不用代理，null 表示交给环境变量'),
  'setup.proxy.test': m(
    Type.Object({ proxy: Opt(Str), target: Opt(Str) }),
    Type.Object({ ok: Bool, direct: Bool, target: Str, ms: Int, proxy: Opt(Str), error: Opt(Str), note: Opt(Str) }),
  ),
  'channels.test': m(Type.Object({ text: Opt(Str), topic: Opt(Bool), sample: Opt(Bool), question: Opt(Bool) }), Type.Object({ channels: StrList, sample: Opt(Bool), question: Opt(Bool) })),

  // 会话
  'session.hello': m(
    Type.Object({ sessionId: Str, user: Opt(Str), presence: Opt(Presence), cwd: Opt(Str), name: Opt(Str), host: Opt(Str), kind: Opt(Lits(['pi', 'ui'] as const)) }),
    Type.Object({ digest: Digest, pending: Int, task: Opt(TaskBinding), candidates: Type.Array(TaskView), warnings: StrList }),
  ),
  'session.update': m(Type.Object({ name: Opt(Str) }), Ok),
  'session.presence': m(Type.Object({ presence: Opt(Presence), input: Opt(Bool) }), Type.Object({ presence: Presence })),
  'sessions.list': m(
    Type.Object({ days: Opt(Type.Number()) }),
    Type.Array(
      Type.Object({
        id: Str,
        me: Bool,
        name: Opt(Str),
        cwd: Opt(Str),
        host: Opt(Str),
        online: Bool,
        presence: Lits(['present', 'away', 'offline'] as const),
        task: Opt(Type.Object({ id: Str, title: Str, driver: Bool })),
        lastSeen: Ms,
        pending: Int,
      }),
    ),
  ),
  'events.claim': m(Type.Object({ limit: Opt(Int) }), Batch),
  'events.ack': m(Type.Object({ ids: StrList }), Type.Object({ acked: Int })),
  'digest.get': m(Type.Object({ sinceSeq: Opt(Int) }), Digest),

  // 事件订阅与日志跟随（图形客户端，§4.3–§4.4）
  'events.subscribe': m(
    Type.Object({ scope: Opt(Type.Union([Type.Literal('all'), Type.Object({ task: Str }), Type.Object({ job: Str })])), sinceSeq: Opt(Int) }),
    Type.Object({ subscription: Str, seq: Int }),
  ),
  'events.unsubscribe': m(Type.Object({ subscription: Str }), Ok),
  'logs.follow': m(Type.Object({ job: Str, source: Opt(Str), fromOffset: Opt(Int) }), Type.Object({ stream: Str, offset: Int, source: Opt(Str) })),
  'logs.unfollow': m(Type.Object({ stream: Str }), Ok),

  // 任务（D35）
  'tasks.create': m(
    Type.Object({ title: Str, project: Opt(Str), exec: Opt(Str), worktree: Opt(Bool), branch: Opt(Str) }),
    TaskBinding,
    'project 省略时：终端里的 pi 会话用它的当前目录；图形客户端与手机在工作区所在的机器（exec）上建 <用户目录>/ao-desk/<标题>（重名加 (2)、(3)…）',
  ),
  'tasks.use': m(Type.Object({ task: Str, takeover: Opt(Bool) }), TaskBinding),
  'tasks.leave': m(Empty, Ok),
  'tasks.list': m(Type.Object({ scope: Opt(Lits(['project', 'all'] as const)), status: Opt(Lits(['active', 'closed'] as const)) }), Type.Array(TaskView)),
  'tasks.current': m(Empty, Nullable(Type.Object({ ...TaskViewProps, observer: Bool }))),
  'tasks.close': m(Type.Object({ task: Opt(Str) }), Ok),
  'tasks.update': m(
    Type.Object({ task: Opt(Str), title: Opt(Str), project: Opt(Str), exec: Opt(Str) }),
    Type.Record(Str, Type.Unknown()),
    '只限本人级调用方；project 必须在那台机器上存在（会实际核对）；省略 task 时改当前会话绑定的任务',
  ),
  'files.list': m(
    Type.Object({ task: Str, dir: Opt(Str) }),
    Type.Object({ dir: Str, entries: Type.Array(Type.Object({ name: Str, kind: Str, size: Int, mtimeMs: Int })) }),
    '工作区文件夹（或其子目录 dir，相对路径）的内容，在工作区所在的机器上读取；不列出以 . 开头的文件',
  ),
  'files.upload': m(
    Type.Object({ task: Str, dir: Opt(Str), name: Str, data: Str, overwrite: Opt(Bool), part: Opt(Int), parts: Opt(Int), silent: Opt(Bool) }),
    Type.Object({ path: Str, size: Int, renamed: Bool }),
    '把文件（base64）放进工作区文件夹（dir 为相对子目录）；重名时自动改名，除非 overwrite；大文件分段：part 0..parts-1，后续段用第 1 段返回的文件名追加（经中继时每段建议 ≤ 4 MB）；最后一段完成后对话里记一行“添加了文件”（silent 时不记：作为消息附件上传，附件随消息显示）。只对本人级调用方',
  ),
  'files.read': m(
    Type.Object({ task: Str, path: Str, maxBytes: Opt(Int) }),
    Type.Object({ path: Str, name: Str, size: Int, mime: Str, data: Str }),
    '读工作区文件夹里一个文件的全部字节（base64；path 相对文件夹，/ 分隔），在工作区所在的机器上读取；超过 maxBytes（默认与上限 8 MB）时报错。用于查看消息附件',
  ),
  'tasks.watch': m(Type.Object({ task: Opt(Str) }), Type.Array(WatchItem), '值守项：等你的审批、批次、矩阵、其余进行中的作业与监控、定时器；task 省略时为本连接绑定的任务'),
  'tasks.away': m(
    Type.Object({ task: Opt(Str), since: Opt(Ms) }),
    Type.Object({ task: Str, since: Ms, until: Ms, entries: Type.Array(AwayEntry) }),
    '离开摘要；since 默认为任务最近一次离开（对话里的在场记录），没有记录时为 24 小时前',
  ),

  // 常设授权（W2）：创建与放宽只限 pi 与 local-ui；手机只能收紧与撤销
  'grants.actions': m(Empty, Type.Array(GrantAction)),
  'grants.list': m(Type.Object({ task: Opt(Str) }), Type.Array(Grant)),
  'grants.create': m(
    Type.Object({
      task: Opt(Str),
      action: Str,
      scope: Opt(GrantScope),
      condition: Opt(OpenObject),
      maxUses: Opt(Int),
      expiresAt: Opt(Ms),
      /** 例如 8h、2d；优先于 expiresAt。 */
      expiresIn: Opt(Str),
      note: Opt(Str),
    }),
    Grant,
    'scope 默认为 { task }；remote-device 调用一律拒绝',
  ),
  'grants.update': m(Type.Object({ id: Str, maxUses: Opt(Int), expiresAt: Opt(Ms) }), Grant, '加次数或延期是放宽（只限本人）；减次数、提前到期任何设备都可以'),
  'grants.revoke': m(Type.Object({ id: Str }), Grant),

  // 作业
  'run.submit': m(
    Type.Object({
      name: Str,
      spec: RunSpecParams,
      category: Opt(JobCategory),
      exec: Opt(Str),
      brief: Opt(Str),
      runDir: Opt(Str),
    }),
    Type.Union([Type.Object({ job: Job, exec: Str, hints: StrList }), Type.Object({ pendingApproval: Str, hints: StrList }), Type.Object({ deferred: DeferredWork, exec: Str, hints: StrList })]),
    'deferred: the exec is the user\'s computer and it is offline; the job is submitted when it comes back (T3)',
  ),
  'run.attach': m(
    Type.Object({
      name: Str,
      exec: Opt(Str),
      category: Opt(JobCategory),
      brief: Opt(Str),
      watch: Opt(Type.Object({ slurm: Opt(Type.Object({ jobId: Str, arrayTaskId: Opt(Int) })), runDir: Opt(Str), files: Opt(StrList), keyPattern: Opt(Str) })),
    }),
    Type.Object({ job: Type.Object({ ...JobProps, warnings: StrList }), exec: Str }),
  ),
  'jobs.list': m(
    Type.Object({ exec: Opt(Str), active: Opt(Bool), limit: Opt(Int), scope: Opt(Scope) }),
    Type.Array(Type.Object({ exec: Str, jobs: Type.Array(JobListItem), error: Opt(Str) })),
  ),
  'jobs.get': m(Type.Object({ id: Str }), JobDetail),
  'logs.read': m(Type.Object({ id: Str, source: Opt(Str), offset: Opt(Int), maxBytes: Opt(Int) }), LogRead),
  'job.stop': m(Type.Object({ id: Str }), Type.Union([Job, PendingApproval]), 'local 作业直接停止并返回作业；调度器作业返回待审批 ID'),
  'job.forget': m(Type.Object({ id: Str }), Ok),

  // 审批
  'approvals.list': m(Type.Object({ status: Opt(ApprovalStatus), scope: Opt(Scope) }), Type.Array(Type.Object({ ...Approval.properties, ownerLabel: Str }))),
  'approvals.answer': m(Type.Object({ id: Str, decision: Type.String({ pattern: '^(approved|denied|approved:.+)$' }) }), Approval),

  // 交代单
  'duties.create': m(Type.Object({ pack: Opt(Str), title: Str, fields: Opt(OpenObject) }), Duty),
  'duties.list': m(Type.Object({ status: Opt(Lits(['active', 'closed'] as const)) }), Type.Array(Duty)),
  'duties.get': m(Type.Object({ id: Str }), Duty),
  'duties.update': m(Type.Object({ id: Str, title: Opt(Str), fields: Opt(OpenObject), status: Opt(Lits(['active', 'closed'] as const)), note: Opt(Str) }), Duty),

  // 定时器（§15）
  'timers.create': m(Type.Object({ in: Opt(Str), at: Opt(Ms), cron: Opt(Str), tz: Opt(Str), text: Str }), Timer),
  'timers.list': m(Type.Object({ scope: Opt(Scope) }), Type.Array(Timer)),
  'timers.cancel': m(Type.Object({ id: Str }), Ok),

  // 后台 agent：会话侧
  'agent.status': m(Empty, Type.Object({ enabled: Bool, duty: AgentDutyInfo }), 'enabled 时还带宿主上报的状态字段（开放）'),
  'agent.ask': m(Type.Object({ question: Str }), Type.Object({ answer: Str })),
  'agent.history': m(Type.Object({ task: Opt(Str), before: Opt(Int), limit: Opt(Int) }), Type.Object({ messages: Type.Array(AgentMessage), more: Bool })),
  'agent.post': m(
    Type.Object({ task: Opt(Str), text: Opt(Str), attachments: Opt(Type.Array(MessageAttachment)) }),
    Type.Object({ message: AgentMessage, agent: Bool, note: Opt(AgentMessage) }),
    '用户发给任务 agent 的消息；回答经 agent.message 推送。后台 agent 未启用时留言进任务收件箱并返回一条系统说明。attachments：工作区文件夹里的文件（path 相对文件夹，/ 分隔；最多 20 个），由工作区所在的机器核对在文件夹里且存在；有附件时 text 可以为空',
  ),
  'artifacts.list': m(
    Type.Object({ task: Opt(Str) }),
    Type.Array(Artifact),
    '任务的产出（V3）：每个取最新版本，按最近更新倒序；不带 content / chart / table 与 file.data（用 artifacts.get 取）。产出新建或更新时推送 changed { kind: "artifact", id }',
  ),
  'artifacts.get': m(Type.Object({ id: Str, version: Opt(Int) }), Artifact, '某个产出的完整内容；version 省略为最新版本。file 类带 file.data（文件字节的 base64，每版不超过 8 MB）；gates 为这个版本最近一次关卡检查的报告'),
  'artifacts.deliver': m(
    Type.Object({ id: Str, override: Opt(Bool), tags: Opt(StrList) }),
    DeliverResult,
    '交付最新版本（P3 C6，本人级）：先跑本工作区启用的插件里匹配的关卡（on 为 deliver 或 deliver:<类型 / 扩展名 / 标签>）；拦截的关卡不通过时不交付，override: true 为“仍然交付”（记 overridden）。对话里记一张 gate 卡片，推送 changed { kind: "artifact" }',
  ),
  // 规则记忆（P3 C7）：list / answer / update（停用）手机也可；create、改文字、重新启用、remove 只限本人级
  'rules.list': m(Type.Object({ task: Opt(Str) }), Type.Array(Rule), '给了 task：这个工作区看得到的规则（本工作区的、全局的、启用插件的）；不给：全部'),
  'rules.answer': m(Type.Object({ id: Str, accept: Bool, text: Opt(Str) }), Rule, '回答 agent 的规则提议（可改写文字后接受）；与对应的审批卡同步'),
  'rules.update': m(Type.Object({ id: Str, text: Opt(Str), status: Opt(Lits(['active', 'disabled'] as const)), scope: Opt(Nullable(Str)) }), Rule, '停用任何设备都可以；改文字、改范围、重新启用只限本人级'),
  'rules.create': m(Type.Object({ task: Opt(Nullable(Str)), text: Str, scope: Opt(Str), plugin: Opt(Str) }), Rule, '手动新建一条生效的规则（task 省略或 null 为所有工作区）'),
  'rules.remove': m(Type.Object({ id: Str }), Type.Object({ ok: Bool, id: Str })),
  // 监测与触发（P3 C8）：list / pause / resume 手机也可；create / remove 只限本人级（插件声明的只能暂停）
  'triggers.list': m(Type.Object({ task: Opt(Str) }), Type.Array(Trigger)),
  'triggers.create': m(
    Type.Object({ task: Opt(Str), title: Str, watch: OpenObject, say: Str }),
    Trigger,
    'watch：{ glob: "评审意见/*.docx" }（文件新增 / 修改 / 删除）、{ url, every? }（网页，至少 1h）、{ tool: "<插件>__<工具>", every? }（插件检查工具返回 { changed, summary, data? }）',
  ),
  'triggers.remove': m(Type.Object({ id: Str }), Type.Object({ ok: Bool, id: Str })),
  'triggers.pause': m(Type.Object({ id: Str }), Trigger),
  'triggers.resume': m(Type.Object({ id: Str }), Trigger),
  // 数据集（P4 C9）：list / get / export 手机也可；create / import / remove 只限本人级
  'datasets.list': m(Empty, Type.Array(Dataset), '所有数据集（用户建的与插件声明的）；变化推送 changed { kind: "dataset", id }'),
  'datasets.get': m(
    Type.Object({ id: Str, limit: Opt(Int), offset: Opt(Int), where: Opt(DatasetWhere), orderBy: Opt(DatasetOrderBy) }),
    Type.Object({ dataset: Dataset, rows: Type.Array(Type.Record(Type.String(), DatasetValue)), total: Int, offset: Int, limit: Int }),
    '一页行（limit 默认 200、最多 2000）；where 为结构化条件；orderBy 为 "列"、"-列"（倒序）或数组',
  ),
  'datasets.create': m(Type.Object({ id: Str, title: Str, description: Opt(Str), schema: DatasetSchema }), Dataset, 'id 为小写字母开头的标识符；schema.key 为主键列（导入 / 写入时按它更新已有行）'),
  'datasets.import': m(
    Type.Object({ id: Str, path: Opt(Str), csv: Opt(Str), mode: Opt(Lits(['append', 'replace'] as const)) }),
    Type.Object({ id: Str, inserted: Int, updated: Int, rows: Int }),
    'CSV（表头为列 key、列名或“列名（单位）”；UTF-8 或 GB18030）：path 为 hub 机器上的绝对路径，或 csv 直接给文字；append（默认，有主键时按主键更新）/ replace（先清空）；任何一行不合格整批不导入',
  ),
  'datasets.export': m(Type.Object({ id: Str, where: Opt(DatasetWhere) }), Type.Object({ id: Str, csv: Str, rows: Int }), 'CSV 文字（表头为列名，CRLF 换行，不带 BOM；存成文件给 Excel 打开时请加 UTF-8 BOM）'),
  'datasets.remove': m(Type.Object({ id: Str }), Type.Object({ ok: Bool, id: Str }), '插件声明的数据集在插件还在时不能删除（-32009）'),
  'agent.move': m(Type.Object({ to: Str, fresh: Opt(Bool), probe: Opt(Bool) }), MoveResult),
  // 工作区 agent 的模型（D46，本人级：手机不能调用）
  'agent.model.get': m(Empty, AgentModelInfo, '工作区 agent 用的模型：inherited 为 true 时沿用 docs 模型；thinkingAuto 为 true 时 thinking 是默认值（推理模型 medium，其余 off）；legacy 表示 config.json 里有 hub.agent.models，这里改不了'),
  'agent.model.set': m(
    Type.Object({ provider: Opt(Nullable(Str)), model: Opt(Nullable(Str)), baseUrl: Opt(Nullable(Str)), thinking: Opt(Nullable(ThinkingLevel)) }),
    Type.Intersect([AgentModelInfo, Type.Object({ applied: Bool })]),
    'provider：deepseek / qwen / kimi / zhipu / custom（OpenAI 兼容，key 同 docs.models）、hub.agent.providers 里的 id，或 pi-ai 内置 provider（anthropic、openai…）；null = 沿用 docs 模型。thinking null = 默认。在线的宿主用新配置重启（applied）',
  ),

  // 后台 agent：宿主侧（§12.4，异机宿主经同一个 hub 端口调用；需要先 agent.hello，其余带值班令牌）
  'agent.hello': m(Type.Object({ host: Str, protocol: Int, version: Opt(Str) }), Type.Object({ protocol: Int, time: Ms, duty: AgentDutyInfo })),
  'agent.attach': m(
    Type.Object({ token: Opt(Int) }),
    Type.Object({ token: Int, host: Str, config: Opt(OpenObject), snapshot: Opt(SnapshotMeta), fresh: Opt(Bool) }),
  ),
  'agent.snapshotRead': m(Type.Object({ id: Str, offset: Opt(Int), maxBytes: Opt(Int) }), Type.Object({ data: Str, eof: Bool })),
  'agent.config': m(Empty, Type.Object({ models: StrList, fallback: StrList, time: Ms, protocol: Int })),
  'agent.claim': m(Type.Object({ token: Opt(Int), limit: Opt(Int) }), Batch),
  'agent.ack': m(Type.Object({ token: Opt(Int), ids: StrList }), Ok),
  'agent.jobsList': m(
    Type.Object({ token: Opt(Int), owner: Opt(Str), active: Opt(Bool), limit: Opt(Int) }),
    Type.Array(Type.Object({ exec: Str, jobs: Type.Array(Job) })),
  ),
  'agent.jobGet': m(Type.Object({ token: Opt(Int), id: Str }), JobDetail),
  'agent.logsRead': m(Type.Object({ token: Opt(Int), id: Str, source: Opt(Str), maxBytes: Opt(Int) }), LogRead),
  'agent.fileRead': m(
    Type.Object({ token: Opt(Int), exec: Str, project: Str, path: Str, maxBytes: Opt(Int) }),
    Type.Object({ text: Str, size: Int, truncated: Bool }),
  ),
  'agent.ledgerAppend': m(Type.Object({ token: Opt(Int), exec: Str, project: Str, file: Opt(Str), text: Str, model: Str }), Type.Object({ path: Str })),
  'agent.requestApproval': m(
    Type.Object({ token: Opt(Int), owner: Str, title: Str, action: OpenObject, evidence: StrList, duty: Opt(Str) }),
    Type.Object({ id: Str }),
  ),
  'agent.notify': m(Type.Object({ token: Opt(Int), owner: Str, severity: Severity, title: Str, body: Str }), Ok),
  'agent.task': m(Type.Object({ token: Opt(Int), id: Str }), Nullable(Type.Object({ id: Str, title: Str, project: Opt(Str) }))),
  'agent.duty': m(
    Type.Object({ token: Opt(Int), id: Str }),
    Nullable(Type.Object({ id: Str, title: Str, fields: OpenObject, notes: Type.Array(Type.Object({ at: Ms, by: Str, text: Str })) })),
  ),
  'agent.dutyNote': m(Type.Object({ token: Opt(Int), id: Str, text: Str }), Ok),
  // 工作区（W3）：任务对话与工具；风险判定在 hub（直接做 / 依据授权 / 发审批卡）
  'agent.wsInfo': m(Type.Object({ token: Opt(Int), task: Str }), WorkspaceInfo),
  'agent.wsMessages': m(Type.Object({ token: Opt(Int), task: Str, after: Opt(Int), limit: Opt(Int) }), Type.Array(AgentMessageLine)),
  'agent.wsSay': m(
    Type.Object({ token: Opt(Int), task: Str, text: Str, role: Opt(Lits(['agent', 'system'] as const)), card: Opt(OpenObject), thinking: Opt(Type.Object({ text: Str, ms: Opt(Int) })) }),
    Ok,
  ),
  'agent.wsStream': m(
    Type.Object({ token: Opt(Int), ...AgentStream.properties }),
    Ok,
    '正在进行的一轮的实时片段（约 100 ms 一批），原样经 agent.stream 推给订阅了该任务的连接，不存',
  ),
  'agent.wsFiles': m(
    Type.Object({ token: Opt(Int), task: Str, op: Lits(['list', 'read'] as const), path: Opt(Str), maxChars: Opt(Int) }),
    OpenObject,
    'list 返回 { dir, entries }，read 返回 { path, text, truncated, … }；路径限工作区文件夹或用户在对话里给过的绝对路径',
  ),
  'agent.wsAct': m(
    Type.Object({ token: Opt(Int), task: Str, action: WsAction, cite: Opt(Type.Object({ message: Int, quote: Str })) }),
    WsActResult,
    'spend：在场或 cite 有效→直接做，否则先找授权再发审批；redo：cite 或授权；stop：只看授权；写文件只到 输出/ outputs/；产出（artifact.create / update）直接做，副本只写 输出/；提议授权总是审批',
  ),
  'agent.wsBatch': m(
    Type.Object({ token: Opt(Int), task: Str, batch: Str, maxChars: Opt(Int) }),
    OpenObject,
    '读本工作区的批次结果（V2）：{ id, name, dir, counts, job, fields, items: [{ index, file, path, status, output?, error?, errorKind?, review? }], omitted? }；只能读属于本任务的批次，总长度有上限',
  ),
  // pi 工具集（D46）：文件、命令与 web；策略在 hub（路径限工作区文件夹与 extraRoots；用户不在时有风险的命令先审批）
  'agent.wsFs': m(
    Type.Object(
      {
        token: Opt(Int),
        task: Str,
        op: Lits(['stat', 'read', 'write', 'mkdir', 'list', 'find', 'grep'] as const),
        path: Opt(Str),
        tool: Opt(Lits(['write', 'edit'] as const)),
        offset: Opt(Int),
        length: Opt(Int),
        data: Opt(Str),
        encoding: Opt(Lits(['utf8', 'base64'] as const)),
        append: Opt(Bool),
        limit: Opt(Int),
        pattern: Opt(Str),
        glob: Opt(Str),
        ignoreCase: Opt(Bool),
        literal: Opt(Bool),
        context: Opt(Int),
      },
    ),
    OpenObject,
    '{ ok: true, … }（read：data base64、size、mtimeMs、eof；list：entries；find：paths；grep：text、matches）或 { ok: false, code: not_found | permission_denied | is_directory | not_directory | invalid | too_large | unknown, message }',
  ),
  'agent.wsShell': m(
    Type.Object({ token: Opt(Int), task: Str, op: Lits(['start', 'poll', 'kill'] as const), command: Opt(Str), timeout: Opt(Type.Number()), approval: Opt(Str), id: Opt(Str), waitMs: Opt(Int) }),
    OpenObject,
    'start：{ status: started, id, via, risky, reasons } | { status: approval, approval, reasons } | { status: denied | failed, text }；poll：{ text, done, exitCode?, error?, skipped? }；kill：{ ok }',
  ),
  'agent.wsWeb': m(
    Type.Object({ token: Opt(Int), task: Str, op: Lits(['search', 'fetch'] as const), query: Opt(Str), count: Opt(Int), url: Opt(Str), maxChars: Opt(Int) }),
    OpenObject,
    'search：{ ok, provider, results: [{ title, url, snippet }] }；fetch：{ ok, url, status, contentType, title, text, truncated }；失败 { ok: false, message }（含 SSRF 拒绝）',
  ),
  'agent.wsShare': m(
    Type.Object({ token: Opt(Int), task: Str, path: Str, as: Opt(Lits(['file', 'doc'] as const)), caption: Opt(Str) }),
    OpenObject,
    '群成员开发对话的 share_file：task 是成员工作区 ID（mw_…）；hub 按成员工作区记录核对路径（工作树内、非密钥、≤ 20 MB）、自己读文件，只发到任务绑定的群；{ ok: true, name } | { ok: false, message }',
  ),
  'agent.wsSkill': m(
    Type.Object({ token: Opt(Int), task: Str, plugin: Str, file: Str }),
    Type.Object({ plugin: Str, file: Str, title: Str, text: Str, truncated: Bool }),
    '读本工作区启用的插件里清单声明过的技能文档（D44）',
  ),
  'agent.wsArtifacts': m(
    Type.Object({ token: Opt(Int), task: Str, id: Opt(Str), version: Opt(Int) }),
    Type.Union([Type.Object({ artifacts: Type.Array(Artifact) }), Type.Object({ artifact: Artifact })]),
    '读本工作区的产出（V3）：不给 id 时列出（不带内容），给 id 时取该版本的完整内容',
  ),

  // 科研包（research.*）：只对已 session.hello 的连接开放
  'research.autonomy.draft': m(Type.Object({ profile: AutonomyProfile }), Type.Object({ hash: Str, errors: StrList, summary: Str })),
  'research.autonomy.confirm': m(Type.Object({ profile: AutonomyProfile }), Type.Object({ hash: Str, window: Type.Object({ start: Ms, end: Ms }) })),
  'research.autonomy.off': m(Empty, Ok),
  'research.autonomy.status': m(
    Empty,
    Type.Object({
      level: Lits(['L0', 'L1', 'L2', 'L3'] as const),
      armed: Bool,
      active: Bool,
      window: Opt(Type.Object({ start: Ms, end: Ms })),
      gpuHoursUsed: Type.Number(),
      budget: Opt(Type.Object({ gpuHours: Type.Number(), maxConcurrent: Opt(Int) })),
      queue: Type.Object({ position: Int, total: Int }),
      exploreDone: Int,
      profile: Opt(Type.Object({ hash: Str, level: Str, window: Str })),
      log: Type.Array(Type.Object({ at: Ms, action: Str, detail: Type.Unknown(), gpuHours: Type.Number() })),
      now: Ms,
    }),
  ),
  'research.matrix.create': m(
    Type.Object({
      name: Str,
      exec: Opt(Str),
      category: Opt(JobCategory),
      spec: MatrixSpecParams,
      cells: Opt(Type.Array(Type.Object({ key: Str, command: Opt(Type.Union([Str, StrList])), env: Opt(Type.Record(Type.String(), Str)) }))),
      concurrency: Opt(Int),
      brief: Opt(Str),
      queued: Opt(Bool),
      mode: Opt(Lits(['ao', 'external'] as const)),
    }),
    Matrix,
  ),
  'research.matrix.list': m(Empty, Type.Array(Matrix)),
  'research.matrix.get': m(Type.Object({ id: Str }), MatrixDetail),
  'research.matrix.pause': m(Type.Object({ id: Str }), Ok),
  'research.matrix.resume': m(Type.Object({ id: Str }), Ok),
  'research.pipeline.start': m(Type.Object({ brief: Str }), Type.Object({ stages: Type.Array(PipelineStage) })),
  'research.pipeline.status': m(Type.Object({ brief: Str }), Type.Array(PipelineStage)),

  // docs 包（docs.*）：只对已 session.hello 的连接开放；exec 省略时为 "local"（hub 所在机器）
  'docs.files.list': m(Type.Object({ exec: Opt(Str), dir: Str }), Type.Object({ dir: Str, entries: Type.Array(DocsFileEntry) })),
  'docs.files.read': m(
    Type.Object({ exec: Opt(Str), path: Str, maxChars: Opt(Int) }),
    Type.Object({ path: Str, text: Str, chars: Int, truncated: Bool, format: Lits(['text', 'docx'] as const) }),
  ),
  'docs.batch.create': m(
    Type.Object({
      exec: Opt(Str),
      name: Str,
      dir: Opt(Str),
      files: Opt(Type.Array(Type.Object({ path: Str, label: Opt(Str) }))),
      instruction: Str,
      schema: OpenObject,
      model: Opt(DocsModelParams),
      concurrency: Opt(Int),
      maxInputChars: Opt(Int),
      retryBaseMs: Opt(Int),
      template: Opt(Str),
    }),
    Type.Union([Type.Object({ ...DocsBatch.properties, jobId: Str }), DeferredWork]),
    'prepare the batch directory on the exec and submit one ao-batch job; dir takes the supported files in it, sorted by name. DeferredWork when the exec is an offline computer (T3)',
  ),
  'docs.batch.list': m(Empty, Type.Array(DocsBatch)),
  'docs.batch.get': m(Type.Object({ id: Str }), DocsBatchDetail),
  'docs.batch.resume': m(
    Type.Object({ id: Str, onlyFailed: Opt(Bool) }),
    Type.Union([Type.Object({ id: Str, jobId: Str, reset: Type.Array(Int) }), DeferredWork]),
    'submit a new job for the batch; items with results are skipped; onlyFailed first deletes the failed results',
  ),
  'docs.review.set': m(
    Type.Object({ batch: Str, item: Int, status: DocsReviewStatus, edits: Opt(OpenObject) }),
    Type.Object({ batch: Str, item: Int, status: DocsReviewStatus, edits: Opt(OpenObject), updatedAt: Ms }),
  ),
  'docs.models.providers': m(Empty, Type.Array(DocsProvider), 'built-in presets (custom: false, fixed api) and user-defined providers (custom: true)'),
  'docs.models.providers.save': m(
    Type.Object({ id: Opt(Str), name: Str, api: ModelApi, baseUrl: Str, vision: Opt(Bool), models: StrList, headers: Opt(Type.Record(Type.String(), Str)), apiKey: Opt(Str) }),
    DocsProvider,
    'create or update a user-defined provider (id from the name when absent; built-in ids refused); the key goes into secrets.env as AO_LLM_API_KEY_<ID>',
  ),
  'docs.models.providers.key': m(
    Type.Object({ id: Str, apiKey: Type.Union([Str, Type.Null()]) }),
    DocsProvider,
    "set (string) or clear (null / '') a provider's key in secrets.env without changing the selected models",
  ),
  'docs.models.providers.remove': m(Type.Object({ id: Str }), Type.Object({ ok: Type.Literal(true), id: Str }), "remove a user-defined provider and its key; refused (-32009 conflict) while it is the batch or agent model's provider"),
  'docs.models.get': m(Empty, DocsModelInfo),
  'docs.models.set': m(
    Type.Object({ provider: Opt(Str), model: Opt(Str), baseUrl: Opt(Str), apiKey: Opt(Str), inherit: Opt(Type.Literal('agent')) }),
    DocsModelInfo,
    'inherit agent (alone): batch processing follows the workspace agent model (refused, -32009, while the agent follows the batch model). otherwise provider is required; api / vision come from the provider; baseUrl only for the legacy provider "custom" (kept as a user-defined provider). the key goes into <home>/secrets.env (mode 600) and the daemon environment; it is never returned',
  ),
  'docs.models.test': m(
    Type.Object({ provider: Opt(Str), model: Opt(Str), baseUrl: Opt(Str), apiKey: Opt(Str) }),
    Type.Object({ ok: Bool, provider: Str, model: Str, baseUrl: Str, api: ModelApi, vision: Bool, latencyMs: Int, errorKind: Opt(DocsErrorKind), error: Opt(Str) }),
    'apiKey defaults to the stored key; the result is remembered per provider (docs.models.providers lastTest) while that key stays',
  ),

  // 设备配对（中继渠道，gateway.md §9）：只对本人级调用方开放（pi、local-ui、主设备 remote-owner），普通设备（remote-device）不能调用
  'setup.devices.pair': m(
    Type.Object({ role: Opt(DeviceRole), kind: Opt(DeviceKind), name: Opt(Str), makeDefault: Opt(Bool), autoAccept: Opt(Bool) }),
    Type.Object({ uri: Str, slot: Str, expiresAt: Ms, hub: Str, relay: Str, role: DeviceRole, kind: DeviceKind, name: Opt(Str), autoAccept: Opt(Bool) }),
    'open a 10-minute pairing slot on the relay; uri (aodesk://pair?…) goes into the QR code and carries the one-time secret; role (default member) is the role the paired device gets. kind exec (T3) pairs a computer as exec node `name` (it runs `exec join <uri>`; role does not apply); makeDefault makes it the default exec. autoAccept (local pi callers only, e.g. hosted provisioning via docker exec): the first request that opens with the slot secret is accepted without a confirmation code',
  ),
  'setup.devices.wait': m(
    Type.Object({ slot: Str, timeoutMs: Opt(Int) }),
    Type.Object({ pending: Nullable(Type.Object({ slot: Str, device: Str, name: Str, platform: Str, code: Str, role: DeviceRole, kind: DeviceKind })), expired: Bool }),
    'long-poll for the pairing request on a slot (for the CLI; UIs get devices.pairing); timeoutMs default 30 000, at most 120 000',
  ),
  'setup.devices.update': m(
    Type.Object({ id: Str, role: DeviceRole }),
    Type.Object({ ok: Bool, device: Device }),
    "change a device's role; its current session is rebuilt with the new permissions",
  ),
  'setup.devices.confirm': m(
    Type.Object({ slot: Str, accept: Bool }),
    Type.Object({ ok: Bool, accepted: Bool, device: Opt(Device) }),
    'answer a devices.pairing request after the user compared the confirmation codes',
  ),
  'setup.devices.list': m(
    Empty,
    Type.Object({ relay: Type.Object({ url: Nullable(Str), connected: Bool, hub: Nullable(Str) }), devices: Type.Array(Device) }),
  ),
  'setup.devices.revoke': m(
    Type.Object({ id: Str }),
    Type.Object({ ok: Bool, device: Device }),
    'wipe the session key, close the device session and ask the relay to drop the route and mailbox',
  ),
} satisfies Record<string, MethodSchema>;

export type MethodName = keyof typeof METHODS;

// ---------------------------------------------------------------------------
// 通知（服务端 → 客户端，JSON-RPC 无 id）：方法名 → params 的 schema

export const DesktopNotification = Type.Object({
  id: Str,
  severity: Severity,
  kind: Nullable(Str),
  title: Str,
  body: Str,
  task: Nullable(Str),
  approval: Nullable(
    Type.Object({ id: Str, kind: ApprovalKind, status: Str, via: Opt(Str), answeredAt: Opt(Ms), expiresAt: Opt(Ms) }),
  ),
  createdAt: Ms,
  /** 客户端连上时补发的积压通知。 */
  backlog: Opt(Bool),
});

export const NOTIFICATIONS = {
  /** events.subscribe 的事件推送（含 sinceSeq 补发）。 */
  event: Type.Object({ subscription: Str, event: AoEvent }),
  /** 某个对象变了；客户端重新拉取对应的 *.get。 */
  changed: Type.Object({ subscription: Str, kind: ChangedKind, id: Str }),
  'logs.chunk': Type.Object({ stream: Str, offset: Int, text: Str, reset: Opt(Bool) }),
  'logs.error': Type.Object({ stream: Str, message: Str }),
  /** 桌面通知渠道（§7）。 */
  notification: DesktopNotification,
  /** 闲置自动离开。 */
  'session.presence': Type.Object({ presence: Presence, reason: Opt(Str) }),
  /** 本会话（或其主驾驶的任务）队列里有待认领事件。 */
  'events.available': Type.Object({ count: Int }),
  /** 任务被另一个会话接管，本会话改为只读观察。 */
  'task.observer': Type.Object({ task: Str, title: Str, by: Str }),
  /** 同一会话在别处被打开。 */
  'session.warning': Type.Object({ message: Str }),
  // 你在渠道上回答了 agent 的提问：提问所在的会话把它转成 rpiv:ask-user:answer
  'question.answer': Type.Object({ toolCallId: Str, requestId: Str, answers: Type.Array(Type.Object({ questionIndex: Int, optionIndexes: Opt(Type.Array(Int)), text: Opt(Str) })) }),
  /** 以下三个只发给已 agent.hello 的宿主连接；agent.available 不带 params。 */
  'agent.available': Empty,
  'agent.approvalAnswered': Type.Object({ id: Str, status: ApprovalStatus, result: Opt(Type.Unknown()) }),
  'agent.revoked': Type.Object({ token: Int, host: Str }),
  /** 扫码后请求配对（发给 local-ui、主设备与 hub socket 上的客户端）：显示确认码，用户核对后调用 setup.devices.confirm。kind exec 是电脑执行节点（T3）。 */
  'devices.pairing': Type.Object({ slot: Str, device: Str, name: Str, platform: Str, code: Str, role: DeviceRole, kind: DeviceKind }),
  /** 任务对话的新消息（W2）：发给订阅了全部或该任务事件的连接，也经中继发给手机。 */
  'agent.message': Type.Object({ task: Str, message: AgentMessage }),
  /** agent 正在进行的一轮的实时片段（思考、回答、工具步骤；约 100 ms 一批）：只发给订阅了全部或该任务事件的连接。 */
  'agent.stream': AgentStream,
} satisfies Record<string, TSchema>;

export type NotificationName = keyof typeof NOTIFICATIONS;

// ---------------------------------------------------------------------------
// 导出

export interface ProtocolSchemas {
  api: number;
  methods: Record<string, MethodSchema>;
  notifications: Record<string, TSchema>;
}

export const PROTOCOL_V1: ProtocolSchemas = { api: PROTOCOL_API_VERSION, methods: METHODS, notifications: NOTIFICATIONS };

/**
 * 命名的共用结构：导出文档里放进 $defs，用到的地方换成 $ref，客户端生成类型时得到具名类型而不是重复的内联结构。
 * 只影响导出格式；schemaHash 仍按展开后的 schema 计算，与 api.describe 一致。
 */
export const NAMED_SCHEMAS: Record<string, TSchema> = {
  Severity, Presence, Scope, Risk, ApprovalStatus, ApprovalKind, JobState, JobCategory, Verdict, FailureClass, ChangedKind,
  EventSubject, AoEvent, JobSpec, Job, JobListItem, JobDetail, LogRead, Approval, Duty, Timer, Digest, TaskView, TaskBinding,
  FsInfo, MoveResult, AgentDutyInfo, MatrixCounts, Matrix, MatrixCell, MatrixDetail, PipelineStage, AutonomyProfile,
  RunSpecParams, MatrixSpecParams, DesktopNotification, Device, DeviceKind, DeferredWork, ExecKind,
  DocsErrorKind, DocsReviewStatus, DocsFileEntry, DocsBatch, DocsItemResult, DocsReview, DocsItem, DocsBatchDetail, DocsModelInfo, DocsProvider, ModelApi,
  OnTimeout, GrantScope, GrantAction, Grant, WatchItem, AwayEntry, MessageAttachment, AgentMessage, AgentStream, Extension,
  ArtifactType, ChartSpec, CellSource, TableData, FileData, GateResult, Artifact, DeliverResult, Rule, Trigger, DatasetColumn, DatasetSchema, Dataset,
};

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

/** 把与某个命名结构完全相同的子树换成 $ref（自顶向下，先换大的）。 */
function factor(node: Json, byCanon: Map<string, string>, self?: string): Json {
  if (node === null || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map((x) => factor(x, byCanon));
  const name = byCanon.get(canonicalJson(node));
  if (name !== undefined && name !== self) return { $ref: `#/$defs/${name}` };
  const out: { [k: string]: Json } = {};
  for (const [k, v] of Object.entries(node)) out[k] = factor(v, byCanon);
  return out;
}

/** 导出为一个 JSON 文档（dist/protocol/gateway.v1.schema.json）。schemaHash 与 api.describe 相同。 */
export function protocolDocument(
  p: ProtocolSchemas = PROTOCOL_V1,
  named: Record<string, TSchema> = NAMED_SCHEMAS,
): { $comment: string; api: number; schemaHash: string; $defs: Record<string, unknown>; methods: Record<string, MethodSchema>; notifications: Record<string, TSchema> } {
  const plain = JSON.parse(JSON.stringify({ api: p.api, methods: p.methods, notifications: p.notifications })) as ProtocolSchemas;
  const defsPlain = JSON.parse(JSON.stringify(named)) as Record<string, Json>;
  const byCanon = new Map<string, string>();
  for (const [name, schema] of Object.entries(defsPlain)) if (!byCanon.has(canonicalJson(schema))) byCanon.set(canonicalJson(schema), name);
  const $defs: Record<string, unknown> = {};
  for (const [name, schema] of Object.entries(defsPlain)) $defs[name] = factor(schema, byCanon, name);
  return {
    $comment: 'pi-always-on gateway protocol; generated from src/protocol/v1.ts — do not edit',
    api: plain.api,
    schemaHash: schemaHash(plain),
    $defs,
    methods: factor(plain.methods as unknown as Json, byCanon) as unknown as Record<string, MethodSchema>,
    notifications: factor(plain.notifications as unknown as Json, byCanon) as unknown as Record<string, TSchema>,
  };
}
