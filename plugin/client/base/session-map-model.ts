import type { RpcOutput } from '@getpaseo/plugin';

import { localTime } from '../../../src/shared/board-time.ts';
import type { baseSessionMap } from '../../shared/base.ts';

// Pure Session Map domain model: contract types, timestamp/turn formatting, topic palette & tree topology,
// outline node assembly, signal-first key moments, resources filtering, and reweave/regroup state machines.

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

export const REWEAVE_POLL_INTERVAL_MS = 3_500;
export const WEAVING_POLL_INTERVAL_MS = 4_000;
export const REWEAVE_TIMEOUT_MS = 180_000;
/** Show the Regroup button in the Outline header once a session accumulates at least this many Level-1 chapters. */
export const REGROUP_UI_MIN_CHAPTERS = 8;
/** Proactively highlight Regroup with a dismissible hint bar once a session grows past this many Level-1 chapters. */
export const REGROUP_RECOMMEND_CHAPTERS = 24;

/**
 * Eight rich, high-contrast hues assigned in order of first appearance within a session, engineered for
 * crisp white label text (`#ffffff`) across both light and dark Paseo themes without hash collisions.
 */
export const CHAPTER_TAG_PALETTE = [
  '#4f6ef7',
  '#0f8f66',
  '#c97214',
  '#7c5ce0',
  '#cf4877',
  '#0e8599',
  '#cf5c36',
  '#5c6b82',
] as const;

export type SessionMap = NonNullable<Extract<RpcOutput<typeof baseSessionMap>, { value: unknown }>['value']>;
export type Chapter = SessionMap['chapters'][number];
export type MomentKind = Chapter['key_moments'][number]['kind'];
export type SessionNodeKind = NonNullable<SessionMap['nodes']>[number]['kind'];
export type RoadmapChildKind = SessionNodeKind | 'summary';

/** Minimal key-moment shape used when falling back on maps with no raw turn items stored. */
export type MapMoment = { kind: MomentKind; text: string; turn: string };

/** Minimal chapter shape used by pure Session map display helpers. */
export type MapChapter = {
  position: number;
  tag?: string | null;
  title: string;
  asked: { text: string };
  outcome: { text: string };
  key_moments: readonly MapMoment[];
  first_turn: string;
  last_turn: string;
  closed: boolean;
};

export type ChapterTopic = {
  key: string;
  label: string;
  color: string;
  count: number;
};

/** Server-extracted item-level node belonging to a chapter (or live unmapped turn when `chapter === null`). */
export type SessionNode = {
  key: string;
  chapter: number | null;
  kind: SessionNodeKind;
  status?: 'ok' | 'failed';
  text: string;
  turn: number;
  address: string;
  match_texts: readonly string[];
};

/** One Level-3 item anchor inside a Level-2 turn group, jumping directly to its item/turn inside Paseo chat. */
export type RoadmapChild = {
  key: string;
  kind: RoadmapChildKind;
  status?: 'ok' | 'failed';
  text: string;
  turn: number;
  address: string;
  matchTexts: readonly string[];
};

/** One LLM-generated high-level header for a single turn. */
export type TurnHeader = {
  turn: number;
  title: string;
};

/** One Level-2 turn header inside a Level-1 chapter, expanding to show that turn's Level-3 item anchors. */
export type TurnGroup = {
  key: string;
  turn: number;
  title: string;
  items: RoadmapChild[];
};

export type ReweaveWeavingMode = 'auto' | 'on_demand' | 'paused';
export type ReweaveNote = 'weaving' | 'paused' | null;

export type ReweaveState =
  | { status: 'idle' }
  | { status: 'paused' }
  | { status: 'weaving'; baselineSignature: string; sawEmpty: boolean; startedAt: number };

export const IDLE_REWEAVE_STATE: ReweaveState = { status: 'idle' };

export type RegroupState =
  | { status: 'idle' }
  | { status: 'paused' }
  | { status: 'regrouping'; baselineSignature: string; baselineCount: number; startedAt: number }
  | { status: 'done'; fromCount: number; toCount: number };

export const IDLE_REGROUP_STATE: RegroupState = { status: 'idle' };

export const shouldShowRegroupButton = (chapterCount: number): boolean => chapterCount >= REGROUP_UI_MIN_CHAPTERS;
export const shouldHighlightRegroup = (chapterCount: number): boolean => chapterCount >= REGROUP_RECOMMEND_CHAPTERS;

export type ReweaveChapterSnapshot = Pick<MapChapter, 'position' | 'tag' | 'title' | 'last_turn'>;

/** Canonical lookup key for a chapter topic tag (`null` when absent or blank). */
export function normalizeTopicKey(tag: string | null | undefined): string | null {
  if (!tag) return null;
  const trimmed = tag.trim();
  return trimmed === '' ? null : trimmed.toLowerCase();
}

/**
 * Collects unique session-scoped chapter topics in order of first appearance, assigning each a distinct color from
 * `CHAPTER_TAG_PALETTE` and counting how many chapters belong to it.
 */
export function collectChapterTopics(chapters: ReadonlyArray<{ tag?: string | null }>): ChapterTopic[] {
  const byKey = new Map<string, ChapterTopic>();
  const ordered: ChapterTopic[] = [];
  for (const chapter of chapters) {
    const key = normalizeTopicKey(chapter.tag);
    if (key === null) continue;
    const existing = byKey.get(key);
    if (existing) {
      existing.count += 1;
      continue;
    }
    const topic: ChapterTopic = {
      key,
      label: chapter.tag!.trim(),
      color: CHAPTER_TAG_PALETTE[ordered.length % CHAPTER_TAG_PALETTE.length]!,
      count: 1,
    };
    byKey.set(key, topic);
    ordered.push(topic);
  }
  return ordered;
}

/** Resolves a chapter's topic metadata (label + session palette color) from the session's collected topics. */
export function chapterTopicOf(tag: string | null | undefined, topics: readonly ChapterTopic[]): ChapterTopic | undefined {
  const key = normalizeTopicKey(tag);
  if (key === null) return undefined;
  return topics.find((topic) => topic.key === key);
}

/** Filters chapter groups to one selected topic key, or returns all groups when `selectedKey` is null. */
export function filterChaptersByTopic<T extends { chapter: { tag?: string | null } }>(
  groups: readonly T[],
  selectedKey: string | null,
): readonly T[] {
  if (selectedKey === null) return groups;
  return groups.filter((group) => normalizeTopicKey(group.chapter.tag) === selectedKey);
}

