import type { DatabaseSync } from 'node:sqlite';

import { z } from 'zod';

import { ContextAddressError, parseChapterAddress } from '../../context/address.ts';
import { resolveSession } from '../../context/read.ts';
import { addItemLocks, addLocks, readLocks, readRow } from '../changes.ts';
import type { Row } from '../changes.ts';
import type { Handler, OpContext } from '../execute.ts';
import { EVIDENCE_RE } from '../ops.ts';
import type { OpArgs, OpName } from '../ops.ts';
import { loadProject } from '../projects-ops.ts';
import { OpRejected } from '../types.ts';
import { foldLine, line } from './definition.ts';
import type { ModuleId, SlotDefinition } from './definition.ts';
import { alignedWithBaseline } from './progress.ts';
import type { ExperimentContent } from './progress.ts';
import { MODULES, modulesOf, slotOf } from './templates.ts';
import type { TemplateId } from './templates.ts';

type Content = Record<string, unknown>;
type List = { project: string; module: ModuleId; slot: string };

/** Splices into SQL; bound with a list's project, module and slot, in that order. */
const IN_LIST = 'project_id = ? AND module = ? AND slot = ?';

function loadSlot(module: ModuleId, slot: string): SlotDefinition {
  const found = slotOf(module, slot);
  if (!found) throw new OpRejected('invalid', `module ${module} has no list ${JSON.stringify(slot)}`);
  return found;
}

/**
 * The item `id` of project `projectId` that is not deleted. Missing or in another project → `not_found`. A deleted one
 * is `vetoed` for an AI (only the user deletes, and an AI may not bring it back) and `not_found` for the user.
 */
function loadItem(ctx: OpContext, projectId: string, id: string): Row {
  const row = readRow(ctx.db, 'module_items', id);
  if (!row || row.project_id !== projectId) throw new OpRejected('not_found', `item ${id} not found in project ${projectId}`);
  if (row.deleted_at !== null) {
    if (ctx.ai && row.vetoed === 1) throw new OpRejected('vetoed', `the user deleted item ${id}; an AI may not change or restore it`);
    throw new OpRejected('not_found', `item ${id} not found in project ${projectId}`);
  }
  return row;
}

/** The active items of a list, top first. */
function activeItems(ctx: OpContext, list: List): Array<{ id: string; rank: number; locks: string; content: string }> {
  return ctx.db
    .prepare(`SELECT id, rank, locks, content FROM module_items WHERE ${IN_LIST} AND state = 'active' AND deleted_at IS NULL ORDER BY rank, seq`)
    .all(list.project, list.module, list.slot) as Array<{ id: string; rank: number; locks: string; content: string }>;
}

