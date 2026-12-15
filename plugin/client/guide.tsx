import type { PluginTheme } from '@getpaseo/plugin';
import { defineTranslations, useTranslation, type PluginHostSummary } from '@getpaseo/plugin/client';
import { Icon } from '@getpaseo/plugin/client/ui';
import type { ReactElement } from 'react';
import { Pressable, Text, View } from 'react-native';

type Colors = PluginTheme['colors'];
export type CenterUiMode = 'host' | 'client';

const ZH_MESSAGES = {
  // Setup dialog & cover
  setupTitle: '配置 Session Weaver',
  welcomeHeading: '欢迎使用 Session Weaver',
  welcomeLead: '将多台 Paseo 主机的 Agent 会话自动编织为项目看板、工作区简报与实时 Session Map。',
  welcomeMeta: '约 2 分钟完成。采集全程被动运行，不会主动向你的 Agent 发送提示词。',
  welcomeStart: '开始配置',
  featHomeTitle: 'Home 与 Areas',
  featHomeLine: '按 Focus (P0/P1) 与 Later 整理跨主机项目，支持按领域与主机筛选。',
  featProjectsTitle: '模块化项目页',
  featProjectsLine: '6 套项目模板（Build / Research / Decision 等），带来源引用、字段锁定与撤销。',
  featMapTitle: '实时 Session Map',
  featMapLine: '每个 Agent 输入框上方添加 Map 按钮，在对话旁打开自动跟随的章节地图。',
  featStewardTitle: '复盘与 Ask Steward',
  featStewardLine: '每周复盘审计 AI 更新，支持带证据引用的跨项目问答与人工确认执行。',

  // Wizard chrome
  stepCounter: '第 {{current}} / {{total}} 步',
  skipSetup: '跳过配置',
  back: '上一步',
  continue: '继续',
  continueAnyway: '先继续',
  finish: '完成配置',
  doneHeading: '配置完成',
  doneLeadHost: 'Session Weaver 正在后台被动同步你的会话，并持续生成 Session Map 与项目进展。',
  doneLeadClient: '这台主机已以 Client Mode 接入主中心，本机会话将自动同步且不重复消耗 Token。',
  doneHint: '随时可在 Session Weaver 设置中调整任意选项，或在 General 中重新打开配置向导。',
  goToHome: '进入 Home',
  doneClose: '完成',

  // Step titles & leads
  stepModeTitle: '选择这台机器的运行模式',
  stepModeLead: '1 台常开主机开 Host Mode 即可直连拉取已配对服务器（对方无需装插件）；笔记本或需要本机原生 Map 按钮的机器装插件选 Client Mode 自动推送，若已直连则自动去重。',
  stepSourcesTitle: '选择要采集的主机',
  stepSourcesLead: '勾选由主中心直连拉取的 Paseo 主机（对方只需配对 Paseo daemon，无需装插件）。笔记本等常用机可用 Client Mode 自动推送并在本机获得原生 Map 按钮。',
  stepPairTitle: '连接到 Host Mode 主中心',
  stepPairLead: '在你的 Host Mode 主机打开 Settings → System 点击「Copy pairing code」，粘贴到下方即可完成配对。',
  stepModelsTitle: '启用并验证分析模型',
  stepModelsLead: '推荐开启 Paseo（直接继承你在 Paseo 中配置好的 Claude、Codex、OpenCode、Antigravity 等模型，无需额外 API Key）。',
  stepTourTitle: '日常使用入口',
  stepTourLead: '记住这几个入口就够了，其余高级选项都在 Settings 中。',

  // Mode cards
  modeHeading: '运行模式',
  modeHint: '1 台常开主机开 Host Mode 直连拉取服务器；笔记本或需本机原生 Map 按钮的机器选 Client Mode（免反向配对，与直连叠加也不重复采集）。',
  hostModeTitle: 'Host Mode（主中心）',
  hostModeDesc: '运行唯一 SQLite 数据库、采集器与模型分析。可直连拉取已配对远程服务器（对方免装插件），也可生成 sw-pair:// 配对码供 Client Mode 主机接入。',
  clientModeTitle: 'Client Mode（伴侣端 / 主动推送）',
  clientModeDesc: '适合笔记本与日常开发机：不建本地库、不重复花 Token，提供本机聊天框原生 Map 按钮与 Project Brief；免反向配对自动推送会话（若已被主中心直连拉取则自动去重）。',
  modeActiveBadge: '当前运行',
  modePreviewBadge: '切换预览',
  modeRecommended: '主用机器推荐',
  companionBannerTitle: '已在 {{host}} 上跑了 Host Mode 主中心？',
  companionBannerBody: '切到 Client Mode 粘贴一条 sw-pair:// 配对码即可，避免重复建库和双份 Token 开销。',
  companionBannerCta: '选择 Client Mode',

  // Sources step
  sourcesLoading: '正在读取 Paseo 主机列表…',
  sourcesUnavailable: '暂时无法读取主机列表，请稍后重试。',
  sourcesSelectAll: '全选所有已识别主机',
  sourcesSelectedCount: '已选 {{count}} 台主机',
  sourcesNoneSelected: '尚未选择主机（可先跳过，之后在 Sources 中选择）',
  sourcesImportClosed: '导入已关闭和已归档的历史对话',
  sourcesImportClosedHint: '默认只同步元数据；开启后可加载历史消息，不发送提示词也不产生模型费用。',
  sourcesMoreHint: '常开服务器可在 Settings → Sources 直接配对拉取（免装插件）；笔记本等辅助机可在 Settings → System 复制 sw-pair:// 以 Client Mode 接入。',

  // Pair step
  pairCodeLabel: '配对码（sw-pair://）',
  pairCodePlaceholder: '粘贴 Host Mode 主机生成的 sw-pair:// 配对码',
  pairHostTab: '已配对 Paseo 主机',
  pairCodeTab: 'sw-pair:// 配对码',
  pairManualTab: '手动 HTTPS',
  pairHostLabel: '选择已配对的 Host Mode 主机',
  pairHostHint: '直接复用 Paseo 主机通道（原生支持 Paseo Relay E2EE、SSH 与局域网），主中心无需暴露 7718 端口。',
  pairHostEmpty: '当前 Paseo Daemon 还没有已配对的远程主机。请先在 Paseo 主机设置中配对 Host Mode 服务器，或切换至 sw-pair:// 配对码。',
  pairManualToggle: '改为手动填写 URL 和 Token',
  pairCodeToggle: '使用一键配对码',
  pairUrlLabel: '主中心 HTTPS URL',
  pairTokenLabel: 'Bearer Token',
  pairFingerprintLabel: 'TLS 证书指纹（可选）',
  pairFingerprintPlaceholder: '自签 HTTPS 主中心必填 64 位 SHA-256（CA 信任的 HTTPS 代理留空）',
  pairTest: '测试连通',
  pairConnect: '连接并启用 Client Mode',
  pairConnected: '已连接到主中心 {{target}}',
  pairConnectedHint: '重复侧栏已自动隐藏，本机会话将自动同步到主中心。',
  pairNeedHostHint: '已通过 Paseo Relay/SSH 配对的主机可直接点选接入；否则在主中心打开 Settings → System 开启「Accept client hosts」并复制配对码。',

  // Models step
  modelsLoading: '正在读取模型与服务商状态…',
  modelsUnavailable: '主中心尚未就绪，稍后可在 Settings → Models 中配置。',
  modelsReadySummary: '已就绪：{{providers}}',
  modelsNoneReady: '尚未启用可用服务商。建议先打开 Paseo，或填写任意 API Key。',
  modelsPaseoDesc: '直接继承本机 Paseo 已就绪的全部服务商（Claude、Codex、OpenCode、Antigravity 等），免填 Key。',
  modelsAnthropicDesc: '使用本机 Claude Code 登录、Setup Token 或 Anthropic API Key。',
  modelsOpenaiDesc: '使用 OpenAI API Key 调用 GPT 模型。',
  modelsGeminiDesc: '使用 Google AI Studio API Key 调用 Gemini 模型。',
  modelsOpenrouterDesc: '一个 OpenRouter Key 访问多家模型。',
  modelsCustomDesc: '任意 OpenAI 兼容端点。',
  modelsPaseoToolsLabel: '为 Agent 开启 Paseo 工具注入',
  modelsPaseoToolsAlreadyOn: '本机 Paseo 已开启，可直接运行 Paseo 分析模型与 Ask Steward。',
  modelsPaseoToolsWillEnable: '默认开启：点击「继续」或完成配置时将自动为本机 Paseo 打开工具注入（使用 Paseo 分析模型与 Ask Steward 必须开启）。',
  modelsPaseoToolsOffHint: '已取消自动开启。如需使用 Paseo 模型或 Ask Steward，请在 Paseo Host Settings 打开「Enable Paseo tools」或运行：{{cmd}}',
  modelsPaseoToolsMcpOffTitle: '本机 Paseo MCP 已禁用（daemon.mcp.enabled 为 false）',
  modelsPaseoToolsMcpOffHint: '请在 ~/.paseo/config.json 中将 daemon.mcp.enabled 设为 true 并重启 Paseo 后再使用 Paseo 模型。',
  modelsPaseoToolsUnavailableHint: '暂时无法自动检测本机 Paseo 配置。如使用 Paseo 模型，请在 Paseo Host Settings 打开「Enable Paseo tools」或运行：{{cmd}}',
  modelsFineTunePrefix: '各分析角色与 Steward 的独立模型选择与实测可在 ',
  modelsFineTuneLink: 'Settings → Models',
  modelsFineTuneSuffix: ' 中进行。',

  // Tour items
  tourHomeTitle: 'Home 与 Areas',
  tourHomeLine: '左侧栏点击 Session Weaver：Focus 优先区、需要你关注的项目与多主机下拉筛选都在这里。',
  tourMapTitle: '实时 Session Map',
  tourMapLine: '打开任意 Agent 对话，点击输入框上方的「Map」胶囊，即可在右侧 Explorer 查看自动跟随的章节地图与直达锚点。',
  tourBriefTitle: '工作区 Project Brief',
  tourBriefLine: '在代码工作区右侧打开「Project Brief」标签，随时查看当前仓库关联的进行中项目、下一步与关键决策。',
  tourReviewTitle: 'Weekly Review 与 Ask Steward',
  tourReviewLine: 'Home 顶部栏或 ⌘K 打开：每周复盘审计 AI 更新，或用 Ask Steward 带证据引用跨项目提问。',
  tourPairingTitle: '多机接入：直连拉取 vs Client Mode',
  tourPairingLine: '常开服务器在 Settings → Sources 配对即可直连拉取（免装插件）；笔记本或需要本机原生 Map 按钮的机器，在 Settings → System 复制 sw-pair:// 用 Client Mode 自动推送（与直连叠加自动去重）。',

  // Done facts
  doneFactHostMode: '运行模式：Host Mode（主中心）',
  doneFactClientMode: '运行模式：Client Mode → {{url}}',
  doneFactHosts: '正在采集 {{count}} 台主机',
  doneFactNoHosts: '尚未选择采集主机 — 随时在 Settings → Sources 中勾选',
  doneFactModels: '分析模型已就绪：{{providers}}',
  doneFactNoModels: '尚未启用分析模型 — 随时在 Settings → Models 中开启',
  doneFactPaseoToolsOn: '本机 Paseo 工具注入已开启（支持 Paseo 分析模型与 Ask Steward）',
  doneFactPaseoToolsOff: '本机 Paseo 工具注入尚未开启 — 可在 Paseo Host Settings 打开或运行 {{cmd}}',
  doneFactPaseoToolsMcpOff: '本机 Paseo MCP 已禁用（daemon.mcp.enabled = false），请在 ~/.paseo/config.json 开启后重启 Paseo',
  doneFactMap: '在任意 Agent 对话输入框上方点击「Map」即可查看实时地图',

  // Home offer / resume / empty bars
  offerLine: 'Session Weaver 现已提供 2 分钟交互式配置向导，一站式完成模式、主机与模型检查。',
  offerTitleCompact: '2 分钟配置向导',
  offerMetaCompact: '检查模式、主机采集与分析模型',
  offerOpen: '打开向导',
  finishSetup: '继续配置',
  finishSetupNotStarted: '配置尚未开始',
  finishSetupNext: '下一步：{{title}}',
  homeEmptyTitle: '尚未选择采集主机',
  homeEmptyBody: '运行 2 分钟配置向导完成主机与模型设置，或直接前往 Settings 配置。',
  homeEmptySetupCta: '打开配置向导',
  homeEmptySettingsCta: '前往 Settings',

  // Settings General → Setup card
  settingsSetupSection: '初始化向导',
  settingsSetupStartTitle: '配置 Session Weaver',
  settingsSetupContinueTitle: '继续配置',
  settingsSetupAgainTitle: '重新运行配置向导',
  settingsSetupInProgressHint: '进行中（第 {{current}} / {{total}} 步）。检查运行模式、采集主机与分析模型，约 2 分钟。',
  settingsSetupDoneHint: '已完成初始化。随时可重新检查运行模式、采集主机或分析模型。',
  settingsSetupSkippedHint: '上次已跳过。交互式检查运行模式、采集主机与分析模型，约 2 分钟。',
  settingsSetupIdleHint: '交互式引导选择 Host / Client 模式、采集主机与分析模型，约 2 分钟。',
  settingsSetupActionOpen: '打开向导',
  settingsSetupActionContinue: '继续',
  settingsSetupBadgeReady: '已完成',
  settingsSetupBadgeProgress: '进行中',
  settingsSetupBadgePending: '待配置',

  // Settings Client Mode notices in Host tabs
  clientManagedSourcesTitle: '由 Host Mode 主中心统一管理采集主机',
  clientManagedSourcesHint: '当前主机以 Client Mode 连接至 {{url}}，会自动推送本机会话；如需调整全机队采集主机，请在主中心设置。',
  clientManagedModelsTitle: '分析模型在 Host Mode 主中心运行',
  clientManagedModelsHint: '当前主机以 Client Mode 连接至 {{url}}，不启动本地模型任务，零重复 Token 消耗。',
  clientManagedGoGeneral: '查看连接设置',

  // Home quick guide drawer
  guideBtn: '使用指南',
  guideHeading: '日常使用速查',
  guideClose: '收起',
  guideRunSetup: '运行配置向导',
  cardMapTitle: '实时 Session Map',
  cardMapWhere: 'Agent 输入框上方「Map」',
  cardMapBody: '自动跟随当前聊天标签页，顶部展示 Overview，下方按章节和回合提炼进度，点击任意要点直接跳转对话位置。',
  cardBriefTitle: '工作区 Project Brief',
  cardBriefWhere: '工作区右侧「Project Brief」标签',
  cardBriefBody: '在代码工作区旁直接查看关联到当前目录的所有进行中项目、下一步行动和关键决策。',
  cardReviewTitle: 'Weekly Review 每周复盘',
  cardReviewWhere: 'Home 顶部「Review」',
  cardReviewBody: '逐一审计 AI 对 Focus 项目做的变更，支持一键撤销、锁定字段和快速调整 P0–P3 优先级。',
  cardStewardTitle: 'Ask Steward 与多机模式',
  cardStewardWhere: '「Ask Steward」/ Host & Client Mode',
  cardStewardBody: '带证据引用的跨项目问答；多机选型：服务器可在 Sources 直连拉取（免装插件），笔记本/常用机用 Client Mode 免反向配对自动推送并获得原生 Map（叠加自动去重）。',
  openSettingsLink: '前往 Settings →',
} as const;

