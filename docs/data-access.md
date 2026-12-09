# Data access, storage, and permissions

Session Weaver runs locally inside your Paseo daemon account. This page describes everything the plugin reads, writes, stores, and sends over the network.

## Local files and directories

- **Configuration & secrets** (`~/.config/paseo-task-manager/<server-id>/`):
  - `config.json` (`0600`): local center listen address (defaults to `127.0.0.1`), port (`7718`), and generated administrator `userToken` / `mcpToken`.
  - `remote-center.json` (`0600`, Client Mode only): primary center URL and bearer token. A saved bearer token is only reused when the normalized target URL matches the saved center URL.
  - `secrets/` (`0600` per file): optional direct-provider API keys or Claude Code setup token (never stored in SQLite or returned in full to clients; only the last four characters are displayed).
- **State & database** (`~/.local/state/paseo-task-manager/<server-id>/`):
  - `task-manager.db`: SQLite database holding session metadata, normalized conversation turns, bounded tool details, Session Maps, projects, decisions, and review history.
  - `onboarding.json`: local setup-guide progress.
  - `collector/`: per-host sync cursors, locks, and pending upload batches.
  - `analysis/` and `steward/`: isolated working directories used when spawning background analysis workers or Ask Steward sessions.

## Session collection

- Collection runs passively through `@getpaseo/client` against only the local or paired Paseo hosts you select under **Settings → Sources** (or via automatic Client Mode push).
- Collection never sends prompts to your agents or incurs model charges for reading history.
- Closed and archived sessions contribute metadata only by default; full history import is opt-in under **Settings → Sources** and preserves archive flags.
- Workspace repository status is inspected read-only via `execFile('git', ...)` without a shell and reported as counts.

## Network connections

- **Local center HTTP/SSE**: Listens on `127.0.0.1:7718` by default. All read and write routes require administrator authentication (browser session cookie or bearer `userToken`). Turning on **Accept client hosts** in **Settings → System** switches listening to `0.0.0.0` so paired Client Mode hosts can connect over your LAN or Tailscale. Because pairing uses `http://`, use Tailscale or another encrypted overlay across untrusted networks.
- **Model providers**: Conversation excerpts are sent only to the model providers you enable and assign under **Settings → Models** (`Paseo`, `Anthropic`, `OpenAI`, `Gemini`, `OpenRouter`, or your `Custom endpoint`). Model connection tests send a single synthetic token tool call (`read_probe`) to the specific model you test.
- **External links**: Clicking **Report** under **Settings → General → Help** or the GitHub releases link inside **Release notes** opens GitHub in your browser.

## Background analysis workers & Ask Steward

- **Local Paseo daemon agent tools** (`plugin/server/paseo-tools.ts`): **Settings → Models** and the Host Mode **Setup** guide inspect the local Paseo daemon's agent-tools flag via `get_daemon_config_request` so missing tool callbacks can be diagnosed accurately. When you keep **Enable Paseo tools for agents** checked while completing the Host Mode Setup guide, or click **Enable** in **Settings → Models**, Session Weaver sends `set_daemon_config_request` (`{ mcp: { injectIntoAgents: true } }`, mirrored to `daemon.tools.enabled` on Paseo `>= 0.19.0`) to enable Paseo agent tools live on that host.
- **Background analysis workers** (`plugin/server/analysis-agent.ts`): When using the **Paseo** provider, analysis runs in an ephemeral background agent inside the isolated `analysis/` directory. **Claude** workers run with an explicit tool allowlist restricted to attached analysis tools; **Codex** workers run in `sandbox_mode: 'read-only'` with `approval_policy: 'on-request'` and `web_search: 'disabled'`; **OpenCode** workers set `auto_accept: false` and deny all 18 built-in tools; **Antigravity** runs in supervised `default` mode (never `full-access`), and custom providers pick a non-unattended safe mode rather than an unattended mode. Across all providers, Session Weaver's permission handler auto-approves only the run's attached Paseo analysis tools (matching `req.mcp` on Paseo `>= 0.20.3` as well as legacy wrapper formats) and auto-denies every other permission request. Workers and their ephemeral workspaces are archived immediately on completion, error, or shutdown.
- **Ask Steward** (`plugin/server/steward.ts`): Runs only when you explicitly invoke it and queries the project board through read-only tools. Across all providers, Session Weaver also attaches an `agent.permission.before` guard for Steward sessions that auto-approves only the read-only `pm_*` board tools and Paseo directory lookups (`list_hosts`, `list_workspaces`, `list_agents`, `get_agent_status`, `get_agent_activity`), auto-denies shell/edit/mode/unapproved-MCP requests, validates `send_agent_prompt` / `create_agent` parameters to block unsafe overrides, and leaves valid coordination calls pending for explicit user confirmation. Provider-native safeguards layer underneath:
  - **Claude**: Disables shell, file-editing, and sub-agent tools (`disallowedTools`), restricts the profile toolset, and enforces `PreToolUse` hooks plus `permissions.ask` explicit confirmation before every queued `send_agent_prompt` or default-mode `create_agent` call.
  - **Codex**: Runs in `auto` mode with `approval_policy: 'on-request'`, `sandbox_mode: 'read-only'`, and `web_search: 'disabled'`.
  - **OpenCode**: Runs in `plan` mode with `auto_accept: false`, denying `edit`, `bash`, `task`, `webfetch`, `websearch`, `codesearch`, `external_directory`, `repo_clone`, `todowrite`, and `skill`.
  - **Antigravity & other Paseo providers**: Run in supervised `default` (or non-unattended safe) mode alongside the `agent.permission.before` guard and Steward's system-prompt guidance.