/** A moment in the reader's time zone (`28 Nov 09:15`, with the year only when it differs from `now`). */
export function stamp(at: string, now: number): string {
  const date = new Date(at);
  const year = date.getFullYear() === new Date(now).getFullYear() ? '' : ' ' + date.getFullYear();
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  return `${date.getDate()} ${MONTHS[date.getMonth()]}${year} ${hours}:${minutes}`;
}

/**
 * When a chapter ran: `28 Nov 09:15–17:30`, `22 Nov 11:05–24 Nov 16:20` across days, `30 Nov 09:40–now` while open.
 * Returns `null` when its first turn has no timestamp.
 */
export function timeSpan(startedAt: string | null, endedAt: string | null, isOpen: boolean, now: number): string | null {
  if (startedAt === null) return null;
  const start = stamp(startedAt, now);
  if (isOpen) return start + '–now';
  const end = endedAt === null ? start : stamp(endedAt, now);
  if (end === start) return start;
  const startDay = start.slice(0, start.lastIndexOf(' '));
  const endDay = end.slice(0, end.lastIndexOf(' '));
  return start + '–' + (endDay === startDay ? end.slice(end.lastIndexOf(' ') + 1) : end);
}

/** The number of the turn an address names: `44` for `s:9e3779b1#44` or `s:9e3779b1@studio#44.2`. */
export const turnOf = (address: string): number => Number.parseInt(address.split('#')[1], 10);

/** The turns a chapter covers: `turns 40–52`, or `turn 9` when it is one. */
export function turnSpan(firstTurn: string, lastTurn: string): string {
  const [first, last] = [turnOf(firstTurn), turnOf(lastTurn)];
  return first === last ? `turn ${first}` : `turns ${first}–${last}`;
}

/** Compact turn span for a roadmap chapter row: `t40–52`, or `t9` when it is a single turn. */
export function shortTurnSpan(firstTurn: string, lastTurn: string): string {
  const [first, last] = [turnOf(firstTurn), turnOf(lastTurn)];
  return first === last ? `t${first}` : `t${first}–${last}`;
}

function toChild(node: SessionNode): RoadmapChild {
  return {
    key: node.key,
    kind: node.kind,
    ...(node.status ? { status: node.status } : {}),
    text: node.text,
    turn: node.turn,
    address: node.address,
    matchTexts: node.match_texts,
  };
}

/**
 * Derives the item-level child nodes shown under a chapter in the Session map outline.
 * Prefers server-extracted item-level nodes, falling back to `key_moments` or a single summary node.
 */
export function roadmapChildren(chapter: MapChapter, sessionNodes: readonly SessionNode[] = []): RoadmapChild[] {
  const extracted = sessionNodes.filter((node) => node.chapter === chapter.position);
  if (extracted.length > 0) return extracted.map(toChild);

  if (chapter.key_moments.length > 0) {
    return chapter.key_moments.flatMap((moment, index) => {
      const text = moment.text.trim();
      if (text === '') return [];
      const isFailure = moment.kind === 'failure';
      return [{
        key: `${chapter.position}/${index}`,
        kind: isFailure ? 'tool' : 'output',
        ...(isFailure ? { status: 'failed' as const } : {}),
        text,
        turn: turnOf(moment.turn),
        address: moment.turn,
        matchTexts: [],
      }];
    });
  }
  const outcome = chapter.outcome.text.trim();
  if (outcome !== '') {
    return [{
      key: `${chapter.position}/summary`,
      kind: 'summary',
      text: outcome,
      turn: turnOf(chapter.last_turn),
      address: chapter.last_turn,
      matchTexts: [],
    }];
  }
  const asked = chapter.asked.text.trim();
  if (asked !== '') {
    return [{
      key: `${chapter.position}/summary`,
      kind: 'summary',
      text: asked,
      turn: turnOf(chapter.first_turn),
      address: chapter.first_turn,
      matchTexts: [],
    }];
  }
  return [];
}

/** Live item-level nodes from recent turns that arrived after the last closed chapter (or before any chapter exists). */
export function liveRoadmapChildren(sessionNodes: readonly SessionNode[] = []): RoadmapChild[] {
  return sessionNodes.filter((node) => node.chapter === null).map(toChild);
}

/**
 * Groups a chapter's Level-3 item anchors into chronological Level-2 turn headers (`t<N>`).
 * Prefers the LLM-synthesized high-level turn header when available, falling back to the turn's
 * user prompt, primary output, or first item while a new turn awaits summarization.
 */
export function groupByTurn(
  children: readonly RoadmapChild[],
  turnHeaders: readonly TurnHeader[] = [],
): TurnGroup[] {
  const headerByTurn = new Map<number, string>();
  for (const entry of turnHeaders) {
    const trimmed = entry.title.trim();
    if (trimmed !== '') headerByTurn.set(entry.turn, trimmed);
  }
  const byTurn = new Map<number, RoadmapChild[]>();
  const order: number[] = [];
  for (const child of children) {
    let bucket = byTurn.get(child.turn);
    if (!bucket) {
      bucket = [];
      byTurn.set(child.turn, bucket);
      order.push(child.turn);
    }
    bucket.push(child);
  }
  return order.map((turn) => {
    const items = byTurn.get(turn)!;
    const lead = items.find((item) => item.kind === 'user')
      ?? items.find((item) => item.kind === 'output')
      ?? items[0]!;
    return {
      key: `turn/${turn}`,
      turn,
      title: headerByTurn.get(turn) ?? lead.text,
      items,
    };
  });
}

/** Stable fingerprint of a session's chapters used to detect when a background reweave produces fresh output. */
export function chaptersSignature(chapters: readonly ReweaveChapterSnapshot[]): string {
  return chapters
    .map((chapter) => `${chapter.position}:${chapter.tag ?? ''}:${chapter.title}:${chapter.last_turn}`)
    .join('|');
}

/** Transitions the reweave state machine after the server accepts a `reweave` RPC. */
export function startReweave(
  weavingMode: ReweaveWeavingMode | undefined,
  baselineSignature: string,
  now: number,
): ReweaveState {
  if (weavingMode === 'paused') return { status: 'paused' };
  return { status: 'weaving', baselineSignature, sawEmpty: false, startedAt: now };
}

/**
 * Advances an active reweave state when fresh chapter data or a poll tick arrives:
 * records an empty intermediate wipe (`sawEmpty`), clears back to `idle` once rebuilt chapters appear,
 * or stops polling after `timeoutMs` so a stalled/identical reweave never polls indefinitely.
 */
