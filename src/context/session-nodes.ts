import type { DatabaseSync } from 'node:sqlite';

import type { ToolInfo } from '../shared/ingest-v2.ts';
import type { Chapter, SessionMap } from './session-map.ts';
import { extractSessionResources, type SessionResource } from './session-resources.ts';

// Extracts high-signal, item-level navigation nodes for each chapter of a Session Map so clicking any Level-2
// roadmap item scrolls Paseo's conversation window directly to that exact message/tool/event instead of the start
// of a 200-item turn.
//
// Five structural node roles (with `tool` carrying `status: 'ok' | 'failed'`):
//   1. `user`     — real human prompts, decisions, clarifications, and question answers (filters automated wakeups)
//   2. `output`   — substantive final model replies (filters mid-turn progress filler)
//   3. `tool`     — high-signal outcomes only: tests/typecheck/build, git commit/push/merge, deploy/reload/migration,
//                   and non-exploratory tool/system failures (skips ordinary file reads, ls, grep, scratch queries)
//   4. `subagent` — subagent delegations, agent launches, and handoffs
//   5. `question` — agent clarifying questions / plan approval gates

export type SessionNodeKind = 'user' | 'output' | 'tool' | 'subagent' | 'question';

export type SessionRoadmapNode = {
  key: string;
  /** Chapter position (`1`-based), or `null` for live turns after the last summarised chapter. */
  chapter: number | null;
  kind: SessionNodeKind;
  status?: 'ok' | 'failed';
  /** Concise single-line display summary for the Session Map sidebar. */
  text: string;
  turn: number;
  /** Exact item address (`s:<short>#<turn>.<item>`) when anchored to one item, else `s:<short>#<turn>`. */
  address: string;
  /** Plain-text matching needles taken directly from this item (plus a nearby fallback if collapsed in chat). */
  match_texts: string[];
};

export type SessionTurnHeader = {
  turn: number;
  title: string;
};

type RawEventRow = {
  n: number;
  kind: string;
  text: string | null;
  meta: string | null;
  refused: number;
};

type EventMeta = {
  detail_cleared_at?: string;
  input_preview?: string;
  tool?: ToolInfo | null;
};

export type ParsedItem = {
  turn: number;
  index: number; // 1-based item index inside the turn
  kind: string;
  text: string;
  refused: boolean;
  tool: { name: string; input: string; output: string; error: string; status: string; exit_code: number | null } | null;
};

const MAX_DISPLAY_CHARS = 120;
const MAX_CHAPTER_NODES = 12;
const AUTONOMOUS_TURN_THRESHOLD = 8;
const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/;

