import type { DatabaseSync } from 'node:sqlite';

import { readLocks } from '../domain/changes.ts';
import { execute } from '../domain/execute.ts';
import { MIGRATION_ACTOR } from '../domain/modules/definition.ts';
import type { ModuleId } from '../domain/modules/definition.ts';
import { readAreas, sourceTime } from '../domain/modules/ops.ts';
import { alignedWithBaseline } from '../domain/modules/progress.ts';
import type { ExperimentContent } from '../domain/modules/progress.ts';
import { MODULES, TEMPLATES } from '../domain/modules/templates.ts';
import type { TemplateId } from '../domain/modules/templates.ts';
import type { DomainDeps } from '../domain/types.ts';
import { CURATOR_ACTOR } from './curator-tools.ts';
import { isPausing } from './llm.ts';
import type { LlmErrorKind, LlmRunner } from './llm.ts';
import { gapsOf, oldLedger, runModuleFill } from './module-fill.ts';
import type { LedgerRecord } from './module-fill.ts';
import { fillableModules, OPEN_PROJECT, BY_PRIORITY, runAreaPick, runChapterRouting, runTemplatePick } from './module-route.ts';

export { MIGRATION_ACTOR };

// Moves a project from the old board (milestones, todos, decisions, blockers) to modules, once. A module that chapters
// were routed to is filled from those, as it will be from then on; a module no chapter bears on (always the case when
// the project's sessions predate the turn index) has only the old board to go by. Goal always starts from the brief
// the old board held, and the open todos are always offered to Now / Next. Nothing of the old board is deleted or
// changed.

/** Of a project's open todos, at most this many become Now / Next items; the rest are archived, where the user can restore them. */
export const KEPT_TODOS = 8;
/** Calls one module may take to work off its chapters before the migration moves on. */
const MODULE_ROUNDS = 10;

export type MigrationResult = {
  project: string;
  template: TemplateId | null;
  /** Why the template was chosen; `null` when the project already had one. */
  reason: string | null;
  /** `chapters` when the project's sessions have any; modules they did not bear on were still filled from the old board. */
  source: 'chapters' | 'ledger';
  calls: number;
  todos: { kept: number; archived: number };
  blockers_archived: number;
  /** Steps that did not go through, in the model runner's words. */
  failures: string[];
  /** The model runner asked for a pause (rate limit, overload, credentials): the caller should stop. */
  isPaused: boolean;
};

/** Open projects in the order they are migrated: the most important first. */
export function projectsToMigrate(db: DatabaseSync): string[] {
  return db.prepare(`SELECT p.id FROM projects p WHERE ${OPEN_PROJECT} ORDER BY ${BY_PRIORITY}`).all().map((row) => String(row.id));
}

/** An old record as an archived Now / Next item: one line, cut to what the list takes. */
function archive(db: DatabaseSync, deps: DomainDeps, projectId: string, record: LedgerRecord, reason: string): boolean {
  const text = record.text.replace(/\s+/g, ' ').trim().slice(0, 200);
  const result = execute(db, deps, {
    op: 'add_module_item',
    args: { project: projectId, module: 'now_next', slot: 'next', content: { text }, archived: true },
    actor: MIGRATION_ACTOR,
    reason,
    evidence: record.sources,
  });
  return result.status === 'applied';
}

/**
 * Migrates one project with a handful of model calls, one at a time: a template if it has none, the routing of its
 * chapters, one fill per module, the archive of what was not kept, and Status last.
 */