export function advanceReweave(
  state: ReweaveState,
  chapters: readonly ReweaveChapterSnapshot[],
  now: number,
  timeoutMs: number = REWEAVE_TIMEOUT_MS,
): ReweaveState {
  if (state.status !== 'weaving') return state;
  if (now - state.startedAt >= timeoutMs) return IDLE_REWEAVE_STATE;
  if (chapters.length === 0) {
    return state.sawEmpty ? state : { ...state, sawEmpty: true };
  }
  if (state.sawEmpty || chaptersSignature(chapters) !== state.baselineSignature) {
    return IDLE_REWEAVE_STATE;
  }
  return state;
}

/** Derives the user-visible reweave status banner note from the state machine. */
export function reweaveNoteOf(state: ReweaveState): ReweaveNote {
  if (state.status === 'idle') return null;
  return state.status;
}

/** Transitions the regroup state machine after the server accepts a `regroup` RPC. */
export function startRegroup(
  weavingMode: ReweaveWeavingMode | undefined,
  baselineSignature: string,
  baselineCount: number,
  now: number,
): RegroupState {
  if (weavingMode === 'paused') return { status: 'paused' };
  return { status: 'regrouping', baselineSignature, baselineCount, startedAt: now };
}

/**
 * Advances an active non-destructive regroup state when fresh chapters arrive, a poll tick fires, or weaving reports
 * a failure. Transitions to `done` with `fromCount -> toCount` once the chapter list compresses cleanly.
 */
export function advanceRegroup(
  state: RegroupState,
  chapters: readonly ReweaveChapterSnapshot[],
  now: number,
  weavingState?: SessionMapWeaving['state'],
  timeoutMs: number = REWEAVE_TIMEOUT_MS,
): RegroupState {
  if (state.status !== 'regrouping') return state;
  if (weavingState === 'failed' || now - state.startedAt >= timeoutMs) return IDLE_REGROUP_STATE;
  if (chapters.length > 0 && chaptersSignature(chapters) !== state.baselineSignature) {
    return chapters.length < state.baselineCount
      ? { status: 'done', fromCount: state.baselineCount, toCount: chapters.length }
      : IDLE_REGROUP_STATE;
  }
  return state;
}

export type SessionMapWeaving = NonNullable<SessionMap['weaving']>;
export type SessionMapWeavingAction = 'weave' | 'retry' | 'resume' | 'resume_host' | 'open_models' | 'open_sync' | 'open_projects';

export type SessionMapWeavingNotice = {
  state: SessionMapWeaving['state'];
  tone: 'muted' | 'accent' | 'warning';
  title: string;
  detail: string;
  pausedHost?: string;
  action?: { kind: SessionMapWeavingAction; label: string };
  shouldPoll: boolean;
};

function concisePauseCause(reason: string | null | undefined): string | null {
  if (!reason) return null;
  const trimmed = reason.trim();
  if (!trimmed) return null;
  if (/限流|429|rate_limit/i.test(trimmed)) return 'Rate limited (429)';
  if (/过载|529|overloaded/i.test(trimmed)) return 'Model overloaded (529)';
  if (/鉴权|auth|token/i.test(trimmed)) return 'Auth expired';
  return trimmed.replace(/[，,]\s*\d{4}-\d{2}-\d{2}T[\d:]+Z\s*恢复$/, '').trim() || null;
}

function compactError(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const oneLine = raw.replace(/\s+/g, ' ').trim();
  if (!oneLine) return null;
  return oneLine.length > 160 ? oneLine.slice(0, 159).trimEnd() + '…' : oneLine;
}

/**
 * Turns `SessionMap.weaving` into a clear, actionable status notice for the Session Map panel so users
 * immediately see whether a map is actively weaving, queued, paused, cooling down, failed, or waiting
 * on history import rather than staring at a static "No map yet".
 */
export function summarizeSessionMapWeaving(
  map: Pick<SessionMap, 'chapters' | 'turns' | 'weaving'>,
  now: Date = new Date(),
): SessionMapWeavingNotice | null {
  const weaving = map.weaving;
  if (!weaving || weaving.state === 'ready') return null;
  const hasChapters = map.chapters.length > 0;

  switch (weaving.state) {
    case 'weaving':
      return {
        state: 'weaving',
        tone: 'accent',
        title: 'Weaving session map…',
        detail: hasChapters
          ? 'Updating chapters with your latest turns…'
          : 'Building overview and chapters for this session. They appear here automatically.',
        shouldPoll: true,
      };
    case 'queued':
      return {
        state: 'queued',
        tone: 'accent',
        title: 'Queued for weaving…',
        detail: (weaving.ahead ?? 0) > 0
          ? 'Finishing the current analysis call — this session is next.'
          : 'Starting Session Map weaving shortly…',
        shouldPoll: true,
      };
    case 'model_disabled':
      return {
        state: 'model_disabled',
        tone: 'warning',
        title: 'Analysis model disabled',
        detail: 'Enable a model provider in Settings → Models so Session Weaver can build Session Maps.',
        action: { kind: 'open_models', label: 'Open Models' },
        shouldPoll: false,
      };
    case 'paused': {
      const pausedHost = weaving.reason?.startsWith('host:') ? weaving.reason.slice(5).trim() : '';
      if (pausedHost) {
        return {
          state: 'paused',
          tone: 'warning',
          title: `Weaving paused for ${pausedHost}`,
          detail: 'Session weaving is paused for this device. Resume it to build or update this Session Map.',
          pausedHost,
          action: { kind: 'resume_host', label: 'Resume device' },
          shouldPoll: false,
        };
      }
      return {
        state: 'paused',
        tone: 'warning',
        title: 'Context weaving is paused',
        detail: 'Resume context weaving to build or update this Session Map.',
        action: { kind: 'resume', label: 'Resume' },
        shouldPoll: false,
      };
    }
    case 'cooling_down': {
      const cause = concisePauseCause(weaving.reason);
      const until = weaving.paused_until ? localTime(weaving.paused_until, now) : null;
      return {
        state: 'cooling_down',
        tone: 'warning',
        title: 'Weaving temporarily paused',
        detail: until
          ? `Auto-paused until ${until}${cause ? ` (${cause})` : ''} — resumes automatically or click Resume now.`
          : `Auto-paused${cause ? ` (${cause})` : ''} — resumes automatically or click Resume now.`,
        action: { kind: 'resume', label: 'Resume now' },
        shouldPoll: true,
      };
    }
    case 'failed': {
      const err = compactError(weaving.last_error);
      return {
        state: 'failed',
        tone: 'warning',
        title: 'Weaving stopped after repeated failures',
        detail: err
          ? `Last error: ${err}`
          : 'The Session digest model failed to produce a valid map 3 times in a row. Check Settings → Models or retry.',
        action: { kind: hasChapters ? 'retry' : 'weave', label: 'Retry' },
        shouldPoll: false,
      };
    }
    case 'unloaded':
      return {
        state: 'unloaded',
        tone: 'muted',
        title: 'Past conversation not imported',
        detail: 'This closed session has not been imported yet. Turn on Import past conversations in Settings to collect and map older sessions.',
        action: { kind: 'open_sync', label: 'Open settings' },
        shouldPoll: false,
      };
    case 'waiting_turn':
      if (hasChapters) return null;
      return {
        state: 'waiting_turn',
        tone: 'muted',
        title: map.turns === 0 ? 'Waiting for first turn…' : 'Waiting for turn to finish…',
        detail: map.turns === 0
          ? 'Turns appear here automatically once the agent exchanges its first messages.'
          : 'Chapters weave automatically once the agent finishes its current reply.',
        shouldPoll: true,
      };
  }
}

