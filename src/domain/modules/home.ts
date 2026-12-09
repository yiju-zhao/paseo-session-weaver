import type { DatabaseSync } from 'node:sqlite';

import { parseEntityKey } from '../changes.ts';
import { CLOSED } from '../stage.ts';
import { PRIORITIES } from '../types.ts';
import type { Priority, Stage } from '../types.ts';
import { elapsed, MIGRATION_ACTOR, MODEL_CHANGE_OPS } from './definition.ts';
import type { Language, LineContent, ModelChangeOp, ModuleId, ModuleItem } from './definition.ts';
import { compareText, healthOf, ITEM_COLUMNS, itemsByList, later, noSessions, summarizeSessions } from './read.ts';
import type { Health, ItemRow, SessionCounts, SessionSummary, WaitingBucket } from './read.ts';
import { listLabel, positionOf, slotOf } from './templates.ts';
import type { TemplateId } from './templates.ts';

/** One project on the home page: the six things a line shows, and what sorts and filters the lines. */
export type HomeLine = {
  project_id: string;
  title: string;
  /** Focus: P0 or P1 and not parked. Later: every other open project. */
  tier: 'focus' | 'later';
  priority: Priority | null;
  stage: Stage;
  template: TemplateId | null;
  area: string | null;
  health: Health;
  /** Where it stands, from the progress module of its template; while that is empty, the first Now or else Next item, labelled. */
  position: string | null;
  /** The sentence of its Status module. */
  sentence: string | null;
  /** The first item of Next. */
  next_step: string | null;
  sessions: SessionCounts;
  /** Distinct hosts (`sessions.machine`) linked to this project. */
  hosts: string[];
  /** When the project's record last changed. */
  updated_at: string;
  /** The clock of both `quiet` and the greyed line: a week without anything said in its sessions. */
  last_activity_at: string;
};

/** A project that ended, folded under the tiers. */
export type ClosedLine = {
  project_id: string;
  title: string;
  template: TemplateId | null;
  area: string | null;
  /** How it ended. */
  stage: ClosedStage;
  /** When it reached that stage. */
  ended_at: string;
  /** Distinct hosts linked to this project. */
  hosts: string[];
};

export type HomeLines = {
  /** Focus before Later; within a tier by priority, then needs you before moving before quiet, then latest activity. */
  lines: HomeLine[];
  /** The sessions linked to no project. `null` when the lines are limited to an area: such sessions have none. */
  no_project: { health: Health; sessions: SessionCounts; last_activity_at: string | null; hosts: string[] } | null;
  /** Projects that are done, abandoned or merged, the latest to end first. */
  closed: ClosedLine[];
};

type ClosedStage = 'done' | 'abandoned' | 'merged';
/** `ended_at`: when a closed project's own event closed it. `progressPosition`: from the progress module alone (no Now / Next fallback), for briefing diffs. */
type Surveyed = { line: HomeLine; progressPosition: string | null; isClosed: boolean; ended_at: string | null; rows: ItemRow[]; waiting: SessionSummary['waiting'] };

const HEALTH_ORDER: Record<Health, number> = { needs_you: 0, moving: 1, quiet: 2 };

function priorityRank(priority: Priority | null): number {
  return priority === null ? PRIORITIES.length : PRIORITIES.indexOf(priority);
}

/** How a line labels the Now or Next item it shows while the progress module is still empty. */
const STAND_IN: Record<Language, { now: string; next: string }> = { en: { now: 'Now: ', next: 'Next: ' }, zh: { now: '正在做：', next: '下一步：' } };