const AUTOMATED_USER_RE =
  /^(?:\[(?:Message|heartbeat|Cron|Schedule|Timer|System|repo-watch|watcher|monitor|hook|event)\b|\[[a-z0-9_-]+(?:\s+[a-z0-9_-]+)*\s+[0-9a-f-]{8,}\]|<SYSTEM_MESSAGE>|<CONTEXT_SUMMARY>|<system-reminder>|Task id "|Heartbeat:|Check whether .* stalled)/i;

const BOILERPLATE_HEADER_RE = /^(?:answers to your questions|user response|reply):?$/i;

const EXPLORATORY_TOOL_NAMES = new Set([
  'read_file', 'view_file', 'list_dir', 'find_by_name', 'grep_search', 'read', 'glob', 'grep', 'ls',
  'manage_task', 'manage_subagents', 'update_steps', 'schedule', 'write_file', 'edit_file', 'write', 'edit',
  'multi_edit', 'notebook_edit', 'search_web', 'list_resources', 'read_resource',
  'mcp_paseo_list_agents', 'mcp_paseo_get_agent_status', 'mcp_paseo_get_agent_activity',
  'mcp_paseo_list_hosts', 'mcp_paseo_list_workspaces', 'mcp_paseo_list_terminals', 'mcp_paseo_capture_terminal',
]);

const SHELL_TOOL_RE = /^(?:run_command|bash|shell|exec_command|terminal)$/i;
const SUBAGENT_TOOL_RE = /(?:invoke_subagent|create_agent|send_agent_prompt|swarm|subagent|handoff|^agent$|^task$)/i;
const QUESTION_TOOL_RE = /(?:ask_question|askuserquestion|progress_question_ask|exitplanmode|request_user_input)/i;

const TEST_BUILD_CMD_RE =
  /\b(?:npm\s+(?:run\s+)?(?:test|typecheck|build|lint|check)|pnpm\s+(?:run\s+)?(?:test|typecheck|build)|yarn\s+(?:test|build|typecheck)|vitest|jest|pytest|cargo\s+(?:test|build|check)|go\s+test|tsc(?:\s|$)|make\s+(?:test|build))\b/i;

const DEPLOY_GIT_CMD_RE =
  /\b(?:git\s+(?:-C\s+\S+\s+)?(?:commit|push|merge|rebase|tag)\b|gh\s+pr\s+(?:create|merge)\b|paseo\s+plugin\s+(?:reload|install|enable|disable|remove)\b|migrate\b)/i;

const EXPLORATORY_SHELL_RE =
  /^\s*(?:cd\s+\S+\s*&&\s*)?(?:ls|cat|head|tail|sed|awk|find|rg|grep|pwd|echo|stat|wc|file|which|type|git\s+(?:-C\s+\S+\s+)?(?:status|diff|log|show|branch|rev-parse|worktree\s+list)|paseo\s+plugin\s+(?:ls|logs)|node\s+(?:--input-type=module\s+)?-e\b|node\s+\S*\/scratch\/|(?:\S+\/)?python3?\s+(?:-[cm]|-\s*<<)|sqlite3\b)|\s--help\b/i;

const CANCELED_CMD_RE = /command was terminated by signal or canceled|execution was canceled/i;

const PROGRESS_FILLER_RE =
  /^(?:shooting|capturing|running|checking|waiting|looking|inspecting|reading|starting|building|reloading|let me|i(?:'ve| have)\s+(?:refactored|started|updated|dispatched|spawned)|已(?:并行)?派出|正在(?:等待|截图|执行|跑|构建|核实|检查)|等待\s*\S+\s*汇报|已完成前序|正式库迁移运行正常|会话地图阶段已全部完成|全量类型检查.*现在提交|我会先读取事件)/i;

function textWeight(text: string): number {
  let w = 0;
  for (const ch of text) if (!/\s/.test(ch)) w += CJK_RE.test(ch) ? 2 : 1;
  return w;
}

function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function stripMarkdown(line: string): string {
  return collapse(
    line
      .replace(/^#{1,6}\s+/, '')
      .replace(/^>+\s*/, '')
      .replace(/^(?:[-*+]|\d+[.)])\s+/, '')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/!\[[^\]]*\]\([^)]+\)/g, '')
      .replace(/[`*~]+/g, '')
      .replace(/(^|[\s([{"'])_+|_+(?=$|[\s.,;:!?)\]}"'])/g, '$1')
      .replace(/<\/?[a-zA-Z][\w-]*[^>]*>/g, ' '),
  );
}

/** First human-readable summary line from a Markdown message, skipping fences, separators, boilerplate headers, and bare images. */
export function summarizeMessage(text: string, maxChars = MAX_DISPLAY_CHARS): string {
  const lines = text.split(/\r?\n/);
  let inFence = false;
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (/^```/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence || trimmed === '' || /^[-*_]{3,}$/.test(trimmed) || /^!\[/.test(trimmed)) continue;
    const clean = stripMarkdown(trimmed);
    if (clean.length === 0 || BOILERPLATE_HEADER_RE.test(clean)) continue;
    return clean.length > maxChars ? clean.slice(0, maxChars - 1).trimEnd() + '…' : clean;
  }
  const fallback = stripMarkdown(text);
  return fallback.length > maxChars ? fallback.slice(0, maxChars - 1).trimEnd() + '…' : fallback;
}

/** Extracts 1–3 resilient plain-text matching needles from one item's text (stripping Markdown & bare URLs). */
export function needlesFromText(text: string, limit = 3): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const lines = text.split(/\r?\n/);
  let inFence = false;
  for (const raw of lines) {
    if (out.length >= limit) break;
    const trimmed = raw.trim();
    if (/^```/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence || trimmed === '' || /^[-*_]{3,}$/.test(trimmed) || /^!\[/.test(trimmed) || /^<\/?[a-zA-Z][\w-]*[^>]*>$/.test(trimmed)) {
      continue;
    }
    const clean = stripMarkdown(trimmed);
    if (BOILERPLATE_HEADER_RE.test(clean)) continue;
    // Bare URLs may be transformed into title chips by chat plugins; match the prose around them.
    const segments = clean.split(/https?:\/\/\S+/g).map(collapse).filter((s) => textWeight(s) >= 4);
    for (const seg of segments) {
      if (out.length >= limit) break;
      const needle = seg.length > 64 ? seg.slice(0, 64).trim() : seg;
      const key = needle.toLowerCase();
      if (textWeight(needle) >= 4 && !seen.has(key)) {
        seen.add(key);
        out.push(needle);
      }
    }
  }
  return out;
}

function isAutomatedUser(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed === '') return true;
  return AUTOMATED_USER_RE.test(trimmed);
}

function isProgressFiller(text: string): boolean {
  const clean = summarizeMessage(text, 160);
  if (clean.length < 8) return true;
  // Short single-paragraph status updates between tool calls are filler; long structured replies are real outputs.
  return clean.length < 130 && !text.includes('\n###') && !text.includes('\n- ') && PROGRESS_FILLER_RE.test(clean);
}

function tryParseJson(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function shellCommandFromInput(input: string): string {
  const json = tryParseJson(input);
  if (json) {
    const cmd = json.CommandLine ?? json.command ?? json.cmd;
    if (typeof cmd === 'string' && cmd.trim() !== '') return collapse(cmd);
  }
  return collapse(input);
}

function extractJsonStringField(raw: string, keys: readonly string[]): string {
  const json = tryParseJson(raw);
  if (json) {
    for (const key of keys) {
      const val = json[key];
      if (typeof val === 'string' && val.trim() !== '') return val.trim();
    }
    if (Array.isArray(json.questions) && json.questions.length > 0) {
      const first = json.questions[0] as Record<string, unknown>;
      if (typeof first?.question === 'string' && first.question.trim() !== '') return first.question.trim();
    }
  }
  // Fallback for truncated JSON previews: match `"Key":"value"` directly.
  for (const key of keys) {
    const match = raw.match(new RegExp(`"${key}"\\s*:\\s*"([^"\\\\]{2,140})"`));
    if (match?.[1]) return match[1].trim();
  }
  return '';
}

/** Classifies a tool item into `subagent`, `question`, high-signal `tool`, or `null` (noise to skip). */
function classifyToolItem(item: ParsedItem): { kind: 'tool' | 'subagent' | 'question'; status?: 'ok' | 'failed'; text: string; needles: string[] } | null {
  const tool = item.tool;
  if (!tool) return null;
  const name = tool.name.trim();
  const lowerName = name.toLowerCase();
  if (EXPLORATORY_TOOL_NAMES.has(lowerName)) return null;

  const isFailed = tool.status === 'failed' || (tool.exit_code !== null && tool.exit_code !== 0) || tool.error.trim() !== '';

  // 1. Subagent delegation / agent orchestration
  if (SUBAGENT_TOOL_RE.test(name)) {
    const json = tryParseJson(tool.input);
    if (lowerName === 'swarm' && json && json.action !== 'add') return null;
    const role = extractJsonStringField(tool.input, ['Role', 'title', 'name', 'description']);
    const prompt = extractJsonStringField(tool.input, ['Prompt', 'initialPrompt', 'prompt', 'brief']);
    const summary = role ? `Subagent · ${role}` : prompt ? `Subagent · ${summarizeMessage(prompt, 84)}` : `Subagent · ${name}`;
    const needles = [role, prompt ? summarizeMessage(prompt, 56) : '', name].filter((s) => textWeight(s) >= 4);
    return { kind: 'subagent', status: isFailed ? 'failed' : 'ok', text: summary, needles };
  }

  // 2. Clarifying question / plan approval
  if (QUESTION_TOOL_RE.test(name)) {
    const q = extractJsonStringField(tool.input, ['question', 'title', 'header']);
    const text = q ? summarizeMessage(q, 100) : 'Question for user';
    const needles = [q ? summarizeMessage(q, 56) : ''].filter((s) => textWeight(s) >= 4);
    return { kind: 'question', text, needles };
  }

  // 3. Shell / command tools: only tests, builds, commits, pushes, deploys, reloads, or non-exploratory failures.
  if (SHELL_TOOL_RE.test(name)) {
    const cmd = shellCommandFromInput(tool.input);
    if (cmd === '') return null;
    const isDeployGit = DEPLOY_GIT_CMD_RE.test(cmd);
    const isTestBuild = TEST_BUILD_CMD_RE.test(cmd);

    if (isDeployGit) {
      const commitMsg = cmd.match(/git\s+commit\b.*?-m\s+["']([^"']{3,90})["']/i)?.[1];
      const reloadMatch = cmd.match(/paseo\s+plugin\s+(?:reload|install|enable|disable)\s+\S+/i)?.[0];
      const pushMatch = cmd.match(/git\s+push(?:\s+\S+){0,2}/i)?.[0];
      const label = commitMsg
        ? `${isFailed ? 'Failed commit' : 'Commit'}: ${commitMsg}`
        : reloadMatch
          ? `${isFailed ? 'Failed' : 'Reload'}: ${reloadMatch}`
          : pushMatch
            ? `${isFailed ? 'Failed' : 'Push'}: ${pushMatch}`
            : `${isFailed ? 'Failed' : 'Run'}: ${summarizeMessage(cmd, 84)}`;
      const needles = [commitMsg ?? '', reloadMatch ?? '', pushMatch ?? '', cmd.slice(0, 56)].filter((s) => textWeight(s) >= 4);
      return { kind: 'tool', status: isFailed ? 'failed' : 'ok', text: label, needles };
    }

    if (isTestBuild) {
      const snippet = cmd.match(/(?:npm|pnpm|yarn|vitest|pytest|cargo|go|tsc)[^;&|\n]{0,60}/i)?.[0]?.trim() ?? summarizeMessage(cmd, 72);
      const label = `${isFailed ? 'Failed' : 'Passed'}: ${snippet}`;
      return { kind: 'tool', status: isFailed ? 'failed' : 'ok', text: label, needles: [snippet, cmd.slice(0, 56)].filter((s) => textWeight(s) >= 4) };
    }

    // Skip exploratory read/search/scratch commands and intentionally cancelled background daemons.
    if (EXPLORATORY_SHELL_RE.test(cmd)) return null;
    if (isFailed) {
      if (CANCELED_CMD_RE.test(tool.error) || CANCELED_CMD_RE.test(tool.output)) return null;
      const cleanErr = tool.error && !/^tool call failed\.?$/i.test(tool.error.trim()) ? tool.error : '';
      const errSnippet = cleanErr ? summarizeMessage(cleanErr, 70) : summarizeMessage(cmd, 76);
      return { kind: 'tool', status: 'failed', text: `Failed: ${errSnippet}`, needles: [cmd.slice(0, 56), errSnippet].filter((s) => textWeight(s) >= 4) };
    }
    return null;
  }

  // 4. Other non-exploratory tool failures (e.g. MCP tool errors, Playwright failures)
  if (isFailed) {
    if (CANCELED_CMD_RE.test(tool.error) || CANCELED_CMD_RE.test(tool.output)) return null;
    const cleanErr = tool.error && !/^tool call failed\.?$/i.test(tool.error.trim()) ? tool.error : '';
    const detail = cleanErr || tool.input;
    const text = detail ? `Failed ${name}: ${summarizeMessage(detail, 72)}` : `Failed ${name}`;
    return { kind: 'tool', status: 'failed', text, needles: [name, summarizeMessage(detail, 56)].filter((s) => textWeight(s) >= 4) };
  }

  return null;
}

/** Finds the nearest following substantive assistant item's needles so collapsed tool cards still scroll accurately. */
function nearestAssistantNeedles(items: readonly ParsedItem[], afterIndex: number): string[] {
  for (let i = afterIndex + 1; i < items.length; i += 1) {
    const next = items[i]!;
    if (next.kind === 'user') break;
    if (next.kind === 'assistant' && !next.tool && !next.refused && next.text.trim() !== '') {
      const needles = needlesFromText(next.text, 2);
      if (needles.length > 0) return needles;
    }
  }
  return [];
}

/** Extracts clean 5-type item-level nodes from one turn's items. */
export function extractTurnNodes(
  sessionAddress: string,
  chapter: number | null,
  turn: number,
  items: readonly ParsedItem[],
): SessionRoadmapNode[] {
  const nodes: SessionRoadmapNode[] = [];
  const addr = (index: number): string => `${sessionAddress}#${turn}.${index}`;

  // Identify segment boundaries formed by real human user messages inside a single turn.
  const realUserIndices: number[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const it = items[i]!;
    if (it.kind === 'user' && !it.refused && !isAutomatedUser(it.text)) realUserIndices.push(i);
  }

  // Find the final substantive assistant output for each user-delimited segment (or the whole turn if no user).
  const outputIndices = new Set<number>();
  const segmentEnds = realUserIndices.length > 1
    ? [...realUserIndices.slice(1).map((idx) => idx - 1), items.length - 1]
    : [items.length - 1];
  let segStart = 0;
  for (const segEnd of segmentEnds) {
    let chosen = -1;
    let fallback = -1;
    for (let i = segEnd; i >= segStart; i -= 1) {
      const it = items[i]!;
      if (it.kind === 'assistant' && !it.tool && !it.refused && it.text.trim() !== '') {
        if (fallback === -1) fallback = i;
        if (!isProgressFiller(it.text)) {
          chosen = i;
          break;
        }
      }
    }
    const target = chosen !== -1 ? chosen : fallback;
    if (target !== -1) outputIndices.add(target);
    segStart = segEnd + 1;
  }

  // Deduplicate noisy repeated test/build runs within a single turn: keep first failure + final pass.
  let seenTestFail = false;
  let lastTestPassIdx = -1;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const it = items[i]!;
    if (it.tool && SHELL_TOOL_RE.test(it.tool.name)) {
      const cmd = shellCommandFromInput(it.tool.input);
      const isFailed = it.tool.status === 'failed' || (it.tool.exit_code !== null && it.tool.exit_code !== 0);
      if (TEST_BUILD_CMD_RE.test(cmd) && !DEPLOY_GIT_CMD_RE.test(cmd) && !isFailed) {
        lastTestPassIdx = i;
        break;
      }
    }
  }

  let toolCount = 0;
  const MAX_TOOL_NODES_PER_TURN = 3;

  for (let i = 0; i < items.length; i += 1) {
    const it = items[i]!;
    if (it.refused) continue;

    if (it.kind === 'user' && !isAutomatedUser(it.text)) {
      const text = summarizeMessage(it.text);
      if (text !== '') {
        nodes.push({
          key: `n:${turn}.${it.index}`,
          chapter,
          kind: 'user',
          text,
          turn,
          address: addr(it.index),
          match_texts: needlesFromText(it.text, 3),
        });
      }
      continue;
    }

    if (it.kind === 'error' && it.text.trim() !== '') {
      const text = summarizeMessage(it.text);
      nodes.push({
        key: `n:${turn}.${it.index}`,
        chapter,
        kind: 'tool',
        status: 'failed',
        text: `Error: ${text}`,
        turn,
        address: addr(it.index),
        match_texts: [...needlesFromText(it.text, 2), ...nearestAssistantNeedles(items, i)].slice(0, 3),
      });
      continue;
    }

    if (it.tool) {
      const classified = classifyToolItem(it);
      if (!classified) continue;
      if (classified.kind === 'tool') {
        const isShellTest = SHELL_TOOL_RE.test(it.tool.name) && TEST_BUILD_CMD_RE.test(shellCommandFromInput(it.tool.input)) && !DEPLOY_GIT_CMD_RE.test(shellCommandFromInput(it.tool.input));
        if (isShellTest) {
          if (classified.status === 'failed') {
            if (seenTestFail) continue;
            seenTestFail = true;
          } else if (i !== lastTestPassIdx) {
            continue;
          }
        }
        if (toolCount >= MAX_TOOL_NODES_PER_TURN) continue;
        toolCount += 1;
      }
      const fallback = nearestAssistantNeedles(items, i);
      const matchTexts = [...classified.needles, ...fallback].filter((s, idx, arr) => s.length >= 4 && arr.indexOf(s) === idx).slice(0, 4);
      nodes.push({
        key: `n:${turn}.${it.index}`,
        chapter,
        kind: classified.kind,
        ...(classified.status ? { status: classified.status } : {}),
        text: classified.text,
        turn,
        address: addr(it.index),
        match_texts: matchTexts,
      });
      continue;
    }

    if (outputIndices.has(i)) {
      const text = summarizeMessage(it.text);
      if (text !== '') {
        nodes.push({
          key: `n:${turn}.${it.index}`,
          chapter,
          kind: 'output',
          text,
          turn,
          address: addr(it.index),
          match_texts: needlesFromText(it.text, 3),
        });
      }
    }
  }

  return nodes;
}

