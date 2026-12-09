import type { DatabaseSync } from 'node:sqlite';

import { listSessions } from '../../server/sessions-repo.ts';
import { readLocks } from '../changes.ts';
import type { Priority, Stage } from '../types.ts';
import { foldLine, isSettled } from './definition.ts';
import type { ItemState, ItemsOf, Language, ModuleId, ModuleItem } from './definition.ts';
import type { SessionBucket } from '../../server/session-bucket.ts';
import { MODULES, modulesOf, positionOf, slotLabel } from './templates.ts';
import type { TemplateId } from './templates.ts';

/** A project with no session running and nothing said in its sessions for this many days is quiet. */
export const QUIET_AFTER_DAYS = 7;

const DAY_MS = 86_400_000;

/** `needs_you`: a session waits for input, failed, or finished unseen. `moving`: one runs, or there was activity lately. */
export type Health = 'needs_you' | 'moving' | 'quiet';
export type SessionCounts = Record<SessionBucket, number>;
/** The buckets in which a session needs the user. */
export type WaitingBucket = Exclude<SessionBucket, 'running' | 'done'>;

export function healthOf(sessions: SessionCounts, lastActivityAt: string | null, now: Date): Health {
  if (sessions.needs_input + sessions.failed + sessions.review > 0) return 'needs_you';
  if (sessions.running > 0) return 'moving';
  if (lastActivityAt !== null && now.getTime() - Date.parse(lastActivityAt) < QUIET_AFTER_DAYS * DAY_MS) return 'moving';
  return 'quiet';
}

/** Stored instants are ISO strings, so they compare as text. */
export function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function later(a: string | null, b: string | null): string | null {
  if (a === null || b === null) return a ?? b;
  return a > b ? a : b;
}

/** A row of `module_items` as stored. */
export type ItemRow = {
  id: string;
  project_id: string;
  module: ModuleId;
  slot: string;
  seq: number;
  rank: number;
  content: string;
  state: ItemState;
  ended_at: string | null;
  sources: string;
  locks: string;
  created_by: string;
  created_at: string;
  deleted_at: string | null;
};

export const ITEM_COLUMNS = 'id, project_id, module, slot, seq, rank, content, state, ended_at, sources, locks, created_by, created_at, deleted_at';

function toItem(row: ItemRow): ModuleItem {
  return {
    id: row.id,
    seq: row.seq,
    state: row.state,
    ended_at: row.ended_at,
    content: JSON.parse(row.content) as Record<string, unknown>,
    sources: JSON.parse(row.sources) as string[],
    locks: readLocks(row),
    created_by: row.created_by,
    created_at: row.created_at,
  };
}

const STATE_ORDER: Record<ItemState, number> = { active: 0, done: 1, superseded: 2, archived: 3 };

/** The rows that are not deleted, by list: active ones in rank order, then done, superseded and archived, each newest first. */
export function itemsByList(rows: ItemRow[]): ItemsOf {
  const ordered = rows
    .filter((row) => row.deleted_at === null)
    .sort((a, b) => {
      if (a.state !== b.state) return STATE_ORDER[a.state] - STATE_ORDER[b.state];
      if (a.state === 'active') return a.rank - b.rank || a.seq - b.seq;
      return compareText(String(b.ended_at), String(a.ended_at));
    });
  const lists = new Map<string, ModuleItem[]>();
  for (const row of ordered) {
    const key = `${row.module}/${row.slot}`;
    const list = lists.get(key);
    if (list) list.push(toItem(row));
    else lists.set(key, [toItem(row)]);
  }
  return (module, slot) => lists.get(`${module}/${slot}`) ?? [];
}

/** What a set of sessions (a project's, or those of no project) adds up to. */
export type SessionSummary = {
  counts: SessionCounts;
  /** The latest conversation turn or status change among them. */
  last_activity_at: string | null;
  /** The sessions that need the user, longest wait first. */
  waiting: Array<{ key: string; title: string; bucket: WaitingBucket; since: string }>;
  /** Distinct host labels (`sessions.machine`) across all tracked sessions in this group, sorted alphabetically. */
  hosts: string[];
};

export function noSessions(): SessionSummary {
  return { counts: { needs_input: 0, failed: 0, review: 0, running: 0, done: 0 }, last_activity_at: null, waiting: [], hosts: [] };
}