/** Every live project of the area (all areas without one) with what its line and the briefing are built from. */
function survey(
  db: DatabaseSync,
  now: Date,
  area: string | undefined,
  language: Language,
  options: { allowedHosts?: ReadonlySet<string> } = {},
): { projects: Surveyed[]; unlinked: SessionSummary } {
  const projects = db
    .prepare(
      // The newest event by id is the last recorded one, and finding it reads one row per project, not every event.
      `SELECT id, title, stage, priority, template, area, created_at,
              (SELECT recorded_at FROM events e WHERE e.project_id = p.id ORDER BY e.id DESC LIMIT 1) AS changed,
              CASE WHEN stage IN ('done', 'abandoned', 'merged') THEN (SELECT recorded_at FROM events e WHERE e.project_id = p.id
                AND json_extract(e.after, '$."projects:' || p.id || '".stage') = p.stage ORDER BY e.id DESC LIMIT 1) END AS ended
       FROM projects p WHERE deleted_at IS NULL AND (:area IS NULL OR area = :area) ORDER BY rowid`,
    )
    .all({ area: area ?? null }) as Array<{
      id: string; title: string; stage: Stage; priority: Priority | null; template: TemplateId | null; area: string | null; created_at: string;
      changed: string | null; ended: string | null;
    }>;
  const rowsOf = Map.groupBy(db.prepare(`SELECT ${ITEM_COLUMNS} FROM module_items`).all() as ItemRow[], (row) => row.project_id);
  const { byProject, unlinked } = summarizeSessions(db, now, options);

  return {
    unlinked,
    projects: projects.map((project) => {
      const rows = rowsOf.get(project.id) ?? [];
      const itemsOf = itemsByList(rows);
      const sessions = byProject.get(project.id) ?? noSessions();
      const lastActivityAt = later(project.created_at, sessions.last_activity_at)!;
      const firstActive = (module: 'status' | 'now_next', slot: string): string | null =>
        (itemsOf(module, slot) as ModuleItem<LineContent>[]).find((item) => item.state === 'active')?.content.text ?? null;
      const progressPosition = positionOf(project.template, itemsOf, now, language);
      const [current, next] = [firstActive('now_next', 'now'), firstActive('now_next', 'next')];
      return {
        line: {
          project_id: project.id,
          title: project.title,
          tier: (project.priority === 'P0' || project.priority === 'P1') && project.stage !== 'parked' ? 'focus' : 'later',
          priority: project.priority,
          stage: project.stage,
          template: project.template,
          area: project.area,
          health: healthOf(sessions.counts, lastActivityAt, now),
          // While the progress module is empty, Now or else Next stands in, labelled so a plan does not pass for progress.
          position: progressPosition ?? (current !== null ? STAND_IN[language].now + current : next !== null ? STAND_IN[language].next + next : null),
          sentence: firstActive('status', 'sentence'),
          next_step: next,
          sessions: sessions.counts,
          hosts: sessions.hosts,
          updated_at: project.changed ?? project.created_at,
          last_activity_at: lastActivityAt,
        },
        progressPosition,
        isClosed: CLOSED.includes(project.stage),
        ended_at: project.ended,
        rows,
        waiting: sessions.waiting,
      };
    }),
  };
}

/**
 * The home page: one line per open project, the sessions of no project, and how many projects are closed. `language`
 * is that of the position sentences. Nothing is written.
 */
export function homeLines(
  db: DatabaseSync,
  now: Date,
  scope: { area?: string },
  language: Language = 'en',
  options: { allowedHosts?: ReadonlySet<string> } = {},
): HomeLines {
  const { projects, unlinked } = survey(db, now, scope.area, language, options);
  return {
    lines: projects
      .filter((project) => !project.isClosed)
      .map((project) => project.line)
      .sort(
        (a, b) =>
          Number(a.tier === 'later') - Number(b.tier === 'later') ||
          priorityRank(a.priority) - priorityRank(b.priority) ||
          HEALTH_ORDER[a.health] - HEALTH_ORDER[b.health] ||
          compareText(b.last_activity_at, a.last_activity_at),
      ),
    no_project:
      scope.area === undefined
        ? { health: healthOf(unlinked.counts, unlinked.last_activity_at, now), sessions: unlinked.counts, last_activity_at: unlinked.last_activity_at, hosts: unlinked.hosts }
        : null,
    closed: projects
      .filter((project) => project.isClosed)
      .map(({ line, ended_at }) => ({
        project_id: line.project_id, title: line.title, template: line.template, area: line.area, stage: line.stage as ClosedStage,
        // A merge applied from its target is filed under the target, so the merged project has no closing event of its own.
        ended_at: ended_at ?? line.updated_at,
        hosts: line.hosts,
      }))
      .sort((a, b) => compareText(b.ended_at, a.ended_at)),
  };
}