const EN_MESSAGES: Record<keyof typeof ZH_MESSAGES, string> = {
  // Setup dialog & cover
  setupTitle: 'Set up Session Weaver',
  welcomeHeading: 'Welcome to Session Weaver',
  welcomeLead: 'Weave multi-host Paseo agent sessions into modular project boards, workspace briefs, and live Session Maps.',
  welcomeMeta: 'About two minutes. Collection is passive and never prompts your agents.',
  welcomeStart: 'Set up Session Weaver',
  featHomeTitle: 'Home & Areas',
  featHomeLine: 'Organize Focus (P0/P1) and Later projects across all hosts with area and host filters.',
  featProjectsTitle: 'Project Pages',
  featProjectsLine: 'Six template boards (Build, Research, Decision, and more) with citations, locks, and undo.',
  featMapTitle: 'Live Session Map',
  featMapLine: 'A Map button above every composer opens an auto-following roadmap with turn jump anchors.',
  featStewardTitle: 'Review & Ask Steward',
  featStewardLine: 'Audit AI updates weekly and ask cross-project questions with clickable citations.',

  // Wizard chrome
  stepCounter: '{{current}} of {{total}}',
  skipSetup: 'Skip setup',
  back: 'Back',
  continue: 'Continue',
  continueAnyway: 'Continue anyway',
  finish: 'Finish',
  doneHeading: 'You’re set up',
  doneLeadHost: 'Session Weaver is collecting sessions passively in the background and building your Session Maps and project boards.',
  doneLeadClient: 'This host is connected in Client Mode. Local sessions sync automatically with zero duplicate token spend.',
  doneHint: 'Change any of this in Session Weaver settings. Setup is always available under General.',
  goToHome: 'Go to Home',
  doneClose: 'Done',

  // Step titles & leads
  stepModeTitle: 'Choose how this machine runs',
  stepModeLead: 'Run Host Mode on one always-on machine to pull directly from paired servers (no plugin needed there); use Client Mode on laptops or machines where you want native Map pills — auto-pushes without reverse pairing and deduplicates if already pulled.',
  stepSourcesTitle: 'Choose hosts to collect',
  stepSourcesLead: 'Pick paired Paseo hosts for direct pull (remote servers need no plugin installed). Laptops and extra daily machines can join via Client Mode for auto-push and native Map pills.',
  stepPairTitle: 'Connect to your Host Mode center',
  stepPairLead: 'Open Settings → System on your Host Mode machine, click Copy pairing code, and paste it below.',
  stepModelsTitle: 'Enable and test a model provider',
  stepModelsLead: 'Paseo is recommended — it inherits every ready provider configured in Paseo (Claude, Codex, OpenCode, Antigravity, etc.) with no extra API key.',
  stepTourTitle: 'Where to find things',
  stepTourLead: 'A few places worth knowing. Everything else is in Settings.',

  // Mode cards
  modeHeading: 'Operating mode',
  modeHint: 'Host Mode pulls paired servers directly (zero remote plugin setup); Client Mode fits laptops or any machine where you want native Map pills (auto-deduplicated if already pulled).',
  hostModeTitle: 'Host Mode (Primary)',
  hostModeDesc: 'Runs the single SQLite database, session collectors, and analysis models. Pulls directly from paired servers (no plugin required there) and issues sw-pair:// codes for Client Mode companions.',
  clientModeTitle: 'Client Mode (Companion / Auto-Push)',
  clientModeDesc: 'Best for laptops & daily machines: zero local DB or duplicate token spend, adds native Map pills & Project Brief here, and auto-pushes sessions with no reverse pairing (deduplicates automatically if already pulled by the primary).',
  modeActiveBadge: 'Active',
  modePreviewBadge: 'Switch',
  modeRecommended: 'Recommended for main host',
  companionBannerTitle: 'Already running Host Mode on {{host}}?',
  companionBannerBody: 'Choose Client Mode and paste one sw-pair:// pairing code instead of running a second database or spending duplicate tokens.',
  companionBannerCta: 'Choose Client Mode',

  // Sources step
  sourcesLoading: 'Loading Paseo hosts…',
  sourcesUnavailable: 'Host directory unavailable right now. Retrying automatically.',
  sourcesSelectAll: 'Select all available hosts',
  sourcesSelectedCount: '{{count}} host(s) selected',
  sourcesNoneSelected: 'No hosts selected yet (you can continue and pick hosts later in Sources)',
  sourcesImportClosed: 'Import past conversations',
  sourcesImportClosedHint: 'Metadata is collected by default. Enable to load closed/archived history without prompting agents or incurring model charges.',
  sourcesMoreHint: 'Pair always-on servers directly under Settings → Sources (no plugin needed there); connect laptops via Settings → System sw-pair:// in Client Mode.',

  // Pair step
  pairCodeLabel: 'Pairing code (sw-pair://)',
  pairCodePlaceholder: 'Paste the sw-pair:// code from your Host Mode machine',
  pairHostTab: 'Paired Paseo host',
  pairCodeTab: 'sw-pair:// code',
  pairManualTab: 'Manual HTTPS',
  pairHostLabel: 'Select a paired Host Mode server',
  pairHostHint: 'Reuses your existing Paseo host connection (supports Paseo Relay E2EE, SSH, and LAN) with no extra HTTPS port or token needed.',
  pairHostEmpty: 'No paired remote Paseo hosts found on this daemon yet. Pair your Host Mode server in Paseo Host Settings first, or switch to sw-pair://.',
  pairManualToggle: 'Enter URL and token manually instead',
  pairCodeToggle: 'Use one-click pairing code',
  pairUrlLabel: 'Host center HTTPS URL',
  pairTokenLabel: 'Bearer token',
  pairFingerprintLabel: 'TLS certificate fingerprint (optional)',
  pairFingerprintPlaceholder: 'SHA-256 hex for self-signed HTTPS (blank for CA-trusted proxies)',
  pairTest: 'Test',
  pairConnect: 'Connect Client Mode',
  pairConnected: 'Connected to {{target}}',
  pairConnectedHint: 'Duplicate sidebar auto-hidden; this host’s sessions sync automatically.',
  pairNeedHostHint: 'Already paired your Host Mode server in Paseo (including over Relay)? Select it directly above — or copy a sw-pair:// code from Settings → System on your Host Mode machine.',

  // Models step
  modelsLoading: 'Loading providers and models…',
  modelsUnavailable: 'Local center is not ready yet. You can configure providers later in Settings → Models.',
  modelsReadySummary: 'Ready: {{providers}}',
  modelsNoneReady: 'No provider is ready yet. Turn on Paseo (no key needed) or add an API key below.',
  modelsPaseoDesc: 'Inherits every ready provider configured in Paseo (Claude, Codex, OpenCode, Antigravity, etc.). No key needed.',
  modelsAnthropicDesc: 'Claude models via local Claude Code login, Setup token, or Anthropic API key.',
  modelsOpenaiDesc: 'GPT models with an OpenAI API key.',
  modelsGeminiDesc: 'Gemini models with a Google AI Studio API key.',
  modelsOpenrouterDesc: 'Models from multiple vendors with one OpenRouter key.',
  modelsCustomDesc: 'Any OpenAI-compatible API endpoint.',
  modelsPaseoToolsLabel: 'Enable Paseo tools for agents',
  modelsPaseoToolsAlreadyOn: 'Already enabled on this Paseo host — ready for Paseo analysis models and Ask Steward.',
  modelsPaseoToolsWillEnable: 'On by default — automatically enables Paseo tools on this host when you continue or finish setup (required for Paseo analysis models and Ask Steward).',
  modelsPaseoToolsOffHint: 'Auto-enable turned off. To use Paseo models or Ask Steward, turn on “Enable Paseo tools” in Paseo Host Settings or run: {{cmd}}',
  modelsPaseoToolsMcpOffTitle: 'Paseo MCP is disabled on this host (daemon.mcp.enabled is false)',
  modelsPaseoToolsMcpOffHint: 'Set daemon.mcp.enabled to true in ~/.paseo/config.json and restart Paseo to use Paseo models.',
  modelsPaseoToolsUnavailableHint: 'Could not inspect this host’s Paseo daemon config automatically. Turn on “Enable Paseo tools” in Paseo Host Settings or run: {{cmd}}',
  modelsFineTunePrefix: 'Per-role model selection and live tests live in ',
  modelsFineTuneLink: 'Settings → Models',
  modelsFineTuneSuffix: '.',

  // Tour items
  tourHomeTitle: 'Home & Areas',
  tourHomeLine: 'Open Session Weaver in the sidebar for Focus (P0/P1), attention alerts, and multi-host filtering.',
  tourMapTitle: 'Live Session Map',
  tourMapLine: 'Click the Map pill above any agent composer to open an auto-following chapter roadmap with turn jump anchors.',
  tourBriefTitle: 'Workspace Project Brief',
  tourBriefLine: 'Open the Project Brief workspace tab beside your code for linked projects, next steps, and key decisions.',
  tourReviewTitle: 'Weekly Review & Ask Steward',
  tourReviewLine: 'From Home’s top bar or ⌘K: audit AI edits weekly, or ask cross-project questions with clickable citations.',
  tourPairingTitle: 'Multi-host: Direct pull vs Client Mode',
  tourPairingLine: 'Pair always-on servers in Settings → Sources for zero-install direct pull; connect laptops or machines needing native Map pills via Settings → System sw-pair:// in Client Mode (auto-deduplicated if combined).',

  // Done facts
  doneFactHostMode: 'Mode: Host Mode (Primary)',
  doneFactClientMode: 'Mode: Client Mode → {{url}}',
  doneFactHosts: 'Collecting from {{count}} host(s)',
  doneFactNoHosts: 'No hosts selected yet — pick hosts anytime in Settings → Sources',
  doneFactModels: 'Analysis ready via {{providers}}',
  doneFactNoModels: 'No analysis provider ready yet — enable one in Settings → Models',
  doneFactPaseoToolsOn: 'Paseo agent tools enabled on this host',
  doneFactPaseoToolsOff: 'Paseo agent tools are still off — enable in Paseo Host Settings or run {{cmd}}',
  doneFactPaseoToolsMcpOff: 'Paseo MCP is disabled (daemon.mcp.enabled = false) — enable in ~/.paseo/config.json and restart Paseo',
  doneFactMap: 'Click Map above any agent composer to open a live Session Map',

  // Home offer / resume / empty bars
  offerLine: 'Session Weaver has a two-minute setup guide to check your mode, collection hosts, and models.',
  offerTitleCompact: 'Two-minute setup',
  offerMetaCompact: 'Checks mode, hosts, and analysis models',
  offerOpen: 'Open setup',
  finishSetup: 'Finish setup',
  finishSetupNotStarted: 'Setup hasn’t started yet.',
  finishSetupNext: 'Next: {{title}}',
  homeEmptyTitle: 'No collection hosts selected yet',
  homeEmptyBody: 'Run the two-minute setup guide to pick hosts and analysis models, or configure them directly in Settings.',
  homeEmptySetupCta: 'Open setup',
  homeEmptySettingsCta: 'Open Settings',

  // Settings General → Setup card
  settingsSetupSection: 'Setup',
  settingsSetupStartTitle: 'Set up Session Weaver',
  settingsSetupContinueTitle: 'Continue setup',
  settingsSetupAgainTitle: 'Set up Session Weaver again',
  settingsSetupInProgressHint: 'In progress, step {{current}} of {{total}}. Checks operating mode, collection hosts, and analysis models. About two minutes.',
  settingsSetupDoneHint: 'Recheck your operating mode, collection hosts, or analysis providers anytime.',
  settingsSetupSkippedHint: 'Skipped. Checks operating mode, collection hosts, and analysis models. About two minutes.',
  settingsSetupIdleHint: 'Guided setup for operating mode, collection hosts, and analysis models. About two minutes.',
  settingsSetupActionOpen: 'Open setup',
  settingsSetupActionContinue: 'Continue',
  settingsSetupBadgeReady: 'Set up',
  settingsSetupBadgeProgress: 'In progress',
  settingsSetupBadgePending: 'Not started',

  // Settings Client Mode notices in Host tabs
  clientManagedSourcesTitle: 'Collection hosts are managed on your Host Mode center',
  clientManagedSourcesHint: 'This host connects in Client Mode to {{url}} and automatically pushes its own sessions. Adjust fleet collection hosts on your primary machine.',
  clientManagedModelsTitle: 'Analysis models run on your Host Mode center',
  clientManagedModelsHint: 'This host connects in Client Mode to {{url}} with no local model runner or duplicate token spend.',
  clientManagedGoGeneral: 'Connection settings',

  // Home quick guide drawer
  guideBtn: 'Guide',
  guideHeading: 'How to use Session Weaver',
  guideClose: 'Hide',
  guideRunSetup: 'Run setup guide',
  cardMapTitle: 'Live Session Map',
  cardMapWhere: 'Map pill above any composer',
  cardMapBody: 'Follows your active chat tab automatically — Overview on top, recency-faded chapters, LLM turn headers, and one-click jump anchors back into chat.',
  cardBriefTitle: 'Workspace Project Brief',
  cardBriefWhere: 'Project Brief tab in workspace',
  cardBriefBody: 'Inspect open projects, next steps, and key decisions linked to the repository you are currently working in.',
  cardReviewTitle: 'Weekly Review',
  cardReviewWhere: 'Review button on Home',
  cardReviewBody: 'Audit AI updates across Focus projects, undo unwanted edits, lock curated fields, and adjust P0–P3 priorities.',
  cardStewardTitle: 'Ask Steward & Multi-Host',
  cardStewardWhere: 'Ask Steward · Host & Client Mode',
  cardStewardBody: 'Ask cross-project questions with clickable citations. Multi-host tip: pair always-on servers in Sources for direct pull (no plugin needed), or use Client Mode on laptops for auto-push + native Map pills (auto-deduplicated if combined).',
  openSettingsLink: 'Open Settings →',
};