function parseContent(slot: SlotDefinition, content: Content): Content {
  const parsed = slot.fields.safeParse(content);
  if (!parsed.success) throw new OpRejected('invalid', `invalid ${slot.id} item: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

/** `runOp` checks an AI's evidence; the user's reaches an item's sources too, so both are checked here. */
function checkSources(sources: string[]): void {
  const malformed = sources.find((source) => !EVIDENCE_RE.test(source));
  if (malformed !== undefined) throw new OpRejected('invalid', `${JSON.stringify(malformed)} is not an evidence address`);
}

function sourcesWith(row: Row, added: string[]): string {
  return JSON.stringify([...new Set([...(JSON.parse(String(row.sources)) as string[]), ...added])]);
}

/** The ids a content's reference field holds (one id or a list of them). */
function referred(slot: SlotDefinition, content: Content): string[] {
  if (!slot.refers) return [];
  const value = content[slot.refers.field];
  return (Array.isArray(value) ? value : [value]) as string[];
}

/**
 * A reference field must name items of its target list that are not deleted, never the item itself, and (when a list
 * refers to itself, as Path's outcomes do) never close a loop: the outcomes are drawn as a graph that only goes forward.
 */
function checkReferences(ctx: OpContext, list: List, slot: SlotDefinition, content: Content, self: string | null): void {
  if (!slot.refers) return;
  const target = loadSlot(list.module, slot.refers.slot);
  const rows = ctx.db
    .prepare(`SELECT id, content FROM module_items WHERE ${IN_LIST} AND deleted_at IS NULL`)
    .all(list.project, list.module, target.id) as Array<{ id: string; content: string }>;
  const next = new Map(rows.map((row) => [row.id, referred(target, JSON.parse(row.content))]));
  const named = referred(slot, content);
  const missing = named.find((id) => !next.has(id));
  if (missing !== undefined) throw new OpRejected('invalid', `${slot.refers.field} names ${missing}, which is not an item of ${target.id}`);
  if (self === null || target.id !== slot.id) return;
  const pending = [...named];
  const seen = new Set<string>();
  for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
    if (id === self) throw new OpRejected('invalid', `${slot.refers.field} would make item ${self} depend on itself`);
    if (seen.has(id)) continue;
    seen.add(id);
    pending.push(...(next.get(id) ?? []));
  }
}

/**
 * An AI's run of Experiments that names the baseline's metric or unit another way takes the baseline's spelling, so
 * the page can say how far it is from the baseline; a field the user set (`kept`) stays theirs.
 */
function alignRun(ctx: OpContext, list: List, content: Content, kept: string[]): Content {
  if (!ctx.ai || list.module !== 'experiments' || list.slot === 'baseline') return content;
  const [baseline] = activeItems(ctx, { ...list, slot: 'baseline' });
  if (baseline === undefined) return content;
  return alignedWithBaseline(content as ExperimentContent, JSON.parse(baseline.content) as ExperimentContent, kept);
}

/**
 * When the conversation a source points at happened; `null` for a source that is not a turn, chapter, chunk or digest
 * we hold. A chapter counts by its last turn: one still being written is as new as what was last said in it.
 */
export function sourceTime(db: DatabaseSync, source: string): number | null {
  const turn = /^s:([^\s#]+)#([1-9]\d*)$/.exec(source);
  const chapter = parseChapterAddress(source);
  let row: { at: string | null } | undefined;
  if (turn || chapter) {
    let key: string;
    try {
      key = resolveSession(db, turn ? turn[1] : chapter!.session).key;
    } catch (error) {
      if (error instanceof ContextAddressError) return null;
      throw error;
    }
    const at = 'SELECT coalesce(ts_end, ts_start) AS at FROM turns WHERE session_key = ?1 AND n = ';
    row = (turn
      ? db.prepare(`${at}?2`).get(key, Number(turn[2]))
      : db.prepare(`${at}(SELECT turn_end FROM session_chapters WHERE session_key = ?1 AND position = ?2)`).get(key, chapter!.chapter)) as typeof row;
  } else {
    const stored = /^(chunk|digest):([1-9]\d*)/.exec(source);
    if (!stored) return null;
    // The table name is one of two constants picked by the pattern above.
    row = db.prepare(`SELECT coalesce(ts_end, ts_start) AS at FROM ${stored[1]}s WHERE id = ?`).get(Number(stored[2])) as typeof row;
  }
  return row?.at ? Date.parse(row.at) : null;
}

/**
 * An AI may not add what its list already holds (it should edit that item), nor what the user deleted from it. The
 * comparison is the item's headline, ignoring case and spacing. A deleted item may come back only on a new fact: a
 * source from a conversation that happened after the deletion.
 */
function refuseRepeat(ctx: OpContext, list: List, slot: SlotDefinition, content: Content): void {
  const wording = (of: Content): string => String(of[slot.headline]).trim().replace(/\s+/gu, ' ').toLowerCase();
  const wanted = wording(content);
  const rows = ctx.db
    .prepare(`SELECT id, content, state, deleted_at, vetoed FROM module_items WHERE ${IN_LIST} ORDER BY rowid`)
    .all(list.project, list.module, list.slot) as Array<{ id: string; content: string; state: string; deleted_at: string | null; vetoed: number }>;
  const same = rows.filter((row) => wording(JSON.parse(row.content)) === wanted);
  const live = same.find((row) => row.deleted_at === null && row.state === 'active');
  if (live) throw new OpRejected('conflict', `item ${live.id} already says this; edit it instead of adding another`);
  const deletions = same.filter((row) => row.vetoed === 1 && row.deleted_at !== null).map((row) => Date.parse(String(row.deleted_at)));
  if (deletions.length === 0) return;
  const deletedAt = Math.max(...deletions);
  const isNewFact = ctx.evidence.some((source) => (sourceTime(ctx.db, source) ?? 0) > deletedAt);
  if (!isNewFact) {
    throw new OpRejected('vetoed', `the user deleted this item at ${new Date(deletedAt).toISOString()}; add it again only with a source from after that`);
  }
}

function addItem(ctx: OpContext, args: OpArgs<'add_module_item'>): { id: string } {
  const project = loadProject(ctx, args.project);
  // Items of a module outside the template would be stored but never shown.
  if (!modulesOf(project.template as TemplateId | null).includes(args.module)) {
    throw new OpRejected('invalid', `module ${args.module} is not part of this project's template`);
  }
  const list: List = { project: args.project, module: args.module, slot: args.slot };
  const slot = loadSlot(args.module, args.slot);
  const content = alignRun(ctx, list, parseContent(slot, args.content), []);
  checkSources(ctx.evidence);
  checkReferences(ctx, list, slot, content, null);

  const active = activeItems(ctx, list);
  let rank = 0;
  if (!args.archived) {
    // A list of one holds a single statement that changes over time: a second one would only push the first out of sight.
    if (ctx.ai && slot.cap === 1 && active.length > 0) {
      throw new OpRejected('conflict', `${list.module}.${slot.id} holds one item and has it: edit ${active[0].id} instead of adding another`);
    }
    if (ctx.ai) refuseRepeat(ctx, list, slot, content);
    const at = Math.min(args.rank ?? active.length, active.length);
    const above = active[at - 1]?.rank;
    const below = active[at]?.rank;
    rank = above === undefined ? (below === undefined ? 0 : below - 1) : below === undefined ? above + 1 : (above + below) / 2;
    if (rank === above || rank === below) {
      // Halving the same gap again and again runs out of precision: renumber the list, leaving place `at` free.
      active.forEach((item, index) => ctx.changes.update('module_items', item.id, { rank: index < at ? index : index + 1 }));
      rank = at;
    }
  }

  const id = ctx.deps.newId('mi');
  const { last } = ctx.db
    .prepare(`SELECT coalesce(max(seq), 0) AS last FROM module_items WHERE ${IN_LIST}`)
    .get(list.project, list.module, list.slot) as { last: number };
  ctx.changes.insert('module_items', {
    id,
    project_id: args.project,
    module: args.module,
    slot: args.slot,
    seq: last + 1,
    rank,
    content: JSON.stringify(content),
    state: args.archived ? 'archived' : 'active',
    ended_at: args.archived ? ctx.occurredAt : null,
    sources: JSON.stringify([...new Set(ctx.evidence)]),
    // The fields a user gave are theirs; an AI's item starts unlocked.
    locks: ctx.ai ? '[]' : addItemLocks({}, Object.keys(args.content)),
    created_by: ctx.actor,
    created_at: ctx.deps.now().toISOString(),
  });
  return { id };
}