const FILE_OR_LINK_TOOL_RE = /^(?:write_file|write|create_file|write_to_file|edit_file|edit|multiedit|multi_replace_file_content|replace_file_content|patch_file|apply_patch|str_replace_editor|str_replace_based_edit_tool|notebookedit)$|(?:image[-_]?gen|generate_image|browser_screenshot|subscribe_change_request|create_pull_request|pull_request)/i;

/** Keeps path/URL metadata from large write/edit/patch tool inputs without retaining multi-kilobyte file contents. */
function compactToolInput(name: string, rawInput: string | undefined, preview: string | undefined): string {
  if (!rawInput) return preview ?? '';
  if (SUBAGENT_TOOL_RE.test(name) || QUESTION_TOOL_RE.test(name)) return rawInput;
  if (FILE_OR_LINK_TOOL_RE.test(name)) {
    if (rawInput.length <= 1024) return rawInput;
    const pathMatch = rawInput.match(/"(?:Path|path|file_path|FilePath|TargetFile|target_file|filename|absolute_path|url)"\s*:\s*"([^"\\\n]{2,260})"/);
    const patchHeaders = rawInput.match(/^\*\*\*\s+(?:Add|Update)\s+File:\s+[^\r\n]+$/gm);
    if (patchHeaders && patchHeaders.length > 0) return patchHeaders.slice(0, 12).join('\n');
    if (pathMatch) return `{${pathMatch[0]}}`;
    return Array.from(rawInput).slice(0, 480).join('');
  }
  return preview ?? Array.from(rawInput).slice(0, 240).join('');
}