// ---- Signal-first Key Moments Outline model ----------------------------------------------------------------------

export type OutlineViewMode = 'topics' | 'timeline';
export const UNTAGGED_TOPIC_KEY = '__general__';
export const UNTAGGED_TOPIC_LABEL = 'General';
export const UNTAGGED_TOPIC_COLOR = '#6e7b8b';

/**
 * Resolves the active Outline view mode: multi-topic sessions (`>= 2` named topics) default to the Topic Evolution Tree
 * (`topics`), while single-topic or untagged sessions always render the chronological signal-first `timeline`.
 */
export function resolveOutlineViewMode(override: OutlineViewMode | null, topicCount: number): OutlineViewMode {
  if (topicCount < 2) return 'timeline';
  return override ?? 'topics';
}
export const MOMENT_KIND_ORDER: readonly MomentKind[] = ['decision', 'result', 'pivot', 'failure'];
const AUTO_EXPAND_ALL_MAX_MOMENTS = 12;
const AUTO_EXPAND_LONG_RECENT_CHAPTERS = 2;
const AUTO_EXPAND_FILTER_MAX_CHAPTERS = 24;

export type MomentCounts = {
  total: number;
  decision: number;
  result: number;
  pivot: number;
  failure: number;
};

export type KeyMomentItem = {
  key: string;
  kind: MomentKind;
  text: string;
  turn: number;
  /** Exact assistant-reply item address when anchored, else the turn address (`s:<short>#<n>`). */
  address: string;
  /** Verbatim needles from the model's reply at `turn` (or empty to fall back to `baseRecord` assistant lookup). */
  matchTexts: readonly string[];
};

export type ChapterOutcomeAnchor = {
  turn: number;
  address: string;
  matchTexts: readonly string[];
};

export type KeyChapterEntry<T> = {
  kind: 'chapter';
  key: string;
  group: T;
  moments: KeyMomentItem[];
  outcomeAnchor: ChapterOutcomeAnchor;
};

export type RoutineGroupEntry<T> = {
  kind: 'routine_group';
  key: string;
  groups: T[];
  firstTurn: string;
  lastTurn: string;
};

export type KeyTimelineEntry<T> = KeyChapterEntry<T> | RoutineGroupEntry<T>;

/** Picks the best verbatim model-reply anchor for one turn inside a chapter's extracted nodes. */
function pickReplyAnchor(
  turn: number,
  fallbackAddress: string,
  chapterChildren: readonly RoadmapChild[],
  momentKind?: MomentKind,
): { address: string; matchTexts: readonly string[] } {
  const onTurn = chapterChildren.filter((child) => child.turn === turn);
  const reply = onTurn.findLast((child) => child.kind === 'output' && child.matchTexts.length > 0)
    ?? onTurn.findLast((child) => child.kind === 'output');
  const failedTool = momentKind === 'failure'
    ? onTurn.find((child) => child.kind === 'tool' && child.status === 'failed' && child.matchTexts.length > 0)
    : undefined;
  // Prefer the model's own reply so clicking lands on the model's decision/diagnosis; merge failed-tool needles on failure.
  if (reply) {
    const combined = failedTool
      ? [...reply.matchTexts, ...failedTool.matchTexts].filter((s, i, arr) => arr.indexOf(s) === i).slice(0, 4)
      : reply.matchTexts;
    return { address: reply.address, matchTexts: combined };
  }
  if (failedTool) {
    return { address: failedTool.address, matchTexts: failedTool.matchTexts };
  }
  return { address: fallbackAddress, matchTexts: [] };
}

/** Extracts curated Key Moments for one chapter, each anchored directly to that turn's model answer. */
export function chapterKeyMoments(
  chapter: Pick<MapChapter, 'position' | 'key_moments'>,
  chapterChildren: readonly RoadmapChild[] = [],
): KeyMomentItem[] {
  const items: KeyMomentItem[] = [];
  for (const [index, moment] of chapter.key_moments.entries()) {
    const text = moment.text.trim();
    if (text === '') continue;
    const turn = turnOf(moment.turn);
    const anchor = pickReplyAnchor(turn, moment.turn, chapterChildren, moment.kind);
    items.push({
      key: `km/${chapter.position}/${index}`,
      kind: moment.kind,
      text,
      turn,
      address: anchor.address,
      matchTexts: anchor.matchTexts,
    });
  }
  return items;
}

/** Resolves the model-reply jump anchor for a chapter's closing outcome statement. */
export function chapterOutcomeAnchor(
  chapter: Pick<MapChapter, 'last_turn'> & { outcome: { text: string; sources?: readonly string[] } },
  chapterChildren: readonly RoadmapChild[] = [],
): ChapterOutcomeAnchor {
  const sourceAddress = chapter.outcome.sources && chapter.outcome.sources.length > 0
    ? chapter.outcome.sources[chapter.outcome.sources.length - 1]!
    : chapter.last_turn;
  const turn = turnOf(sourceAddress);
  const anchor = pickReplyAnchor(turn, sourceAddress, chapterChildren);
  return { turn, address: anchor.address, matchTexts: anchor.matchTexts };
}

/** Counts non-blank Key Moments across a list of chapters, both overall and per semantic kind. */
export function collectMomentCounts(
  chapters: ReadonlyArray<Pick<MapChapter, 'key_moments'>>,
): MomentCounts {
  const counts: MomentCounts = { total: 0, decision: 0, result: 0, pivot: 0, failure: 0 };
  for (const chapter of chapters) {
    for (const moment of chapter.key_moments) {
      if (moment.text.trim() === '') continue;
      counts.total += 1;
      counts[moment.kind] += 1;
    }
  }
  return counts;
}

