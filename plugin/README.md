# Session Weaver Plugin — Setup & Operations Guide

> **English** · [简体中文](README-zh.md) · [Plugin Overview](OVERVIEW.md) · [Repository README](../README.md)

The Session Weaver plugin runs inside your Paseo daemon to passively collect sessions, maintain the local center database (or connect to a remote Host Mode center), run background understanding jobs, and expose Session Maps, Home & Project boards, Weekly Review, Project Brief, and Ask Steward inside Paseo.

---

## Requirements & Installation

- **Paseo**: `>= 0.17.0` (if using OpenCode via Paseo, **OpenCode `>= 2.0.10`** is also required)
- **Node.js**: `>= 26` (uses built-in `node:sqlite`)
- **Paseo agent tools enabled** (for **Paseo** analysis models and **Ask Steward**): Enabled automatically by default when you complete the Host Mode Setup Wizard (and available as a one-click **Enable** button + test diagnostic in **Settings → Models**). You can also enable it manually in two ways:
  1. **Paseo App UI**: Open Paseo **Host Settings** → turn on **Enable Paseo tools**.
  2. **Paseo CLI** (depends on Paseo version):
     - Paseo `>= 0.19.0`: `paseo daemon config set daemon.tools.enabled true` (legacy `daemon.mcp.injectIntoAgents` remains a compatibility alias)
     - Paseo `0.17.0 – 0.18.2`: `paseo daemon config set daemon.mcp.injectIntoAgents true` (`daemon.tools.enabled` is not available yet)

### Build & Install from a Local Checkout

Run from the repository root (keep the checkout and installed root dependencies in place while running from a local directory):

```bash
npm ci
npm run build:web
(cd plugin && npm ci && npm run build)
paseo plugin install "$PWD/plugin"
```

After editing local files, rebuild and hot-reload without restarting the Paseo daemon:

```bash
(cd plugin && npm run typecheck && npm test && npm run build)
paseo plugin reload task-manager
```

*(If your host registered the plugin under a custom ID such as `paseo-task-manager`, pass that ID to `paseo plugin reload`.)*

---

## Guided Init Setup & Native Settings Tabs

### First-Run Setup Wizard
- **Fresh installs** automatically open a 2-minute interactive Setup modal on **Home** (or a native sheet on mobile), branching by mode:
  - **Host Mode**: `Welcome → Operating Mode → Collection Hosts → Analysis Models → Tour → Done`
  - **Client Mode**: `Welcome → Operating Mode → Pair with Host Center → Tour → Done`
- **Existing installs** (with an existing database, remote-center config, or selected hosts) are never forced into the popup; they see at most one quiet dismissible offer bar on Home.
- Progress is stored per host in `<stateRoot>/onboarding.json`. Closing with `X` hides the popup only on that device and adds a one-line **Finish setup** resume bar on Home. Re-open setup anytime from **Settings → General → Setup** or Command Center (`Session Weaver: Set up again`).

### Five Paseo-Native Settings Tabs
1. **General** (`collection`): Launch/resume the Setup Guide, switch between **Host Mode (Primary)** and **Client Mode (Companion)**, and open **Release notes** and **Help**.
2. **Sources**: Manage every connected Paseo host in one place (`This host`, `Paired` direct-pull daemons, and `Client push` companions — each with live sync timestamps, per-host weaving progress, and per-host `Pause/Resume`) plus compact **Sync & history** (past-conversation import progress, digest coverage, and **Sync now**).
3. **Projects**: Purely **Context weaving & maps** — switch between **Auto** (continuous background weaving), **On-demand** (only weave opened Maps or manual triggers), and **Paused** (zero background model calls), choose **Map language**, skip cooldowns with **Resume now**, trigger **Weave now** or **Retry**, and manage custom **Areas**.
4. **Models**: Enable analysis providers, inspect/enable local **Paseo tools**, load searchable/grouped model lists, configure reasoning `effort`, assign models to **Session digest**, **Project curator**, and **Steward**, and test each selected model with a live synthetic tool call.
5. **System**: Enable **Accept client hosts** and copy one-click `sw-pair://` pairing codes (or reveal the bearer token), monitor/recover the SQLite database (with a collapsed **Disconnected host data** maintenance drawer when historical offline rows exist), and configure tool detail storage limits.

