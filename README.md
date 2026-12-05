# pi-always-on

pi 的 always-on 底座：一个常驻 daemon，在本地或 SSH 远端承接 job、事件收件箱、定时器、任务记忆、权限和发件箱，让 agent 在会话之外也能可靠地被唤醒、跟踪长任务，并向用户报告结果。

设计参考 Anthropic 的 *Building always-on agents*（William Hu，2026-11-13）中的五个原语：event inbox、timers、memory、permissions、outbox。

> 状态：设计阶段，尚无可用代码。本项目取代 `pi-background-tasks`，后者将在在途任务结束后归档。

## 目录

| 路径 | 内容 |
|---|---|
| `design/decisions.md` | 决策记录（已定 / 待定） |
| `design/design.md` | 设计方案（按 D1–D22 改写：exec / hub / agent 三角色，后台 agent 由 pi-durable 托管） |
| `design/research-needs.md` | 面向科研的需求分析 |
| `design/checks/` | 风险核查脚本（BeeGFS 上的 SQLite 实测） |
| `design/explainer.html` | 面向非专业人员的科普动画（私人助理比喻，同样直接打开） |
| `design/demo.html` | 科研场景演示：复现一篇 GRPO 论文（终端输入框模拟打字、飞书手机通知、后台值班状态） |
| `src/` `extensions/` `tests/` | 实现（尚未开始） |