export const guideMessages = defineTranslations({
  resources: {
    en: EN_MESSAGES,
    'zh-CN': ZH_MESSAGES,
    zh: ZH_MESSAGES,
  },
});

export type GuideKey = keyof typeof ZH_MESSAGES;

export function useGuideLocale(): string {
  try {
    return useTranslation(guideMessages).locale || 'en';
  } catch {
    return 'en';
  }
}

export function useGuideT() {
  try {
    return useTranslation(guideMessages).t;
  } catch {
    return ((key: GuideKey, vars?: Record<string, string | number>) => {
      const en = guideMessages.resources.en[key];
      if (!vars) return en;
      return en.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k: string) => String(vars[k] ?? ''));
    }) as ReturnType<typeof useTranslation<typeof guideMessages.resources.en>>['t'];
  }
}

/**
 * Prevents duplicate `Session Weaver` entries in Paseo App's left sidebar when the plugin is installed
 * on multiple hosts: secondary hosts in Client Mode auto-hide their sidebar row whenever their
 * Host Mode center is present in the app's host list, unless the user explicitly enables it.
 */
export function shouldShowSidebarRow(input: {
  mode?: 'local' | 'remote';
  remoteServerId?: string | null;
  showSidebarInRemote?: boolean;
  appHosts?: ReadonlyArray<Pick<PluginHostSummary, 'serverId'>>;
}): boolean {
  if (input.mode !== 'remote') return true;
  if (input.showSidebarInRemote) return true;
  if (!input.remoteServerId) return true;
  const hasPrimaryInApp = (input.appHosts ?? []).some(host => host.serverId === input.remoteServerId);
  return !hasPrimaryInApp;
}