---

## Providers & Analysis Models

Open **Settings → Models** (or the **Models** step in Setup). Expand any provider to configure credentials and run **Test**:

- **Paseo (Recommended — no extra API key)**: Inherits selectable models from every ready provider configured on the Paseo host (**Claude**, **Codex**, **OpenCode**, **Antigravity**, and custom Paseo providers). Each background analysis task runs in an isolated read-only/restricted worker and automatically archives both the worker agent and its temporary `analysis` workspace on completion (with startup cleanup for any leftover orphan workspaces). Analysis agents are excluded from session collection.
- **Anthropic**: Supports **Claude Code login** (local subscription/coding plan), **Setup token** (`claude setup-token`), or **API key**.
- **OpenAI**, **Gemini**, **OpenRouter**: Uses each vendor's API key.
- **Custom endpoint**: Any OpenAI-compatible base URL (`<base URL>/models`) and API key.

Secrets are written with `0600` permissions in the host's config directory (`~/.config/paseo-task-manager/<serverId>/secrets/`); the UI only ever displays the last four characters.

---

## Storage, Host Mode, Client Mode & History Import

### Files & Paths
- **Config & secrets**: `$XDG_CONFIG_HOME/paseo-task-manager/<serverId>/config.json` (defaults to `~/.config/...`), created with `0600` permissions on first start (`port: 7718`, `listen: "127.0.0.1"` by default).
- **Database & state**: `$XDG_STATE_HOME/paseo-task-manager/<serverId>/task-manager.db` (defaults to `~/.local/state/...`), paired with `database.json` identity tracking, per-source collector checkpoints/outboxes, and `onboarding.json`.

### Choosing Between Host Mode, Direct Pull & Client Mode
- **Host Mode (Primary)**: Run on one always-on host to manage the single SQLite database, HTTPS/SSE server, MCP endpoint, and background analysis pipeline. Enable **Accept client hosts** in **Settings → System** to listen on `0.0.0.0` over HTTPS (TLS 1.2+ with a locally persisted self-signed certificate) and generate a one-click `sw-pair://` pairing code.
- **Direct pull (`Paired`)**: Best for always-on servers and GPU boxes — pair the remote Paseo daemon in **Settings → Sources** and toggle collection on. **No plugin installation is required on the remote server** (lowest maintenance); add Client Mode there later only if you want native composer `Map` pills and `Project Brief` on that server.
- **Client Mode (`Client push` companion)**: Best for laptops and daily workstations that sleep or change networks. Starts no local SQLite database or model runner (zero duplicate token spend), connects one-way over HTTPS via `sw-pair://` (or HTTPS URL + `0600` bearer token + optional SHA-256 cert fingerprint, no reverse daemon pairing needed), adds native `Map` pills and `Project Brief`, and auto-hides the duplicate sidebar entry when the primary host is present in Paseo App. Auto-pushes local sessions when the primary is not directly pulling this host, or automatically negotiates `collected_by_primary` (zero duplicate pushes) if already pulled directly.
- **Network transport**: Remote pairing uses **HTTPS (TLS 1.2+)** with Bearer authentication and SHA-256 certificate fingerprint pinning embedded in `sw-pair://` (plain `http://` is rejected for all non-loopback hosts). Standard CA-verified HTTPS endpoints (such as Tailscale Serve, Caddy, or Nginx) are also supported.

### Importing Past Conversations
- **Import past conversations** is off by default (closed and archived sessions contribute metadata only).
- Enabling it loads saved history through Paseo without prompting agents or incurring model charges, displaying persisted `completed / total` progress across reloads.

![History import toggle and progress](assets/history-import.png)

---

## Reloading & Recovery

- Before reloading manually, you can check `/status` on the local center to see if any understanding jobs are currently active. Paseo plugin reloads terminate in-flight provider calls after a short shutdown window; any interrupted digest window resumes automatically on next startup.
- If the database file is moved or missing, **Settings → System → Database** lets you retry after restoring files or explicitly confirm starting fresh.

---

## Verification

```bash
# Root suite
npm run typecheck && npm test

# Plugin suite & bundle build
cd plugin && npm run typecheck && npm test && npm run build
```