function editItem(ctx: OpContext, args: OpArgs<'edit_module_item'>): { id: string } {
  loadProject(ctx, args.project);
  const row = loadItem(ctx, args.project, args.id);
  const module = row.module as ModuleId;
  const slot = loadSlot(module, String(row.slot));
  const current = JSON.parse(String(row.content)) as Content;
  const given = args.content ?? {};
  const content = alignRun(ctx, { project: args.project, module, slot: slot.id }, parseContent(slot, { ...current, ...given }), readLocks(row));
  const changed = Object.keys(given).filter((key) => JSON.stringify(content[key]) !== JSON.stringify(current[key]));
  const locked = changed.filter((key) => readLocks(row).includes(key));
  if (ctx.ai && locked.length > 0) {
    throw new OpRejected('not_allowed', `the user set ${locked.join(', ')} of item ${args.id}; an AI may not change ${locked.length === 1 ? 'it' : 'them'}`);
  }
  checkReferences(ctx, { project: args.project, module, slot: slot.id }, slot, content, args.id);
  checkSources([...ctx.evidence, ...(args.sources ?? [])]);
  if (ctx.ai && args.sources?.length === 0) throw new OpRejected('missing_evidence', 'an AI may not leave an item without a source');

  ctx.changes.update('module_items', args.id, {
    content: JSON.stringify(content),
    sources: args.sources ? JSON.stringify([...new Set(args.sources)]) : sourcesWith(row, ctx.evidence),
    locks: ctx.ai ? undefined : addItemLocks(row, Object.keys(given)),
  });
  return { id: args.id };
}