/** Retains both head and tail of long shell/image tool outputs so PR URLs and generated paths at the end survive. */
function compactToolOutput(rawOutput: string | undefined): string {
  if (!rawOutput) return '';
  if (rawOutput.length <= 600) return rawOutput;
  const chars = Array.from(rawOutput);
  if (chars.length <= 600) return rawOutput;
  return `${chars.slice(0, 240).join('')}\n…\n${chars.slice(-300).join('')}`;
}

/** Loads the latest recorded working directory for a session (if any) to normalize workspace-relative paths. */
export function loadSessionCwd(db: DatabaseSync, sessionKey: string): string | null {
  try {
    const row = db
      .prepare("SELECT cwd FROM session_sources WHERE session_key=? AND cwd IS NOT NULL AND trim(cwd)!='' ORDER BY rowid DESC LIMIT 1")
      .get(sessionKey) as { cwd: string } | undefined;
    return row?.cwd?.trim() || null;
  } catch {
    return null;
  }
}

/** Loads all items for one session in a single indexed pass over `context_turn_events`. */
export function loadSessionItemsByTurn(db: DatabaseSync, sessionKey: string): Map<number, ParsedItem[]> {
  const rows = db
    .prepare('SELECT n, kind, text, meta, refused FROM context_turn_events WHERE session_key=? ORDER BY n, first_event')
    .all(sessionKey) as RawEventRow[];
  const byTurn = new Map<number, ParsedItem[]>();
  for (const r of rows) {
    const list = byTurn.get(r.n) ?? [];
    const meta: EventMeta = r.refused ? {} : JSON.parse(r.meta ?? '{}');
    const tool = meta.tool;
    if (tool?.name === 'agent_message') {
      const body = meta.detail_cleared_at ? '' : [tool.input, tool.output, tool.error].filter(Boolean).join('\n\n') || (r.text ?? '');
      list.push({ turn: r.n, index: list.length + 1, kind: 'assistant', text: r.refused ? '' : body, refused: !!r.refused, tool: null });
    } else {
      list.push({
        turn: r.n,
        index: list.length + 1,
        kind: r.kind,
        text: r.refused ? '' : (r.text ?? ''),
        refused: !!r.refused,
        tool: tool
          ? {
            name: tool.name,
            input: compactToolInput(tool.name, tool.input, meta.input_preview),
            output: compactToolOutput(tool.output),
            error: Array.from(tool.error ?? '').slice(0, 240).join(''),
            status: tool.status,
            exit_code: tool.exit_code,
          }
          : null,
      });
    }
    byTurn.set(r.n, list);
  }
  return byTurn;
}

