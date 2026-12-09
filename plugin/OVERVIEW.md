# Session Weaver

**Every agent session, woven into projects.**

Your agents run across workspaces, providers, and machines. Their context stays trapped in disconnected chat logs: you dig through threads to remember what moved, what's blocked, and what you decided. Session Weaver is a Paseo plugin that weaves those sessions into living project pages and navigable Session Maps instead.

## What it does

- **Home & Areas in one view.** Open projects grouped into **Focus** (P0/P1) and **Later** (P2/P3 and parked), filterable by custom **Areas**, project **Templates**, and **Hosts**, with health, one-line status, next step, and live Paseo session attention marks.
- **Modular Project Pages** tailored to six templates (**Build**, **Research**, **Decision**, **Pipeline**, **Operations**, and **Recurring**) — covering Status, Sessions, Now / Next, progress modules, Decisions, Goal, and History with clickable evidence citations, field locks, and undo.
- **Live Session Map & Outline.** Click **Map** in any agent composer to open an auto-following Explorer Session Map beside the conversation — with an Overview, pinned **Outline** chapter topic tags, LLM-summarized turn headers, one-click **Re-weave**, and anchors that jump straight into the chat.
- **Context weaving on your terms.** Switch between **Auto**, **On-demand**, and **Paused** weaving modes and choose your preferred **Map language** (`Auto` / `中文` / `English`) under **Settings → Projects**.
- **Weekly Review & Ask Steward.** Review Focus changes each week with one-click undo, or ask **Steward** cross-project questions backed by clickable source links and Paseo agent coordination (when Steward runs on **Claude**, shell and file-editing tools are disabled and every queued message or default-mode agent creation requires explicit confirmation; other Steward providers use their own Paseo permission modes).
- **Project Brief** inside every workspace shows the open projects linked to that repository.
- **Multi-host Host Mode & Client Mode.** Collect across local and paired hosts, or connect secondary machines to one primary **Remote center** with a single `sw-pair://` pairing code under **Settings → System** — sharing boards and Session Maps while automatically pushing local sessions over Bearer-authenticated HTTP/SSE with zero duplicate database or token spend.
- **Any model provider.** Run analysis through **Paseo** (inheriting Claude, Codex, OpenCode, Antigravity, and custom Paseo providers), **Anthropic**, **OpenAI**, **Gemini**, **OpenRouter**, or any OpenAI-compatible **Custom endpoint**, with per-role live model testing under **Settings → Models**.

Collection runs passively in the background and never prompts or wakes your agents on its own.

## Requirements

You need Paseo 0.17 or later and Node.js 26+ on the machine Paseo runs on (plus OpenCode 2.0.10+ if using OpenCode via Paseo). Open **Session Weaver** in Paseo's sidebar and the built-in **Setup** guide walks you through **General**, **Sources**, **Projects**, **Models**, and **System** in two minutes — enabling **Paseo tools** by default on Host Mode so Paseo analysis models and **Ask Steward** can invoke plugin tools (or enable it anytime in Paseo **Host Settings**, or via CLI: `paseo daemon config set daemon.tools.enabled true` on Paseo 0.19+ / `paseo daemon config set daemon.mcp.injectIntoAgents true` on 0.17–0.18).

It runs on your machine with administrator authentication (`127.0.0.1` by default; use Tailscale or another encrypted overlay when pairing Client Mode hosts over `http://`). [What it reads and writes](https://github.com/yiju-zhao/paseo-session-weaver/blob/main/docs/data-access.md).

## Data access and permissions

- **Collection & storage**: Reads sessions from selected local and paired Paseo hosts into a local SQLite center (closed and archived sessions contribute metadata only unless you opt in under **Sources**). In **Remote center** (Client Mode), no local SQLite database or model runner starts — the host forwards board/map requests to the primary center and automatically pushes its own local sessions over Bearer-authenticated HTTP/SSE.
- **Paseo agent tools**: During the Host Mode **Setup** guide (with an explicit on-by-default switch) or when you click **Enable** in **Settings → Models**, Session Weaver calls the local Paseo daemon config RPC to enable Paseo agent tools (`daemon.tools.enabled` / `daemon.mcp.injectIntoAgents`) so Paseo delivers plugin tools to analysis workers and **Ask Steward**.
- **Ask Steward**: Runs only when you invoke it and queries the project board through read-only tools. Its tool restrictions and confirmation safeguards depend on the configured Steward provider: on **Claude**, Session Weaver disables shell, file-editing, and sub-agent tools (`disallowedTools`) and enforces `PreToolUse` hooks with `permissions.ask` explicit confirmation before every queued agent message (`send_agent_prompt`) or default-mode agent creation (`create_agent`). Other Steward providers do not receive those Claude-specific hooks or blocklists and instead combine their own supervised Paseo permissions with Session Weaver's `agent.permission.before` guard, which auto-approves read-only board/directory tools, blocks unsafe overrides and restricted tool prompts, and leaves valid coordination prompts for user confirmation (**Codex** runs in `auto` mode with `approval_policy: 'on-request'`, `sandbox_mode: 'read-only'`, and web search disabled; **OpenCode** runs in `plan` mode with `auto_accept: false`, denying `edit`, `bash`, `task`, `webfetch`, `websearch`, `codesearch`, `external_directory`, `repo_clone`, `todowrite`, and `skill`; **Antigravity** and other providers run in `default` or non-unattended safe modes alongside Steward's system-prompt guidance).