export async function migrateProject(db: DatabaseSync, deps: DomainDeps, runner: LlmRunner, projectId: string, opts: { model: string }): Promise<MigrationResult> {
  const result: MigrationResult = { project: projectId, template: null, reason: null, source: 'ledger', calls: 0, todos: { kept: 0, archived: 0 }, blockers_archived: 0, failures: [], isPaused: false };
  const failed = (step: string, failure: { kind: LlmErrorKind; message: string }): void => {
    result.failures.push(`${step}: ${failure.kind}: ${failure.message}`);
    if (isPausing(failure.kind)) result.isPaused = true;
  };

  const project = db.prepare('SELECT template, area, locks FROM projects WHERE id = ?').get(projectId) as { template: TemplateId | null; area: string | null; locks: string };
  const migrationOpts = { ...opts, actor: MIGRATION_ACTOR };
  result.template = project.template;
  if (project.template === null) {
    result.calls += 1;
    const picked = await runTemplatePick(db, deps, runner, projectId, migrationOpts);
    if (picked.status === 'failed') {
      failed('template', picked);
      return result;
    }
    result.template = picked.template;
    result.reason = picked.reason;
  } else if (project.area === null && readAreas(db).length > 0 && !readLocks(project).includes('area')) {
    result.calls += 1;
    const pickedArea = await runAreaPick(db, deps, runner, projectId, migrationOpts);
    if (pickedArea.status === 'failed') {
      failed('area', pickedArea);
      if (result.isPaused) return result;
    }
  }
  const template = result.template!;

  const hasChapters = db
    .prepare(
      `SELECT 1 FROM session_chapters c JOIN contributions l ON l.session_key = c.session_key AND l.deleted_at IS NULL
       JOIN sessions s ON s.key = c.session_key AND coalesce(s.ignored, 0) = 0 WHERE l.project_id = ? LIMIT 1`,
    )
    .get(projectId) !== undefined;
  result.source = hasChapters ? 'chapters' : 'ledger';
  for (let remaining = hasChapters; remaining && !result.isPaused; ) {
    result.calls += 1;
    const routed = await runChapterRouting(db, deps, runner, projectId, opts);
    if (routed.status === 'failed') {
      failed('route', routed);
      break;
    }
    remaining = routed.remaining;
  }

  const { brief, milestone: milestones, decision: decisions, todo: todos, blocker: blockers } = oldLedger(db, projectId);
  const hasPending = db.prepare("SELECT 1 FROM module_fills WHERE project_id = ? AND module = ? AND pending <> '[]'");
  /**
   * What each module reads from the old board: the brief for Goal, the open todos for Now / Next, the rest only where
   * no chapter was routed. Path reads the brief too: a project with no milestones would otherwise give it nothing at all.
   */
  const ledgerFor = (module: ModuleId): LedgerRecord[] => {
    if (module === 'goal') return brief;
    if (module === 'now_next') return todos;
    if (hasPending.get(projectId, module) !== undefined) return [];
    if (module === 'path') return [...brief, ...milestones];
    if (module === 'decisions') return decisions;
    return [...brief, ...milestones, ...decisions];
  };

  const kept = new Set<string>();
  for (const module of fillableModules(template)) {
    // The old records are read once; what is left after that is chapters still pending.
    let ledger: LedgerRecord[] = ledgerFor(module);
    for (let round = 0; round < MODULE_ROUNDS && !result.isPaused; round++) {
      const filled = await runModuleFill(db, deps, runner, projectId, module, { ...migrationOpts, ledger: { records: ledger, keepTodos: KEPT_TODOS } });
      if (filled.status === 'failed') {
        result.calls += 1;
        failed(`fill ${module}`, filled);
        break;
      }
      if (filled.called) result.calls += 1;
      for (const address of filled.cited) kept.add(address);
      ledger = [];
      const { pending } = db.prepare('SELECT pending FROM module_fills WHERE project_id = ? AND module = ?').get(projectId, module) as { pending: string };
      if (pending === '[]') break;
    }
  }

  for (const todo of todos) {
    if (kept.has(todo.address)) result.todos.kept += 1;
    else if (archive(db, deps, projectId, todo, '旧看板的 todo，迁移时没有留在 Now / Next 里')) result.todos.archived += 1;
  }
  for (const blocker of blockers) {
    if (archive(db, deps, projectId, blocker, '旧看板的阻塞；等你处理的事现在只来自会话状态')) result.blockers_archived += 1;
  }

  if (!result.isPaused) {
    const status = await runModuleFill(db, deps, runner, projectId, 'status', migrationOpts);
    if (status.status === 'failed') {
      result.calls += 1;
      failed('fill status', status);
    } else if (status.called) {
      result.calls += 1;
    }
  }
  return result;
}

// ---- one-time repairs ----------------------------------------------------------------------------------------------

/** Set by the migration that brought these repairs; `runDueRepairs` clears it once they ran. */
const REPAIRS_DUE = 'module_repairs_due';

