# Ideas & Backlog

记录暂未实施、待结合实际使用体验再评估的产品与工程想法。

---

## 1. 高上下文会话临失温主动提醒（Pre-Cold Proactive Reminder）

- **状态**：待评估（观察现有 `v1.2.0` Cache Guard 与缓存存活统计的实际体感后再决定是否实施）
- **背景与动机**：
  - 当前 `Cache Guard` 均为被动触发：`PostInvocation` 在回复结束时做热态软提醒，`PreInvocation` 在用户返回发消息时拦截已失温会话。
  - 若能在高上下文会话**即将失温前**（例如距离 `coldIdleMinutes` 还有约 5 分钟）主动提醒，用户可趁热缓存仍在时执行 `/compact`（命中热缓存、低成本将 200K+ 压回轻量，避免回来后再付全额冷 prefill），或及时续聊保活。

### 已核实的平台边界与形态对比

1. **推荐形态：复用现有常驻 Sidecar 后台循环**
   - `sidecars/context_panel/sidecar.json` 已为 `restart_policy: "always"`，`src/server/main.ts` 已有后台定时逻辑。
   - 新增独立 1 分钟轻量扫描（仅 `stat` 近期活跃会话，不触发全量 Insights 重算）：0 Token、0 LLM 消耗、随插件启停、可直接复用 `ConversationService` 运行态（`RUN_STATE_RUNNING` / `archived` / `pinned` / `starred`）和 `coldIdleMinutes` 配置。
2. **不采用的形态**：
   - **Antigravity Scheduled Automation + Skill**：定时 cron 每次均触发 LLM 调用，无命中空跑也会消耗配额并可能触发任务完成通知；且插件 `skills/` 下的 skill 即使按需加载正文，其 `name + description` 仍会进入每个普通会话的 `<skills>` 索引，与本插件精简上下文底座的定位冲突。
   - **Sidecar 命中后调 `ConversationService.CreateConversation` 建提醒会话**：虽可拿到 Antigravity 原生通知与聊天内 `[标题](conversation://<id>)` 直跳链接，但会污染左侧会话列表并消耗模型调用，违背只读观测原则。
   - **外部 `launchd` / `cron` 脚本**：脱离插件启停生命周期，且拿不到 `RUN_STATE_RUNNING` / `archived` 状态，长命令运行期间易误判为空闲。
3. **通知与跳转能力边界**：
   - Antigravity 公开协议暂无从系统外部按 `conversationId` 直跳指定会话的深链（`conversation://<id>` 仅在应用内聊天消息中可点）。
   - macOS 下优先检测 `terminal-notifier`（若已安装，传 `-activate com.google.antigravity` 可点击切回 Antigravity 窗口）；未安装时降级 `osascript`（仅展示项目名、会话标题、上下文与剩余分钟，点击不会切回 Antigravity）。Linux 走 `notify-send`。

### 初步设计草案

- **触发门槛**：`未归档` + `RUN_STATE_IDLE` + `未刚 compact` + `高上下文 (>= 150K，复用冷态阈值)` + `处于临失温窗口 [coldIdleMinutes - 5m, coldIdleMinutes - 1m]`。
- **提醒频次状态机（每会话 1 次，发新消息重置额度）**：
  - 按会话持久化记录“上次提醒对应的最后回复位置（`lastPlannerStepIdx` / `lastActivityMs`）”。
  - 同一轮空闲仅提醒 1 次；超过失温窗口或休眠唤醒后已过期则不补弹。
  - 用户回到该会话发送新消息后，最后回复位置前进，提醒额度自动恢复；执行 `/compact` 后上下文跌破 150K，自然静默。
- **配置项**：置于 `Insights -> 缓存存活与提醒` 卡片，桌面提醒默认关闭。

### 后续决定实施前需验证的问题

1. **已完成但未归档的高上下文会话误报率**：实际使用中是否会造成通知疲劳；若嫌吵，是否默认收窄为仅扫描 `pinned` / `starred` 会话（需在 `src/server/conversationService.ts` 补解析 `annotations.pinned` / `starred`）。
2. **实际命中收益**：在真实日常工作流里，收到临失温提醒时是否真的方便切过去执行 `/compact`，以及 `coldIdleMinutes` 前 5 分钟的提前量是否合适。
3. **跳转体验取舍**：是否接受依赖可选 `terminal-notifier` 实现点击切回 Antigravity，或优先仅在侧栏内展示温和倒计时提示。
