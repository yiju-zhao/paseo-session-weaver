import { basename, extname, isAbsolute, posix, relative } from 'node:path';

import type { Chapter } from './session-map.ts';
import type { ParsedItem } from './session-nodes.ts';

// Pure passive extractor for high-signal Session Resources (Artifacts, Files, PRs & Issues, Links)
// and compact per-turn structural signals fed into the Session Map weaver prompt.
// Strictly denoised: skips exploratory read/ls/grep tools, localhost health checks, search redirectors,
// and sensitive credential/key files so the Resources tab stays crisp and trustworthy.

export type SessionResourceKind = 'artifact' | 'file' | 'pr' | 'link';
export type SessionResourceRole = 'new' | 'edited' | 'cited' | 'pr' | 'issue' | 'release' | 'commit' | 'link';

export type SessionResource = {
  key: string;
  kind: SessionResourceKind;
  role: SessionResourceRole;
  title: string;
  subtitle: string;
  path?: string;
  url?: string;
  line_ref?: string;
  chapter: number | null;
  turn: number;
  address: string;
  match_texts: string[];
  mentions: number;
};

const MAX_SESSION_RESOURCES = 80;
const MAX_SIGNAL_ITEMS = 3;

const WRITE_TOOL_RE = /^(?:write_file|write|create_file|write_to_file|notebookedit)$/i;
const EDIT_TOOL_RE = /^(?:edit_file|edit|multiedit|multi_replace_file_content|replace_file_content|patch_file|apply_patch|str_replace_editor|str_replace_based_edit_tool)$/i;
const IMAGE_TOOL_RE = /(?:image[-_]?gen|generate_image|browser_screenshot)/i;
const PR_TOOL_RE = /(?:subscribe_change_request|unsubscribe_change_request|create_pull_request|pull_request)/i;
const SHELL_TOOL_RE = /^(?:bash|run_command|shell|exec_command|terminal)$/i;
const QUESTION_TOOL_RE = /^(?:ask_question|askuserquestion|ask_user_question|request_user_input)$/i;
const SUBAGENT_TOOL_RE = /^(?:invoke_subagent|agent|task|dispatch_agent|spawn_agent|swarm|mcp_paseo_create_agent)$/i;

