<div align="center">

<img src="./assets/logo.svg" width="72" height="72" alt="Agy Context Logo" />

# Agy Context

**面向 Google Antigravity 的实时上下文窗口观测台：100 格 Token 矩阵、Apache ECharts 演进时间线、热点矩形树图、工作区 Rules 检视、多代理协同与跨会话洞察插件**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Platform](https://img.shields.io/badge/Platform-macOS%20%7C%20Linux-lightgrey.svg)](#安装方式)
[![Antigravity Plugin](https://img.shields.io/badge/Antigravity-Sidecar%20Plugin-3b82f6.svg)](https://antigravity.google/docs/plugins)

[English](./README.md) | 简体中文

</div>

---

## 为什么做 Agy Context？

在长对话或多智能体协作过程中，上下文窗口往往在不知不觉中被工具输出、工作区规则、Skill 注入与多模型切换填满。缺乏实时观测时，很难在触发自动压缩前定位单步暴涨、模型切换导致的缓存冷启动，或占比异常的工具调用。

**Agy Context** 以纯只读 Sidecar Web UI 嵌入 Antigravity 右侧辅助栏，**零额外模型 Token 消耗、零 MCP Schema 占用**：

- **总览（Overview）：100 格上下文矩阵与严格守恒拆解**
  - 以可折叠 20×5 网格直观呈现当前窗口占用，配合 4 格核心 KPI、异常预警横幅（压缩前占比 `>= 85% / 95%`、单步暴涨峰值、多模型切换缓存冷启动重算）与基于实测校准的自动压缩阈值。
  - 将活跃窗口严格守恒拆分为 **7 大分类**（系统底座与工具 / 压缩摘要 / 用户消息 / 系统注入 / Skill 注入 / 模型回复 / 工具结果）并从系统底座中单独拆分估算 **本地 Rules 规则** 占用，同时提供多模型开销对比与活跃资源（Rules / Skills / Files / Commands）一键跳转。
- **时间线（Timeline）：Apache ECharts 连续缩放演进图**
  - 支持触控板捏合、框选放大、快捷范围预设与底部 DataZoom 缩略滑块连续缩放，一键切换 `总量 / 增量` 与 `缓存（Cache 命中 vs 新输入）/ 7 分类堆叠` 模式，标注紫色压缩里程碑与释放量，点击柱子即可固定查看对应步骤详情。
- **热点（Hotspots）：工具排行列表与两级 Squarify 矩形树图**
  - 支持在「工具分组排行 + Top 30 单次调用 + 活跃命令」与「活跃上下文两级 Squarify 矩形树图」间一键切换；树图面积严格按当前上下文占比映射，点击步骤方块直达检视页。
- **检视（Inspector）：步骤浏览器、Delta 增量对比与工作区 Rules**
  - 提供全部分类筛选胶囊（全部 / Rules / 用户 / 模型 / 工具 / Skill / 系统 / 压缩 / 错误）、活跃窗口 / 完整历史切换、关键词搜索与 `Δ 增量对比`（支持较上次请求、较上轮结束及跨压缩对比）；步骤正文按需懒加载，支持原文 / Markdown 切换与一键复制。
  - 自动发现全局、插件与项目级 Rules（`AGENTS.md`、`GEMINI.md`、`.agent/rules/*.md`、`.gemini/rules/*.md`），支持只读展开查阅及调用 Antigravity 内置预览打开文件。
- **多代理（Fleet）：Subagents 与 Native Swarm 统一视图**
  - 统一聚合 Antigravity 原生子代理与 Native Swarm（`members.json` / `board.jsonl`），展示代理拓扑树、不活跃节点联动折叠、独立上下文水位与主从交互时间线。
- **洞察（Insights）：跨会话增量索引与使用统计**
  - 增量扫描本机 `~/.gemini/antigravity/brain` 并按天缓存索引，提供日期范围预设、自适应小时/日/周趋势图、周一对齐 26–52 周活跃热力图、8 分类累计计费环形图与活跃耗时统计（自动剔除 `>= 2 分钟` 空闲等待，并行工具采用忙时并集口径），以及 Projects / Skills / Tools / Commands 排行榜。
- **窄侧栏原生体验与自动主题同步**
  - 专为 Antigravity 右侧辅助栏（~420–480px）排版优化，自动同步宿主明暗主题并按自适应频率（运行中 3 秒 / 空闲 15 秒 / 后台 30 秒）进行 ETag 增量轮询。

---

## 界面预览

<p align="center">
  <img src="./assets/screenshots/overview-dark.png" width="265" alt="总览：100 格上下文矩阵、KPI 卡片、含本地 Rules 的分类拆解与多模型对比" />
  &nbsp;
  <img src="./assets/screenshots/timeline-dark.png" width="265" alt="时间线：Apache ECharts 连续缩放堆叠柱状图、Cache 命中追踪与压缩里程碑" />
  &nbsp;
  <img src="./assets/screenshots/inspector-dark.png" width="265" alt="检视：分类筛选胶囊、增量对比、懒加载步骤与本地常驻 Rules 检视" />
</p>

---

## 安装方式

### 方式一：通过 GitHub 一键安装（推荐）

仓库根目录已内置完整插件清单与预构建的 `sidecars/context_panel` 产物，终端用户**无需任何构建步骤**：

```bash
agy plugin install https://github.com/linannn/agy-context
```

安装完成后，在 Antigravity 右侧边栏 **Plugins → Agy Context** 打开即可。

### 方式二：本地安装 / 源码开发

```bash
git clone https://github.com/linannn/agy-context.git
cd agy-context
agy plugin install .
```

如需从源码重新构建并同步安装到 `~/.gemini/config/plugins/agy-context`：

```bash
pnpm install
pnpm run install-plugin
```

---

## 六大视图速览

| 视图 | 核心展示内容 | 常用交互 |
| --- | --- | --- |
| **总览** | 100 格 Token 矩阵、4 项 KPI、异常预警、7 分类 + Rules 拆解、多模型对比、活跃资源 | 点击分类、峰值告警、规则或文件，直达检视页或宿主文件预览 |
| **时间线** | Apache ECharts 连续缩放演进图 + 按时间排列的请求与压缩事件流 | 切换 `总量 / 增量`、`缓存 / 分类`，捏合或拖动底条缩放，点击柱子固定详情 |
| **热点** | 工具分组排行、Top 30 单次调用、活跃命令列表与两级 Squarify 矩形树图 | 切换「排行列表 / 矩形树图」，按工具过滤检视或定位最耗 Token 步骤 |
| **检视** | 全量步骤流、分类胶囊、Delta 增量对比（`Δ`）与自动发现的工作区/全局 Rules | 懒加载步骤与规则正文，切换原文 / Markdown，一键复制或打开编辑 |
| **多代理** | 原生 Subagents 与 Swarm 拓扑树、各代理 Token 水位、任务状态与协作事件 | 点击任意子代理或 Swarm 成员筛选事件，或直接切入其会话 |
| **洞察** | 跨会话 KPI、自适应趋势、26–52 周热力图、计费与活跃耗时环形图、多维排行榜 | 按日期预设、热力图日期、项目、Skill、工具或命令交叉筛选历史会话 |

---

## 安全与隐私

- **100% 本地只读运行**：无任何远端上报或外部网络请求，不修改对话日志与工作区源码；所有解析均在本地 Sidecar 进程完成。
- **严格 Rules 读取白名单**：`GET /api/session/rule` 基于 `realpathSync` 规范化路径并严格校验已发现规则白名单，拒绝 `.env` 等任意文件读取与软链逃逸，单次正文展示上限 512 KB。
- **前端与路径防护**：启用 `frame-src 'none'; child-src 'none'` CSP、严格校验会话 UUID，并在调用 Antigravity `toggleAuxPane` 前执行规范化存在文件校验。

---

## 开发与验证

> 插件运行时依赖 **Node.js >= 20**（与 Antigravity 内置运行时一致）；源码开发直接运行 `.ts` 单元测试需 **Node.js >= 22.18**（或 Node 24）。

```bash
pnpm install
pnpm run check           # TypeScript 类型检查 + 隔离单元测试 + esbuild 构建
pnpm run validate        # 严格校验插件清单与产物（基于 `agy plugin validate`）
pnpm run install-plugin  # 构建并同步安装到 ~/.gemini/config/plugins/agy-context
```

---

## 致谢

视觉语言与上下文观测信息架构致敬并参考了 [dsh-context](https://github.com/bowenliang123/dsh-context)，在此基础上针对 Google Antigravity Sidecar Web UI、Transcript 日志结构、工作区 Rules 与多智能体 Swarm 进行了深度适配与扩展。

## 开源协议

[MIT](./LICENSE)
