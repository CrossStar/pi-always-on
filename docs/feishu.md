# 接入真实飞书（个人使用）

飞书渠道用来做三件事：
- 把作业失败、审批、早报等通知推送到飞书；
- 在卡片上点按钮处理运维审批；
- 用文字向后台 agent 提问。

hub 通过**长连接**接收消息和按钮回调，只要能访问公网就行，不需要公网 IP、域名或 webhook。

先说明几个前提：
- 接入只在**运行 hub 的那台常开机器**上做，moon 这样的执行节点不需要改。
- 需要一个**专用的企业自建应用**。飞书会把回调随机投给同一应用的某一条长连接，所以这个应用不要和其他程序共用。
- 没有企业管理员权限时，可以在飞书客户端新建一个只有自己的团队（“创建团队”），这样你就是管理员，下文的发布审批由你自己通过。

下文命令里的 `ao` 指：

```bash
alias ao='node ~/.pi/agent/git/github.com/CrossStar/pi-always-on/dist/runtime/cli.mjs'
```

---

## 1. 创建应用

1. 打开 [飞书开放平台](https://open.feishu.cn/app) → **创建企业自建应用**，名称随意，例如 “pi-always-on”。
2. 进入应用 → **添加应用能力** → 添加 **机器人**。
3. 打开 **凭证与基础信息**，记下 **App ID**（`cli_` 开头）和 **App Secret**。

## 2. 开通权限

进入 **权限管理** → **开通权限**，搜索并开通以下权限：

| 权限 | 用途 | 必需 |
|---|---|---|
| `im:message:send_as_bot` 以应用的身份发消息 | 推送通知和卡片 | 是 |
| `im:message` 获取与发送单聊、群组消息 | 回复消息、更新卡片 | 是 |
| `im:message.p2p_msg:readonly` 读取用户发给机器人的单聊消息 | 在飞书里向 agent 提问 | 是 |
| `im:message.group_at_msg:readonly` 获取群组中 @机器人 的消息 | 第 6 节的私有话题群 | 可选 |
| `im:message.urgent` 发送应用内加急消息 | 安静时段内的严重故障加急 | 可选（高级权限） |

如果之后日志里出现权限错误（飞书错误码 99991672 等），报错信息会写出缺少哪个权限，补开后**重新发布版本**即可。

## 3. 填写凭据和配置

凭据写在 `~/.pi/always-on/secrets.env` 里。daemon 启动时会读取这个文件，也适用于 pi 在后台自动拉起 daemon 的情况：

```bash
mkdir -p ~/.pi/always-on
cat > ~/.pi/always-on/secrets.env <<'EOF'
FEISHU_APP_ID=cli_xxxxxxxxxxxx
FEISHU_APP_SECRET=xxxxxxxxxxxxxxxxxxxxxxxx
EOF
chmod 600 ~/.pi/always-on/secrets.env   # 权限比 600 宽时 daemon 拒绝读取
```

然后编辑 `~/.pi/always-on/config.json`，在 `hub.channels` 里加上 `feishu`。这时还不知道自己的 open_id，`userOpenId` 先填一个占位值：

```jsonc
{
  "roles": ["hub", "exec"],
  "hub": {
    "quietHours": { "start": "23:30", "end": "08:00" },
    "channels": {
      "console": true,
      "feishu": {
        "userOpenId": "ou_placeholder",
        "topics": "thread"
      }
    }
  }
}
```

重启 daemon，确认长连接已经建立：

```bash
ao stop; ao start
grep feishu ~/.pi/always-on/logs/daemon.log | tail -3
# 应看到：[feishu] connected (topics=thread)
```

## 4. 订阅事件和回调

这一步必须在第 3 步之后做：飞书保存“长连接”订阅方式时会检查应用当前有没有在线连接，没有就保存失败。

进入应用 → **事件与回调**：

1. **事件配置**：
   - 订阅方式选 **使用长连接接收事件**，保存；
   - 添加事件 **接收消息 v2.0**（`im.message.receive_v1`）。
2. **回调配置**：
   - 订阅方式选 **使用长连接接收回调**，保存；
   - 添加回调 **卡片回传交互**（`card.action.trigger`）。
   - 注意选新版回调。旧版的“消息卡片回传交互”不支持长连接。

## 5. 发布应用并找到你的 open_id

1. **版本管理与发布** → **创建版本**：
   - **可用范围**只选你自己；
   - 提交发布，由管理员（也就是你）在飞书里通过审批。
2. 在飞书客户端搜索应用名，打开和机器人的单聊，随便发一句话。
3. 白名单里还没有你，这条消息会被忽略，但日志会打印你的 open_id：

   ```bash
   grep "non-whitelisted" ~/.pi/always-on/logs/daemon.log | tail -1
   # [feishu] ignored message from non-whitelisted ou_3f2a… (chat_type=p2p chat_id=oc_…)
   ```

4. 把 `ou_…` 填进 `userOpenId`，然后重启并发一条测试消息：

   ```bash
   ao stop; ao start
   ao notify-test 你好
   ```

   飞书单聊里应该收到一张标题为“你好”的卡片。注意：安静时段内普通消息会推迟到早上发送；测试消息的级别是 warn，在安静时段内同样会被推迟。

## 6. 话题模式

### 6.1 它解决什么问题

同时跑几条工作线时（比如“GRPO 消融”和“换奖励函数”），如果所有通知都堆在一个对话里，很快就分不清哪条失败属于哪件事。话题模式让**每个任务一个话题**：
- 某个任务的第一条通知会开一个新话题，标题前缀是任务名，例如 `[GRPO 消融] seed2 failed`；
- 这个任务后续的失败、审批、进度都回复在同一个话题里；
- 你在话题里回复，消息就属于这个任务。

这里的“任务”就是 pi 里 `/ao task new <标题>` 建的那个（见 [README §3](../README.md#3-几个概念)）。**没绑定任务的会话提交的作业不会进话题**，它们的通知和系统消息一起发在单聊里。

### 6.2 消息去向

| 消息 | `topics: "group"`（话题群） | `topics: "thread"`（单聊话题） | `topics: "off"` |
|---|---|---|---|
| 某个任务的失败、审批、进度 | 话题群里该任务的话题 | 单聊里该任务的话题 | 单聊，逐条 |
| 不属于任务的作业通知 | 单聊 | 单聊 | 单聊 |
| 早报、周报、`状态` 的回答、免打扰汇总 | 单聊 | 单聊 | 单聊 |

建议用话题群：群聊里的话题回复已有多方验证。单聊话题能不能用取决于飞书客户端版本，不支持时 hub 会自动降级为普通消息，并在日志里提示。

### 6.3 设置话题群

1. 在飞书客户端新建群，**群模式选“话题”**；只拉你自己和机器人。
2. 在群里发一条 **@机器人** 的消息（任意内容）。
3. 从日志里找到群的 chat_id：

   ```bash
   grep "chat_id=" ~/.pi/always-on/logs/daemon.log | tail -1
   # [feishu] message in group chat_id=oc_f197… (not the configured groupChatId)
   ```

4. 写进配置，重启：

   ```jsonc
   "feishu": { "userOpenId": "ou_…", "topics": "group", "groupChatId": "oc_f197…" }
   ```

   ```bash
   ao stop; ao start
   ao notify-test 话题测试 --topic      # --topic 放在最后
   ```

   群里应出现一个以“[t_channels_test] 话题测试”开头的话题，里面有第二条“话题内第二条”。

需要第 2 节中可选的 `im:message.group_at_msg:readonly` 权限：机器人只能收到群里 **@它** 的消息。所以在话题里和它说话时，要先 @机器人。

### 6.4 日常怎么用（一个完整的例子）

**晚上，在 pi 里：**

```
/ao task new GRPO 消融
```

然后对 agent 说：“在 moon 上跑 seed 1–3 的 GRPO 训练，节点故障自动重跑，每格最多 2 次；训练按 rl-training 预设监控。”agent 会写交代单、提交作业。接着：

```
/ao away
```

**夜里**，seed2 所在节点挂了：hub 按交代单自动重跑，不打扰你。seed3 因为显存不够崩了（代码或配置问题，不会自动重跑），话题群里出现一个新话题：

> **[GRPO 消融] seed3 failed**
> 类别 oom · 证据 CUDA out of memory（stderr 第 812 行）

之后这个任务的其他失败和审批都回复在这个话题里。另外，seed1 的 KL 出现尖峰，这属于监控告警（warn 级别），不会半夜单独推送，而是进任务收件箱和早报。

推送规则：见 [README §3 在场 / 离开与通知层级](../README.md#3-几个概念)。简单说：你在场时不推；离开后按通知层级（`/ao notify critical|important|all`）推送；早报、周报和你主动要的回复总是推送；安静时段只有失败和审批立即推送。

**早上，在飞书里**，进这个话题回复：

| 你在话题里发 | 结果 |
|---|---|
| `@机器人 状态` | 这个任务的概况：主驾驶会话是否在线、收件箱未读几条、待审批几项（列出标题） |
| `@机器人 seed3 的显存问题怎么处理？` | 启用了后台 agent：它带着这个任务的上下文回答，答案回复在同一话题里。没启用：作为留言放进这个任务的收件箱，机器人回复“已留言” |
| 点审批卡片上的按钮 | 运维类审批（重跑、续跑或从头重跑）直接生效，卡片原地更新为“已处理” |

**回到 pi**，`/ao task use <id>`（或直接在原会话里打字）：夜里的事件和你在话题里的留言作为一条消息送进对话，agent 接着处理。

### 6.5 在话题外发消息

在单聊里（或话题群里不在任何任务话题内）发的消息不属于任何任务：
- `状态`：全局概况，包括待审批总数和所有进行中的任务；
- `帮助`：列出可用指令；
- 其他文字：交给后台 agent（全局对话），没启用时进入摘要。

## 7. 可选项

```jsonc
"feishu": {
  "userOpenId": "ou_…",
  "allowedOpenIds": ["ou_…"],             // 允许点按钮、发消息的人，默认只有 userOpenId
  "urgent": { "enabled": true, "kinds": ["error", "ops-approval"] },  // 应用内加急，同一类每小时最多一次
  "rateLimitPerSecond": 4,                // 发送限速，上限 5
  "appIdEnv": "FEISHU_APP_ID",            // 凭据变量名可改
  "appSecretEnv": "FEISHU_APP_SECRET"
}
```

## 8. 飞书上能做什么，不能做什么

- **能做**：
  - 收到通知、早报（默认 08:30）和周报（默认周五 17:00）；
  - 在**运维审批**卡片上点按钮，例如基础设施故障重跑、续跑或从头重跑、睡前“按上次确认的配置开启自主模式”；
  - 发 `状态` 查看概况（在任务话题里发则只看该任务），发 `帮助` 查看指令；
  - 发其他文字：
    - hub 配置启用了后台 agent 时，由 agent 回答（在任务话题里问，就带着该任务的上下文，答案回在同一话题）；
    - 没有启用时作为留言：任务话题里的留言进该任务的收件箱，其他进摘要，下次打开 pi 时能看到。
- **不能做**（只能回到 pi 里操作）：
  - 批准**研究类**审批：卡片只做通知，不带按钮；
  - 确认新的自主配置、放宽权限；
  - 关闭自主模式（`/ao autonomy off`）、暂停 agent。目前只能在 pi 里操作。

  这样设计是为了防止飞书账号或手机被他人使用时，有人越权批准实验或放宽权限。
- 卡片按钮必须在 3 秒内得到响应。hub 先记录你的选择，再在后台执行，执行完成后更新卡片。

## 排查

| 现象 | 检查 |
|---|---|
| 日志里没有 `connected` | 确认 `secrets.env` 里的变量名和值正确、文件权限是 600，并且应用已添加机器人能力；日志里出现 `secrets.env ignored` 说明权限太宽 |
| 保存长连接订阅失败 | 先完成第 3 步，确认 daemon 已连上再保存 |
| 发消息没反应 | 应用是否已发布、你是否在可用范围内；看日志里是否出现 `non-whitelisted` |
| 按钮点了提示失败 | 回调是否选了新版 **卡片回传交互**；看日志里的 `[feishu] action failed` |
| 收不到推送 | 是否处在安静时段；用 `ao notify-test` 测试，并看日志里的 `[feishu]` 行 |
| 两台机器都连着同一个应用 | 只保留一个 hub。同一应用有多条连接时，回调会随机投给其中一条 |