const AUTOMATED_USER_RE = /^(?:\[(?:repo-watch|heartbeat|schedule|cron|system|task)\b|<SYSTEM_MESSAGE>|<user-notification>|\[Message\]\s+timestamp=)/i;

const ARTIFACT_EXTS = new Set([
  '.md', '.markdown', '.mdx', '.pdf', '.html', '.htm', '.csv', '.tsv',
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg',
  '.mp4', '.mov', '.webm', '.m4v',
  '.docx', '.xlsx', '.pptx',
]);

const CODE_FILE_EXTS = new Set([
  '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs',
  '.json', '.jsonl', '.yaml', '.yml', '.toml', '.ini', '.conf', '.cfg',
  '.py', '.rb', '.go', '.rs', '.java', '.kt', '.swift', '.c', '.cc', '.cpp', '.h', '.hpp', '.cs', '.php',
  '.sh', '.bash', '.zsh', '.fish', '.ps1', '.sql', '.graphql', '.gql', '.prisma', '.proto',
  '.css', '.scss', '.sass', '.less', '.xml', '.vue', '.svelte', '.astro', '.tf', '.hcl', '.txt', '.log',
]);

const NOISE_PATH_SEGMENTS = [
  '/node_modules/',
  '/.git/',
  '/.system_generated/',
  '/.next/',
  '/__pycache__/',
  '/.venv/',
  '/.cache/',
  '/library/caches/',
  '/dist/assets/',
];

const SCRATCH_PATH_SEGMENTS = ['/scratch/', '/tmp/', '/var/folders/', '/private/tmp/'];

const SENSITIVE_FILE_RE = /(?:^|\/)(?:\.env(?:\.[^/]+)?|id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?|\.npmrc|\.netrc|\.pypirc|credentials(?:\.[^/]+)?|secrets?(?:\.[^/]+)?|daemon-keypair\.json|remote-center\.json|auth\.json|tokens?\.json)$|\.(?:pem|key|p12|pfx|keystore|jks)$/i;

const NOISE_URL_HOSTS = new Set([
  'localhost',
  '127.0.0.1',
  '0.0.0.0',
  '::1',
  'example.com',
  'www.example.com',
  'example.org',
  'example.net',
  'w3.org',
  'www.w3.org',
  'json-schema.org',
  'schemas.openxmlformats.org',
  'vertexaisearch.cloud.google.com',
  'img.shields.io',
  'shields.io',
]);

const ROLE_PRIORITY: Record<SessionResourceRole, number> = {
  new: 6,
  pr: 6,
  release: 5,
  edited: 5,
  issue: 4,
  commit: 3,
  cited: 2,
  link: 1,
};

const MD_LINK_RE = /\[([^\]\n]{1,120})\]\((https?:\/\/[^\s)\]>]+|file:\/\/[^\s)\]>]+)\)/g;
const BARE_URL_RE = /(?<![(\w])https?:\/\/[^\s)\]>'"`]+/g;
const BARE_FILE_URI_RE = /(?<![(\w])file:\/\/\/[^\s)\]>'"`]+/g;
const BACKTICK_PATH_RE = /`([^`\n]{3,220})`/g;

function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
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

function extractPathFromToolInput(raw: string): string[] {
  const out: string[] = [];
  const json = tryParseJson(raw);
  const pathKeys = ['Path', 'path', 'file_path', 'FilePath', 'TargetFile', 'target_file', 'filename', 'absolute_path'];
  if (json) {
    for (const key of pathKeys) {
      const value = json[key];
      if (typeof value === 'string' && value.trim() !== '') {
        out.push(value.trim());
        break;
      }
    }
    if (Array.isArray(json.filePaths)) {
      for (const entry of json.filePaths) {
        if (typeof entry === 'string' && entry.trim() !== '') out.push(entry.trim());
      }
    }
  } else {
    for (const key of pathKeys) {
      const match = raw.match(new RegExp(`"${key}"\\s*:\\s*"([^"\\\\\\n]{2,260})"`));
      if (match?.[1]) {
        out.push(match[1].trim());
        break;
      }
    }
  }
  // Support `apply_patch` unified patch headers: `*** Add File: path` / `*** Update File: path`.
  for (const match of raw.matchAll(/^\*\*\*\s+(?:Add|Update)\s+File:\s+([^\r\n]+)$/gm)) {
    const candidate = match[1]?.trim();
    if (candidate) out.push(candidate);
  }
  return out;
}

function extractUrlFromToolInput(raw: string): string | null {
  const json = tryParseJson(raw);
  if (json && typeof json.url === 'string' && /^https?:\/\//i.test(json.url.trim())) {
    return json.url.trim();
  }
  const match = raw.match(/"url"\s*:\s*"(https?:\/\/[^"\\\s]+)"/i);
  return match?.[1] ?? null;
}

function extractQuestionText(raw: string): string {
  const json = tryParseJson(raw);
  if (json) {
    for (const key of ['question', 'title', 'header']) {
      const value = json[key];
      if (typeof value === 'string' && value.trim() !== '') return collapse(value);
    }
    if (Array.isArray(json.questions) && json.questions.length > 0) {
      const first = json.questions[0] as Record<string, unknown>;
      if (typeof first?.question === 'string' && first.question.trim() !== '') return collapse(first.question);
    }
  }
  const match = raw.match(/"question"\s*:\s*"([^"\\]{2,120})"/);
  return match?.[1] ? collapse(match[1]) : '';
}