const turnNumber = (address: string): number => Number.parseInt(address.split('#')[1], 10);

/** Selects concise, high-signal nodes for a single chapter, auto-condensing massive autonomous/heartbeat chapters
 * while always preserving verbatim assistant-reply anchors for every `key_moment` and `outcome` turn. */
export function selectChapterNodes(
  sessionAddress: string,
  chapter: Chapter,
  byTurn: Map<number, ParsedItem[]>,
): SessionRoadmapNode[] {
  const start = turnNumber(chapter.first_turn);
  const end = turnNumber(chapter.last_turn);
  const turnsInChapter: number[] = [];
  for (const n of byTurn.keys()) {
    if (n >= start && n <= end) turnsInChapter.push(n);
  }
  turnsInChapter.sort((a, b) => a - b);
  if (turnsInChapter.length === 0) return [];

  const momentTurns = new Set(chapter.key_moments.map((km) => turnNumber(km.turn)));
  const outcomeTurns = new Set(chapter.outcome.sources.map(turnNumber));
  const citedTurns = new Set<number>([...momentTurns, ...outcomeTurns]);

  /** Guarantees every cited key-moment / outcome turn keeps its verbatim assistant reply anchor when trimming. */
  const keepWithinBudget = (nodes: readonly SessionRoadmapNode[]): SessionRoadmapNode[] => {
    if (nodes.length <= MAX_CHAPTER_NODES) return [...nodes];
    const pinnedKeys = new Set<string>();
    for (const turn of citedTurns) {
      const turnNodes = nodes.filter((node) => node.turn === turn);
      const reply = turnNodes.findLast((node) => node.kind === 'output');
      if (reply) pinnedKeys.add(reply.key);
      const failed = turnNodes.find((node) => node.kind === 'tool' && node.status === 'failed');
      if (failed && chapter.key_moments.some((km) => km.kind === 'failure' && turnNumber(km.turn) === turn)) {
        pinnedKeys.add(failed.key);
      }
    }
    const remainingBudget = Math.max(0, MAX_CHAPTER_NODES - pinnedKeys.size);
    const nonPinned = nodes.filter((node) => !pinnedKeys.has(node.key));
    const tailKeys = new Set(nonPinned.slice(-remainingBudget).map((node) => node.key));
    return nodes.filter((node) => pinnedKeys.has(node.key) || tailKeys.has(node.key));
  };

  // Long autonomous / heartbeat / regrouped chapters: focus on real human turns, subagent/question turns,
  // key_moment/outcome reply anchors, and the chapter's closing turn so the sidebar stays crisp and scannable.
  if (turnsInChapter.length > AUTONOMOUS_TURN_THRESHOLD) {
    const momentByTurn = new Map<number, Chapter['key_moments'][number]>();
    for (const km of chapter.key_moments) if (!momentByTurn.has(turnNumber(km.turn))) momentByTurn.set(turnNumber(km.turn), km);

    const selected: SessionRoadmapNode[] = [];
    for (const n of turnsInChapter) {
      const items = byTurn.get(n)!;
      const turnNodes = extractTurnNodes(sessionAddress, chapter.position, n, items);
      const hasHumanOrGate = turnNodes.some((node) => node.kind === 'user' || node.kind === 'question' || node.kind === 'subagent');
      if (hasHumanOrGate) {
        selected.push(...turnNodes.filter((node) => node.kind !== 'tool' || node.status === 'failed'));
        continue;
      }
      if (momentTurns.has(n)) {
        const km = momentByTurn.get(n)!;
        // Keep the verbatim assistant output anchor (and failed tool if failure) so jumping lands on the model reply.
        const reply = turnNodes.findLast((node) => node.kind === 'output');
        const failedTool = km.kind === 'failure'
          ? turnNodes.find((node) => node.kind === 'tool' && node.status === 'failed')
          : undefined;
        if (failedTool) {
          selected.push({ ...failedTool, text: km.text });
        }
        if (reply) {
          selected.push(failedTool ? reply : { ...reply, text: km.text });
        }
        continue;
      }
      if (outcomeTurns.has(n)) {
        const reply = turnNodes.findLast((node) => node.kind === 'output');
        if (reply) selected.push(reply);
        continue;
      }
      if (n === turnsInChapter[turnsInChapter.length - 1] && selected.length === 0) {
        const finalOut = turnNodes.findLast((node) => node.kind === 'output');
        if (finalOut) selected.push(finalOut);
      }
    }
    return keepWithinBudget(selected);
  }

  // Interactive chapters (1–8 turns): preserve full chronological 5-type precision nodes, deduplicating re-sent
  // prompts and merging parallel subagent launches in the same turn.
  const all = turnsInChapter.flatMap((n) => extractTurnNodes(sessionAddress, chapter.position, n, byTurn.get(n)!));
  const cleaned: SessionRoadmapNode[] = [];
  for (const node of all) {
    const prev = cleaned[cleaned.length - 1];
    if (prev && prev.kind === 'user' && node.kind === 'user') {
      const prevPrefix = prev.text.replace(/…$/, '');
      if (prev.text === node.text || (prevPrefix.length >= 16 && node.text.startsWith(prevPrefix))) {
        cleaned[cleaned.length - 1] = node;
        continue;
      }
    }
    if (prev && prev.kind === 'subagent' && node.kind === 'subagent' && prev.turn === node.turn) {
      const prevTitle = prev.text.replace(/^Subagents?\s*(?:\(\d+\)\s*)?·\s*/, '');
      const nextTitle = node.text.replace(/^Subagent\s*·\s*/, '');
      const count = (prev.text.match(/^Subagents \((\d+)\)/)?.[1] ? Number(prev.text.match(/^Subagents \((\d+)\)/)![1]) : 1) + 1;
      cleaned[cleaned.length - 1] = {
        ...prev,
        text: `Subagents (${count}) · ${prevTitle}, ${nextTitle}`.slice(0, MAX_DISPLAY_CHARS),
        match_texts: [...prev.match_texts, ...node.match_texts].filter((s, idx, arr) => arr.indexOf(s) === idx).slice(0, 4),
      };
      continue;
    }
    cleaned.push(node);
  }

  if (cleaned.length <= MAX_CHAPTER_NODES) return cleaned;

  // If a very busy interactive chapter exceeds the cap, keep every user / output / question / subagent node first,
  // then fill remaining budget with failed tools and latest deploys/tests, preserving chronological order.
  const primary = new Set<string>();
  for (const node of cleaned) {
    if (node.kind === 'user' || node.kind === 'output' || node.kind === 'question' || node.kind === 'subagent') {
      primary.add(node.key);
    }
  }
  const extraBudget = Math.max(0, MAX_CHAPTER_NODES - primary.size);
  const tools = cleaned.filter((node) => node.kind === 'tool');
  const failedTools = tools.filter((node) => node.status === 'failed');
  const okTools = tools.filter((node) => node.status !== 'failed').reverse();
  for (const tool of [...failedTools, ...okTools].slice(0, extraBudget)) primary.add(tool.key);

  return keepWithinBudget(cleaned.filter((node) => primary.has(node.key)));
}

