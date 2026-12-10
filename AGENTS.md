# AGENTS.md

`agy-context` 是 Antigravity 的本地只读侧栏 UI 插件（仅面向 macOS / Linux，不维护 Windows），用于观测对话上下文窗口占用、Token 归因、演进时间线、热点、工作区 Rules、多智能体 Fleet 与跨会话 Insights。本文件仅用于本仓库开发，**不要**移入 `rules/AGENTS.md`。

## 结构与产物

- `src/shared/`：类型定义、守恒归因（`distributeInteger`）、时间点/增量装配与格式化；前后端共用，禁引 Node API。
- `src/server/`：只读解析本地 transcript、Swarm、工作区规则与 `ConversationService` RPC，提供 `/api/*` 并维护磁盘缓存（`insights-cache.json`）；`insights/`、`transcript/`、`fleet/` 为领域目录，跨模块统一经各自 `index.ts` 导入。
- `src/client/`：React + ECharts 窄侧栏 UI（约 360–480px，亮/暗双主题），样式按视图拆在 `src/client/styles/`。
- `tests/`：按功能域分文件（`transcript`、`insights`、`fleet`、`workspace-rules`、`parsers-shared`、`server`、`cache-guard`），新增用例归入对应域文件。
- `sidecars/context_panel/{main.mjs,app.js,styles.css}`：随仓库提交的打包产物，**改 `src/` 后必须重建并一起提交**。

## 关键约束

- **Token 守恒**：上下文分解经 `distributeInteger` 严格等于 `promptTokens`；失败的 `CHECKPOINT` 不切 epoch、不标前序步骤 `gone`。
- **缓存兼容**：Insights 磁盘缓存使用单文件 `insights-cache.json`；破坏性结构变更递增 `CACHE_FORMAT_VERSION`（丢弃旧缓存原地重建），仅改汇总算式或加可选字段递增 `INDEX_CALC_VERSION`（现存会话自动原地重算、已删会话冻结保留），加载端严格校验并丢弃残缺条目。
- **只读与安全**：严禁修改 transcript 与工作区源码；规则读取经 `realpathSync` 限作用域并跳过禁用插件；不可信键值汇总用 `Object.create(null)` 过滤原型键，ECharts tooltip 与内置 Markdown 输出须 HTML 转义。
- **图表渲染**：传入 ECharts 的 CSS 变量颜色必须经 `probeCssColor`（`src/client/echarts.ts`）解析，避免 `oklch` / `display-p3` 失效。
- **状态防护**：跨会话与异步加载须带序号及 `conversationId` 防陈旧回写。

## 命令与发版

- 验证：`pnpm run check`、`pnpm run validate`（根目录 `AGENTS.md` 提示已按预期放行）。
- 同步：`pnpm run sync`（安装至 `~/.gemini/config/plugins/agy-context`，不复制根目录 `AGENTS.md`）。
- 升版：同步更新 `package.json`、`plugin.json`、`sidecars/context_panel/package.json`。
