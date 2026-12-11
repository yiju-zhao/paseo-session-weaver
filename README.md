<p align="center">
  <img src="plugin/assets/icon.png" alt="Session Weaver" width="84" />
</p>

<h1 align="center">Session Weaver</h1>

<p align="center">
  Weave <a href="https://paseo.sh">Paseo</a> coding-agent sessions across all your machines into modular project boards, live Session Maps, weekly reviews, and Steward Q&amp;A.
</p>

<p align="center">
  <strong>English</strong> · <a href="README-zh.md">简体中文</a> · <a href="plugin/README.md">Plugin Setup Guide</a> · <a href="plugin/CHANGELOG.md">Changelog</a> · <a href="https://github.com/yiju-zhao/paseo-session-weaver/releases">Releases</a>
</p>

---

When you run coding agents across laptops, workstations, and remote servers in Paseo, every chat stays siloed inside its own thread. **Session Weaver** passively observes your Paseo hosts and turns raw agent timelines into a structured project workspace—without interrupting running agents or sending unsolicited prompts.

## Features

### Live Session Map
Add a **Map** button right above every agent's composer to open an auto-following Explorer **Session Map** beside the active conversation.
- **Overview & Topic Strip** summarizes the session's goal at the top alongside a pinned, color-coded workstream topic filter strip so you can grasp every thread of a long chat in one glance and filter to any topic in one click.
- **Timeline & Chapters** group turns into single-row tagged chapters (solid color-coded topic badges + inline titles) along a recency-graded rail, with LLM-summarized turn headers, per-session **Re-weave**, and item-level anchors that jump directly into the conversation window.
- **On-demand & background weaving**: Open any chat's Map to prioritize it immediately, or control **Context weaving & maps** in **Settings → Projects** with three modes (**Auto**, **On-demand**, **Paused**), live **Weaving context / Weaving map / Memory woven / Cooling down** states, **Resume now**, **Weave now**, and **Retry**.

![Live Session Map](plugin/assets/session-map.png)

### Home Dashboard & Multi-Host Filtering
- Organizes open projects into **Focus** (`P0` / `P1`) and **Later** (`P2` / `P3` and parked) across custom **Areas** and six project templates.
- Filter by custom **Areas**, an inline color-coded multi-select **Hosts** dropdown, and **Templates** from a unified full-width workspace.
- Includes a guided **Init Setup Wizard** on first install, quiet dismissible setup/resume bars on Home, and a built-in bilingual **Guide / 使用指南** drawer.

![Home Dashboard](plugin/assets/home-areas.png)

### Modular Project Pages
Every project adapts its board to one of six templates—**Build**, **Research**, **Decision**, **Pipeline**, **Operations**, or **Recurring**—with:
- **Status**, **Sessions** (with direct links into each Session Map), **Now / Next**, template-specific progress modules (Path, Hypotheses & Experiments, Options, Funnel, Readiness, Cadence), **Decisions**, **Goal**, and **History**.
- **Trust & Control**: Every AI update carries clickable evidence citations back to the source turn/message; editing any field locks it against silent AI overwrites, and every event can be undone in one click.

![Modular Project Page](plugin/assets/project-page.png)

### Weekly Review & Ask Steward
- **Weekly Review** steps through Focus projects so you can audit recent AI edits, undo unwanted changes, and adjust priorities.
- **Ask Steward** answers cross-project questions with clickable source citations, inspects Paseo hosts/agents, and can queue messages to agents or create new agents (on **Claude**, shell and file-editing tools are disabled and every agent message or creation requires explicit confirmation; other Steward providers use their own Paseo permission modes).

![Weekly Review](plugin/assets/weekly-review.png)