function shellCommandFromInput(raw: string): string {
  const json = tryParseJson(raw);
  if (json) {
    const cmd = json.CommandLine ?? json.command ?? json.cmd;
    if (typeof cmd === 'string' && cmd.trim() !== '') return collapse(cmd);
  }
  const match = raw.match(/"(?:CommandLine|command|cmd)"\s*:\s*"([^"\\]{2,240})"/);
  return match?.[1] ? collapse(match[1]) : collapse(raw);
}

/** Whether a file path refers to a secret/credential file that must never be surfaced or previewed. */
export function isSensitiveResourcePath(rawPath: string): boolean {
  const normalized = rawPath.replace(/\\/g, '/').trim();
  return SENSITIVE_FILE_RE.test(normalized);
}

function normalizePosixPath(raw: string): string {
  return raw.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/$/, '');
}

function parseFilePathAndLine(raw: string): { path: string; lineRef?: string } | null {
  let cleaned = raw.trim().replace(/^file:\/\//i, '');
  try {
    if (cleaned.includes('%')) cleaned = decodeURIComponent(cleaned);
  } catch {
    // Keep raw path when percent-encoding is malformed.
  }
  cleaned = cleaned.replace(/[.,;:!?)\]>'"`]+$/, '');
  if (cleaned === '' || cleaned.includes('...') || cleaned.includes('…') || /[<>{}$*]/.test(cleaned)) return null;

  let lineRef: string | undefined;
  const hashMatch = cleaned.match(/^(.*?)#(L\d+(?:-L?\d+)?)$/i);
  if (hashMatch) {
    cleaned = hashMatch[1]!;
    lineRef = hashMatch[2]!;
  } else {
    const colonMatch = cleaned.match(/^(.*?):(\d+(?:-\d+)?)(?::\d+)?$/);
    if (colonMatch) {
      cleaned = colonMatch[1]!;
      lineRef = `L${colonMatch[2]!}`;
    }
  }
  cleaned = cleaned.replace(/^\.\//, '');
  if (cleaned === '' || cleaned.startsWith('http://') || cleaned.startsWith('https://')) return null;
  return { path: cleaned, lineRef };
}

function isUsefulFilePath(pathStr: string, fromProse: boolean): boolean {
  const lower = pathStr.toLowerCase().replace(/\\/g, '/');
  if (isSensitiveResourcePath(lower)) return false;
  if (lower === '/dev/null' || lower.startsWith('/dev/') || lower.startsWith('/proc/')) return false;
  for (const seg of NOISE_PATH_SEGMENTS) {
    if (lower.includes(seg)) return false;
  }
  if (!fromProse) {
    for (const seg of SCRATCH_PATH_SEGMENTS) {
      if (lower.includes(seg)) return false;
    }
  }
  const ext = extname(lower);
  if (!ext || (!ARTIFACT_EXTS.has(ext) && !CODE_FILE_EXTS.has(ext))) return false;
  // Require a directory separator for prose citations so bare tokens like `package.json` or `index.ts` are still allowed
  // only when clearly path-like or well-known files.
  if (fromProse && !lower.includes('/')) {
    const base = basename(lower);
    const wellKnown = base === 'readme.md' || base === 'changelog.md' || base === 'package.json' || base === 'paseo-plugin.json';
    if (!wellKnown) return false;
  }
  return true;
}

function classifyPathKind(pathStr: string): SessionResourceKind {
  const ext = extname(pathStr).toLowerCase();
  if (ARTIFACT_EXTS.has(ext)) return 'artifact';
  return 'file';
}

function resolveDisplayPaths(rawPath: string, sessionCwd?: string | null): { canonicalPath: string; subtitle: string; title: string } {
  const norm = normalizePosixPath(rawPath);
  const cwdNorm = sessionCwd ? normalizePosixPath(sessionCwd) : null;
  let canonicalPath = norm;
  let rel = norm;

  if (cwdNorm) {
    if (isAbsolute(norm)) {
      if (norm === cwdNorm || norm.startsWith(`${cwdNorm}/`)) {
        rel = relative(cwdNorm, norm).replace(/\\/g, '/');
      } else {
        // Shorten home directory prefix for readability when outside workspace (e.g. brain artifacts).
        rel = norm.replace(/^\/(?:Users|home)\/[^/]+\//, '~/');
      }
    } else {
      canonicalPath = posix.join(cwdNorm, norm);
      rel = norm;
    }
  } else if (isAbsolute(norm)) {
    rel = norm.replace(/^\/(?:Users|home)\/[^/]+\//, '~/');
  }

  const title = basename(norm) || rel;
  return { canonicalPath, subtitle: rel, title };
}

function cleanUrl(raw: string): URL | null {
  const trimmed = raw.trim().replace(/[.,;:!?)\]>'"`]+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const host = parsed.hostname.toLowerCase();
  if (
    NOISE_URL_HOSTS.has(host)
    || host.startsWith('127.')
    || host.endsWith('.local')
    || host.endsWith('.internal')
  ) {
    return null;
  }
  // Drop noisy tracking params while preserving meaningful query params (like `?tab=`, `?q=`).
  for (const key of [...parsed.searchParams.keys()]) {
    if (/^(?:utm_|fbclid|gclid|mc_cid|mc_eid)/i.test(key)) parsed.searchParams.delete(key);
  }
  parsed.hash = parsed.hash && parsed.hash.length <= 48 ? parsed.hash : '';
  return parsed;
}

function classifyUrl(parsed: URL, explicitLabel?: string): {
  kind: 'pr' | 'link';
  role: 'pr' | 'issue' | 'release' | 'commit' | 'link';
  title: string;
  subtitle: string;
  canonicalUrl: string;
} {
  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  const pathname = parsed.pathname.replace(/\/+$/, '');
  const canonicalUrl = `${parsed.origin}${pathname}${parsed.search}${parsed.hash}`;
  const cleanLabel = explicitLabel && !/^https?:\/\//i.test(explicitLabel.trim()) && explicitLabel.trim().length >= 2
    ? collapse(explicitLabel).slice(0, 96)
    : undefined;

  // GitHub PR / Issue / Release / Commit
  if (host === 'github.com') {
    const prMatch = pathname.match(/^\/([^/]+\/[^/]+)\/pull\/(\d+)/);
    if (prMatch) {
      return {
        kind: 'pr',
        role: 'pr',
        title: cleanLabel ?? `${prMatch[1]}#${prMatch[2]}`,
        subtitle: `PR · ${prMatch[1]}`,
        canonicalUrl: `https://github.com/${prMatch[1]}/pull/${prMatch[2]}`,
      };
    }
    const issueMatch = pathname.match(/^\/([^/]+\/[^/]+)\/issues\/(\d+)/);
    if (issueMatch) {
      return {
        kind: 'pr',
        role: 'issue',
        title: cleanLabel ?? `${issueMatch[1]}#${issueMatch[2]}`,
        subtitle: `Issue · ${issueMatch[1]}`,
        canonicalUrl: `https://github.com/${issueMatch[1]}/issues/${issueMatch[2]}`,
      };
    }
    const releaseMatch = pathname.match(/^\/([^/]+\/[^/]+)\/releases\/tag\/([^/]+)/);
    if (releaseMatch) {
      return {
        kind: 'pr',
        role: 'release',
        title: cleanLabel ?? `${releaseMatch[1]!.split('/')[1]} ${releaseMatch[2]}`,
        subtitle: `Release · ${releaseMatch[1]}`,
        canonicalUrl: `https://github.com/${releaseMatch[1]}/releases/tag/${releaseMatch[2]}`,
      };
    }
    const commitMatch = pathname.match(/^\/([^/]+\/[^/]+)\/commit\/([0-9a-f]{7,40})/i);
    if (commitMatch) {
      return {
        kind: 'pr',
        role: 'commit',
        title: cleanLabel ?? `${commitMatch[1]!.split('/')[1]}@${commitMatch[2]!.slice(0, 7)}`,
        subtitle: `Commit · ${commitMatch[1]}`,
        canonicalUrl: `https://github.com/${commitMatch[1]}/commit/${commitMatch[2]}`,
      };
    }
  }

  // GitLab Merge Request / Issue
  const mrMatch = pathname.match(/^\/(.+?)\/-\/merge_requests\/(\d+)/);
  if (mrMatch) {
    return {
      kind: 'pr',
      role: 'pr',
      title: cleanLabel ?? `${mrMatch[1]}!${mrMatch[2]}`,
      subtitle: `MR · ${host}`,
      canonicalUrl,
    };
  }
  const glIssueMatch = pathname.match(/^\/(.+?)\/-\/issues\/(\d+)/);
  if (glIssueMatch) {
    return {
      kind: 'pr',
      role: 'issue',
      title: cleanLabel ?? `${glIssueMatch[1]}#${glIssueMatch[2]}`,
      subtitle: `Issue · ${host}`,
      canonicalUrl,
    };
  }

  const compactPath = pathname && pathname !== '/' ? pathname.slice(0, 56) : '';
  return {
    kind: 'link',
    role: 'link',
    title: cleanLabel ?? (compactPath ? `${host}${compactPath}` : host),
    subtitle: host,
    canonicalUrl,
  };
}

function turnNumber(address: string): number {
  return Number.parseInt(address.split('#')[1] ?? '0', 10);
}

function chapterForTurn(turn: number, chapters: readonly Chapter[]): number | null {
  for (const ch of chapters) {
    if (turn >= turnNumber(ch.first_turn) && turn <= turnNumber(ch.last_turn)) return ch.position;
  }
  return null;
}

function needlesForItem(item: ParsedItem, extraNeedle?: string): string[] {
  const out: string[] = [];
  const push = (s: string | undefined) => {
    const clean = collapse(s ?? '').replace(/[`*~]+/g, '').slice(0, 64).trim();
    if (clean.length >= 4 && !out.includes(clean)) out.push(clean);
  };
  if (extraNeedle) push(extraNeedle);
  if (item.text.trim() !== '') {
    const firstLine = item.text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length >= 6 && !l.startsWith('```'));
    if (firstLine) push(firstLine.replace(/^#{1,6}\s+/, '').replace(/^[-*+]\s+/, ''));
  }
  return out.slice(0, 3);
}

/**
 * Passively extracts deduplicated, high-signal session resources across all turns:
 * - `artifact`: generated/cited documents, reports, screenshots, images, PDFs, videos
 * - `file`: edited/created code & config files plus files explicitly cited in prose (excludes exploratory read/ls/grep)
 * - `pr`: GitHub/GitLab PRs, Issues, Releases, Commits
 * - `link`: clean external web/docs URLs (excludes localhost probes and search redirectors)
 */
export function extractSessionResources(
  sessionAddress: string,
  chapters: readonly Chapter[],
  byTurn: Map<number, readonly ParsedItem[]>,
  sessionCwd?: string | null,
): SessionResource[] {
  const byKey = new Map<string, SessionResource>();

  const upsert = (candidate: Omit<SessionResource, 'mentions'>): void => {
    const existing = byKey.get(candidate.key);
    if (!existing) {
      byKey.set(candidate.key, { ...candidate, mentions: 1 });
      return;
    }
    const keepRole = ROLE_PRIORITY[candidate.role] >= ROLE_PRIORITY[existing.role] ? candidate.role : existing.role;
    const keepKind: SessionResourceKind = existing.kind === 'artifact' || candidate.kind === 'artifact'
      ? 'artifact'
      : existing.kind === 'pr' || candidate.kind === 'pr'
        ? 'pr'
        : candidate.kind;
    // Prefer an explicit human label over a raw host/path title.
    const existingLooksRaw = existing.url ? existing.title.includes('/') || existing.title === existing.subtitle : false;
    const candidateLooksHuman = candidate.url ? !candidate.title.includes('/') && candidate.title !== candidate.subtitle : false;
    const title = existingLooksRaw && candidateLooksHuman ? candidate.title : existing.title;
    const isNewer = candidate.turn >= existing.turn;
    byKey.set(candidate.key, {
      ...existing,
      kind: keepKind,
      role: keepRole,
      title,
      line_ref: candidate.line_ref ?? existing.line_ref,
      chapter: isNewer ? candidate.chapter : existing.chapter,
      turn: isNewer ? candidate.turn : existing.turn,
      address: isNewer ? candidate.address : existing.address,
      match_texts: isNewer && candidate.match_texts.length > 0 ? candidate.match_texts : existing.match_texts,
      mentions: existing.mentions + 1,
    });
  };

  const recordPath = (
    rawPath: string,
    role: 'new' | 'edited' | 'cited',
    fromProse: boolean,
    turn: number,
    chapter: number | null,
    item: ParsedItem,
    explicitLabel?: string,
  ): void => {
    const parsed = parseFilePathAndLine(rawPath);
    if (!parsed || !isUsefulFilePath(parsed.path, fromProse)) return;
    const resolved = resolveDisplayPaths(parsed.path, sessionCwd);
    const kind = classifyPathKind(resolved.canonicalPath);
    const key = `file:${resolved.canonicalPath.toLowerCase()}`;
    const label = explicitLabel && explicitLabel.trim().length >= 2 && !explicitLabel.includes('://')
      ? collapse(explicitLabel).slice(0, 88)
      : resolved.title;
    upsert({
      key,
      kind,
      role,
      title: label,
      subtitle: parsed.lineRef ? `${resolved.subtitle}#${parsed.lineRef}` : resolved.subtitle,
      path: resolved.canonicalPath,
      ...(parsed.lineRef ? { line_ref: parsed.lineRef } : {}),
      chapter,
      turn,
      address: `${sessionAddress}#${turn}.${item.index}`,
      match_texts: needlesForItem(item, resolved.title),
    });
  };

  const recordUrl = (
    rawUrl: string,
    turn: number,
    chapter: number | null,
    item: ParsedItem,
    explicitLabel?: string,
  ): void => {
    const parsed = cleanUrl(rawUrl);
    if (!parsed) return;
    const info = classifyUrl(parsed, explicitLabel);
    const key = `url:${info.canonicalUrl.toLowerCase()}`;
    upsert({
      key,
      kind: info.kind,
      role: info.role,
      title: info.title,
      subtitle: info.subtitle,
      url: info.canonicalUrl,
      chapter,
      turn,
      address: `${sessionAddress}#${turn}.${item.index}`,
      match_texts: needlesForItem(item, explicitLabel ?? info.title),
    });
  };

  const turns = [...byTurn.keys()].sort((a, b) => a - b);
  for (const turn of turns) {
    const chapter = chapterForTurn(turn, chapters);
    const items = byTurn.get(turn) ?? [];
    for (const item of items) {
      if (item.refused) continue;

      if (item.tool) {
        const name = item.tool.name.trim();
        if (WRITE_TOOL_RE.test(name)) {
          for (const p of extractPathFromToolInput(item.tool.input)) {
            recordPath(p, 'new', false, turn, chapter, item);
          }
          continue;
        }
        if (EDIT_TOOL_RE.test(name)) {
          for (const p of extractPathFromToolInput(item.tool.input)) {
            const role = item.tool.input.includes('*** Add File:') ? 'new' : 'edited';
            recordPath(p, role, false, turn, chapter, item);
          }
          continue;
        }
        if (IMAGE_TOOL_RE.test(name)) {
          for (const p of [...extractPathFromToolInput(item.tool.input), ...extractPathFromToolInput(item.tool.output)]) {
            recordPath(p, 'new', false, turn, chapter, item);
          }
          continue;
        }
        if (PR_TOOL_RE.test(name)) {
          const url = extractUrlFromToolInput(item.tool.input);
          if (url) recordUrl(url, turn, chapter, item);
          continue;
        }
        if (SHELL_TOOL_RE.test(name)) {
          const cmd = shellCommandFromInput(item.tool.input);
          if (/\b(?:gh\s+(?:pr|issue|release)|git\s+push)\b/i.test(cmd)) {
            const output = item.tool.output ?? '';
            for (const m of output.matchAll(BARE_URL_RE)) {
              const parsed = cleanUrl(m[0]);
              if (parsed && classifyUrl(parsed).kind === 'pr') {
                recordUrl(m[0], turn, chapter, item);
              }
            }
          }
          continue;
        }
        continue;
      }

      if (item.kind === 'user' && AUTOMATED_USER_RE.test(item.text.trim())) continue;
      if (item.kind !== 'user' && item.kind !== 'assistant') continue;
      if (item.text.trim() === '') continue;

      // Strip fenced code blocks before scanning prose so code samples don't create phantom links/paths.
      const prose = item.text.replace(/```[\s\S]*?```/g, '\n');
      const seenInItem = new Set<string>();

      for (const m of prose.matchAll(MD_LINK_RE)) {
        const label = m[1]!;
        const target = m[2]!;
        seenInItem.add(target);
        if (/^file:\/\//i.test(target)) {
          recordPath(target, 'cited', true, turn, chapter, item, label);
        } else {
          recordUrl(target, turn, chapter, item, label);
        }
      }

      for (const m of prose.matchAll(BARE_FILE_URI_RE)) {
        if (seenInItem.has(m[0])) continue;
        recordPath(m[0], 'cited', true, turn, chapter, item);
      }

      for (const m of prose.matchAll(BARE_URL_RE)) {
        if (seenInItem.has(m[0])) continue;
        recordUrl(m[0], turn, chapter, item);
      }

      for (const m of prose.matchAll(BACKTICK_PATH_RE)) {
        const token = m[1]!.trim();
        if (token.includes(' ') || token.startsWith('-') || token.startsWith('http')) continue;
        if (token.includes('/') || /\.(?:md|json|tsx?|jsx?|py|go|rs|pdf|png|jpg|webp|svg|html|csv)$/i.test(token)) {
          recordPath(token, 'cited', true, turn, chapter, item);
        }
      }
    }
  }

  return [...byKey.values()]
    .sort((a, b) => (
      b.turn - a.turn
      || b.mentions - a.mentions
      || ROLE_PRIORITY[b.role] - ROLE_PRIORITY[a.role]
      || a.title.localeCompare(b.title)
    ))
    .slice(0, MAX_SESSION_RESOURCES);
}

/**
 * Produces a concise 1-line structured signal summary for one turn to feed into `buildMapPrompt`
 * so the passive Session Map LLM sees edited files, created artifacts, PRs, user questions, commits,
 * and non-exploratory failures instead of only a bare tool count.
 */
export function extractTurnSignalSummary(
  items: readonly ParsedItem[],
  sessionCwd?: string | null,
): string | null {
  const editedFiles = new Set<string>();
  const artifacts = new Set<string>();
  const prs = new Set<string>();
  const commits: string[] = [];
  const questions: string[] = [];
  const subagents: string[] = [];
  const failures: string[] = [];

  for (const item of items) {
    if (item.refused) continue;

    if (item.tool) {
      const name = item.tool.name.trim();
      const isFailed = item.tool.status === 'failed'
        || (item.tool.exit_code !== null && item.tool.exit_code !== 0)
        || item.tool.error.trim() !== '';

      if (WRITE_TOOL_RE.test(name) || EDIT_TOOL_RE.test(name)) {
        for (const raw of extractPathFromToolInput(item.tool.input)) {
          const parsed = parseFilePathAndLine(raw);
          if (!parsed || !isUsefulFilePath(parsed.path, false)) continue;
          const display = resolveDisplayPaths(parsed.path, sessionCwd).title;
          if (classifyPathKind(parsed.path) === 'artifact') artifacts.add(display);
          else editedFiles.add(display);
        }
      } else if (IMAGE_TOOL_RE.test(name)) {
        for (const raw of [...extractPathFromToolInput(item.tool.input), ...extractPathFromToolInput(item.tool.output)]) {
          const parsed = parseFilePathAndLine(raw);
          if (parsed && isUsefulFilePath(parsed.path, false)) {
            artifacts.add(resolveDisplayPaths(parsed.path, sessionCwd).title);
          }
        }
      } else if (QUESTION_TOOL_RE.test(name)) {
        const q = extractQuestionText(item.tool.input);
        if (q) questions.push(q.slice(0, 60));
      } else if (SUBAGENT_TOOL_RE.test(name)) {
        const json = tryParseJson(item.tool.input);
        if (name.toLowerCase() !== 'swarm' || !json || json.action === 'add') {
          const role = typeof json?.Role === 'string' ? json.Role : typeof json?.title === 'string' ? json.title : '';
          if (role.trim()) subagents.push(collapse(role).slice(0, 40));
        }
      } else if (SHELL_TOOL_RE.test(name)) {
        const cmd = shellCommandFromInput(item.tool.input);
        const commitMsg = cmd.match(/git\s+commit\b.*?-m\s+["']([^"']{3,70})["']/i)?.[1];
        if (commitMsg && !isFailed) commits.push(collapse(commitMsg));
        if (/\b(?:gh\s+(?:pr|issue|release)|git\s+push)\b/i.test(cmd)) {
          for (const m of (item.tool.output ?? '').matchAll(BARE_URL_RE)) {
            const parsed = cleanUrl(m[0]);
            if (parsed) {
              const info = classifyUrl(parsed);
              if (info.kind === 'pr') prs.add(info.title);
            }
          }
        }
        if (isFailed && !/terminated by signal|canceled/i.test(item.tool.error + ' ' + item.tool.output)) {
          const err = item.tool.error.trim();
          const detail = err && !/^tool call failed\.?$/i.test(err) ? collapse(err).slice(0, 50) : cmd.slice(0, 50);
          if (detail) failures.push(detail);
        }
      } else if (PR_TOOL_RE.test(name)) {
        const url = extractUrlFromToolInput(item.tool.input);
        if (url) {
          const parsed = cleanUrl(url);
          if (parsed) prs.add(classifyUrl(parsed).title);
        }
      } else if (isFailed) {
        const err = collapse(item.tool.error).slice(0, 50);
        if (err && !/^tool call failed\.?$/i.test(err)) failures.push(`${name}: ${err}`);
      }
      continue;
    }

    if ((item.kind === 'user' || item.kind === 'assistant') && item.text.trim() !== '') {
      if (item.kind === 'user' && AUTOMATED_USER_RE.test(item.text.trim())) continue;
      for (const m of item.text.matchAll(BARE_URL_RE)) {
        const parsed = cleanUrl(m[0]);
        if (parsed) {
          const info = classifyUrl(parsed);
          if (info.kind === 'pr') prs.add(info.title);
        }
      }
    }
  }

  const parts: string[] = [];
  const fmtList = (label: string, list: readonly string[]): void => {
    if (list.length === 0) return;
    const head = list.slice(0, MAX_SIGNAL_ITEMS).join('、');
    const rest = list.length > MAX_SIGNAL_ITEMS ? ` 等 ${list.length} 项` : '';
    parts.push(`${label}：${head}${rest}`);
  };

  fmtList('产物', [...artifacts]);
  fmtList('改动文件', [...editedFiles]);
  fmtList('PR/发布', [...prs]);
  fmtList('提交', commits);
  fmtList('向用户确认', questions);
  fmtList('子代理', subagents);
  fmtList('报错', failures);

  return parts.length > 0 ? parts.join(' · ').slice(0, 260) : null;
}