/**
 * Builds the signal-first `Key` timeline from topic-filtered chapter groups:
 * - When a specific kind filter (`decision` / `result` / `pivot` / `failure`) is active, surfaces ONLY chapters with
 *   matching key moments.
 * - Otherwise folds consecutive closed chapters that have zero key moments into quiet collapsible routine clusters
 *   whenever the session has at least one key moment, keeping the Outline focused on what actually mattered.
 */
export function buildKeyTimeline<
  T extends { chapter: MapChapter & { outcome: { text: string; sources?: readonly string[] } }; children: readonly RoadmapChild[] },
>(
  groups: readonly T[],
  selectedKind: MomentKind | null,
): KeyTimelineEntry<T>[] {
  const prepared = groups.map((group) => {
    const allMoments = chapterKeyMoments(group.chapter, group.children);
    const moments = selectedKind === null ? allMoments : allMoments.filter((m) => m.kind === selectedKind);
    return {
      group,
      moments,
      outcomeAnchor: chapterOutcomeAnchor(group.chapter, group.children),
    };
  });

  if (selectedKind !== null) {
    return prepared
      .filter((item) => item.moments.length > 0)
      .map((item) => ({
        kind: 'chapter' as const,
        key: `chapter/${item.group.chapter.position}`,
        group: item.group,
        moments: item.moments,
        outcomeAnchor: item.outcomeAnchor,
      }));
  }

  const hasAnyMoments = prepared.some((item) => item.moments.length > 0);
  if (!hasAnyMoments) {
    return prepared.map((item) => ({
      kind: 'chapter' as const,
      key: `chapter/${item.group.chapter.position}`,
      group: item.group,
      moments: item.moments,
      outcomeAnchor: item.outcomeAnchor,
    }));
  }

  const entries: KeyTimelineEntry<T>[] = [];
  let routineBuffer: T[] = [];
  const flushRoutine = (): void => {
    if (routineBuffer.length === 0) return;
    const first = routineBuffer[0]!.chapter;
    const last = routineBuffer[routineBuffer.length - 1]!.chapter;
    entries.push({
      kind: 'routine_group',
      key: `routine/${first.position}-${last.position}`,
      groups: routineBuffer,
      firstTurn: first.first_turn,
      lastTurn: last.last_turn,
    });
    routineBuffer = [];
  };

  for (const item of prepared) {
    const isRoutine = item.moments.length === 0 && item.group.chapter.closed;
    if (isRoutine) {
      routineBuffer.push(item.group);
      continue;
    }
    flushRoutine();
    entries.push({
      kind: 'chapter',
      key: `chapter/${item.group.chapter.position}`,
      group: item.group,
      moments: item.moments,
      outcomeAnchor: item.outcomeAnchor,
    });
  }
  flushRoutine();
  return entries;
}

/**
 * Picks which chapters expand by default in `Key` mode:
 * - Active kind or topic filter -> expand all matching chapters (up to 24) so every matching decision/pivot is visible immediately.
 * - Compact sessions (`<= 12` total moments) -> expand every chapter with key moments so zero clicks are needed.
 * - Long sessions (`> 12` total moments) -> expand the latest 2 chapters with key moments (plus any open tail chapter).
 */
export function defaultOpenKeyChapters<T>(
  entries: readonly KeyTimelineEntry<T>[],
  totalMoments: number,
  hasActiveFilter: boolean,
): Set<string> {
  const chapterEntries = entries.filter((entry): entry is KeyChapterEntry<T> => entry.kind === 'chapter');
  const open = new Set<string>();
  if (chapterEntries.length === 0) return open;

  if (hasActiveFilter) {
    for (const entry of chapterEntries.slice(0, AUTO_EXPAND_FILTER_MAX_CHAPTERS)) open.add(entry.key);
    return open;
  }

  if (totalMoments <= AUTO_EXPAND_ALL_MAX_MOMENTS) {
    for (const entry of chapterEntries) {
      if (entry.moments.length > 0 || entry === chapterEntries[chapterEntries.length - 1]) open.add(entry.key);
    }
    return open;
  }

  const withMoments = chapterEntries.filter((entry) => entry.moments.length > 0);
  for (const entry of withMoments.slice(-AUTO_EXPAND_LONG_RECENT_CHAPTERS)) open.add(entry.key);
  const last = chapterEntries[chapterEntries.length - 1]!;
  open.add(last.key);
  return open;
}

// ---- Session Resources, Attention & Progress-style summary helpers -----------------------------------------------

export type MapPanelTab = 'outline' | 'resources';
export type SessionResource = NonNullable<SessionMap['resources']>[number];
export type SessionResourceKind = SessionResource['kind'];
export type SessionResourceRole = SessionResource['role'];

export const RESOURCE_KIND_ORDER: readonly SessionResourceKind[] = ['artifact', 'file', 'pr', 'link'];
export const RESOURCES_PAGE_SIZE = 12;

export type ResourceCounts = {
  total: number;
  artifact: number;
  file: number;
  pr: number;
  link: number;
};

/** Counts extracted session resources overall and by high-signal category. */
export function collectResourceCounts(resources: readonly SessionResource[]): ResourceCounts {
  const counts: ResourceCounts = { total: resources.length, artifact: 0, file: 0, pr: 0, link: 0 };
  for (const resource of resources) {
    counts[resource.kind] += 1;
  }
  return counts;
}

export type ResourceTopicFilter = {
  key: string;
  label: string;
  color: string;
  chapterPositions: readonly number[];
};

/** Filters session resources to those captured inside a topic's chapters (`null` / `undefined` keeps all). */
export function filterResourcesByTopic(
  resources: readonly SessionResource[],
  topicFilter: ResourceTopicFilter | null | undefined,
): readonly SessionResource[] {
  if (!topicFilter) return resources;
  const allowed = new Set(topicFilter.chapterPositions);
  return resources.filter((resource) => resource.chapter !== null && allowed.has(resource.chapter));
}

/** Filters session resources by category (`null` keeps all). */
export function filterResourcesByKind(
  resources: readonly SessionResource[],
  selectedKind: SessionResourceKind | null,
): readonly SessionResource[] {
  if (selectedKind === null) return resources;
  return resources.filter((resource) => resource.kind === selectedKind);
}

