# Session Weaver 插件 — 配置与运维指南

> [English](README.md) · **简体中文** · [插件概览](OVERVIEW.zh-CN.md) · [仓库 README](../README-zh.md)

Session Weaver 插件运行在 Paseo daemon 进程中，用于被动采集会话、维护本地主中心数据库（或以 Client Mode 连接远程主中心）、调度后台理解任务，并在 Paseo 内提供 Session Map、Home / 项目看板、Weekly Review、工作区 Project Brief 与 Ask Steward。

---

## 环境要求与安装

- **Paseo**：`>= 0.17.0`（如通过 Paseo 使用 OpenCode，同时需要 **OpenCode `>= 2.0.10`**）
- **Node.js**：`>= 26`（使用内置 `node:sqlite`）
- **开启 Paseo 工具注入**（使用 **Paseo** 分析模型与 **Ask Steward** 时必须开启）：走完 Host Mode 配置向导时默认自动打开，**Settings → Models** 也会自动检测状态、提供一键 **Enable** 并在 **Test** 未收到工具回调时直接提示。也可通过两种方式手动开启：
  1. **Paseo App 界面**：打开 Paseo **Host Settings** → 开启 **Enable Paseo tools**。
  2. **Paseo CLI**（不同版本键名不同）：
     - Paseo `>= 0.19.0`：`paseo daemon config set daemon.tools.enabled true`（旧键 `daemon.mcp.injectIntoAgents` 仍保留兼容映射）
     - Paseo `0.17.0 ~ 0.18.2`：`paseo daemon config set daemon.mcp.injectIntoAgents true`（尚未引入 `daemon.tools.enabled`）

### 本地源码构建与安装

在仓库根目录执行（以本地目录方式运行时须保留检出目录及根目录依赖）：

```bash
npm ci
npm run build:web
(cd plugin && npm ci && npm run build)
paseo plugin install "$PWD/plugin"
```

修改本地代码后重新构建并热重载，无需重启 Paseo daemon：

```bash
(cd plugin && npm run typecheck && npm test && npm run build)
paseo plugin reload task-manager
```

*（如果本机使用自定义插件运行 ID，例如 `paseo-task-manager`，请替换上面的插件 ID。）*

---

## 初始化向导与原生 5 标签设置页

### 首次安装引导向导（Init Setup Guide）
- **全新安装**进入 **Home** 时会自动弹出 2 分钟交互式配置向导（移动端为原生 Sheet），按运行模式动态分支：
  - **Host Mode**：`Welcome → 运行模式 → 采集主机 → 分析模型 → 入口速览 → 完成`
  - **Client Mode**：`Welcome → 运行模式 → 配对主中心 → 入口速览 → 完成`
- **已有安装**（已存在数据库、远程中心配置或已选采集主机）不会被强弹打断，仅在 Home 顶部展示一条 24 小时内可关闭的轻量引导条。
- 向导进度按主机保存在 `<stateRoot>/onboarding.json`。点 `X` 仅在本机收起弹窗，并在 Home 顶部显示一行 **继续配置（Finish setup）**；随时也可从 **Settings → General → Setup** 或 ⌘K **Session Weaver: Set up again** 重新打开。

### 五个 Paseo 原生设置标签页
1. **General**（保留 `collection` screenId）：启动或续配初始化向导、切换 **Host Mode（主中心）** / **Client Mode（伴侣端）**，以及查看 **Release notes** 与 **Help**。
2. **Sources**：统一管理当前已连接的 Paseo 主机（`This host`、`Paired` 直连拉取主机与 `Client push` 伴侣推送端，均带实时同步时间、单机编织进度与单机 `Pause/Resume`），以及紧凑的 **Sync & history**（历史对话导入进度、Digest coverage 与 **Sync now**）。
3. **Projects**：纯粹控制 **Context weaving & maps** —— 在 **Auto（自动编织）**、**On-demand（仅打开 Map 或手动触发时编织）** 与 **Paused（完全暂停后台调用）** 之间切换，选择 **Map language**，限流/过载冷却时可点 **Resume now**，也可 **Weave now** / **Retry**，并管理自定义 **Areas**。
4. **Models**：启用分析 provider、自动检测/一键开启本机 **Paseo tools**、加载可搜索与分组的模型列表、配置推理强度（`effort`）、运行合成工具调用连通性 **Test**，并为 **Session digest**、**Project curator** 与 **Steward** 分别指定模型。
5. **System**：开启 **Accept client hosts** 并一键复制 `sw-pair://` 配对码（或查看 Bearer Token）、检查/恢复 SQLite 数据库（如有已断开/遗留主机的本地历史数据，可在此展开 **Disconnected host data** 抽屉按需清理），以及配置工具详情存储上限。