const GOAL_CMD_RE = /^\s*\/goal(?:\s+([\s\S]*))?$/i;
const GOAL_STOP_RE = /^(?:off|stop|cancel|clear|end|done|reset)\b/i;

/**
 * Detects whether the user activated `/goal` in this session (returning the latest active goal statement, or `null`
 * if `/goal` was never invoked or was later stopped). Matches only slash-command invocations at message start so
 * casual mentions of `/goal` mid-sentence never false-positive.
 */
export function extractActiveGoalFromItems(
  byTurn: Map<number, readonly ParsedItem[]>,
  fallbackOverview?: string | null,
): string | null {
  const turns = [...byTurn.keys()].sort((a, b) => a - b);
  let active: string | null = null;
  for (const n of turns) {
    for (const item of byTurn.get(n) ?? []) {
      if (item.kind !== 'user' || item.refused) continue;
      const match = item.text.match(GOAL_CMD_RE);
      if (!match) continue;
      const arg = (match[1] ?? '').trim();
      if (arg !== '' && GOAL_STOP_RE.test(arg)) {
        active = null;
      } else if (arg !== '') {
        active = summarizeMessage(arg, 160);
      } else {
        active = fallbackOverview?.trim() || 'Goal mode active';
      }
    }
  }
  return active;
}

