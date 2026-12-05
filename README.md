# pi-always-on

pi 的 always-on 底座：常驻 daemon 在本机或 SSH 远端承接作业、事件收件箱、定时器、任务记忆、权限和发件箱。你不在电脑前时，它继续盯住实验：合并通知、分类失败、补位提交、监控指标、在飞书上找到你。

设计参考 Anthropic 的 *Building always-on agents* 中的五个原语：event inbox、timers、memory、permissions、outbox。设计文档见 `design/`。

> 状态：开发中（0.x），151 项测试通过，远端部署已在 moon 登录节点实测。实现进度见文末“实现状态”。

## 安装

```bash
pi install git:github.com/CrossStar/pi-always-on
```

安装时会自动构建运行时（`npm run prepare` → `dist/`）。扩展在每个 pi 会话启动时连接本机 hub；hub 不在就以后台进程拉起（日志在 `~/.pi/always-on/logs/daemon.log`）。

与旧插件 pi-background-tasks 并存时，两者的工具（`ao_*` / `bg_*`）互不冲突；旧插件占用的 shift+down 不会被抢，此时用 `/ao` 打开面板。

## 角色与配置

同一份代码，按 `~/.pi/always-on/config.json` 担任不同角色（design.md §3）：

| 角色 | 做什么 | 放哪 |
|---|---|---|
| exec | 提交和跟踪作业、交叉核对、监控规则 | 跑作业的地方（moon 登录节点、本机） |
| hub | 汇总事件、路由、审批、定时器、通知；pi 会话的入口 | 常开机器 |
| agent | pi-durable 后台 agent | 可配置 |

常开机器（hub + 本机 exec，moon 作为远端 exec）：

```jsonc
{
  "origin": "lab",
  "roles": ["hub", "exec"],
  "hub": {
    "defaultExec": "moon",
    "peers": { "moon": { "ssh": "moon", "home": "~/.pi/always-on" } },
    "quietHours": { "start": "23:00", "end": "08:00" },
    "reports": { "daily": "30 8 * * *", "weekly": "0 17 * * 5" }
  }
}
```

hub 第一次连接 moon 时，通过系统 `ssh` 把运行时 bundle 部署到 `~/.pi/always-on/runtime/<sha256>/`，并在登录节点拉起 exec（只启用 exec 角色）。moon 上可以再加：

```jsonc
// moon: ~/.pi/always-on/config.json
{ "roles": ["exec"], "origin": "moon", "exec": { "maxActiveSchedulerJobs": 8, "launchers": {
  "rs": { "argv": ["rs-run", "{jobId}", "--cwd", "{cwd}", "--"], "handle": { "slurmJobId": "{jobId}" } } } } }
```

笔记本只作为客户端连常开机器上的 hub：

```jsonc
{ "client": { "hub": { "ssh": "lab-desktop" } } }
```

## 在 pi 里用

工具（给 agent）：

| 工具 | 用途 |
|---|---|
| `ao_run` | 提交作业（`launcher`: local / sbatch / 模板名），或 `attach` 已有 Slurm 作业，或 `matrix` 逐格提交 |
| `ao_inspect` | 列出作业、查看摘要、读有界的日志片段 |
| `ao_stop` | 停止（Slurm 作业和分配内任务需要你审批） |
| `ao_brief` | 值班交代单：目标、目标数字、偏差、失败处理、监控预设、阶段；`action=start` 启动流水线 |
| `ao_timer` | 到点叫醒（`in: "2h"`）或周期叫醒（`cron`） |

命令（给你）：

```
/ao                      打开面板（Tab 切换 本任务/本项目/全部，Enter 详情，l 日志，a 审批，? 调试）
/ao task new <标题> [--worktree]    新建任务并绑定本会话；--worktree 建独立 git worktree
/ao task use <id> [--takeover]      绑定已有任务（接管时对方变为只读观察）
/ao sessions             列出所有会话及其任务
/ao list [all] · show <id> · logs <id> [source] · stop <id> · matrix [<id>]
/ao approvals · approve <id> · deny <id>
/ao away · back          标记离开 / 回来（离开时提交按无人值守处理）
/ao timers · briefs · peers · status
```

## 程序侧：结构化日志

研究项目用 research-experiment-code 模板的 runkit 时无需改动，exec 直接读 `run_meta.json`、`records.jsonl`。其他脚本可以用随包分发的零依赖日志库（`$PI_AO_LOG_LIB`，或 `uv add <本仓库>/lib/python`）：

```python
from ao_log import Run
with Run("train", params=cfg) as run:
    with run.phase("train"):
        for step in run.progress(range(n), total=n):
            run.metric(step=step, loss=loss)
    run.result("succeeded", summary="acc=0.81")
```

```bash
source "$PI_AO_LOG_LIB/bash/ao_log.sh"
ao_start eval "model=$M"; ao_phase eval; ...; ao_result succeeded "acc=0.81"; ao_end
```

## 命令行

```bash
pi-always-on status | start | stop | daemon      # --home DIR 可选
npx tsx scripts/smoke-remote.ts moon            # 远端冒烟（只在登录节点跑一个几秒的命令）
```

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
| Windows / macOS | ✅ 三平台 CI（Ubuntu / macOS / Windows × Node 22 / 24）全绿；Windows 上跳过只适用于 POSIX 的用例（sbatch、进程组信号、bash 日志库等） |

仓库外的改动（已执行，记录在 `design/patches/`）：
- moon：`~/Workspace/tools/resource_session/rs-run`（模板 launcher 用的一次性入口，权限 700；README 已补说明）。
- research-experiment-code 模板：`tools/matrix.py --retry-failed`（单格补跑）。

## 后台 agent 与自主模式（配置示例）

```jsonc
// 常开机器 config.json 的 hub 段
"agent": {
  "enabled": true,
  "host": "self",                       // 或某个 peer 名（远端宿主，见 design.md §16.4）
  "storageDir": "~/.pi/always-on/agent", // 必须是本地盘
  "models": {
    "default": { "model": "anthropic/claude-sonnet-x", "thinking": "medium" },
    "roles": { "chat": { "model": "openai/gpt-x-mini" } },
    "fallback": ["openai/gpt-x"]
  },
  "dailyBudgetUsd": 5
}
```

凭据从环境变量中的 API key 读取（pi-ai 的 provider 约定）。自主模式由 agent 用 `ao_autonomy` 起草、你用 `/ao autonomy confirm` 确认；`/ao autonomy off` 随时收回。