### Guided First-Run Setup & Paseo-Native Settings
- **Interactive 2-Minute Setup Guide**: Automatically opens as a focused modal dialog (or mobile sheet) on fresh installs without ambushing existing installs. Branches cleanly by mode:
  - **Host Mode**: `Welcome → Operating Mode → Collection Hosts → Analysis Models → Tour → Done`
  - **Client Mode**: `Welcome → Operating Mode → Pair with Host Center → Tour → Done`
  - Every toggle writes directly through Session Weaver's real settings and RPCs; closing with `X` saves progress on that device and adds a one-line **Finish setup** bar on Home. Re-open anytime from **Settings → General → Setup** or Command Center (`Session Weaver: Set up again`).
- **Five Paseo-Native Settings Tabs**: Registers native tabs directly under Paseo's plugin settings header—**General** (Setup guide, Host/Client mode switcher, Release notes & What's new, Help), **Sources**, **Projects**, **Models**, and **System**, with an open Overview and complete Details below every tab.

### Multi-Provider Models (Zero Extra Keys Needed)
Configure analysis models and Steward under **Settings → Models** (or during Setup):
- **Paseo**: Automatically inherits selectable models from every ready provider configured on your Paseo host—**Claude**, **Codex**, **OpenCode**, **Antigravity (`agy`)**, and custom Paseo providers—with sub-provider filter pills, search, synthetic tool-call testing, and automatic archival of ephemeral `analysis` workspaces after every run (plus startup orphan sweep).
- **Direct API Providers**: Also supports **Anthropic** (Claude Code login, `claude setup-token`, or API key), **OpenAI**, **Gemini**, **OpenRouter**, and any OpenAI-compatible **Custom endpoint** (secrets stored in `0600` files, never returned in full).

### Multi-Host Architecture: Host Mode & Client Mode
Run **Session Weaver** cleanly across multiple machines without duplicate databases, collectors, or model charges:
- **Host Mode (Primary)**: Runs on one always-on machine (for example, a Mac mini or home server). Stores the SQLite database, runs background analysis, and generates a one-click `sw-pair://` pairing code under **Settings → System**.
- **Client Mode (Companion)**: Installed on laptops or secondary workstations where you want native **Map** buttons above local chat composers. Paste the `sw-pair://` pairing code and click **Connect** to forward Session Map, Project Brief, and board views to the primary center and automatically push that machine's local Paseo sessions over Bearer-authenticated HTTP whenever the primary isn't already collecting it directly. Duplicate left-sidebar entries hide automatically when the primary host is connected.

![Multi-Host & Zero-Key Paseo Models](plugin/assets/multi-host.png)

---

## Installation