/** Formats concise Progress-style single-line metrics summary for the Session Map header (omits zero buckets). */
export function formatMapMetricsSummary(input: {
  moments: number;
  resources: ResourceCounts;
  turns: number;
}): string {
  const parts: string[] = [];
  if (input.moments > 0) parts.push(`${input.moments} key ${input.moments === 1 ? 'moment' : 'moments'}`);
  if (input.resources.artifact > 0) parts.push(`${input.resources.artifact} ${input.resources.artifact === 1 ? 'artifact' : 'artifacts'}`);
  if (input.resources.file > 0) parts.push(`${input.resources.file} ${input.resources.file === 1 ? 'file' : 'files'}`);
  if (input.resources.pr > 0) parts.push(`${input.resources.pr} ${input.resources.pr === 1 ? 'PR' : 'PRs'}`);
  if (input.resources.link > 0) parts.push(`${input.resources.link} ${input.resources.link === 1 ? 'link' : 'links'}`);
  if (input.turns > 0) parts.push(`${input.turns} ${input.turns === 1 ? 'turn' : 'turns'}`);
  return parts.join(' · ');
}

export type SessionAttentionItem = {
  key: string;
  kind: 'goal' | 'needs_input' | 'failed';
  badge: string;
  text: string;
  turn?: number;
  address?: string;
  matchTexts?: readonly string[];
};

/**
 * Surfaces at most two high-priority attention items for the Progress-style top spotlight card:
 * - Active `/goal` command when set
 * - Active `needs_input` question or `failed` blocker when the session is currently waiting or blocked
 * Returns an empty array on calm/settled sessions so the spotlight card takes zero space when not needed.
 */
export function collectSessionAttention(
  map: Pick<SessionMap, 'bucket' | 'bucket_reason' | 'active_goal' | 'header' | 'nodes' | 'chapters'>,
): SessionAttentionItem[] {
  const items: SessionAttentionItem[] = [];
  const goal = map.active_goal?.trim();
  if (goal) {
    items.push({ key: 'attention/goal', kind: 'goal', badge: '/goal', text: goal });
  }

  const nodes = map.nodes ?? [];
  if (map.bucket === 'needs_input') {
    const latestQuestion = [...nodes].reverse().find((n) => n.kind === 'question');
    const fallback = map.header?.next?.text?.trim() || map.bucket_reason?.trim() || '';
    const text = latestQuestion?.text || fallback;
    if (text) {
      items.push({
        key: 'attention/needs_input',
        kind: 'needs_input',
        badge: 'Waiting',
        text,
        turn: latestQuestion?.turn,
        address: latestQuestion?.address ?? map.header?.next?.sources[0],
        matchTexts: latestQuestion?.match_texts,
      });
    }
  } else if (map.bucket === 'failed') {
    const latestFailureNode = [...nodes].reverse().find((n) => n.kind === 'tool' && n.status === 'failed');
    const lastChapter = map.chapters[map.chapters.length - 1];
    const latestFailureMoment = lastChapter ? [...lastChapter.key_moments].reverse().find((m) => m.kind === 'failure') : undefined;
    const text = latestFailureMoment?.text || latestFailureNode?.text || map.bucket_reason?.trim() || '';
    if (text) {
      items.push({
        key: 'attention/failed',
        kind: 'failed',
        badge: 'Blocked',
        text,
        turn: latestFailureMoment ? turnOf(latestFailureMoment.turn) : latestFailureNode?.turn,
        address: latestFailureMoment?.turn ?? latestFailureNode?.address,
        matchTexts: latestFailureNode?.match_texts,
      });
    }
  }

  return items;
}

/**
 * Encodes a local file path for Paseo's native `<Markdown>` file link opener, resolving relative paths against
 * the current workspace directory while preserving Windows drive colons and percent-encoding spaces/special chars.
 */
export function localFileLinkTarget(rawPath: string, workspaceDirectory?: string | null): string {
  const trimmed = rawPath.trim();
  const absolute = trimmed.startsWith('/') || /^[A-Za-z]:[\\/]/.test(trimmed)
    ? trimmed
    : workspaceDirectory
      ? `${workspaceDirectory.replace(/[\\/]+$/, '')}/${trimmed.replace(/^\.\//, '')}`
      : trimmed;
  const slashPath = /^[A-Za-z]:[\\/]/.test(absolute) ? absolute.replace(/\\/g, '/') : absolute;
  const drive = /^[A-Za-z]:\//.exec(slashPath)?.[0] ?? '';
  let encoded = drive;
  for (const ch of slashPath.slice(drive.length)) {
    if (/[A-Za-z0-9\-._~!$*+,;@/]/.test(ch)) {
      encoded += ch;
    } else {
      const esc = encodeURIComponent(ch);
      encoded += esc === ch ? `%${ch.charCodeAt(0).toString(16).toUpperCase()}` : esc;
    }
  }
  return encoded;
}

// ---- Inline search helpers for Outline & Resources ---------------------------------------------------------------

/** Splits a user search string into normalized lowercase whitespace-separated tokens. */
export function normalizeSearchQuery(raw: string): string[] {
  return raw.trim().toLowerCase().split(/\s+/).filter((token) => token.length > 0);
}

/** Whether `haystack` contains every token (case-insensitive); always true when `tokens` is empty. */
export function matchesSearchTokens(haystack: string, tokens: readonly string[]): boolean {
  if (tokens.length === 0) return true;
  const lower = haystack.toLowerCase();
  return tokens.every((token) => lower.includes(token));
}

function chapterHeaderHaystack(chapter: MapChapter & { outcome?: { text: string }; asked?: { text: string } }): string {
  return [
    chapter.title,
    chapter.tag ?? '',
    chapter.outcome?.text ?? '',
    chapter.asked?.text ?? '',
    `#${chapter.position}`,
    shortTurnSpan(chapter.first_turn, chapter.last_turn),
  ].join(' ');
}

/**
 * Filters a signal-first timeline by multi-token search query:
 * - Matching chapter title/tag/outcome keeps the chapter and all its key moments.
 * - Matching individual key moments narrows the chapter to those moments.
 * - Matching turns/headers inside `group.children` keeps the chapter so its turns can be inspected.
 * - Matching routine chapters inside a `RoutineGroupEntry` narrows the group to only matching routine chapters.
 */
export function filterKeyTimelineBySearch<
  T extends { chapter: MapChapter & { outcome: { text: string; sources?: readonly string[] } }; children: readonly RoadmapChild[] },
