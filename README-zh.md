<p align="center">
  <img src="plugin/assets/icon.png" alt="Session Weaver" width="84" />
</p>

<h1 align="center">Session Weaver</h1>

<p align="center">
  将多台机器上的 <a href="https://paseo.sh">Paseo</a> 编程 Agent 会话自动编织为模块化项目看板、实时 Session Map、每周复盘与 Steward 问答工作区。
</p>

<p align="center">
  <a href="README.md">English</a> · <strong>简体中文</strong> · <a href="plugin/README-zh.md">插件配置与架构说明</a> · <a href="plugin/CHANGELOG.md">更新日志</a> · <a href="https://github.com/yiju-zhao/paseo-session-weaver/releases">版本发布</a>
</p>

---

当你在笔记本、主力桌面机和远程服务器上同时运行多个编程 Agent 时，每段对话往往分散在各自的聊天窗口里。**Session Weaver** 会在后台被动观察你的 Paseo 主机，将零散的会话时间线自动整理成结构化的项目看板与会话地图——全程不打断正在运行的 Agent，也不会主动发送提示词。

## 核心功能

### 实时 Session Map（会话地图）
在每个 Agent 输入框上方添加 **Map** 按钮，点击即可在对话旁打开自动跟随当前标签页的 Explorer **Session Map**：
- **Overview 与置顶主题速览条**：在顶部浓缩展示当前会话的核心目标，并常驻彩色主题胶囊筛选条，切回长对话 1 秒看懂全部工作线、点击即可按主题聚拢定位。
- **主题标签章节与时间线**：将多轮对话归纳为带会话内自洽主题标签的单行章节（序号 + 白字彩色主题标签 + 标题 + 回合范围），支持单会话一键 **Re-weave** 重编，以及由模型提炼的回合短标题与直达对话锚点。
- **按需编织与后台状态控制**：打开任意对话的 Map 即可立即优先生成；在 **Settings → Projects** 的 **Context weaving & maps** 中可自由切换 **Auto（自动编织）** / **On-demand（按需编织，零闲时消耗）** / **Paused（手动暂停）** 三种模式，实时查看 `Weaving context` / `Weaving map` / `Memory woven` / `Cooling down` 状态，并支持一键 **Resume now**、**Weave now** 与 **Retry**。

![实时 Session Map](plugin/assets/session-map.png)

### Home 看板与多主机筛选
- 按自定义 **Areas** 与项目模板，将进行中的项目分为 **Focus**（`P0` / `P1`）与 **Later**（`P2` / `P3` 及暂缓项目）。
- 统一的满宽顶栏与 Paseo 主题字体缩放，中间提供带颜色标识的 **Hosts 多选下拉菜单**，与 **Areas** 和 **Templates** 同行联动筛选。
- 内置首次安装 **2 分钟交互式配置向导**、Home 轻量续配/引导条以及双语 **Guide / 使用指南** 快捷抽屉。

![Home 看板](plugin/assets/home-areas.png)

### 模块化项目详情页
每个项目会根据工作性质匹配 6 套模板之一——**Build**、**Research**、**Decision**、**Pipeline**、**Operations** 或 **Recurring**：
- 涵盖 **Status**、**Sessions**（可直接点开对应会话的 Session Map）、**Now / Next**、模板专属进展模块（路径、假设与实验、方案对比、漏斗、就绪度、节奏）、**Decisions**、**Goal** 与 **History**。
- **可信与可控**：所有 AI 更新都附带可点击的原文证据引用；你手动编辑过的字段会自动加锁，防止被 AI 静默覆盖；任意一条历史变更都支持一键撤销。

![模块化项目详情页](plugin/assets/project-page.png)

### Weekly Review（每周复盘）与 Ask Steward
- **Weekly Review**：逐项回顾 Focus 项目的近期 AI 改动，支持一键撤销或重新调整优先级。
- **Ask Steward**：跨项目进度顾问，回答附带可点击来源链接，可查看 Paseo 主机与 Agent 状态并协调 Agent（排队发送消息或创建新 Agent；选择 **Claude** 时禁用 Shell/文件编辑工具且每次发消息或建 Agent 均需明确确认，其他 Steward Provider 沿用各自在 Paseo 中的权限模式）。

![每周复盘](plugin/assets/weekly-review.png)