/** The reader whose visits the briefing counts from for the user and whoever speaks to them: the home page marks it. */
export const USER_READER = 'user';
/** A briefing is read aloud: more than this many sentences is no longer brief. */
export const BRIEFING_LIMIT = 7;
/** A reader with no earlier visit is told about the positions that changed in the last day. */
const FIRST_VISIT_WINDOW_MS = 86_400_000;

const BRIEFING_KINDS = ['needs_you', 'position_changed', 'quiet'] as const;

export type BriefingItem = {
  kind: (typeof BRIEFING_KINDS)[number];
  /** `null` for sessions linked to no project. */
  project_id: string | null;
  /** One sentence, written to be spoken. */
  sentence: string;
  /** What orders items of one kind: waiting since, position changed at, quiet since. */
  at: string;
};

export type Briefing = {
  /** The few things most worth knowing now, most important first. */
  items: BriefingItem[];
  /** How many more there were past `BRIEFING_LIMIT`. */
  omitted: number;
  /** The newest event this briefing covers: marking the reader's visit through it makes the next one start after it. */
  through_event_id: number;
};

const WAITING: Record<Language, Record<WaitingBucket, { one: string; many: string }>> = {
  en: {
    needs_input: { one: 'needs your input', many: 'awaiting input' },
    failed: { one: 'failed', many: 'failed' },
    review: { one: 'finished unread', many: 'to review' },
  },
  zh: {
    needs_input: { one: '在等你输入', many: '等输入' },
    failed: { one: '失败了', many: '失败' },
    review: { one: '跑完了还没看', many: '待查看' },
  },
};

/** `owner` is the project's title; `null` for sessions of no project. */
function waitingSentence(owner: string | null, waiting: SessionSummary['waiting'], now: Date, language: Language): string {
  const words = WAITING[language];
  const longest = elapsed(now.getTime() - Date.parse(waiting[0].since), language);
  const counts = (Object.keys(words) as WaitingBucket[]).flatMap((bucket) => {
    const count = waiting.filter((session) => session.bucket === bucket).length;
    if (count === 0) return [];
    return [language === 'en' ? `${count} ${words[bucket].many}` : `${count} 个${words[bucket].many}`];
  });
  if (language === 'en') {
    if (waiting.length === 1) return `The session "${waiting[0].title}"${owner === null ? ', in no project,' : ` in ${owner}`} ${words[waiting[0].bucket].one} and has waited ${longest}.`;
    return `${owner ?? 'Outside any project'}${owner === null ? ',' : ' has'} ${waiting.length} sessions ${owner === null ? 'are ' : ''}waiting for you: ${counts.join(', ')}; the longest has waited ${longest}.`;
  }
  if (waiting.length === 1) {
    return `${owner === null ? '没有归入项目的会话' : `「${owner}」的会话`}「${waiting[0].title}」${words[waiting[0].bucket].one}，已经 ${longest}`;
  }
  const subject = owner === null ? `没有归入项目的会话里有 ${waiting.length} 个` : `「${owner}」有 ${waiting.length} 个会话`;
  return `${subject}在等你：${counts.join('、')}，最久的等了 ${longest}`;
}

/** The project's item rows as they were before `events` (newest first), by writing each event's `before` back. */
function rowsBefore(rows: ItemRow[], events: Array<{ before: string }>): ItemRow[] {
  const byId = new Map(rows.map((row) => [row.id, { ...row }]));
  for (const event of events) {
    for (const [key, was] of Object.entries(JSON.parse(event.before) as Record<string, Partial<ItemRow> | null>)) {
      const { table, id } = parseEntityKey(key);
      if (table !== 'module_items') continue;
      if (was === null) byId.delete(id);
      else Object.assign(byId.get(id)!, was);
    }
  }
  return [...byId.values()];
}