>(
  entries: readonly KeyTimelineEntry<T>[],
  query: string,
  turnHeaders: readonly TurnHeader[] = [],
): KeyTimelineEntry<T>[] {
  const tokens = normalizeSearchQuery(query);
  if (tokens.length === 0) return [...entries];

  const headerByTurn = new Map<number, string>();
  for (const th of turnHeaders) headerByTurn.set(th.turn, th.title);

  const childrenMatch = (children: readonly RoadmapChild[]): boolean => {
    const parts: string[] = [];
    const seenTurns = new Set<number>();
    for (const c of children) {
      parts.push(c.text, `t${c.turn}`);
      if (!seenTurns.has(c.turn)) {
        seenTurns.add(c.turn);
        const h = headerByTurn.get(c.turn);
        if (h) parts.push(h);
      }
    }
    return parts.length > 0 && matchesSearchTokens(parts.join(' '), tokens);
  };

  const results: KeyTimelineEntry<T>[] = [];
  for (const entry of entries) {
    if (entry.kind === 'routine_group') {
      const matchedGroups = entry.groups.filter((g) => {
        const hay = [chapterHeaderHaystack(g.chapter), ...g.children.map((c) => `${c.text} t${c.turn} ${headerByTurn.get(c.turn) ?? ''}`)].join(' ');
        return matchesSearchTokens(hay, tokens);
      });
      if (matchedGroups.length > 0) {
        const first = matchedGroups[0]!.chapter;
        const last = matchedGroups[matchedGroups.length - 1]!.chapter;
        results.push({
          ...entry,
          groups: matchedGroups,
          firstTurn: first.first_turn,
          lastTurn: last.last_turn,
        });
      }
      continue;
    }

    const headerHay = chapterHeaderHaystack(entry.group.chapter);
    if (matchesSearchTokens(headerHay, tokens)) {
      results.push(entry);
      continue;
    }

    const matchedMoments = entry.moments.filter((m) =>
      matchesSearchTokens(`${m.kind} ${m.text} t${m.turn}`, tokens),
    );
    if (matchedMoments.length > 0) {
      results.push({ ...entry, moments: matchedMoments });
      continue;
    }

    if (childrenMatch(entry.group.children)) {
      results.push(entry);
    }
  }
  return results;
}

/** Filters session resources by multi-token search query across title, path/host, URL, kind, role, chapter, and turn. */
export function filterResourcesBySearch(
  resources: readonly SessionResource[],
  query: string,
): SessionResource[] {
  const tokens = normalizeSearchQuery(query);
  if (tokens.length === 0) return [...resources];

  return resources.filter((r) => {
    const hay = [
      r.title,
      r.subtitle,
      r.path ?? '',
      r.url ?? '',
      r.kind,
      r.role,
      `t${r.turn}`,
      r.chapter !== null ? `ch.${r.chapter}` : '',
    ].join(' ');
    return matchesSearchTokens(hay, tokens);
  });
}

// ---- Topic Evolution Tree & Interleaved Thread Minimap -----------------------------------------------------------

/** One contiguous chronological span of chapters belonging to the same topic on the horizontal Thread Minimap. */
export type ThreadMinimapSegment = {
  key: string;
  topicKey: string;
  label: string;
  color: string;
  chapterPositions: number[];
  turnCount: number;
  firstTurn: string;
  lastTurn: string;
};

/** Describes the other topics that intervened between two non-adjacent chapters of the same topic branch. */
export type TopicChapterGap = {
  interleavedChapters: number;
  interleavedTopics: string[];
};

export type TopicBranchEntry<T> =
  | { kind: 'chapter'; entry: KeyChapterEntry<T>; gapFromPrevious: TopicChapterGap | null }
  | { kind: 'routine_group'; entry: RoutineGroupEntry<T>; gapFromPrevious: TopicChapterGap | null };

export type TopicBranch<T> = {
  key: string;
  label: string;
  color: string;
  isUntagged: boolean;
  entries: TopicBranchEntry<T>[];
  /** All chapter positions belonging to this topic in the session (used to scope Resources cleanly). */
  chapterPositions: number[];
  /** Number of visible/matched chapters represented inside `entries`. */
  chapterCount: number;
  momentCount: number;
  resourceCount: number;
  firstTurn: string;
  lastTurn: string;
  lastTurnNumber: number;
  isMostRecent: boolean;
  hasOpenChapter: boolean;
};

function resolveTopicMeta(
  tag: string | null | undefined,
  topics: readonly ChapterTopic[],
): { key: string; label: string; color: string; isUntagged: boolean } {
  const found = chapterTopicOf(tag, topics);
  if (found) {
    return { key: found.key, label: found.label, color: found.color, isUntagged: false };
  }
  return {
    key: UNTAGGED_TOPIC_KEY,
    label: UNTAGGED_TOPIC_LABEL,
    color: UNTAGGED_TOPIC_COLOR,
    isUntagged: true,
  };
}

function safeTurnSpanCount(firstTurn: string, lastTurn: string): number {
  const first = turnOf(firstTurn);
  const last = turnOf(lastTurn);
  if (!Number.isFinite(first) || !Number.isFinite(last)) return 1;
  return Math.max(1, last - first + 1);
}

/**
 * Collapses consecutive chapters sharing the same topic into chronological segments for the top horizontal
 * Thread Minimap, revealing exactly how sub-topics interleaved over the session's turn span.
 */
export function buildThreadMinimap(
  chapters: ReadonlyArray<Pick<MapChapter, 'position' | 'tag' | 'first_turn' | 'last_turn'>>,
  topics: readonly ChapterTopic[],
): ThreadMinimapSegment[] {
  const segments: ThreadMinimapSegment[] = [];
  for (const chapter of chapters) {
    const meta = resolveTopicMeta(chapter.tag, topics);
    const prev = segments[segments.length - 1];
    if (prev && prev.topicKey === meta.key) {
      prev.chapterPositions.push(chapter.position);
      prev.lastTurn = chapter.last_turn;
      prev.turnCount = safeTurnSpanCount(prev.firstTurn, prev.lastTurn);
      continue;
    }
    segments.push({
      key: `seg/${segments.length}/${meta.key}`,
      topicKey: meta.key,
      label: meta.label,
      color: meta.color,
      chapterPositions: [chapter.position],
      turnCount: safeTurnSpanCount(chapter.first_turn, chapter.last_turn),
      firstTurn: chapter.first_turn,
      lastTurn: chapter.last_turn,
    });
  }
  return segments;
}