### 引导式初始化向导与 Paseo 原生设置页
- **2 分钟交互式初始化向导（Init Setup Guide）**：全新安装进入 Home 时以固定尺寸弹窗（移动端为原生 Sheet）自动引导，老安装不会强弹（仅在 Home 顶部给出可关闭的一行轻量提示）。按所选模式自动分支：
  - **Host Mode**：`Welcome → 运行模式 → 采集主机 → 分析模型 → 入口速览 → 完成`
  - **Client Mode**：`Welcome → 运行模式 → 配对主中心 → 入口速览 → 完成`
  - 向导内每一步开关都实时写入真实设置；点右上角 `X` 仅在本机收起并保留当前步骤，Home 顶部显示一行 **Finish setup / 继续配置** 续配条。随时可从 **Settings → General → Setup** 或 ⌘K **Session Weaver: Set up again** 重新打开。
- **Paseo 原生 5 标签设置页**：直接注册为 Paseo 插件设置顶部的 5 个原生标签页——**General**（向导入口、Host/Client 模式切换、Release notes 与 Help）、**Sources**、**Projects**、**Models** 和 **System**，且每个标签页底部均展示完整的 Overview 与 Details。

### 多 Provider 模型支持（无需额外 API Key）
在 **Settings → Models**（或初始化向导中）灵活配置各分析角色与 Steward 使用的模型：
- **Paseo**：自动继承本机 Paseo 中所有就绪的 Provider 模型——包括 **Claude**、**Codex**、**OpenCode**、**Antigravity（`agy`）** 及自定义 Provider——支持按子 Provider 标签筛选与搜索、一键合成工具调用连通性测试，并在每次分析结束后**自动归档**后台 Agent 及其临时 `analysis` workspace（重启时自动清扫孤儿 workspace）。
- **直连 API Provider**：同时支持 **Anthropic**（Claude Code 登录、`claude setup-token` 或 API Key）、**OpenAI**、**Gemini**、**OpenRouter** 以及任意 OpenAI 兼容的 **Custom endpoint**（密钥以 `0600` 权限单独存放，绝不回传明文）。

### 多主机架构：Host Mode 与 Client Mode
在多台机器间协作而无需重复建库、重复采集或重复消耗模型 Token：
- **Host Mode（主中心）**：运行在一台常驻机器上（例如 Mac mini 或家用服务器），负责维护 SQLite 数据库、执行模型分析，并在 **Settings → System** 生成一键 `sw-pair://` 配对码。
- **Client Mode（轻量伴随端）**：安装在需要本机聊天框原生 **Map** 按钮的笔记本或辅助开发机上。粘贴 `sw-pair://` 配对码并点击 **Connect**，即可直连主中心获得原生 **Map** 按钮、**Session Map**、**Project Brief** 和看板界面；当主中心尚未直接采集本机时，还会自动通过带 Bearer 认证的 HTTP 通道将本机 Paseo 会话推送到主中心。多主机同时连接时，Client Mode 侧边栏入口会自动隐藏，避免出现重复侧栏项。

![多主机架构与免 Key Paseo 多 Provider 模型](plugin/assets/multi-host.png)

---

## 安装方式