function rankItems(ctx: OpContext, args: OpArgs<'rank_module_items'>): void {
  loadProject(ctx, args.project);
  loadSlot(args.module, args.slot);
  const active = activeItems(ctx, args);
  const placed = new Set(args.ids);
  if (placed.size !== args.ids.length) throw new OpRejected('invalid', 'ids names an item twice');
  const stray = args.ids.find((id) => !active.some((item) => item.id === id));
  if (stray !== undefined) throw new OpRejected('not_found', `item ${stray} is not an active item of ${args.module}.${args.slot}`);

  const before = active.map((item) => item.id);
  const order = [...args.ids, ...before.filter((id) => !placed.has(id))];
  if (ctx.ai) {
    // An AI may place items around the ones the user ordered, but not change the order the user gave those.
    const userOrdered = new Set(active.filter((item) => readLocks(item).includes('rank')).map((item) => item.id));
    const kept = (ids: string[]): string => ids.filter((id) => userOrdered.has(id)).join(' ');
    if (kept(order) !== kept(before)) throw new OpRejected('not_allowed', 'the user put some of these items in order; an AI may not reorder them');
  }
  order.forEach((id, index) => {
    const item = active.find((candidate) => candidate.id === id)!;
    ctx.changes.update('module_items', id, { rank: index, locks: !ctx.ai && placed.has(id) ? addItemLocks(item, ['rank']) : undefined });
  });
}

/** Takes an item out of the active list into history. Its evidence joins the item's sources. */
function endItem(ctx: OpContext, args: { project: string; id: string }, state: 'done' | 'superseded', endedAt: string): void {
  loadProject(ctx, args.project);
  const row = loadItem(ctx, args.project, args.id);
  if (row.state === state) return;
  if (row.state !== 'active') throw new OpRejected('invalid', `item ${args.id} is already ${String(row.state)}`);
  const slot = loadSlot(row.module as ModuleId, String(row.slot));
  if (state === 'done' && slot.statusField !== undefined) {
    throw new OpRejected('invalid', `items of ${String(row.module)}.${slot.id} stay in place: change ${slot.statusField} instead of marking one done`);
  }
  // The lock is set when the user undoes an AI's earlier attempt: what was known then may not end the item again.
  if (ctx.ai && readLocks(row).includes('state')) {
    throw new OpRejected('not_allowed', `the user put item ${args.id} back in the active list; an AI may not take it out again`);
  }
  checkSources(ctx.evidence);
  ctx.changes.update('module_items', args.id, { state, ended_at: endedAt, sources: sourcesWith(row, ctx.evidence) });
}

/** The user's delete is a veto: a tombstone that keeps an AI from adding the same thing again. */
function deleteItems(ctx: OpContext, ids: string[]): void {
  const deletedAt = ctx.deps.now().toISOString();
  for (const id of ids) ctx.changes.update('module_items', id, { deleted_at: deletedAt, vetoed: 1 });
  ctx.isVeto = true;
}

function clearOverflow(ctx: OpContext, args: OpArgs<'clear_module_overflow'>): void {
  loadProject(ctx, args.project);
  const slots = args.slot === undefined ? MODULES[args.module].slots : [loadSlot(args.module, args.slot)];
  deleteItems(ctx, slots.flatMap((slot) => {
    const active = activeItems(ctx, { project: args.project, module: args.module, slot: slot.id });
    return foldLine(slot, active.map((item) => ({ id: item.id, content: JSON.parse(item.content) as Content }))).below.map((item) => item.id);
  }));
}

function restoreItem(ctx: OpContext, args: OpArgs<'restore_module_item'>): void {
  loadProject(ctx, args.project);
  const row = readRow(ctx.db, 'module_items', args.id);
  if (!row || row.project_id !== args.project) throw new OpRejected('not_found', `item ${args.id} not found in project ${args.project}`);
  const list: List = { project: args.project, module: row.module as ModuleId, slot: String(row.slot) };
  const active = activeItems(ctx, list);
  // A deleted item comes back as it was; an archived one comes back into the list, at its end.
  if (row.deleted_at !== null) ctx.changes.update('module_items', args.id, { deleted_at: null, vetoed: 0 });
  else if (row.state === 'archived') ctx.changes.update('module_items', args.id, { state: 'active', ended_at: null, rank: (active.at(-1)?.rank ?? -1) + 1 });
}