---

## Provider 与分析模型

打开 **Settings → Models**（或在向导的 **Models** 步骤中配置），点击任一 Provider 展开凭据设置与 **Test**：

- **Paseo（推荐，无需额外 API Key）**：自动继承本机 Paseo 中全部已就绪 Provider 的可选模型（**Claude**、**Codex**、**OpenCode**、**Antigravity** 及自定义 Provider）。每次后台分析任务在隔离只读/受限模式下运行，结束后**自动归档**后台 Agent 及其临时 `analysis` workspace（插件重启时自动清扫遗留孤儿 workspace）；分析用 Agent 会自动排除在采集范围外。
- **Anthropic**：支持 **Claude Code login**（本机订阅/编程计划）、**Setup token**（`claude setup-token`）与 **API key** 三选一。
- **OpenAI**、**Gemini**、**OpenRouter**：分别填入对应 API Key。
- **Custom endpoint**：任意 OpenAI 兼容接口（从 `<base URL>/models` 加载模型）与 API Key。

密钥均以 `0600` 权限保存在本机配置目录 `~/.config/paseo-task-manager/<serverId>/secrets/` 中，界面最多只展示末四位。

---

## 存储路径、主从模式与历史导入

### 文件与目录
- **配置与密钥**：`$XDG_CONFIG_HOME/paseo-task-manager/<serverId>/config.json`（默认 `~/.config/...`），首次启动自动以 `0600` 权限生成（默认端口 `7718`、仅监听 `127.0.0.1`）。
- **数据库与状态**：`$XDG_STATE_HOME/paseo-task-manager/<serverId>/task-manager.db`（默认 `~/.local/state/...`），配套 `database.json` 身份校验、各来源采集检查点/outbox 与 `onboarding.json`。

### Host Mode、直连拉取与 Client Mode 选型
- **Host Mode（主中心）**：在 1 台常开主机运行唯一 SQLite 数据库、HTTPS/SSE 服务、MCP 端点与后台理解流水线。在 **Settings → System** 开启 **Accept client hosts** 后自动在 `0.0.0.0` 上以 HTTPS（TLS 1.2+ 本地持久化自签证书）监听，并可一键复制含证书指纹的 `sw-pair://` 配对码。
- **直连拉取（`Paired`）**：适合常开服务器/GPU 机，在主中心 **Settings → Sources** 配对目标 Paseo daemon 并开启采集即可，**对方无需安装插件**（零插件维护成本）；如需在对方聊天框看到原生 `Map` 按钮，再加装插件切到 Client Mode 即可。
- **Client Mode（`Client push` 伴侣端）**：适合笔记本与日常开发机，不启动本地 SQLite 与模型任务，零重复 Token 消耗；通过 `sw-pair://` 以 HTTPS 单向接入主中心（免反向配对），在本机提供原生 `Map` 按钮与 `Project Brief` 并自动隐藏重复侧栏。当主中心未直连拉取本机时自动推送会话；若主中心已直连勾选了本机，则自动协商为 `collected_by_primary`，保持直连拉取且不重复推送。
- **传输说明**：多机配对与推送默认使用带 Bearer 鉴权的 **HTTPS（TLS 1.2+）** 并在 `sw-pair://` 中固定证书 SHA-256 指纹（非本机回环地址一律拒绝明文 `http://`）；也兼容 Tailscale Serve / Caddy / Nginx 等标准 CA 证书 HTTPS 代理。

### 导入历史对话
- **Import past conversations** 默认关闭（关闭与归档会话仅同步元数据）。
- 开启后 Paseo 会读取已保存对话且不发送提示词、不产生模型费用；导入进度跨重载保存。

![历史读取开关及已完成的导入进度](assets/history-import.png)

---

## 重载与恢复

- 手动重载前可查看主中心 `/status` 确认无进行中任务；Paseo 重载会在短暂退出窗口后结束在途模型调用，未完成的摘要窗口会在下次启动时自动续做。
- 若数据库文件移动或缺失，可在 **Settings → System → Database** 中恢复文件后点击重试，或明确确认重新建库。

---

## 校验命令

```bash
# 根目录测试
npm run typecheck && npm test

# 插件测试与打包
cd plugin && npm run typecheck && npm test && npm run build
```