/**
 * Marks due, for one fill each, the modules of open projects that are empty where the page needs them (`gapsOf`): the
 * progress module that gives the project its position, and Goal without Why or Not doing. That fill reads the
 * project's latest chapters and old board; one with nothing to read makes no call. Returns how many were marked.
 */
export function queueGapFills(db: DatabaseSync, now: Date): number {
  const projects = db.prepare(`SELECT p.id, p.template FROM projects p WHERE ${OPEN_PROJECT} AND p.template IS NOT NULL ORDER BY ${BY_PRIORITY}`).all() as Array<{ id: string; template: TemplateId }>;
  const due = db.prepare(
    `INSERT INTO module_fills (project_id, module, due_since) VALUES (?, ?, ?)
     ON CONFLICT(project_id, module) DO UPDATE SET due_since = coalesce(due_since, excluded.due_since)`,
  );
  let marked = 0;
  for (const project of projects) {
    const progress = TEMPLATES[project.template].modules.find((module) => MODULES[module].position !== undefined)!;
    for (const module of [progress, 'goal' as const].filter((candidate) => gapsOf(db, project.id, candidate).length > 0)) {
      due.run(project.id, module, now.toISOString());
      marked += 1;
    }
  }
  return marked;
}

/**
 * Brings the runs of Experiments written before the operations aligned them up to what a fill writes now, as the
 * curator's edits citing each item's own sources: a metric or unit spelled differently from the baseline's takes the
 * baseline's spelling (see `alignedWithBaseline`), and a run with no date takes the day of its latest chapter or turn
 * source, when it has one. Returns how many items were edited.
 */
export function repairExperimentRuns(db: DatabaseSync, deps: DomainDeps): number {
  const runs = db
    .prepare(
      `SELECT m.id, m.project_id, m.slot, m.content, m.sources, m.locks FROM module_items m JOIN projects p ON p.id = m.project_id AND p.deleted_at IS NULL
       WHERE m.module = 'experiments' AND m.state = 'active' AND m.deleted_at IS NULL ORDER BY m.slot <> 'baseline', m.rank, m.seq`,
    )
    .all() as Array<{ id: string; project_id: string; slot: string; content: string; sources: string; locks: string }>;
  const baselines = new Map(runs.filter((run) => run.slot === 'baseline').reverse().map((run) => [run.project_id, JSON.parse(run.content) as ExperimentContent]));
  let edited = 0;
  for (const run of runs) {
    const content = JSON.parse(run.content) as ExperimentContent;
    const sources = JSON.parse(run.sources) as string[];
    const baseline = baselines.get(run.project_id);
    const aligned = run.slot === 'baseline' || baseline === undefined ? content : alignedWithBaseline(content, baseline, readLocks(run));
    const times = sources.filter((source) => source.startsWith('s:')).flatMap((source) => sourceTime(db, source) ?? []);
    const ranOn = content.ran_on ?? (times.length > 0 ? new Date(Math.max(...times)).toISOString().slice(0, 10) : null);
    const patch = {
      ...(aligned.metric !== content.metric ? { metric: aligned.metric } : {}),
      ...(aligned.unit !== content.unit ? { unit: aligned.unit } : {}),
      ...(ranOn !== content.ran_on ? { ran_on: ranOn } : {}),
    };
    if (Object.keys(patch).length === 0) continue;
    const applied = execute(db, deps, {
      op: 'edit_module_item', args: { project: run.project_id, id: run.id, content: patch }, actor: CURATOR_ACTOR,
      reason: '与基线对齐指标写法，补上实验日期（取自所引章节或回合的时间）', evidence: sources,
    });
    // An edit the operations refuse (a field the user set) leaves the run as it is.
    if (applied.status === 'applied') edited += 1;
  }
  return edited;
}

/** Runs the repairs above once, when the migration that brought them left them due. */
export function runDueRepairs(db: DatabaseSync, deps: DomainDeps): { gaps: number; runs: number } | null {
  if (db.prepare('SELECT 1 FROM settings WHERE key = ?').get(REPAIRS_DUE) === undefined) return null;
  const repaired = { gaps: queueGapFills(db, deps.now()), runs: repairExperimentRuns(db, deps) };
  db.prepare('DELETE FROM settings WHERE key = ?').run(REPAIRS_DUE);
  return repaired;
}