/** Compact empty-state prompt on Home when no collection hosts are selected and the setup modal is not open. */
export function HomeEmptyPrompt({
  colors,
  onOpenSetup,
  onOpenSettings,
}: {
  colors: Colors;
  onOpenSetup(): void;
  onOpenSettings(): void;
}): ReactElement {
  const t = useGuideT();
  return <View style={{
    marginBottom: 16, padding: 14, borderRadius: 10, borderWidth: 1,
    borderColor: colors.border, backgroundColor: colors.surface1, gap: 10,
  }}>
    <View style={{ gap: 2 }}>
      <Text style={{ fontSize: 14, fontWeight: '600', color: colors.foreground }}>{t('homeEmptyTitle')}</Text>
      <Text style={{ fontSize: 12.5, lineHeight: 18, color: colors.foregroundMuted }}>{t('homeEmptyBody')}</Text>
    </View>
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
      <Pressable accessibilityRole="button" onPress={onOpenSetup}
        style={({ pressed }) => ({
          paddingHorizontal: 12, paddingVertical: 6, borderRadius: 6,
          backgroundColor: colors.accent, opacity: pressed ? 0.78 : 1,
        })}>
        <Text style={{ fontSize: 12.5, fontWeight: '600', color: colors.accentForeground }}>{t('homeEmptySetupCta')}</Text>
      </Pressable>
      <Pressable accessibilityRole="button" onPress={onOpenSettings}
        style={({ pressed }) => ({
          paddingHorizontal: 12, paddingVertical: 6, borderRadius: 6, borderWidth: 1,
          borderColor: colors.border, backgroundColor: colors.surface0, opacity: pressed ? 0.72 : 1,
        })}>
        <Text style={{ fontSize: 12.5, fontWeight: '500', color: colors.foreground }}>{t('homeEmptySettingsCta')}</Text>
      </Pressable>
    </View>
  </View>;
}