/**
 * Extracts item-level 5-type roadmap nodes for every chapter in `map` (plus any live unmapped turns beyond
 * `as_of_turn` so ongoing turns are immediately jumpable in Paseo's chat window), along with any active `/goal`.
 */
export function extractSessionNodes(db: DatabaseSync, sessionKey: string, map: SessionMap): SessionRoadmapNode[] {
  return extractSessionExtras(db, sessionKey, map).nodes;
}

/** Reads cached LLM-generated high-level turn headers for one session (empty on unmigrated read-only snapshots). */
export function readSessionTurnHeaders(db: DatabaseSync, sessionKey: string): SessionTurnHeader[] {
  try {
    const rows = db
      .prepare('SELECT n, title FROM session_turn_headers WHERE session_key=? ORDER BY n')
      .all(sessionKey) as Array<{ n: number; title: string }>;
    return rows.map((row) => ({ turn: row.n, title: row.title }));
  } catch {
    return [];
  }
}

/** Reads `context_turn_events` once to produce roadmap `nodes`, high-signal `resources`, optional `active_goal`, and cached `turn_headers`. */
export function extractSessionExtras(
  db: DatabaseSync,
  sessionKey: string,
  map: SessionMap,
): {
  nodes: SessionRoadmapNode[];
  resources: SessionResource[];
  active_goal: string | null;
  turn_headers: SessionTurnHeader[];
} {
  const turn_headers = readSessionTurnHeaders(db, sessionKey);
  const byTurn = loadSessionItemsByTurn(db, sessionKey);
  if (byTurn.size === 0) return { nodes: [], resources: [], active_goal: null, turn_headers };

  const sessionCwd = loadSessionCwd(db, sessionKey);
  const active_goal = extractActiveGoalFromItems(byTurn, map.header?.goal.text ?? null);
  const resources = extractSessionResources(map.session, map.chapters, byTurn, sessionCwd);
  const result: SessionRoadmapNode[] = [];
  for (const chapter of map.chapters) {
    result.push(...selectChapterNodes(map.session, chapter, byTurn));
  }

  // Include live unmapped turns that arrived after the last chapter's `last_turn`.
  const lastMappedTurn = map.chapters.length > 0 ? turnNumber(map.chapters[map.chapters.length - 1]!.last_turn) : 0;
  const unmappedTurns = [...byTurn.keys()].filter((n) => n > lastMappedTurn).sort((a, b) => a - b);
  if (unmappedTurns.length > 0) {
    // Attach unmapped turns to the last chapter if it's still open, else mark `chapter: null` ("Latest").
    const openChapter = map.chapters.length > 0 && !map.chapters[map.chapters.length - 1]!.closed
      ? map.chapters[map.chapters.length - 1]!.position
      : null;
    for (const n of unmappedTurns.slice(-5)) {
      result.push(...extractTurnNodes(map.session, openChapter, n, byTurn.get(n)!));
    }
  }

  return { nodes: result, resources, active_goal, turn_headers };
}
