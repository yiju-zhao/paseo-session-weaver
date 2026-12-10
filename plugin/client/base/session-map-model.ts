import type { RpcOutput } from '@getpaseo/plugin';

import { localTime } from '../../../src/shared/board-time.ts';
import type { baseSessionMap } from '../../shared/base.ts';

// Pure Session Map domain model: contract types, timestamp/turn formatting, topic palette & filtering,
// outline node assembly, recency rail opacity curves, and the reweave completion state machine.

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;
const SINGLE_HISTORY_DOT_OPACITY = 0.72;
const MIN_HISTORY_DOT_OPACITY = 0.2;
const HISTORY_DOT_OPACITY_SPAN = 0.62;
const SINGLE_HISTORY_TITLE_OPACITY = 0.78;
const MIN_HISTORY_TITLE_OPACITY = 0.38;
const HISTORY_TITLE_OPACITY_SPAN = 0.5;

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

function recencyOpacity(
  index: number,
  total: number,
  singleHistoryOpacity: number,
  minHistoryOpacity: number,
  historySpan: number,
): number {
  if (total <= 1 || index >= total - 1) return 1;
  const historyCount = total - 1;
  if (historyCount === 1) return singleHistoryOpacity;
  const recency = Math.max(0, Math.min(1, index / (historyCount - 1)));
  return Number((minHistoryOpacity + historySpan * recency).toFixed(2));
}

/** Timeline rail dot opacity by recency (newest = 1.0, fading from 0.82 down to 0.20 for earliest history). */
export function railDotOpacity(index: number, total: number): number {
  return recencyOpacity(index, total, SINGLE_HISTORY_DOT_OPACITY, MIN_HISTORY_DOT_OPACITY, HISTORY_DOT_OPACITY_SPAN);
}

/** Chapter title opacity by recency mirroring `railDotOpacity` (newest = 1.0, fading from 0.88 down to 0.38). */
export function railTitleOpacity(index: number, total: number): number {
  return recencyOpacity(index, total, SINGLE_HISTORY_TITLE_OPACITY, MIN_HISTORY_TITLE_OPACITY, HISTORY_TITLE_OPACITY_SPAN);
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