/**
 * Every tracked session, summed up per project it is linked to (a session linked to two projects counts in both), and
 * `unlinked` for those linked to none. Sessions the user ignores are left out.
 * When `options.allowedHosts` is given, only hosts in that set are surfaced in `summary.hosts` (hiding disconnected/legacy hosts).
 */
export function summarizeSessions(
  db: DatabaseSync,
  now: Date,
  options: { allowedHosts?: ReadonlySet<string> } = {},
): { byProject: Map<string, SessionSummary>; unlinked: SessionSummary } {
  const turns = db.prepare('SELECT session_key, max(coalesce(ts_end, ts_start)) AS at FROM turns GROUP BY session_key').all() as Array<{ session_key: string; at: string | null }>;
  const lastTurn = new Map(turns.map((turn) => [turn.session_key, turn.at]));
  const links = db
    .prepare(
      `SELECT c.session_key, c.project_id FROM contributions c JOIN projects p ON p.id = c.project_id
       WHERE c.deleted_at IS NULL AND p.deleted_at IS NULL`,
    )
    .all() as Array<{ session_key: string; project_id: string }>;
  const linksOf = Map.groupBy(links, (link) => link.session_key);
  const { allowedHosts } = options;

  const byProject = new Map<string, SessionSummary>();
  const unlinked = noSessions();
  for (const session of listSessions(db, {}, now)) {
    if (session.ignored || session.merged_into !== null) continue;
    const { bucket } = session;
    const rawHost = session.machine?.trim() || '';
    const host = rawHost !== '' && (!allowedHosts || allowedHosts.has(rawHost)) ? rawHost : '';
    const activity = later(lastTurn.get(session.key) ?? null, session.status_changed_at);
    const summaries = (linksOf.get(session.key) ?? []).map((link) => {
      const found = byProject.get(link.project_id) ?? noSessions();
      byProject.set(link.project_id, found);
      return found;
    });
    for (const summary of summaries.length > 0 ? summaries : [unlinked]) {
      summary.last_activity_at = later(summary.last_activity_at, activity);
      if (host !== '' && !summary.hosts.includes(host)) summary.hosts.push(host);
      // An ended session with nothing left for the user is history, not a state to show.
      if (bucket === 'done' && session.lifecycle !== 'live') continue;
      summary.counts[bucket] += 1;
      if (bucket === 'needs_input' || bucket === 'failed' || bucket === 'review') {
        summary.waiting.push({ key: session.key, title: session.title || session.short_id, bucket, since: session.bucket_since ?? session.status_changed_at ?? session.last_seen });
      }
    }
  }
  for (const summary of [...byProject.values(), unlinked]) {
    summary.waiting.sort((a, b) => compareText(a.since, b.since));
    summary.hosts.sort(compareText);
  }
  return { byProject, unlinked };
}

/** One line of the Sessions card. */
export type BoardSession = {
  key: string;
  /** `s:<short>`. */
  address: string;
  title: string;
  bucket: SessionBucket;
  /** `permission`, `question`, the error's first line, `finished`, `offline`. */
  reason: string | null;
  since: string;
  /** Host machine label where this session ran (`sessions.machine`). */
  host: string | null;
  /** True when included as a recent ended session rather than an active/waiting one. */
  ended?: boolean;
};

const BUCKET_ORDER: SessionBucket[] = ['needs_input', 'failed', 'review', 'running', 'done'];
const DEFAULT_RECENT_LIMIT = 12;

/**
 * The sessions the counts of a project add up (see `summarizeSessions`), or those of no project for `null`: the ones
 * that need the user first, the longest wait first within a bucket. When `includeRecent` is set, also appends recent
 * ended sessions (newest first) so users can open their Session Maps directly from the project page.
 */
