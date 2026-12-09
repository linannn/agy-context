<div align="center">

<img src="./assets/logo.svg" width="72" height="72" alt="Agy Context Logo" />

# Agy Context

**Live Context Window Observatory, Apache ECharts Evolution Timeline, Treemap Hotspots, Workspace Rules Inspector, Multi-Agent Fleet & Cross-Session Insights for Google Antigravity**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Platform](https://img.shields.io/badge/Platform-macOS%20%7C%20Linux-lightgrey.svg)](#installation)
[![Antigravity Plugin](https://img.shields.io/badge/Antigravity-Sidecar%20Plugin-3b82f6.svg)](https://antigravity.google/docs/plugins)

English | [简体中文](./README.zh-CN.md)

</div>

---

## Why Agy Context?

Long coding sessions with AI agents quickly accumulate tool outputs, workspace rules, skills, and multi-model switches. Without real-time visibility into what is sitting inside the active context window, it is hard to spot single-step token spikes, cache cold-starts after model switching, or oversized tool outputs before hitting auto-compaction.

**Agy Context** embeds a read-only observability sidecar directly inside Antigravity's Auxiliary Pane—with **zero extra LLM token cost** and **zero MCP tool schema overhead**:

- **100-Cell Context Grid & Strict Token Conservation (`Overview`)**:
  - Visualizes live window occupancy as a collapsible 20×5 grid alongside a 4-card KPI strip, automatic alerts (context pressure `>= 85% / 95%`, single-step spikes, and multi-model cold-prefill cost), and calibrated compaction budget thresholds.
  - Breaks down active prompt tokens into **7 conserved categories** (`System & Tools`, `Checkpoint`, `User`, `Inject`, `Skill`, `Assistant`, `Tool Results`) plus an estimated **Local Rules** slice split from the system baseline, multi-model Orchestrator comparisons, and clickable active-window resources (Rules, Skills, Files, Commands).
- **Interactive Apache ECharts Timeline (`Timeline`)**:
  - Smooth continuous zoom (trackpad pinch, drag-to-zoom brush, quick range presets, and overview DataZoom slider) with `Total` vs. `Delta` metrics, `Cache Hit vs. New Input` and `7-Category` stacked coloring, compaction milestone markers showing freed tokens, clickable bars to pin step details, and a filterable turn/checkpoint stream.
- **Hotspot Rankings & Two-Level Squarify Treemap (`Hotspots`)**:
  - Switch between ranked tool groups / Top 30 heaviest calls / active commands and a proportional two-level **Squarify Treemap** of the active window—click any step block to jump straight to its full payload in Inspector.
- **Step Browser, Delta Diff & Workspace Rules (`Inspector`)**:
  - Filter by category (`All`, `Rules`, `User`, `Assistant`, `Tool`, `Skill`, `Inject`, `Checkpoint`, `Error`), toggle active-window vs. full-history scope, search across steps, compare step-to-step or cross-compaction **Delta (`Δ`)**, and lazy-load full payloads with Raw / Markdown rendering and one-click copy.
  - Automatically discovers global, plugin, and project Rules (`AGENTS.md`, `GEMINI.md`, `.agent/rules/*.md`, `.gemini/rules/*.md`) for read-only inspection and one-click jump into Antigravity's file viewer.
- **Multi-Agent Fleet (`Fleet`)**:
  - Unifies Antigravity native **Subagents** and **Native Swarm** (`members.json` / `board.jsonl`) into an interactive Agent Network hierarchy, linked task/timeline folding, and cross-agent event inspector.
- **Cross-Session Insights (`Insights`)**:
  - Incrementally scans `~/.gemini/antigravity/brain` with local disk caching, rendering date-range presets, adaptive hourly/daily/weekly trends, a Monday-aligned 26–52 week activity heatmap, 8-slice billed token & active-duration donuts (automatically excluding `>= 2 min` idle gaps and computing parallel tool busy-interval unions), plus Projects, Skills, Tools, and Commands leaderboards.
- **Built for Narrow Side Panes & Native Theme Sync**:
  - Designed for Antigravity's right-hand auxiliary pane (~420–480px) with automatic light/dark theme sync from host CSS variables and adaptive ETag-validated polling (`3s` running / `15s` idle / `30s` background).

---

## Screenshots

<p align="center">
  <img src="./assets/screenshots/overview-dark.png" width="265" alt="Overview: 100-cell context grid, KPI cards, 8-bucket breakdown with local Rules, and multi-model comparison" />
  &nbsp;
  <img src="./assets/screenshots/timeline-dark.png" width="265" alt="Timeline: Apache ECharts continuous-zoom stacked bars with cache hit tracking and compaction markers" />
  &nbsp;
  <img src="./assets/screenshots/inspector-dark.png" width="265" alt="Inspector: Category filters, Delta comparison, lazy-loaded steps, and workspace Rules banner" />
</p>

---

## Installation

### Option 1: Install Directly from GitHub (Recommended)

Because the repository ships a pre-built, self-contained `sidecars/context_panel` bundle alongside `plugin.json`, end users need **zero build steps**:

```bash
agy plugin install https://github.com/linannn/agy-context
```

Then open **Agy Context** from Antigravity's right-hand Side Panel (`Plugins → Agy Context`).

### Option 2: Install from a Local Clone

```bash
git clone https://github.com/linannn/agy-context.git
cd agy-context
agy plugin install .
```

Or build from source and sync directly into `~/.gemini/config/plugins/agy-context`:

```bash
pnpm install
pnpm run install-plugin
```

---

## Views at a Glance

| View | What It Shows | Key Interactions |
| --- | --- | --- |
| **Overview** | 100-cell token grid, 4 KPIs, alerts, 7-category + Rules breakdown, multi-model cost, active resources | Click any category, alert spike, rule, or file to jump to Inspector or Antigravity file viewer |
| **Timeline** | Apache ECharts continuous-zoom turn/step chart + chronological request & compaction feed | Toggle `Total / Delta` and `Cache / Categories`, pinch or drag slider to zoom, click bars to pin |
| **Hotspots** | Tool group rankings, Top 30 heaviest calls, active commands, and two-level Squarify Treemap | Switch `List / Treemap`, filter Inspector by tool, jump straight to heavy steps |
| **Inspector** | Full step stream, category pills, Delta diff (`Δ`), and discovered workspace/global Rules | Lazy-load step & rule contents, toggle Raw / Markdown, copy payloads, open rules in editor |
| **Fleet** | Native Subagents & Swarm topology tree, agent token budgets, tasks, and board/delegation events | Click any subagent or swarm member to filter events or inspect its session |
| **Insights** | Cross-session KPIs, adaptive trend, 26–52 week heatmap, billed/timing donuts, and resource leaderboards | Filter by date preset, heatmap day, project, skill, tool, or command |

---

## Security & Privacy

- **100% Local & Read-Only**: No telemetry, no external network calls, and zero writes to conversation transcripts or workspace source files. All parsing runs locally inside the Antigravity Sidecar process.
- **Strict Rules Read Allowlist**: `GET /api/session/rule` canonicalizes paths with `realpathSync` and only serves files present in the discovered rules allowlist (rejecting arbitrary filesystem paths such as `.env` or symlink escapes), capped at 512 KB per read.
- **Hardened Frontend & Input Validation**: Enforces strict conversation UUID validation, `frame-src 'none'; child-src 'none'` CSP, and canonical existing-file URI checks before invoking Antigravity's `toggleAuxPane`.

---

## Development

> Runtime requires **Node.js >= 20** (matches Antigravity's bundled Node runtime). Running TypeScript tests directly with `node --test` requires **Node.js >= 22.18** (or Node 24).

```bash
pnpm install
pnpm run check           # TypeScript typecheck + isolated unit tests + esbuild bundle
pnpm run validate        # Strict plugin validation via `agy plugin validate`
pnpm run install-plugin  # Builds and syncs bundle to ~/.gemini/config/plugins/agy-context
```

---

## Acknowledgements

Visual design language and context-observability information architecture inspired by [dsh-context](https://github.com/bowenliang123/dsh-context), deeply adapted for Google Antigravity's Sidecar Web UI, transcript format, workspace rules, and multi-agent swarm runtime.

## License

[MIT](./LICENSE)