/**
 * Groups interleaved session chapters into continuous per-topic evolution branches:
 * - Each branch preserves chronological chapter evolution and marks interleaved resumes (`gapFromPrevious`) whenever
 *   other topics ran between two chapters of the same branch.
 * - Routine zero-moment closed chapters fold quietly within each branch (using `buildKeyTimeline` rules).
 * - Counts associated resources per branch across all chapters belonging to that topic.
 * - Supports semantic moment-kind filtering and multi-token search (matching a topic's label keeps its whole branch).
 * - Orders branches most-recently-active first (`hasOpenChapter`, then `lastTurnNumber DESC`).
 */
export function buildTopicTree<
  T extends { chapter: MapChapter & { outcome: { text: string; sources?: readonly string[] } }; children: readonly RoadmapChild[] },
>(
  chapterGroups: readonly T[],
  topics: readonly ChapterTopic[],
  resources: readonly SessionResource[] = [],
  selectedMomentKind: MomentKind | null = null,
  searchQuery = '',
  turnHeaders: readonly TurnHeader[] = [],
): TopicBranch<T>[] {
  if (chapterGroups.length === 0) return [];

  const annotated = chapterGroups.map((group, fullIndex) => {
    const meta = resolveTopicMeta(group.chapter.tag, topics);
    return { group, fullIndex, ...meta };
  });

  const fullIndexByPos = new Map<number, number>();
  const buckets = new Map<string, {
    meta: { key: string; label: string; color: string; isUntagged: boolean };
    items: typeof annotated;
  }>();

  for (const item of annotated) {
    fullIndexByPos.set(item.group.chapter.position, item.fullIndex);
    let bucket = buckets.get(item.key);
    if (!bucket) {
      bucket = {
        meta: { key: item.key, label: item.label, color: item.color, isUntagged: item.isUntagged },
        items: [],
      };
      buckets.set(item.key, bucket);
    }
    bucket.items.push(item);
  }

  const tokens = normalizeSearchQuery(searchQuery);
  const branches: Array<TopicBranch<T> & { maxFullIndex: number }> = [];

  for (const { meta, items } of buckets.values()) {
    const bucketGroups = items.map((item) => item.group);
    const rawEntries = buildKeyTimeline(bucketGroups, selectedMomentKind);
    if (rawEntries.length === 0) continue;

    const labelMatched = tokens.length > 0 && matchesSearchTokens(meta.label, tokens);
    const filteredEntries = tokens.length === 0 || labelMatched
      ? rawEntries
      : filterKeyTimelineBySearch(rawEntries, searchQuery, turnHeaders);
    if (filteredEntries.length === 0) continue;

    let prevLastFullIndex: number | null = null;
    const entries: TopicBranchEntry<T>[] = [];
    let momentCount = 0;
    let chapterCount = 0;

    for (const entry of filteredEntries) {
      const firstPos = entry.kind === 'chapter'
        ? entry.group.chapter.position
        : entry.groups[0]!.chapter.position;
      const lastPos = entry.kind === 'chapter'
        ? entry.group.chapter.position
        : entry.groups[entry.groups.length - 1]!.chapter.position;
      const firstIdx = fullIndexByPos.get(firstPos) ?? 0;
      const lastIdx = fullIndexByPos.get(lastPos) ?? firstIdx;

      let gapFromPrevious: TopicChapterGap | null = null;
      if (prevLastFullIndex !== null && firstIdx > prevLastFullIndex + 1) {
        const between = annotated
          .slice(prevLastFullIndex + 1, firstIdx)
          .filter((other) => other.key !== meta.key);
        if (between.length > 0) {
          const seen = new Set<string>();
          const interleavedTopics: string[] = [];
          for (const other of between) {
            if (!seen.has(other.label)) {
              seen.add(other.label);
              interleavedTopics.push(other.label);
            }
          }
          gapFromPrevious = {
            interleavedChapters: between.length,
            interleavedTopics,
          };
        }
      }
      prevLastFullIndex = lastIdx;

      if (entry.kind === 'chapter') {
        momentCount += entry.moments.length;
        chapterCount += 1;
        entries.push({ kind: 'chapter', entry, gapFromPrevious });
      } else {
        chapterCount += entry.groups.length;
        entries.push({ kind: 'routine_group', entry, gapFromPrevious });
      }
    }

    const chapterPositions = items.map((item) => item.group.chapter.position);
    const posSet = new Set(chapterPositions);
    const resourceCount = resources.reduce(
      (count, r) => (r.chapter !== null && posSet.has(r.chapter) ? count + 1 : count),
      0,
    );
    const firstChapter = items[0]!.group.chapter;
    const lastChapter = items[items.length - 1]!.group.chapter;
    const lastTurnNum = turnOf(lastChapter.last_turn);

    branches.push({
      key: meta.key,
      label: meta.label,
      color: meta.color,
      isUntagged: meta.isUntagged,
      entries,
      chapterPositions,
      chapterCount,
      momentCount,
      resourceCount,
      firstTurn: firstChapter.first_turn,
      lastTurn: lastChapter.last_turn,
      lastTurnNumber: Number.isFinite(lastTurnNum) ? lastTurnNum : 0,
      isMostRecent: false,
      hasOpenChapter: items.some((item) => !item.group.chapter.closed),
      maxFullIndex: items[items.length - 1]!.fullIndex,
    });
  }

  branches.sort((a, b) => {
    if (a.hasOpenChapter !== b.hasOpenChapter) return a.hasOpenChapter ? -1 : 1;
    if (a.lastTurnNumber !== b.lastTurnNumber) return b.lastTurnNumber - a.lastTurnNumber;
    return b.maxFullIndex - a.maxFullIndex;
  });

  return branches.map((branch, index) => {
    const { maxFullIndex: _, ...clean } = branch;
    return { ...clean, isMostRecent: index === 0 };
  });
}

const COMPACT_TWO_BRANCH_MAX_MOMENTS = 8;

/**
 * Picks which topic branches expand by default in `Topics` view:
 * - Active search or moment-kind filter -> expand all matching branches immediately.
 * - Otherwise -> expand the most-recently-active branch (and both branches on compact 2-topic sessions with `<= 8` moments).
 */
export function defaultOpenTopicBranches<T>(
  branches: readonly TopicBranch<T>[],
  hasActiveFilter: boolean,
): Set<string> {
  const open = new Set<string>();
  if (branches.length === 0) return open;
  if (hasActiveFilter) {
    for (const branch of branches) open.add(branch.key);
    return open;
  }
  open.add(branches[0]!.key);
  if (branches.length === 2) {
    const totalMoments = branches[0]!.momentCount + branches[1]!.momentCount;
    if (totalMoments <= COMPACT_TWO_BRANCH_MAX_MOMENTS) {
      open.add(branches[1]!.key);
    }
  }
  return open;
}
