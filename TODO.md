# TODO

## Paseo 通用 `config.toolPolicy` 迁移与 `requirements.paseo` 升级

- **状态**：待办（等待上游发版与普及）
- **触发条件**：
  - `getpaseo/paseo` 包含 PR `#12531`（*feat: preapprove tools or refuse prompts on every agent provider*，合入于 `v0.20.3` 之后的 `main`）的新正式版本发布（预计 `0.20.4` 或 `0.21.0`）；
  - 且该版本已在 Paseo Daemon 及桌面 / Web / 移动端 App 上普及。
- **待办内容**：
  1. 一次性将 `plugin/paseo-plugin.json` 的 `requirements.paseo` 抬升到包含 PR `#12531` 的正式版本，同步升级 `@getpaseo/client`、`@getpaseo/plugin`、`@getpaseo/protocol`，并更新 `plugin/tests/release-policy.test.ts` 与相关文档（`plugin/OVERVIEW.md`、`plugin/OVERVIEW.zh-CN.md`、`README.md`、`README-zh.md`、`docs/data-access.md`）。
  2. 后台分析 Worker（`plugin/server/analysis-agent.ts`）切换为 Daemon 原生 `config.toolPolicy`：
     - `preapproved`：`toolNames.map(tool => ({ kind: 'mcp', server: 'paseo', tool }))`
     - `unmatched: 'deny'` 与 `denyMessage`
     - 清理 `plugin/server/permission-policy.ts` 和 `analysis-agent.ts` 中面向旧版 Paseo（`0.17`–`0.20.2`）的权限名称解析回退与 `runTurn` 权限轮询逻辑。
  3. Ask Steward（`plugin/server/steward.ts`）为所有 Provider 统一配置 `config.toolPolicy`：
     - `preapproved`：14 个只读 `pm_*` 看板工具 + 5 个只读 Paseo 目录查询工具（`list_hosts`、`list_workspaces`、`list_agents`、`get_agent_status`、`get_agent_activity`），实现跨 Provider 零弹窗闪烁预审批；
     - `unmatched: 'ask'`；
     - 保留各 Provider 原生沙箱约束（Claude `disallowedTools` / `PreToolUse`、Codex `sandbox_mode: 'read-only'`、OpenCode `permission` deny 列表）以及 `agent.permission.before` 中对 `send_agent_prompt` / `create_agent` 越权参数的校验与危险工具拒绝逻辑（`toolPolicy` 仅按工具名匹配，不校验调用参数）。
- **验证要求**：
  - `cd plugin && npm run typecheck && npm test && npm run build`
  - 根目录 `npm run typecheck`
  - 在本机实测 Claude、Codex、OpenCode、Antigravity 的后台分析 Worker 与 Ask Steward。