export function HomeQuickGuide({
  colors,
  narrow,
  onClose,
  onOpenSetup,
  onOpenSettings,
}: {
  colors: Colors;
  narrow: boolean;
  onClose(): void;
  onOpenSetup?(): void;
  onOpenSettings(): void;
}): ReactElement {
  const t = useGuideT();
  const cards = [
    { icon: 'Map', title: t('cardMapTitle'), where: t('cardMapWhere'), body: t('cardMapBody') },
    { icon: 'FolderKanban', title: t('cardBriefTitle'), where: t('cardBriefWhere'), body: t('cardBriefBody') },
    { icon: 'CheckCircle2', title: t('cardReviewTitle'), where: t('cardReviewWhere'), body: t('cardReviewBody') },
    { icon: 'MessageCircle', title: t('cardStewardTitle'), where: t('cardStewardWhere'), body: t('cardStewardBody') },
  ] as const;
  return <View style={{
    marginBottom: 16, padding: 14, borderRadius: 10, borderWidth: 1,
    borderColor: colors.border, backgroundColor: colors.surface1, gap: 10,
  }}>
    <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
        <Icon name="BookOpen" size={14} color={colors.accent} />
        <Text style={{ fontSize: 13, fontWeight: '600', color: colors.foreground }}>{t('guideHeading')}</Text>
      </View>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
        {onOpenSetup && (
          <Pressable accessibilityRole="button" onPress={onOpenSetup} style={({ pressed }) => ({ opacity: pressed ? 0.7 : 1 })}>
            <Text style={{ fontSize: 12, fontWeight: '500', color: colors.accent }}>{t('guideRunSetup')}</Text>
          </Pressable>
        )}
        <Pressable accessibilityRole="button" onPress={onOpenSettings} style={({ pressed }) => ({ opacity: pressed ? 0.7 : 1 })}>
          <Text style={{ fontSize: 12, fontWeight: '500', color: colors.foregroundMuted }}>{t('openSettingsLink')}</Text>
        </Pressable>
        <Pressable accessibilityRole="button" onPress={onClose} style={({ pressed }) => ({ opacity: pressed ? 0.7 : 1 })}>
          <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>{t('guideClose')}</Text>
        </Pressable>
      </View>
    </View>
    <View style={{ flexDirection: narrow ? 'column' : 'row', flexWrap: 'wrap', gap: 10 }}>
      {cards.map(card => (
        <View key={card.title} style={{
          flexGrow: 1, flexBasis: narrow ? undefined : 240, minWidth: 0,
          padding: 10, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0, gap: 4,
        }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
              <Icon name={card.icon} size={13} color={colors.accent} />
              <Text style={{ fontSize: 13, fontWeight: '600', color: colors.foreground }}>{card.title}</Text>
            </View>
            <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>{card.where}</Text>
          </View>
          <Text style={{ fontSize: 12, color: colors.foregroundMuted, lineHeight: 17 }}>{card.body}</Text>
        </View>
      ))}
    </View>
  </View>;
}