export function listBoardSessions(
  db: DatabaseSync,
  now: Date,
  projectId: string | null,
  opts: { includeRecent?: boolean; recentLimit?: number; allowedHosts?: ReadonlySet<string> } = {},
): BoardSession[] {
  const linked = new Set(
    db
      .prepare(
        `SELECT c.session_key FROM contributions c JOIN projects p ON p.id = c.project_id
         WHERE c.deleted_at IS NULL AND p.deleted_at IS NULL AND (?1 IS NULL OR c.project_id = ?1)`,
      )
      .all(projectId)
      .map((link) => String(link.session_key)),
  );
  const matching = listSessions(db, {}, now)
    .filter((session) => !session.ignored && session.merged_into === null && linked.has(session.key) === (projectId !== null));

  const toRow = (session: (typeof matching)[number], ended?: boolean): BoardSession => {
    const rawHost = session.machine?.trim() || null;
    const host = rawHost && (!opts.allowedHosts || opts.allowedHosts.has(rawHost)) ? rawHost : null;
    return {
      key: session.key,
      address: 's:' + session.short_id,
      title: session.title || session.short_id,
      bucket: session.bucket,
      reason: session.bucket_reason,
      since: ended ? (session.last_seen ?? session.status_changed_at ?? now.toISOString()) : (session.bucket_since ?? session.status_changed_at ?? session.last_seen),
      host,
      ...(ended ? { ended: true } : {}),
    };
  };

  const active = matching
    .filter((session) => !(session.bucket === 'done' && session.lifecycle !== 'live'))
    .map((session) => toRow(session))
    .sort((a, b) => BUCKET_ORDER.indexOf(a.bucket) - BUCKET_ORDER.indexOf(b.bucket) || compareText(a.since, b.since));

  if (!opts.includeRecent) return active;

  const limit = opts.recentLimit ?? DEFAULT_RECENT_LIMIT;
  const recent = matching
    .filter((session) => session.bucket === 'done' && session.lifecycle !== 'live')
    .map((session) => toRow(session, true))
    .sort((a, b) => compareText(b.since, a.since))
    .slice(0, limit);
  return [...active, ...recent];
}

/** An item on a card. Its sources are counted, not listed; `getModuleItems` has them. */
export type BoardItem = {
  id: string;
  seq: number;
  content: Record<string, unknown>;
  /** The fields (and `rank`, `state`) the user set, which an AI may not change. */
  locks: string[];
  /** Its status says it is finished or given up: it is shown without taking one of the list's `cap` places. */
  settled: boolean;
  source_count: number;
  /** The evidence addresses it rests on, which the card lists when its count is pressed. */
  sources: string[];
  created_by: string;
  created_at: string;
};

export type BoardSlot = {
  id: string;
  label: string;
  cap: number;
  /**
   * The active items above the line: the first `cap` in rank order that are not settled, and every settled one; shown
   * in rank order, or newest first by the list's `newestFirst` date.
   */
  shown: BoardItem[];
  /** Active items below the line: those not settled past the first `cap`. */
  below_line: number;
  done: number;
  superseded: number;
  /** Set aside unfinished; the user can restore one into the list. */
  archived: number;
};

/** A model's note that the project now looks like another kind; only the user changes the template. */
export type TemplateRemark = { template: TemplateId; reason: string; at: string };

export type BoardModule = { id: ModuleId; label: string; question: string; slots: BoardSlot[] };

export type ProjectBoard = {
  project: {
    id: string;
    title: string;
    stage: Stage;
    /** Where a parked project resumes; `null` unless it is parked. */
    stage_before_park: Stage | null;
    priority: Priority | null;
    /** The user set the priority, so an AI may not change it. */
    priority_locked: boolean;
    template: TemplateId | null;
    /** For the weekly review; `null` when there is none or the project already has the template it names. */
    template_remark: TemplateRemark | null;
    area: string | null;
    /** The user set the area, so an AI may not change it. */
    area_locked: boolean;
  };
  /** The computed parts of Status. */
  health: Health;
  position: string | null;
  /** When the project's record last changed. */
  updated_at: string;
  last_activity_at: string;
  sessions: SessionCounts;
  hosts: string[];
  /** The template's modules in order; the four common ones while the project has no template. */
  modules: BoardModule[];
};

type ProjectRow = { id: string; title: string; stage: Stage; stage_before_park: Stage | null; priority: Priority | null; locks: string; template: TemplateId | null; template_remark: string | null; area: string | null; created_at: string };

/**
 * One project as its page shows it; `null` when it does not exist or was deleted. `language` is that of the position
 * sentence. Nothing is written.
 */