function setTemplate(ctx: OpContext, args: OpArgs<'set_template'>): void {
  const project = loadProject(ctx, args.project);
  // A new project gets its template from the model without asking; changing one is the user's decision alone.
  if (ctx.ai && project.template !== null) throw new OpRejected('user_only', "only the user may change a project's template");
  ctx.changes.update('projects', args.project, { template: args.template });
}

function setArea(ctx: OpContext, args: OpArgs<'set_area'>): void {
  const project = loadProject(ctx, args.project);
  if (args.area !== null && !readAreas(ctx.db).includes(args.area)) {
    throw new OpRejected('invalid', `${JSON.stringify(args.area)} is not one of the user's areas`);
  }
  if (!ctx.ai) {
    ctx.changes.update('projects', args.project, { area: args.area, locks: addLocks(project, ['area']), user_touched: 1 });
    return;
  }
  if (args.area === null) {
    throw new OpRejected('user_only', 'only the user may take a project out of its area');
  }
  if (readLocks(project).includes('area')) {
    if (project.area === args.area) return;
    throw new OpRejected('not_allowed', "the user set this project's area; an AI may not change it");
  }
  if (project.area !== null) {
    if (project.area === args.area) return;
    throw new OpRejected('user_only', "only the user may change a project's area once it is set");
  }
  ctx.changes.update('projects', args.project, { area: args.area });
}

function setPriority(ctx: OpContext, args: OpArgs<'set_priority'>): void {
  const project = loadProject(ctx, args.project);
  if (!ctx.ai) {
    ctx.changes.update('projects', args.project, { priority: args.priority, locks: addLocks(project, ['priority']), user_touched: 1 });
    return;
  }
  if (readLocks(project).includes('priority') && project.priority !== args.priority) {
    throw new OpRejected('not_allowed', "the user set this project's priority; an AI may not change it");
  }
  ctx.changes.update('projects', args.project, { priority: args.priority });
}

export const MODULE_HANDLERS: Partial<Record<OpName, Handler>> = {
  add_module_item: addItem,
  edit_module_item: editItem,
  rank_module_items: rankItems,
  complete_module_item: (ctx, args: OpArgs<'complete_module_item'>) => endItem(ctx, args, 'done', ctx.occurredAt),
  supersede_module_item: (ctx, args: OpArgs<'supersede_module_item'>) => endItem(ctx, args, 'superseded', args.until ?? ctx.occurredAt),
  delete_module_item: (ctx, args: OpArgs<'delete_module_item'>) => {
    loadProject(ctx, args.project);
    loadItem(ctx, args.project, args.id);
    deleteItems(ctx, [args.id]);
  },
  clear_module_overflow: clearOverflow,
  restore_module_item: restoreItem,
  set_template: setTemplate,
  set_area: setArea,
  set_priority: setPriority,
};

const AREA_CHARS = 40;
const MAX_AREAS = 20;
const Areas = z
  .array(line(AREA_CHARS))
  .max(MAX_AREAS)
  .refine((areas) => new Set(areas).size === areas.length, 'an area is listed twice');

/** The user's own list of areas (company, personal, ...), in the order they gave. */
export function readAreas(db: DatabaseSync): string[] {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'areas'").get() as { value: string } | undefined;
  return row === undefined ? [] : (JSON.parse(row.value) as string[]);
}

/**
 * Replaces the list of areas. An area a live project is filed under cannot be dropped (`conflict`): the project would
 * vanish from every area view and from every token bound to an area. Move those projects first.
 */
export function writeAreas(db: DatabaseSync, areas: string[], now: Date): string[] {
  const parsed = Areas.safeParse(areas);
  if (!parsed.success) throw new OpRejected('invalid', z.prettifyError(parsed.error));
  const used = db.prepare('SELECT DISTINCT area FROM projects WHERE deleted_at IS NULL AND area IS NOT NULL').all() as Array<{ area: string }>;
  const dropped = used.find((project) => !parsed.data.includes(project.area));
  if (dropped) throw new OpRejected('conflict', `area ${JSON.stringify(dropped.area)} still has projects`);
  db.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES ('areas', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(JSON.stringify(parsed.data), now.toISOString());
  return parsed.data;
}
