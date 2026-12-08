#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_SLUG = 'yiju-zhao/paseo-session-weaver';
const REGISTRY_ENTRY = 'yiju-zhao/session-weaver';
const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
] as const;

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/;
const CONVENTIONAL_RE = /^(feat|fix|perf|refactor|docs|chore|ci|test|build|style|revert)(?:\(([^)]+)\))?(!)?:\s*(.+)$/;
const RELEASABLE_TYPES = new Set(['feat', 'fix', 'perf', 'refactor', 'revert']);

export type RawCommit = {
  sha?: string;
  subject: string;
  body?: string;
};

export type ParsedCommit = {
  sha: string;
  type: string;
  scope: string | null;
  breaking: boolean;
  description: string;
  subject: string;
  releasable: boolean;
};

/** Parses `X.Y.Z` into numeric parts. */
export function parseSemver(version: string): { major: number; minor: number; patch: number } {
  const clean = String(version).trim().replace(/^v/, '');
  const match = SEMVER_RE.exec(clean);
  if (!match) throw new Error(`Invalid semantic version: "${version}"`);
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

/** Increments `current` by `major`, `minor`, `patch`, or validates an explicit `X.Y.Z` version. */
export function bumpSemver(current: string, bump: string): string {
  const cleanOverride = bump.replace(/^v/, '');
  if (SEMVER_RE.test(cleanOverride)) {
    return cleanOverride;
  }
  const { major, minor, patch } = parseSemver(current);
  if (bump === 'major') return `${major + 1}.0.0`;
  if (bump === 'minor') return `${major}.${minor + 1}.0`;
  if (bump === 'patch') return `${major}.${minor}.${patch + 1}`;
  throw new Error(`Unsupported bump level: "${bump}" (expected auto, patch, minor, major, or X.Y.Z)`);
}

/** Parses a Conventional Commit subject + body into structured release metadata. */
export function parseConventionalCommit(commit: RawCommit): ParsedCommit {
  const subject = String(commit.subject ?? '').trim();
  const body = String(commit.body ?? '');
  const match = CONVENTIONAL_RE.exec(subject);
  const breakingInBody = /^BREAKING[ -]CHANGE:/m.test(body);
  if (!match) {
    return {
      sha: commit.sha ?? '',
      type: 'other',
      scope: null,
      breaking: breakingInBody,
      description: subject,
      subject,
      releasable: false,
    };
  }
  const [, type, rawScope, bang, description] = match;
  const scope = rawScope ?? null;
  const isReleaseCommit = type === 'chore' && scope === 'release';
  return {
    sha: commit.sha ?? '',
    type: type!,
    scope,
    breaking: Boolean(bang) || breakingInBody,
    description: description!.trim(),
    subject,
    releasable: !isReleaseCommit && (Boolean(bang) || breakingInBody || RELEASABLE_TYPES.has(type!)),
  };
}

/**
 * Computes the next semantic version from commits since the previous release tag.
 * Returns `null` in `auto` mode when there are no releasable commits (e.g. only `ci:` or `chore:` commits).
 */
export function computeNextVersion(currentVersion: string, commits: readonly RawCommit[], bump = 'auto'): string | null {
  const parsed = commits.map(parseConventionalCommit);
  const releasable = parsed.filter((c) => c.releasable);
  if (bump !== 'auto') {
    return bumpSemver(currentVersion, bump);
  }
  if (releasable.length === 0) return null;
  const { major } = parseSemver(currentVersion);
  const hasBreaking = releasable.some((c) => c.breaking);
  if (hasBreaking) {
    return bumpSemver(currentVersion, major === 0 ? 'minor' : 'major');
  }
  return bumpSemver(currentVersion, 'patch');
}

/** Formats a Date as `December 8, 2026` to match `plugin/shared/changelog.ts` (`parseChangelogDate`). */
export function formatChangelogDate(date: Date = new Date()): string {
  return `${MONTHS[date.getUTCMonth()]} ${date.getUTCDate()}, ${date.getUTCFullYear()}`;
}

function capitalize(text: string): string {
  if (!text) return text;
  return text[0]!.toUpperCase() + text.slice(1);
}

function summarizeHeadline(releasableCommits: readonly ParsedCommit[], fallbackTitle?: string): string {
  if (fallbackTitle && fallbackTitle.trim()) return fallbackTitle.trim();
  if (releasableCommits.length === 1) {
    const first = releasableCommits[0]!;
    const clean = first.description.replace(/\s*\(#\d+\)\s*$/, '').trim();
    return capitalize(clean).slice(0, 80);
  }
  const hasFeat = releasableCommits.some((c) => c.type === 'feat');
  const hasFix = releasableCommits.some((c) => c.type === 'fix');
  if (hasFeat && hasFix) return 'Features & Fixes';
  if (hasFeat) return 'New Features & Improvements';
  if (hasFix) return 'Bug Fixes & Reliability Improvements';
  return 'Maintenance & Improvements';
}

function formatBullet(commit: ParsedCommit): string {
  const clean = capitalize(commit.description.replace(/\.$/, '').trim());
  if (commit.scope) {
    return `- **${commit.scope}**: ${clean}.`;
  }
  const label = commit.type === 'feat' ? 'Feature'
    : commit.type === 'fix' ? 'Fix'
    : commit.type === 'perf' ? 'Performance'
    : commit.type === 'refactor' ? 'Refactor'
    : 'Change';
  return `- **${label}**: ${clean}.`;
}

/** Builds a `plugin/CHANGELOG.md` entry compatible with `plugin/shared/changelog.ts` (`parseChangelog`). */
export function buildChangelogSection(input: {
  version: string;
  date?: Date;
  title?: string;
  commits: readonly RawCommit[];
}): { title: string; markdown: string; bullets: string[] } {
  const { version, date = new Date(), title, commits } = input;
  const parsed = commits.map(parseConventionalCommit);
  const chosen = parsed.filter((c) => c.releasable);
  const effective = chosen.length > 0 ? chosen : parsed.filter((c) => !(c.type === 'chore' && c.scope === 'release'));
  const headline = summarizeHeadline(effective, title);
  const bullets = effective.length > 0
    ? effective.map(formatBullet)
    : ['- Maintenance update and version synchronization.'];
  return {
    title: headline,
    markdown: `**${formatChangelogDate(date)} · v${version} — ${headline}**\n\n${bullets.join('\n')}`,
    bullets,
  };
}

/**
 * Extracts a single version's heading, title, date, and markdown body from `plugin/CHANGELOG.md`.
 * Keeps edited Release PR prose as the single source of truth for GitHub Releases and Registry submissions.
 */
export function extractReleaseNotes(changelogRaw: string, version: string): {
  version: string;
  tag: string;
  date: string | null;
  title: string | null;
  body: string;
} {
  const cleanVersion = String(version).replace(/^v/, '');
  const lines = changelogRaw.replace(/\r\n/g, '\n').split('\n');
  const targetHeading = new RegExp(`^\\*\\*([^·*]+?)\\s*·\\s*v?${cleanVersion.replace(/\./g, '\\.')}(?:\\s*[—–-]\\s*(.+?))?\\*\\*$`);
  const anyHeading = /^\*\*.+\*\*$/;

  let start = -1;
  let date: string | null = null;
  let title: string | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    const match = targetHeading.exec(lines[i]!.trim());
    if (match) {
      start = i;
      date = match[1]!.trim();
      title = match[2]?.trim() || null;
      break;
    }
  }
  if (start === -1) {
    throw new Error(`Could not find v${cleanVersion} section in plugin/CHANGELOG.md`);
  }
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (anyHeading.test(lines[i]!.trim())) {
      end = i;
      break;
    }
  }
  const bodyLines = lines.slice(start + 1, end);
  while (bodyLines.length > 0 && bodyLines[0]!.trim() === '') bodyLines.shift();
  while (bodyLines.length > 0 && bodyLines.at(-1)!.trim() === '') bodyLines.pop();
  return {
    version: cleanVersion,
    tag: `v${cleanVersion}`,
    date,
    title,
    body: bodyLines.join('\n'),
  };
}

/** Updates top-level `"version"` (and `packages[""].version` for lockfiles) in-place without reformatting the file. */
function patchJsonVersion(raw: string, nextVersion: string, isLockfile: boolean): string {
  let updated = raw.replace(/("version"\s*:\s*")([^"]+)(")/, `$1${nextVersion}$3`);
  if (isLockfile) {
    updated = updated.replace(
      /("packages"\s*:\s*\{\s*""\s*:\s*\{[\s\S]*?"version"\s*:\s*")([^"]+)(")/,
      `$1${nextVersion}$3`,
    );
  }
  const parsed = JSON.parse(updated) as { version?: string; packages?: Record<string, { version?: string }> };
  if (parsed.version !== nextVersion) {
    throw new Error(`Failed to update top-level version to ${nextVersion}`);
  }
  if (isLockfile && parsed.packages?.['']?.version !== nextVersion) {
    throw new Error(`Failed to update lockfile packages[""].version to ${nextVersion}`);
  }
  return updated;
}

/**
 * Prepends (or replaces an existing draft of) a version section in `plugin/CHANGELOG.md` idempotently.
 */
export function upsertChangelogSection(changelogRaw: string, version: string, sectionMarkdown: string): string {
  const cleanVersion = String(version).replace(/^v/, '');
  const normalized = changelogRaw.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const existingRe = new RegExp(`^\\*\\*[^*]+·\\s*v?${cleanVersion.replace(/\./g, '\\.')}(?:\\s*[—–-]|\\*\\*)`);
  const anyHeading = /^\*\*.+\*\*$/;

  if (existingRe.test(lines[0]?.trim() ?? '')) {
    let nextHeading = lines.length;
    for (let i = 1; i < lines.length; i += 1) {
      if (anyHeading.test(lines[i]!.trim())) {
        nextHeading = i;
        break;
      }
    }
    const rest = lines.slice(nextHeading).join('\n').replace(/^\n+/, '');
    return `${sectionMarkdown.trim()}\n\n${rest}`;
  }
  return `${sectionMarkdown.trim()}\n\n${normalized.replace(/^\n+/, '')}`;
}

/** Synchronizes all 7 versioned files in the repository to pass `plugin/tests/release-policy.test.ts`. */
export function applyVersionBump(repoRoot: string, input: { version: string; sectionMarkdown: string }): void {
  const cleanVersion = String(input.version).replace(/^v/, '');
  parseSemver(cleanVersion);

  const jsonTargets = [
    { rel: 'package.json', lockfile: false },
    { rel: 'package-lock.json', lockfile: true },
    { rel: 'plugin/package.json', lockfile: false },
    { rel: 'plugin/package-lock.json', lockfile: true },
  ];
  for (const target of jsonTargets) {
    const full = resolve(repoRoot, target.rel);
    const raw = readFileSync(full, 'utf8');
    writeFileSync(full, patchJsonVersion(raw, cleanVersion, target.lockfile));
  }

  for (const rel of ['README.md', 'README-zh.md']) {
    const full = resolve(repoRoot, rel);
    const raw = readFileSync(full, 'utf8');
    const next = raw.replace(/--ref v\d+\.\d+\.\d+/g, `--ref v${cleanVersion}`);
    if (!next.includes(`--ref v${cleanVersion}`)) {
      throw new Error(`Expected "--ref vX.Y.Z" install command in ${rel}`);
    }
    writeFileSync(full, next);
  }

  const changelogPath = resolve(repoRoot, 'plugin/CHANGELOG.md');
  const currentChangelog = readFileSync(changelogPath, 'utf8');
  writeFileSync(changelogPath, upsertChangelogSection(currentChangelog, cleanVersion, input.sectionMarkdown));
}

/** Builds the Paseo Plugin Registry (`getpaseo/plugins`) submission issue title & body. */
export function buildRegistrySubmission(input: {
  version: string;
  prevVersion?: string | null;
  commitSha: string;
  notesBody: string;
}): { title: string; body: string } {
  const clean = String(input.version).replace(/^v/, '');
  const prev = input.prevVersion ? String(input.prevVersion).replace(/^v/, '') : null;
  const fromLine = prev ? `from \`v${prev}\` to \`v${clean}\`` : `to \`v${clean}\``;
  return {
    title: `Update Session Weaver (${REGISTRY_ENTRY}) to v${clean}`,
    body: [
      '### Source',
      '',
      `https://github.com/${REPO_SLUG}/tree/v${clean}/plugin`,
      '',
      '### Categories',
      '',
      '- [ ] Daemon management',
      '- [ ] Themes',
      '- [ ] Providers',
      '- [x] Orchestration',
      '- [ ] Git',
      '- [x] Workspaces',
      '- [x] Sidebar',
      '- [ ] Extras',
      '- [ ] Utils',
      '',
      '### Additional context',
      '',
      `- Automated release update for existing registry entry \`${REGISTRY_ENTRY}\` (${fromLine}, tag \`v${clean}\`, commit \`${input.commitSha}\`).`,
      '- Both root and `plugin/` `package.json` / `package-lock.json` versions are synchronized and verified via `npm ci --omit=dev --ignore-scripts --dry-run`, `release-policy.test.ts`, full root + plugin test suites, compat tests, and `npm run build` in GitHub Actions CI.',
      '- Summary of changes:',
      input.notesBody
        .split('\n')
        .map((line) => (line.trim() ? `  ${line}` : ''))
        .join('\n'),
      '',
    ].join('\n'),
  };
}

// ---- git helpers & CLI ---------------------------------------------------------------------------------------------

function git(repoRoot: string, args: string[]): string {
  return execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).trim();
}

function listTags(repoRoot: string): string[] {
  const raw = git(repoRoot, ['tag', '--list', 'v*', '--sort=-v:refname']);
  return raw ? raw.split('\n').filter((tag) => /^v\d+\.\d+\.\d+$/.test(tag)) : [];
}

function readCommitsSince(repoRoot: string, baseTag: string | null): RawCommit[] {
  const range = baseTag ? `${baseTag}..HEAD` : 'HEAD';
  const raw = git(repoRoot, ['log', '--no-merges', '--format=%H%x1f%s%x1f%b%x1e', range]);
  if (!raw) return [];
  return raw
    .split('\x1e')
    .map((chunk) => chunk.trim())
    .filter(Boolean)
    .map((entry) => {
      const [sha = '', subject = '', body = ''] = entry.split('\x1f');
      return { sha: sha.trim(), subject: subject.trim(), body: body.trim() };
    });
}

function parseArgs(argv: readonly string[]): {
  command: string;
  bump: string;
  title: string;
  version: string;
  commit: string;
} {
  const opts = { command: argv[0] ?? 'plan', bump: 'auto', title: '', version: '', commit: '' };
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--bump' && argv[i + 1]) opts.bump = argv[++i]!;
    else if (arg === '--title' && argv[i + 1]) opts.title = argv[++i]!;
    else if (arg === '--version' && argv[i + 1]) opts.version = argv[++i]!;
    else if (arg === '--commit' && argv[i + 1]) opts.commit = argv[++i]!;
  }
  return opts;
}

function runCli(): void {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const opts = parseArgs(process.argv.slice(2));
  const pkg = JSON.parse(readFileSync(resolve(repoRoot, 'package.json'), 'utf8')) as { version: string };
  const currentVersion = pkg.version;
  const tags = listTags(repoRoot);
  const latestTag = tags[0] ?? null;

  if (opts.command === 'plan' || opts.command === 'prepare') {
    const commits = readCommitsSince(repoRoot, latestTag);
    const nextVersion = computeNextVersion(currentVersion, commits, opts.bump);
    if (!nextVersion) {
      console.log(JSON.stringify({
        shouldRelease: false,
        currentVersion,
        latestTag,
        nextVersion: null,
        commitCount: commits.length,
      }, null, 2));
      return;
    }
    const section = buildChangelogSection({
      version: nextVersion,
      date: new Date(),
      title: opts.title || undefined,
      commits,
    });
    if (opts.command === 'prepare') {
      applyVersionBump(repoRoot, { version: nextVersion, sectionMarkdown: section.markdown });
    }
    console.log(JSON.stringify({
      shouldRelease: true,
      currentVersion,
      latestTag,
      nextVersion,
      tag: `v${nextVersion}`,
      title: section.title,
      sectionMarkdown: section.markdown,
      commitCount: commits.length,
    }, null, 2));
    return;
  }

  if (opts.command === 'notes') {
    const version = (opts.version || currentVersion).replace(/^v/, '');
    const changelogRaw = readFileSync(resolve(repoRoot, 'plugin/CHANGELOG.md'), 'utf8');
    const extracted = extractReleaseNotes(changelogRaw, version);
    const prevTag = tags.find((tag) => tag !== extracted.tag) ?? null;
    const commitSha = opts.commit || git(repoRoot, ['rev-parse', 'HEAD']);
    const releaseTitle = extracted.title ? `${extracted.tag} — ${extracted.title}` : extracted.tag;
    const compareLine = prevTag
      ? `\n\n**Full Changelog**: https://github.com/${REPO_SLUG}/compare/${prevTag}...${extracted.tag}`
      : '';
    const releaseBody = `## What's Changed\n\n${extracted.body}${compareLine}`;
    const registry = buildRegistrySubmission({
      version: extracted.version,
      prevVersion: prevTag,
      commitSha,
      notesBody: extracted.body,
    });
    console.log(JSON.stringify({
      version: extracted.version,
      tag: extracted.tag,
      prevTag,
      commitSha,
      releaseTitle,
      releaseBody,
      registryTitle: registry.title,
      registryBody: registry.body,
    }, null, 2));
    return;
  }

  throw new Error(`Unknown command "${opts.command}". Expected plan, prepare, or notes.`);
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : '';
if (invokedPath === fileURLToPath(import.meta.url)) {
  runCli();
}
