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

## 6. 话题模式（建议冒烟测试）

`topics` 决定一个任务、作业或委托的后续消息如何归拢：

| 值 | 行为 |
|---|---|
| `"thread"`（默认） | 在单聊里以话题形式回复。这种用法**未经公开验证**；如果飞书返回 230071（该会话不支持话题回复），hub 会自动降级为普通消息，并在日志里提示改用 `group` |
| `"group"` | 发到一个只有你和机器人的**话题群**，一个任务对应一个话题。这是群聊里已有多方验证的做法 |
| `"off"` | 不使用话题，每条都是独立消息 |

改用 `group` 的步骤：
1. 在飞书客户端新建群，群模式选 **话题**，把机器人拉进群；
2. 在群里 @机器人 说一句话；
3. 用 `grep "chat_id=" ~/.pi/always-on/logs/daemon.log | tail -1` 找到 `oc_…`；
4. 在配置里写 `"topics": "group", "groupChatId": "oc_…"`，重启 daemon。

这个模式需要第 2 节中可选的 `im:message.group_at_msg:readonly` 权限。

验证话题是否生效：执行 `ao notify-test 话题测试 --topic`（`--topic` 放在最后）。它会以同一个测试任务的名义连发两条，第二条应出现在第一条的话题里。

注意：只有属于某个任务的消息才进话题群，一个任务对应一个话题。系统消息（早报、`状态` 的回答、不带 `--topic` 的 `notify-test`）仍然发在你和机器人的单聊里。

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
  - 在单聊里发 `状态`，查看待审批数和进行中的任务；
  - 发其他文字：
    - hub 配置启用了后台 agent 时，由 agent 回答；
    - 没有启用时，消息作为事件进入摘要，下次打开 pi 时能看到。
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