/**
 * The few things most worth knowing now, one sentence each. The ranking, in order:
 * 1. by kind: sessions that need the user (one item per project), then positions that changed since the reader's last
 *    visit, then Focus projects gone quiet. Only the first kind holds work up until the user acts; the second is news;
 *    the third is the absence of news.
 * 2. within a kind, by the project's priority, P0 first; no priority and "no project" last.
 * 3. then the longest wait, the most recent change, the longest silence.
 * The first `BRIEFING_LIMIT` are returned. Closed projects appear only when a session of theirs needs the user.
 * `reader` names whose last visit counts (see `markOverviewRead`); nothing is written here. The sentences are in
 * `language`; the titles and positions they quote stay as they are.
 */
export function briefing(db: DatabaseSync, now: Date, scope: { area?: string; reader?: string }, language: Language = 'en'): Briefing {
  const { projects, unlinked } = survey(db, now, scope.area, language);
  const en = language === 'en';
  const ranked: Array<BriefingItem & { priority: Priority | null }> = [];

  for (const { line, waiting } of projects) {
    if (waiting.length === 0) continue;
    ranked.push({ kind: 'needs_you', project_id: line.project_id, priority: line.priority, sentence: waitingSentence(line.title, waiting, now, language), at: waiting[0].since });
  }
  if (scope.area === undefined && unlinked.waiting.length > 0) {
    ranked.push({ kind: 'needs_you', project_id: null, priority: null, sentence: waitingSentence(null, unlinked.waiting, now, language), at: unlinked.waiting[0].since });
  }

  const visit = db.prepare('SELECT last_event_id FROM reader_cursors WHERE reader = ?').get(scope.reader ?? 'local') as { last_event_id: number } | undefined;
  const windowStart = new Date(now.getTime() - FIRST_VISIT_WINDOW_MS).toISOString();
  const since = new Map<string, Array<{ recorded_at: string; before: string }>>();
  // Events are recorded in id order, so the walk back from the newest can stop at the first one outside the window.
  const newestFirst = db.prepare('SELECT project_id, recorded_at, before FROM events WHERE id > ? ORDER BY id DESC').iterate(visit?.last_event_id ?? 0);
  for (const event of newestFirst as Iterable<{ project_id: string | null; recorded_at: string; before: string }>) {
    if (!visit && event.recorded_at < windowStart) break;
    if (event.project_id === null || !event.before.includes('"module_items:')) continue;
    const events = since.get(event.project_id);
    if (events) events.push(event);
    else since.set(event.project_id, [event]);
  }
  for (const { line, progressPosition, isClosed, rows } of projects) {
    const events = since.get(line.project_id);
    if (isClosed || progressPosition === null || events === undefined) continue;
    // Both positions are taken at the same `now`, so a part that only counts time ("9 天") is not a change.
    const was = positionOf(line.template, itemsByList(rowsBefore(rows, events)), now, language);
    if (was === progressPosition) continue;
    let sentence: string;
    if (was === null) sentence = en ? `${line.title} is now at: ${progressPosition}.` : `「${line.title}」现在是：${progressPosition}`;
    else sentence = en ? `${line.title} went from "${was}" to "${progressPosition}".` : `「${line.title}」从“${was}”变成了“${progressPosition}”`;
    ranked.push({ kind: 'position_changed', project_id: line.project_id, priority: line.priority, sentence, at: events[0].recorded_at });
  }

  for (const { line, isClosed } of projects) {
    if (isClosed || line.tier !== 'focus' || line.health !== 'quiet') continue;
    const silence = elapsed(now.getTime() - Date.parse(line.last_activity_at), language);
    const sentence = en ? `${line.title} has been quiet for ${silence}.` : `「${line.title}」已经 ${silence}没有动静`;
    ranked.push({ kind: 'quiet', project_id: line.project_id, priority: line.priority, sentence, at: line.last_activity_at });
  }

  ranked.sort(
    (a, b) =>
      BRIEFING_KINDS.indexOf(a.kind) - BRIEFING_KINDS.indexOf(b.kind) ||
      priorityRank(a.priority) - priorityRank(b.priority) ||
      (a.kind === 'position_changed' ? compareText(b.at, a.at) : compareText(a.at, b.at)),
  );
  const { newest } = db.prepare('SELECT coalesce(max(id), 0) AS newest FROM events').get() as { newest: number };
  return {
    items: ranked.slice(0, BRIEFING_LIMIT).map(({ kind, project_id, sentence, at }) => ({ kind, project_id, sentence, at })),
    omitted: Math.max(0, ranked.length - BRIEFING_LIMIT),
    through_event_id: newest,
  };
}