### 环境要求
- [Paseo](https://paseo.sh) **0.17.0 及以上**（如通过 Paseo 使用 OpenCode，同时需要 **OpenCode 2.0.10 及以上**）
- **Node.js 26 及以上**（依赖内置 `node:sqlite`）
- **开启本机 Paseo 工具注入**（使用 **Paseo** 分析模型或 **Ask Steward** 时必须开启；走完 Host Mode 配置向导时默认自动打开，详见下方[开启 Paseo 工具注入](#开启-paseo-工具注入)）

### 方式一：通过 Paseo 插件商店安装（推荐）

在 Paseo 的 **Settings → Plugins** 中搜索 **Session Weaver** 安装，或执行 CLI 命令：

```bash
paseo plugin add yiju-zhao/session-weaver
```

### 方式二：从 GitHub 直接安装

```bash
paseo plugin install github:yiju-zhao/paseo-session-weaver:plugin --ref v0.2.12
```

### 方式三：本地源码开发安装

```bash
git clone https://github.com/yiju-zhao/paseo-session-weaver.git
cd paseo-session-weaver
npm ci
(cd plugin && npm ci && npm run build)
paseo plugin install "$PWD/plugin"
```

修改本地代码后，无需重启 Paseo daemon，直接重新构建并热重载即可：

```bash
(cd plugin && npm run typecheck && npm run build)
paseo plugin reload task-manager
```

*（如果安装时使用了自定义运行时 ID，如 `paseo-task-manager`，请替换上面的插件 ID。）*

---

## 快速上手

### 交互式配置向导（推荐）
1. 全新安装后从 Paseo 左侧栏打开 **Session Weaver**，会自动弹出 **2 分钟配置向导**（也可随时在 **Settings → General → Setup** 或 ⌘K 搜索 **Session Weaver: Set up again** 打开）。
2. 在主力常开机器选择 **Host Mode（主中心）**，在其他辅助机器选择 **Client Mode（伴侣端）**。
3. 按引导勾选要采集的主机（或粘贴 `sw-pair://` 配对码）、启用模型服务商（推荐开启 **Paseo** 免 Key 复用本机已就绪的 Claude / Codex / OpenCode / Antigravity 模型），并保持 **为 Agent 开启 Paseo 工具注入** 处于开启状态（默认开启，点击「继续」或完成配置时将自动为本机 Paseo 打开，无需重启）。
4. 在任意对话输入框上方点击 **Map**，或进入 **Home** 查看 **Focus** / **Later** 项目看板。

### 开启 Paseo 工具注入

Session Weaver 的 **Paseo** 后台分析 Worker 与 **Ask Steward** 依赖 Paseo 向 Agent 会话注入插件工具（`submit_analysis`、`read_probe`、`pm_*`）。如果宿主机 Paseo 关闭了工具注入，Paseo 会静默丢弃插件工具，导致分析失败或 **Settings → Models → Test** 未收到工具回调（测试失败时插件会自动检测本机配置并给出排查提示及一键 **Enable Paseo tools** 按钮）。

走完 Host Mode 的 **2 分钟配置向导** 会默认自动打开；如果你跳过了向导或需要手动调整，有两种开启方式：

#### 方式一：通过 Paseo App 界面开启（推荐）
在 Host Mode 主机上打开 Paseo 的 **Host Settings（主机设置）**，开启 **Enable Paseo tools**；或在 Session Weaver 的 **Settings → Models** 提示条中直接点击 **Enable** 一键开启。

#### 方式二：通过 Paseo CLI 开启（不同版本命令区别）
Paseo 从 **0.19.0** 开始将配置键名统一为 `daemon.tools.enabled`，不同版本 CLI 命令有所区别：

| Paseo 版本 | 对应 CLI 命令 | 说明 |
| --- | --- | --- |
| **Paseo `>= 0.19.0`**（`0.19.x` / `0.20.x`） | `paseo daemon config set daemon.tools.enabled true` | 官方推荐的新键名；旧键 `daemon.mcp.injectIntoAgents` 仍保留兼容映射。 |
| **Paseo `0.17.0 ~ 0.18.2`** | `paseo daemon config set daemon.mcp.injectIntoAgents true` | 尚未引入 `daemon.tools.enabled`（执行新键会报错 `Unknown configuration path: daemon.tools.enabled`），须使用旧键名。 |

- 上述 CLI 命令会自动热重载正在运行的 Paseo daemon，无需重启。
- 如果 `~/.paseo/config.json` 中手动将 `daemon.mcp.enabled` 设为 `false`，需先改回 `true` 并重启 Paseo daemon。
- 如果在 Paseo 中选用 **OpenCode** 跑分析或 Steward，还需要 **OpenCode `>= 2.0.10`** 以支持 Paseo OpenCode v2 工具桥接。

### 多机接入方式与选型（直连拉取 vs Client Mode）

只需要在 **1 台常开主机** 上运行 **Host Mode（主中心）**（承载唯一 SQLite 数据库与分析模型），其余机器按角色选择下面两种接入方式即可：

| 接入方式 | 适合什么机器 | 对方是否需要装插件 | 聊天框原生 `Map` / `Project Brief` | 网络与维护特点 |
| --- | --- | --- | --- | --- |
| **方式 A：直连拉取（`Paired`）** | 常开服务器、GPU 机、固定内网/Tailscale 主机 | **不需要**（只需跑 Paseo daemon 并与主中心配对） | 仅在主中心看板中查看（对方聊天框无原生按钮） | 维护最省心（升级只需升主中心一台），采集与历史导入全在主中心 **Sources** 统一开关 |
| **方式 B：Client Mode 主动推送（`Client push`）** | 笔记本、经常休眠/换 Wi-Fi 的日常开发机 | 需要（装插件后切 **Client Mode**） | **支持**（本机聊天框原生 `Map` 按钮与工作区 `Project Brief`，零本地库、零重复 Token） | 只需辅助机**单向**访问主中心 `:7718`，无需反向配对；合盖唤醒自动续推 |
| **组合：直连拉取 + Client Mode** | 既想主中心直连统一管控，又想在服务器聊天框里点原生 `Map` | 需要（切 **Client Mode**） | **支持** | 连上主中心后自动协商为 `collected_by_primary`，**保持直连拉取不重复推送** |

#### 配置方式 A：直连拉取（在 Host Mode 主中心操作）
1. 在主中心打开 **Settings → Sources → Paseo hosts**，点击 **Add Paseo host → Add host**（或对 Paseo App 中已在线的主机点 **Connect**），填入目标主机的 `host:port` 或 `paseo daemon pair` 配对链接。
2. 打开该主机右侧的采集开关即可开始被动拉取。

#### 配置方式 B：Client Mode 主动推送
1. 在 **Host Mode** 机器打开 **Settings → System**，开启 **Accept client hosts**，点击 **Copy pairing code** 复制一键 **`sw-pair://`** 配对码。
2. 在辅助机器安装 Session Weaver 后，在向导或 **Settings → General → Operating mode** 切换到 **Client Mode**，粘贴配对码并点击 **Connect** 即可（重复侧栏会自动隐藏）。

> **网络安全**：开启 **Accept client hosts** 后，主中心会自动切换为 **HTTPS（TLS 1.2+）** 并持久化本机自签 ECDSA P-256 证书（`0600` 权限）。`sw-pair://` 配对码内含 `https://` 地址、Bearer `userToken` 与证书 SHA-256 指纹，Client Mode 会在 TLS 握手阶段校验固定指纹后才发送任何请求头或 Token；非本机回环地址一律禁止明文 `http://`，同时也兼容 Tailscale Serve / Caddy / Nginx 等标准 CA 证书 HTTPS 反向代理。

---

## 数据访问与安全边界

- **本地优先存储**：Host Mode 下，会话元数据、对话正文和有上限限制的工具详情均保存在本地 SQLite 数据库（`~/.local/state/paseo-task-manager/<serverId>/`），配置与 `0600` 权限密钥文件位于 `~/.config/paseo-task-manager/<serverId>/`。
- **HTTPS 加密传输与接口鉴权**：本地中心默认仅监听 `127.0.0.1` 回环；在 **Settings → System** 开启 **Accept client hosts** 后自动启用 **HTTPS（TLS 1.2+）** 与本机自签证书，并在 `sw-pair://` 配对码中固定证书 SHA-256 指纹（Client Mode 拒绝所有非回环明文 `http://`）。全部读写接口均要求管理员认证（Bearer `userToken` 或登录会话 Cookie）。
- **被动采集**：采集过程不会向正在运行的 Agent 发送消息，也不会自行产生模型费用；模型调用仅发生在你主动启用的 Provider 上（会将对话节选发送给对应模型服务商）。
- **受限后台分析与 Steward**：临时 Paseo 分析 Worker 以各 Provider 原生只读或受控安全模式运行（不使用 `full-access` 或无人值守模式，权限请求仅自动放行本任务附带的分析工具、其余全部拒绝），结束后立即归档 Agent 及临时 `analysis` workspace；**Ask Steward** 使用只读项目看板工具，选择 **Claude** 时禁用 Shell 与文件编辑工具且向 Agent 发消息或创建默认模式 Agent 均需用户逐次确认，其他 Steward Provider 则将受控 Paseo 权限模式（Codex `approval_policy: 'on-request'` + 只读沙箱、OpenCode `plan` 模式关闭 `auto_accept` 并拒绝修改/Shell/联网工具、Antigravity `default` 模式）与 Session Weaver 的 `agent.permission.before` 守护钩子结合（自动放行只读看板与目录查询工具、拦截受限工具与越权参数，并将合规协调请求留给用户确认）。

更多插件技术与运维说明详见 [plugin/README-zh.md](plugin/README-zh.md)（[English](plugin/README.md)）与 [plugin/OVERVIEW.zh-CN.md](plugin/OVERVIEW.zh-CN.md)（[English](plugin/OVERVIEW.md)）。

---

## 开发与测试

```text
src/       核心中心服务、SQLite schema、领域操作层、MCP 工具与 LLM 理解调度流水线
plugin/    Paseo 插件入口（React Native 客户端 UI、服务端 RPC/Hook、共享契约、预览数据）
web/       独立中心网页界面
tests/     根目录单元测试与集成测试（Vitest）
```

常用校验命令：

```bash
# 根目录类型检查与测试
npm run typecheck
npm test

# 插件类型检查、测试与打包
cd plugin
npm run typecheck
npm test
npm run build
```

## 开源与反馈

欢迎在 [yiju-zhao/paseo-session-weaver](https://github.com/yiju-zhao/paseo-session-weaver) 提交 Issue 或 PR。