export function getProjectBoard(
  db: DatabaseSync,
  now: Date,
  id: string,
  language: Language = 'en',
  options: { allowedHosts?: ReadonlySet<string> } = {},
): ProjectBoard | null {
  const project = db
    .prepare('SELECT id, title, stage, stage_before_park, priority, locks, template, template_remark, area, created_at FROM projects WHERE id = ? AND deleted_at IS NULL')
    .get(id) as ProjectRow | undefined;
  if (project === undefined) return null;
  const remark = project.template_remark === null ? null : (JSON.parse(project.template_remark) as TemplateRemark);
  const itemsOf = itemsByList(db.prepare(`SELECT ${ITEM_COLUMNS} FROM module_items WHERE project_id = ?`).all(id) as ItemRow[]);
  const sessions = summarizeSessions(db, now, options).byProject.get(id) ?? noSessions();
  const lastActivityAt = later(project.created_at, sessions.last_activity_at)!;
  const lastEvent = db.prepare('SELECT recorded_at FROM events WHERE project_id = ? ORDER BY id DESC LIMIT 1').get(id) as { recorded_at: string } | undefined;
  return {
    project: {
      id: project.id,
      title: project.title,
      stage: project.stage,
      stage_before_park: project.stage_before_park,
      priority: project.priority,
      priority_locked: readLocks(project).includes('priority'),
      template: project.template,
      template_remark: remark !== null && remark.template !== project.template ? remark : null,
      area: project.area,
      area_locked: readLocks(project).includes('area'),
    },
    health: healthOf(sessions.counts, lastActivityAt, now),
    position: positionOf(project.template, itemsOf, now, language),
    updated_at: lastEvent?.recorded_at ?? project.created_at,
    last_activity_at: lastActivityAt,
    sessions: sessions.counts,
    hosts: sessions.hosts,
    modules: modulesOf(project.template).map((moduleId) => {
      const module = MODULES[moduleId];
      return {
        id: moduleId,
        label: module.label,
        question: module.question,
        slots: module.slots.map((slot) => {
          const items = itemsOf(moduleId, slot.id);
          const { shown, below } = foldLine(slot, items.filter((item) => item.state === 'active'));
          const field = slot.newestFirst;
          if (field !== undefined) shown.sort((a, b) => compareText(String(b.content[field]), String(a.content[field])));
          return {
            id: slot.id,
            label: slotLabel(slot, project.template),
            cap: slot.cap,
            shown: shown.map((item) => ({
              id: item.id,
              seq: item.seq,
              content: item.content,
              locks: item.locks,
              settled: isSettled(slot, item.content),
              source_count: item.sources.length,
              sources: item.sources,
              created_by: item.created_by,
              created_at: item.created_at,
            })),
            below_line: below.length,
            done: items.filter((item) => item.state === 'done').length,
            superseded: items.filter((item) => item.state === 'superseded').length,
            archived: items.filter((item) => item.state === 'archived').length,
          };
        }),
      };
    }),
  };
}

/** Everything stored in one list, for what a card folds away: below the line, history, and what the user deleted. */
export type SlotItems = {
  id: string;
  label: string;
  cap: number;
  /** In rank order. */
  active: ModuleItem[];
  /** The ids of the active items below the line (see `foldLine`). */
  below_line: string[];
  /** Newest first, as are the next three. */
  done: ModuleItem[];
  superseded: ModuleItem[];
  archived: ModuleItem[];
  deleted: Array<ModuleItem & { deleted_at: string }>;
};

/** Every item of one module of a project, whether or not the module is in its template now. Nothing is written. */
export function getModuleItems(db: DatabaseSync, projectId: string, module: ModuleId): SlotItems[] {
  const rows = db.prepare(`SELECT ${ITEM_COLUMNS} FROM module_items WHERE project_id = ? AND module = ?`).all(projectId, module) as ItemRow[];
  const { template } = db.prepare('SELECT template FROM projects WHERE id = ?').get(projectId) as { template: TemplateId | null };
  const itemsOf = itemsByList(rows);
  return MODULES[module].slots.map((slot) => {
    const items = itemsOf(module, slot.id);
    const active = items.filter((item) => item.state === 'active');
    return {
      id: slot.id,
      label: slotLabel(slot, template),
      cap: slot.cap,
      active,
      below_line: foldLine(slot, active).below.map((item) => item.id),
      done: items.filter((item) => item.state === 'done'),
      superseded: items.filter((item) => item.state === 'superseded'),
      archived: items.filter((item) => item.state === 'archived'),
      deleted: rows
        .filter((row) => row.slot === slot.id && row.deleted_at !== null)
        .map((row) => ({ ...toItem(row), deleted_at: String(row.deleted_at) }))
        .sort((a, b) => compareText(b.deleted_at, a.deleted_at)),
    };
  });
}