/** The weekly review looks back this far. */
const REVIEW_WINDOW_MS = 7 * 86_400_000;

export type ModelChange = {
  event_id: number;
  at: string;
  op: ModelChangeOp;
  module: ModuleId;
  /** The card and list the item is in: "Now / Next · Next". */
  list: string;
  /** The item as the change left it, in one line; for a reordering, the item it put first. */
  text: string;
  /** The revert in effect that undid it, so reverting that one brings the change back; `null` while the change holds. */
  reverted_by: number | null;
};

/**
 * The model's changes to the module items of a project in the week before `now` (`since`), newest first, one per
 * event, for the weekly review to keep or undo. Nothing is written.
 */
export function projectChanges(db: DatabaseSync, now: Date, projectId: string): { since: string; changes: ModelChange[] } {
  const since = new Date(now.getTime() - REVIEW_WINDOW_MS).toISOString();
  const project = db.prepare('SELECT template FROM projects WHERE id = ?').get(projectId) as { template: TemplateId | null } | undefined;
  const events = db
    .prepare(
      `SELECT id, recorded_at, op, args, before, after, reverted_by FROM events
       WHERE project_id = ? AND actor <> 'user' AND actor <> ? AND coalesce(json_extract(args, '$.archived'), 0) = 0
         AND recorded_at >= ? AND op IN (SELECT value FROM json_each(?)) ORDER BY id DESC`,
    )
    .all(projectId, MIGRATION_ACTOR, since, JSON.stringify(MODEL_CHANGE_OPS)) as Array<{
      id: number; recorded_at: string; op: ModelChangeOp; args: string; before: string; after: string; reverted_by: number | null;
    }>;
  const item = db.prepare('SELECT module, slot, content FROM module_items WHERE id = ?');
  const revertOf = db.prepare('SELECT reverted_by FROM events WHERE id = ?');
  return {
    since,
    changes: events.map((event) => {
      const args = JSON.parse(event.args) as { id?: string; ids?: string[] };
      const before = JSON.parse(event.before) as Record<string, unknown>;
      // An add may renumber the list around the new item, so the item it is about is the one it inserted.
      let id: string;
      if (event.op === 'add_module_item') id = parseEntityKey(Object.keys(before).find((key) => before[key] === null)!).id;
      else if (event.op === 'rank_module_items') id = args.ids![0];
      else id = args.id!;
      const row = item.get(id) as { module: ModuleId; slot: string; content: string };
      const written = (JSON.parse(event.after) as Record<string, { content?: string }>)[`module_items:${id}`]?.content;
      const slot = slotOf(row.module, row.slot)!;
      let text = String((JSON.parse(written ?? row.content) as Record<string, unknown>)[slot.headline]);
      if (slot.refers?.field === slot.headline) {
        // A choice names the option it picked by id; the option's own headline says which.
        const named = JSON.parse((item.get(text) as { content: string }).content) as Record<string, unknown>;
        text = String(named[slotOf(row.module, slot.refers.slot)!.headline]);
      }
      // Undo, redo, undo again: each revert undoes the one before it, so the change stays undone after an odd number.
      let revertedBy: number | null = null;
      for (let revert = event.reverted_by; revert !== null; revert = (revertOf.get(revert) as { reverted_by: number | null }).reverted_by) {
        revertedBy = revertedBy === null ? revert : null;
      }
      return {
        event_id: event.id, at: event.recorded_at, op: event.op, module: row.module, list: listLabel(row.module, slot, project?.template ?? null), text,
        reverted_by: revertedBy,
      };
    }),
  };
}
