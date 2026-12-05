# 决策记录

## 已定

| 编号 | 决策 | 备注 |
|---|---|---|
| D1 | 新建独立插件 `pi-always-on`，不继承 pi-background-tasks 的兼容负担 | 旧插件保留到在途任务结束后归档；不迁移历史数据 |
| D2 | 包含 headless 唤醒：会话离线时由 daemon 拉起 headless pi 消费事件 | 默认关闭，按会话显式开启，带预算护栏 |
| D3 | 元数据存储使用 `node:sqlite`，只由 daemon 打开；日志正文仍为文件 | 网络/并行文件系统上用 DELETE 日志模式 + EXCLUSIVE 锁 |
| D4 | 保留 Windows 支持 | |
| D5 | 远端是对等 daemon：长连接 + seq 游标续传，不做本地日志镜像 | 原始日志按需读取 |
| D6 | 日志协议 `pibg.log.v1`（名称待随项目改）+ Python/Bash 零依赖库，同时输出人读日志与结构化事件 | 对齐 `~/.pi/agent/script-logging.md` |
| D7 | sbatch / resource_session 支持提交模式，由插件分配运行目录并负责日志重定向；attach 模式保留 | 退出码由调度器与程序自报交叉核对 |

## 待定

| 编号 | 问题 | 候选 |
|---|---|---|
| Q1 | 版本号起点 | 1.0 / 3.0 |
| Q2 | 工具前缀 | `ao_*` / `job_*` / 卸载旧插件后沿用 `bg_*` |
| Q3 | 运行目录默认位置 | `<项目>/runs/bg/` / `~/Workspace/bg-runs/<项目>/` |
| Q4 | sbatch 提交是否默认需要审批 | 直接允许（受作业数上限约束）/ 一律审批 |
| Q5 | resource_session 适配器配置放哪 | 本包配置 / `tools/resource_session/adapter.json` |
| Q6 | SSH 连接由谁建立 | 默认系统 `ssh`，sydney-kit 可注册 transport / 只依赖 sydney-kit |
| Q7 | 日志库覆盖语言与分发方式 | Python+Bash，随 runtime bundle 分发 / 另发 pip 包 |
| Q8 | attestation 是否需要 | 后续作为插件 / 不做 |
| Q9 | moon 登录节点 Node 版本是否 ≥ 22.13 | 待查 |