### Requirements
- [Paseo](https://paseo.sh) **0.17.0 or later** (if using OpenCode via Paseo, **OpenCode 2.0.10 or later** is also required)
- **Node.js 26 or later** (uses built-in `node:sqlite`)
- **Paseo agent tools enabled** on your Host Mode daemon when using **Paseo** analysis models or **Ask Steward** (turned on automatically by default during the Host Mode Setup Guide — see [Enabling Paseo Agent Tools](#enabling-paseo-agent-tools) below)

### Option 1 — Paseo Plugin Registry (Recommended)

Search for **Session Weaver** in Paseo **Settings → Plugins**, or install via CLI:

```bash
paseo plugin add yiju-zhao/session-weaver
```

### Option 2 — Install from GitHub

```bash
paseo plugin install github:yiju-zhao/paseo-session-weaver:plugin --ref v0.2.14
```

### Option 3 — Local Development Checkout

```bash
git clone https://github.com/yiju-zhao/paseo-session-weaver.git
cd paseo-session-weaver
npm ci
(cd plugin && npm ci && npm run build)
paseo plugin install "$PWD/plugin"
```

After making local edits, rebuild and reload without restarting the Paseo daemon:

```bash
(cd plugin && npm run typecheck && npm run build)
paseo plugin reload task-manager
```

*(If installed under another runtime ID such as `paseo-task-manager`, pass that ID to `paseo plugin reload`.)*

---

## Quick Start

### Guided Setup (Recommended)
1. Open **Session Weaver** in the Paseo sidebar on a fresh install—the **2-minute Setup Guide** opens automatically (or trigger it anytime from **Settings → General → Setup** or ⌘K → **Session Weaver: Set up again**).
2. Choose **Host Mode (Primary)** on your main always-on machine, or **Client Mode (Companion)** on secondary machines.
3. Follow the live steps to select collection hosts (or paste a `sw-pair://` pairing code), enable a model provider (such as **Paseo** for zero-key access to Claude / Codex / OpenCode / Antigravity), and keep **Enable Paseo tools for agents** checked (on by default—Session Weaver enables Paseo tools on your host automatically when you continue or finish setup).
4. Click **Map** above any agent composer or browse your **Focus** / **Later** boards on **Home**.

### Enabling Paseo Agent Tools

Session Weaver's **Paseo** analysis workers and **Ask Steward** attach plugin tools (`submit_analysis`, `read_probe`, `pm_*`) to agent sessions. If Paseo's host-level agent tools switch is off, Paseo silently drops plugin tools and **Settings → Models → Test** will fail without a tool callback (the test output inspects your local daemon config and offers a one-click **Enable Paseo tools** action when off).

Walking through the Host Mode **Setup Guide** enables this automatically by default. If you skipped setup or prefer configuring it manually, there are **two ways**:

#### Method 1 — Paseo App UI (Recommended)
Open Paseo **Host Settings** on your Host Mode machine and turn on **Enable Paseo tools** (or click **Enable** in Session Weaver **Settings → Models** when prompted).

#### Method 2 — Paseo CLI (Version Differences)
The Paseo CLI configuration key changed in Paseo **0.19.0**:

| Paseo version | Canonical CLI command | Notes |
| --- | --- | --- |
| **Paseo `>= 0.19.0`** (`0.19.x` / `0.20.x`) | `paseo daemon config set daemon.tools.enabled true` | Canonical key. Legacy `daemon.mcp.injectIntoAgents` is still accepted as a compatibility alias and stays mirrored. |
| **Paseo `0.17.0 – 0.18.2`** | `paseo daemon config set daemon.mcp.injectIntoAgents true` | `daemon.tools.enabled` does not exist yet in these versions and fails with `Unknown configuration path: daemon.tools.enabled`. |

- Both commands reload the running daemon live without restarting Paseo.
- If `daemon.mcp.enabled` was explicitly set to `false` in `~/.paseo/config.json`, set it back to `true` and restart the Paseo daemon.
- If using **OpenCode** as a Paseo provider, **OpenCode `>= 2.0.10`** is also required for Paseo's OpenCode v2 tool bridge.

### Connecting Multiple Machines (Direct Pull vs Client Mode)

Run **Host Mode (Primary)** on **one always-on machine** (hosting the single SQLite database and analysis models), then connect other machines based on how you use them:

| Connection method | Best for | Plugin needed on remote host? | Native composer `Map` & `Project Brief` | Networking & maintenance |
| --- | --- | --- | --- | --- |
| **Option A — Direct pull (`Paired`)** | Always-on servers, GPU boxes, fixed LAN/Tailscale hosts | **No** (just a paired Paseo daemon) | View maps from the primary dashboard (no local pill on the remote composer) | Lowest maintenance (update only the primary); collection toggle and history import stay centralized in **Sources** |
| **Option B — Client Mode auto-push (`Client push`)** | Laptops and daily workstations that sleep or roam across networks | Yes (installed in **Client Mode**) | **Yes** (native `Map` pill & workspace `Project Brief`, zero local DB or duplicate token spend) | Only needs **one-way** access to the primary center (`:7718`)—no reverse daemon pairing; auto-resumes push after sleep |
| **Combined — Direct pull + Client Mode** | Always-on servers where you also chat interactively and want native `Map` pills | Yes (in **Client Mode**) | **Yes** | Automatically negotiates `collected_by_primary` so the primary keeps pulling directly with **zero duplicate pushes** |

#### Setting up Option A — Direct Pull (from your Host Mode machine)
1. Open **Settings → Sources → Paseo hosts** on your primary machine, click **Add Paseo host → Add host** (or **Connect** on an online host shown from Paseo App), and enter `host:port` or a `paseo daemon pair` link.
2. Turn on the host's collection toggle.

#### Setting up Option B — Client Mode Auto-Push
1. On your **Host Mode** machine, open **Settings → System**, enable **Accept client hosts**, and click **Copy pairing code** (`sw-pair://`).
2. On the secondary machine, install Session Weaver, pick **Client Mode** in the Setup Guide (or **Settings → General → Operating mode**), paste the pairing code, and click **Connect** (the duplicate sidebar entry hides automatically).

> **Network security**: Enabling **Accept client hosts** automatically serves the center over **HTTPS (TLS 1.2+)** with a locally persisted self-signed ECDSA P-256 certificate (`0600`). The `sw-pair://` code bundles the `https://` URL, bearer `userToken`, and certificate SHA-256 fingerprint, which Client Mode pins before sending any headers or tokens. Plain `http://` is rejected for all non-loopback hosts; standard CA-trusted HTTPS proxies (such as Tailscale Serve, Caddy, or Nginx) are also supported.

---

## Data Access & Security

- **Local-first storage**: In Host Mode, session metadata, conversations, and bounded tool details are stored in a local SQLite database (`~/.local/state/paseo-task-manager/<serverId>/`) with configuration and `0600` secret files under `~/.config/paseo-task-manager/<serverId>/`.
- **Authenticated HTTPS transport**: The local center binds to `127.0.0.1` loopback by default until you opt into **Accept client hosts** in **Settings → System** (which automatically enables **HTTPS / TLS 1.2+** with a locally persisted self-signed certificate and SHA-256 fingerprint pinning in `sw-pair://`; Client Mode rejects non-loopback plain `http://`). All read/write routes require administrator authentication (`userToken` bearer or session cookie).
- **Passive collection**: Collection never prompts running agents or incurs model charges on its own. Model calls only happen through the providers you explicitly enable in **Settings → Models** (which send conversation excerpts to those providers).
- **Scoped background workers & Steward**: Ephemeral Paseo analysis workers run in isolated read-only/supervised safe modes (never `full-access` or unattended modes; permission requests are auto-approved only for attached Paseo analysis tools and denied for everything else) and are archived along with their temporary workspaces immediately on finish. **Ask Steward** uses read-only project board tools; on **Claude**, shell and file-editing tools are disabled and queueing agent messages or creating default-mode agents requires explicit user confirmation on each call, while other Steward providers combine supervised Paseo modes (Codex read-only sandbox with `approval_policy: 'on-request'`, OpenCode `plan` mode denying mutating/network/shell tools, Antigravity `default` mode) with Session Weaver's `agent.permission.before` guard (auto-approving read-only board/directory tools, denying restricted tools or unsafe overrides, and leaving valid coordination calls for user confirmation).

For full plugin operational details, see [plugin/README.md](plugin/README.md) ([中文](plugin/README-zh.md)) and [plugin/OVERVIEW.md](plugin/OVERVIEW.md) ([中文](plugin/OVERVIEW.zh-CN.md)).

---

## Development & Testing

```text
src/       Core center server, SQLite schema, domain operations, MCP tools, and LLM understanding pipeline
plugin/    Paseo plugin entrypoints (React Native client UI, server RPC/hooks, shared contracts, preview fixtures)
web/       Standalone center web UI
tests/     Root unit & integration test suite (Vitest)
```

Run checks locally:

```bash
# Root typecheck & tests
npm run typecheck
npm test

# Plugin typecheck, tests & bundle build
cd plugin
npm run typecheck
npm test
npm run build
```

## License

See repository metadata for license terms. Contributions and issue reports are welcome at [yiju-zhao/paseo-session-weaver](https://github.com/yiju-zhao/paseo-session-weaver).
