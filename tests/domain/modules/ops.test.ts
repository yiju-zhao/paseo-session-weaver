import { afterEach, beforeEach, expect, test } from 'vitest';

import { execute } from '../../../src/domain/execute.ts';
import { readAreas, writeAreas } from '../../../src/domain/modules/ops.ts';
import { getModuleItems, getProjectBoard } from '../../../src/domain/modules/read.ts';
import type { ModuleId } from '../../../src/domain/modules/definition.ts';
import type { OpName } from '../../../src/domain/ops.ts';
import { OpRejected } from '../../../src/domain/types.ts';
import { lastEvent, NOW, row, setup } from '../helpers.ts';
import type { Result, Row, Setup } from '../helpers.ts';

let t: Setup;

beforeEach(() => {
  t = setup();
});

afterEach(() => {
  t.db.close();
});

const LATER = '2026-10-29T13:00:00.000Z';
const EARLIER = '2026-10-29T11:00:00.000Z';

const item = (id: string): Row => row(t.db, 'module_items', id);
const stored = (id: string): Record<string, unknown> => JSON.parse(String(item(id).content));
const locks = (id: string): string[] => JSON.parse(String(item(id).locks));
const sources = (id: string): string[] => JSON.parse(String(item(id).sources));
const projectRow = (id: string): Row => row(t.db, 'projects', id);

/** A project made by the user, with the given template (none for `null`). */
function project(template: string | null = 'build'): string {
  const id = t.user('create_project', { title: 'Importer' }).id;
  if (template !== null) expect(t.user('set_template', { project: id, template }).status).toBe('applied');
  return id;
}

type Where = { module?: ModuleId; slot?: string; rank?: number };

function addArgs(p: string, text: string, where: Where): unknown {
  return { project: p, module: where.module ?? 'now_next', slot: where.slot ?? 'now', content: { text }, ...(where.rank === undefined ? {} : { rank: where.rank }) };
}

/** Adds a sentence (to Now unless told otherwise) and returns the new item's id. */
function userAdds(p: string, text: string, where: Where = {}): string {
  const r = t.user('add_module_item', addArgs(p, text, where));
  expect(r).toMatchObject({ status: 'applied' });
  return r.id;
}

function aiAdds(p: string, text: string, where: Where = {}): string {
  const r = t.ai('add_module_item', addArgs(p, text, where));
  expect(r).toMatchObject({ status: 'applied' });
  return r.id;
}

function outcome(p: string, by: 'user' | 'ai', title: string, dependsOn: string[] = []): Result {
  return t[by]('add_module_item', { project: p, module: 'path', slot: 'outcomes', content: { title, done_when: 'It works.', status: 'planned', depends_on: dependsOn } });
}

/** The texts of a list's active items, top first. */
function order(p: string, module: ModuleId = 'now_next', slot = 'now'): unknown[] {
  return getModuleItems(t.db, p, module).find((list) => list.id === slot)!.active.map((entry) => entry.content.text ?? entry.content.title);
}

function slotOnBoard(p: string, module: ModuleId, slot: string) {
  return getProjectBoard(t.db, new Date(NOW), p)!.modules.find((m) => m.id === module)!.slots.find((s) => s.id === slot)!;
}

function revert(r: Result): void {
  expect(t.user('revert_event', { event_id: r.event_id })).toMatchObject({ status: 'applied' });
}

/** A session `claude:abcd1234` with turn `n` that ended at `endedAt`; its address is `s:abcd1234#n`. */
function addTurn(n: number, endedAt: string): void {
  t.db.prepare("INSERT OR IGNORE INTO sessions (key, agent_kind, machine, ignored, first_seen, last_seen) VALUES ('claude:abcd1234', 'claude', 'laptop', 0, ?, ?)").run(NOW, NOW);
  t.db
    .prepare("INSERT INTO turns (session_key, n, first_key, last_key, ts_start, ts_end, tool_calls, tool_failures, has_user) VALUES ('claude:abcd1234', ?, 'a', 'b', ?, ?, 0, 0, 1)")
    .run(n, endedAt, endedAt);
}

// ---- adding ------------------------------------------------------------------------------------------------------

test('the user adds an item; the fields they gave are locked and it needs no source', () => {
  const p = project();
  const id = userAdds(p, '  排查大文件超时  ');
  expect(item(id)).toMatchObject({ project_id: p, module: 'now_next', slot: 'now', seq: 1, state: 'active', created_by: 'user', created_at: NOW, deleted_at: null, vetoed: 0 });
  expect(stored(id)).toEqual({ text: '排查大文件超时' });
  expect(locks(id)).toEqual(['text']);
  expect(sources(id)).toEqual([]);
});

test("an AI's add is one event with its actor, reason and evidence, and the evidence becomes the item's sources", () => {
  const p = project();
  const r = t.ai('add_module_item', addArgs(p, '排查大文件超时', {}), { reason: '会话里开始排查', evidence: ['chunk:7', 'digest:3', 'chunk:7'] });
  expect(r).toMatchObject({ status: 'applied' });
  expect(sources(r.id)).toEqual(['chunk:7', 'digest:3']);
  expect(locks(r.id)).toEqual([]);
  expect(lastEvent(t.db)).toMatchObject({ op: 'add_module_item', actor: 'ai:curator', project_id: p, reason: '会话里开始排查', entity: `module_items:${r.id}` });
});

test('an AI without a source may neither add nor edit', () => {
  const p = project();
  const id = aiAdds(p, '排查大文件超时');
  const bare = (op: OpName, args: unknown) => execute(t.db, t.deps, { op, args, actor: 'ai:curator', reason: 'r' });
  expect(bare('add_module_item', addArgs(p, '写错误报告', {}))).toMatchObject({ status: 'rejected', code: 'missing_evidence' });
  expect(bare('edit_module_item', { project: p, id, content: { text: '改' } })).toMatchObject({ status: 'rejected', code: 'missing_evidence' });
  expect(t.ai('edit_module_item', { project: p, id, sources: [] })).toMatchObject({ status: 'rejected', code: 'missing_evidence' });
  expect(stored(id)).toEqual({ text: '排查大文件超时' });
});

test('an item that does not fit its list is rejected, whoever adds it', () => {
  const p = project();
  for (const by of ['user', 'ai'] as const) {
    expect(t[by]('add_module_item', addArgs(p, '字'.repeat(201), {}))).toMatchObject({ status: 'rejected', code: 'invalid' });
    expect(t[by]('add_module_item', { project: p, module: 'now_next', slot: 'now', content: { text: 'x', owner: 'me' } })).toMatchObject({ status: 'rejected', code: 'invalid' });
    expect(t[by]('add_module_item', { project: p, module: 'now_next', slot: 'now', content: {} })).toMatchObject({ status: 'rejected', code: 'invalid' });
    expect(t[by]('add_module_item', addArgs(p, 'x', { slot: 'someday' }))).toMatchObject({ status: 'rejected', code: 'invalid' });
    expect(t[by]('add_module_item', addArgs(p, 'x', { module: 'sessions', slot: 'sessions' }))).toMatchObject({ status: 'rejected', code: 'invalid' });
    expect(t[by]('add_module_item', addArgs('p_missing', 'x', {}))).toMatchObject({ status: 'rejected', code: 'not_found' });
  }
  expect(order(p)).toEqual([]);
});

test('an item cannot be added to a module outside the template of its project', () => {
  const p = project('decision');
  expect(outcome(p, 'user', 'Importer ships')).toMatchObject({ status: 'rejected', code: 'invalid' });
  expect(t.user('add_module_item', { project: p, module: 'options', slot: 'criteria', content: { text: '每月运维不超过半天' } })).toMatchObject({ status: 'applied' });
  const bare = project(null);
  expect(outcome(bare, 'user', 'Importer ships')).toMatchObject({ status: 'rejected', code: 'invalid' });
  expect(t.user('add_module_item', addArgs(bare, '排查超时', {}))).toMatchObject({ status: 'applied' });
});

test('a source that is not an evidence address is rejected for the user too', () => {
  const p = project();
  const r = execute(t.db, t.deps, { op: 'add_module_item', args: addArgs(p, 'x', {}), actor: 'user', evidence: ['see the chat'] });
  expect(r).toMatchObject({ status: 'rejected', code: 'invalid' });
});

// ---- the cap and the rank ----------------------------------------------------------------------------------------

test('the cap limits what is shown, never what is stored', () => {
  const p = project();
  for (const text of ['a', 'b', 'c', 'd', 'e']) aiAdds(p, text);
  const now = slotOnBoard(p, 'now_next', 'now');
  expect(now.cap).toBe(3);
  expect(now.shown.map((entry) => entry.content.text)).toEqual(['a', 'b', 'c']);
  expect(now.below_line).toBe(2);
  expect(order(p)).toEqual(['a', 'b', 'c', 'd', 'e']);
});

test('an item added to a full list takes the rank its actor gives it', () => {
  const p = project();
  for (const text of ['a', 'b', 'c']) aiAdds(p, text);
  aiAdds(p, 'top', { rank: 0 });
  aiAdds(p, 'second', { rank: 1 });
  aiAdds(p, 'far', { rank: 99 });
  expect(order(p)).toEqual(['top', 'second', 'a', 'b', 'c', 'far']);
  expect(slotOnBoard(p, 'now_next', 'now').shown.map((entry) => entry.content.text)).toEqual(['top', 'second', 'a']);
  expect(slotOnBoard(p, 'now_next', 'now').below_line).toBe(3);
});

test('placing an item writes only its own row', () => {
  const p = project();
  for (const text of ['a', 'b', 'c']) aiAdds(p, text);
  const id = aiAdds(p, 'between', { rank: 1 });
  expect(Object.keys(JSON.parse(String(lastEvent(t.db).after)))).toEqual([`module_items:${id}`]);
});

test('items keep landing exactly where asked however often the same place is used', () => {
  const p = project();
  for (const text of ['first', 'second', 'last']) aiAdds(p, text);
  // Halving the gap between two ranks gives out after some fifty times; the list is then renumbered.
  const placed: string[] = [];
  let renumbered = false;
  for (let n = 1; n <= 70; n++) {
    aiAdds(p, `n${n}`, { rank: 2 });
    placed.unshift(`n${n}`);
    renumbered ||= Object.keys(JSON.parse(String(lastEvent(t.db).after))).length > 1;
  }
  expect(order(p)).toEqual(['first', 'second', ...placed, 'last']);
  expect(renumbered).toBe(true);
});

test('each item gets the next number of its list, and a deleted number is not reused', () => {
  const p = project();
  const a = userAdds(p, 'a');
  const b = userAdds(p, 'b');
  userAdds(p, 'other list', { slot: 'next' });
  t.user('delete_module_item', { project: p, id: b });
  const c = userAdds(p, 'c');
  expect([item(a).seq, item(b).seq, item(c).seq]).toEqual([1, 2, 3]);
});

test('ranking moves the named items to the top in the given order and leaves the rest in theirs', () => {
  const p = project();
  const [a, , c] = ['a', 'b', 'c', 'd'].map((text) => aiAdds(p, text));
  expect(t.ai('rank_module_items', { project: p, module: 'now_next', slot: 'now', ids: [c, a] })).toMatchObject({ status: 'applied' });
  expect(order(p)).toEqual(['c', 'a', 'b', 'd']);
  expect(t.ai('rank_module_items', { project: p, module: 'now_next', slot: 'now', ids: [a, a] })).toMatchObject({ status: 'rejected', code: 'invalid' });
  expect(t.ai('rank_module_items', { project: p, module: 'now_next', slot: 'now', ids: ['mi_none'] })).toMatchObject({ status: 'rejected', code: 'not_found' });
  expect(t.ai('rank_module_items', { project: p, module: 'now_next', slot: 'next', ids: [a] })).toMatchObject({ status: 'rejected', code: 'not_found' });
});

test('an AI may place items around the ones the user ordered, but not reorder those', () => {
  const p = project();
  const [a, , c, d] = ['a', 'b', 'c', 'd'].map((text) => aiAdds(p, text));
  expect(t.user('rank_module_items', { project: p, module: 'now_next', slot: 'now', ids: [c, a] })).toMatchObject({ status: 'applied' });
  expect(locks(c)).toEqual(['rank']);
  expect(t.ai('rank_module_items', { project: p, module: 'now_next', slot: 'now', ids: [a, c] })).toMatchObject({ status: 'rejected', code: 'not_allowed' });
  expect(order(p)).toEqual(['c', 'a', 'b', 'd']);
  expect(t.ai('rank_module_items', { project: p, module: 'now_next', slot: 'now', ids: [d] })).toMatchObject({ status: 'applied' });
  expect(order(p)).toEqual(['d', 'c', 'a', 'b']);
});

// ---- editing and locks -------------------------------------------------------------------------------------------

test("an AI's edit changes the fields it names, checks the whole item, and adds its evidence to the sources", () => {
  const p = project();
  const id = outcome(p, 'ai', 'Importer handles big files').id;
  expect(t.ai('edit_module_item', { project: p, id, content: { status: 'doing' } }, { evidence: ['chunk:2'] })).toMatchObject({ status: 'applied', id });
  expect(stored(id)).toEqual({ title: 'Importer handles big files', done_when: 'It works.', status: 'doing', depends_on: [] });
  expect(sources(id)).toEqual(['chunk:1', 'chunk:2']);
  expect(t.ai('edit_module_item', { project: p, id, content: { status: 'stuck' } })).toMatchObject({ status: 'rejected', code: 'invalid' });
  expect(t.ai('edit_module_item', { project: p, id, content: { done_when: '字'.repeat(201) } })).toMatchObject({ status: 'rejected', code: 'invalid' });
  expect(t.ai('edit_module_item', { project: p, id, content: { owner: 'me' } })).toMatchObject({ status: 'rejected', code: 'invalid' });
});

test('a field the user edited is locked: an AI may not change it, but may change the others', () => {
  const p = project();
  const id = outcome(p, 'ai', 'Importer handles big files').id;
  expect(t.user('edit_module_item', { project: p, id, content: { title: 'Importer handles 100k rows' } })).toMatchObject({ status: 'applied' });
  expect(locks(id)).toEqual(['title']);

  expect(t.ai('edit_module_item', { project: p, id, content: { title: 'Importer is fast', status: 'doing' } })).toMatchObject({ status: 'rejected', code: 'not_allowed' });
  expect(stored(id)).toMatchObject({ title: 'Importer handles 100k rows', status: 'planned' });
  expect(t.ai('edit_module_item', { project: p, id, content: { title: 'Importer handles 100k rows', status: 'doing' } })).toMatchObject({ status: 'applied' });
  expect(stored(id)).toMatchObject({ title: 'Importer handles 100k rows', status: 'doing' });
});

test('an item the user wrote is locked in every field they gave', () => {
  const p = project();
  const id = userAdds(p, '排查大文件超时');
  expect(t.ai('edit_module_item', { project: p, id, content: { text: '排查超时' } })).toMatchObject({ status: 'rejected', code: 'not_allowed' });
  expect(stored(id)).toEqual({ text: '排查大文件超时' });
});

test('unlocking a field lets an AI change it again, and only the user may unlock', () => {
  const p = project();
  const id = userAdds(p, '排查大文件超时');
  expect(t.ai('unlock_field', { table: 'module_items', id, field: 'text' })).toMatchObject({ status: 'rejected', code: 'user_only' });
  expect(t.user('unlock_field', { table: 'module_items', id, field: 'text' })).toMatchObject({ status: 'applied' });
  expect(t.ai('edit_module_item', { project: p, id, content: { text: '排查超时' } })).toMatchObject({ status: 'applied' });
});

test("an edit may replace an item's sources, and each must be an evidence address", () => {
  const p = project();
  const id = aiAdds(p, '排查大文件超时');
  expect(t.ai('edit_module_item', { project: p, id, sources: ['digest:9'] })).toMatchObject({ status: 'applied' });
  expect(sources(id)).toEqual(['digest:9']);
  expect(t.ai('edit_module_item', { project: p, id, sources: ['somewhere'] })).toMatchObject({ status: 'rejected', code: 'invalid' });
});

// ---- done and superseded -----------------------------------------------------------------------------------------

test('an AI marks an item done with evidence: it leaves the active list and is kept as history', () => {
  const p = project();
  const id = aiAdds(p, '排查大文件超时');
  expect(execute(t.db, t.deps, { op: 'complete_module_item', args: { project: p, id }, actor: 'ai:curator', reason: 'r' })).toMatchObject({ status: 'rejected', code: 'missing_evidence' });
  t.setNow(LATER);
  expect(t.ai('complete_module_item', { project: p, id }, { evidence: ['chunk:9'] })).toMatchObject({ status: 'applied' });
  expect(item(id)).toMatchObject({ state: 'done', ended_at: LATER, deleted_at: null });
  expect(sources(id)).toEqual(['chunk:1', 'chunk:9']);
  expect(slotOnBoard(p, 'now_next', 'now')).toMatchObject({ shown: [], below_line: 0, done: 1, superseded: 0 });
  expect(t.ai('complete_module_item', { project: p, id })).toMatchObject({ status: 'applied', event_id: null });
  expect(t.ai('supersede_module_item', { project: p, id })).toMatchObject({ status: 'rejected', code: 'invalid' });
});

test('the user may mark an item done on their own word', () => {
  const p = project();
  const id = userAdds(p, '排查大文件超时');
  expect(t.user('complete_module_item', { project: p, id })).toMatchObject({ status: 'applied' });
  expect(item(id)).toMatchObject({ state: 'done', ended_at: NOW });
});

test('a superseded item keeps what it said and until when', () => {
  const p = project();
  const id = t.ai('add_module_item', { project: p, module: 'decisions', slot: 'decisions', content: { decision: '导入在请求里同步执行。', reason: '实现最简单。', decided_on: '2026-10-01' } }).id;
  expect(t.ai('supersede_module_item', { project: p, id, until: '2026-10-20T00:00:00Z' })).toMatchObject({ status: 'applied' });
  expect(item(id)).toMatchObject({ state: 'superseded', ended_at: '2026-10-20T00:00:00.000Z' });
  expect(slotOnBoard(p, 'decisions', 'decisions')).toMatchObject({ shown: [], superseded: 1, done: 0 });
  const [was] = getModuleItems(t.db, p, 'decisions')[0].superseded;
  expect(was).toMatchObject({ id, ended_at: '2026-10-20T00:00:00.000Z', content: { decision: '导入在请求里同步执行。' } });
});

test('items that carry their own status stay in place: marking one done is refused, changing the status is the way', () => {
  const p = project('build');
  const shipped = outcome(p, 'ai', 'Importer ships').id;
  for (const by of ['user', 'ai'] as const) {
    const r = t[by]('complete_module_item', { project: p, id: shipped });
    expect(r).toMatchObject({ status: 'rejected', code: 'invalid' });
    expect(r.message).toContain('change status');
  }
  expect(t.ai('edit_module_item', { project: p, id: shipped, content: { status: 'done' } })).toMatchObject({ status: 'applied' });
  expect(item(shipped)).toMatchObject({ state: 'active', ended_at: null });
  expect(slotOnBoard(p, 'path', 'outcomes')).toMatchObject({ shown: [{ id: shipped, content: { status: 'done' } }], done: 0 });
  // Replacing an outcome by another is not finishing it, so that still moves it to history.
  expect(t.ai('supersede_module_item', { project: p, id: shipped })).toMatchObject({ status: 'applied' });

  const research = project('research');
  const claim = t.ai('add_module_item', { project: research, module: 'hypotheses', slot: 'hypotheses', content: { statement: '批大小加倍不降准确率。', metric: '验证集准确率', status: 'open' } }).id;
  expect(t.ai('complete_module_item', { project: research, id: claim })).toMatchObject({ status: 'rejected', code: 'invalid' });

  const operations = project('operations');
  const check = t.ai('add_module_item', { project: operations, module: 'readiness', slot: 'checks', content: { name: '每晚备份成功', passing: true, verified_at: NOW } }).id;
  const refused = t.ai('complete_module_item', { project: operations, id: check });
  expect(refused).toMatchObject({ status: 'rejected', code: 'invalid' });
  expect(refused.message).toContain('change passing');
});

test('lists without a status of their own finish an item by moving it to history', () => {
  const build = project('build');
  const decided = t.ai('add_module_item', { project: build, module: 'decisions', slot: 'decisions', content: { decision: '导入走后台队列。', reason: '大文件会超时。', decided_on: '2026-10-20' } }).id;
  const recurring = project('recurring');
  const todo = t.ai('add_module_item', { project: recurring, module: 'cadence', slot: 'checklist', content: { text: '汇总本周进展。' } }).id;
  const pipeline = project('pipeline');
  const stuck = t.ai('add_module_item', { project: pipeline, module: 'pipeline', slot: 'stuck', content: { item: '第三位候选人没约上。', stage: '技术面', since: '2026-10-20' } }).id;
  for (const [p, id] of [[build, userAdds(build, '排查超时')], [build, decided], [recurring, todo], [pipeline, stuck]]) {
    expect(t.ai('complete_module_item', { project: p, id })).toMatchObject({ status: 'applied' });
    expect(item(id).state).toBe('done');
  }
});

test('no list refuses an item for being full, Path included: what is past the cap sits below the line', () => {
  const p = project('build');
  for (let n = 1; n <= 12; n++) aiAdds(p, `step ${n}`, { slot: 'next' });
  expect(order(p, 'now_next', 'next')).toHaveLength(12);

  const ids = Array.from({ length: 7 }, (_, n) => outcome(p, 'ai', `Outcome ${n + 1} ships`).id);
  for (const by of ['user', 'ai'] as const) expect(outcome(p, by, `One more by ${by} ships`)).toMatchObject({ status: 'applied' });
  expect(slotOnBoard(p, 'path', 'outcomes')).toMatchObject({ cap: 7, below_line: 2 });
  t.user('delete_module_item', { project: p, id: ids[6] });
  expect(t.user('restore_module_item', { project: p, id: ids[6] })).toMatchObject({ status: 'applied' });
  expect(order(p, 'path', 'outcomes')).toHaveLength(9);
});

test('in a list with a status the cap counts the items still open: settled ones keep their place and are always shown', () => {
  const p = project('build');
  const ids = Array.from({ length: 10 }, (_, n) => outcome(p, 'ai', `Outcome ${n + 1} ships`).id);
  t.ai('edit_module_item', { project: p, id: ids[0], content: { status: 'done' } });
  t.ai('edit_module_item', { project: p, id: ids[9], content: { status: 'dropped' } });
  // A dependency may point at an outcome that is finished or below the line; its id is returned as it is.
  t.ai('edit_module_item', { project: p, id: ids[1], content: { depends_on: [ids[0], ids[8]] } });

  const outcomes = slotOnBoard(p, 'path', 'outcomes');
  expect(outcomes.shown.map((entry) => [entry.id, entry.settled])).toEqual([
    [ids[0], true], ...ids.slice(1, 8).map((id) => [id, false]), [ids[9], true],
  ]);
  expect(outcomes).toMatchObject({ below_line: 1, done: 0 });
  expect(outcomes.shown[1].content.depends_on).toEqual([ids[0], ids[8]]);
  expect(getModuleItems(t.db, p, 'path')[0]).toMatchObject({ cap: 7, below_line: [ids[8]] });
  expect(getProjectBoard(t.db, new Date(NOW), p)!.position).toBe('1 of 9 outcomes done');

  // Clearing below the line removes the open outcome past the seventh, never a settled one.
  expect(t.user('clear_module_overflow', { project: p, module: 'path' })).toMatchObject({ status: 'applied' });
  expect(item(ids[8])).toMatchObject({ deleted_at: NOW });
  expect(order(p, 'path', 'outcomes')).toHaveLength(9);
});

test('Hypotheses follow the same rule: resolved ones are shown beside the five open ones', () => {
  const p = project('research');
  const ids = Array.from({ length: 7 }, (_, n) =>
    t.ai('add_module_item', { project: p, module: 'hypotheses', slot: 'hypotheses', content: { statement: `Hypothesis ${n + 1} holds.`, metric: 'accuracy', status: n < 1 ? 'refuted' : 'open' } }).id);
  const hypotheses = slotOnBoard(p, 'hypotheses', 'hypotheses');
  expect(hypotheses.shown.map((entry) => entry.id)).toEqual(ids.slice(0, 6));
  expect(hypotheses).toMatchObject({ cap: 5, below_line: 1 });
});

test('a list of one that already holds an item takes no second one from an AI, which is told to edit it; the user may replace it', () => {
  const p = project('build');
  const where = { module: 'status' as const, slot: 'sentence' };
  const first = aiAdds(p, '导入已合并。', where);
  const again = t.ai('add_module_item', addArgs(p, '在排查大文件超时。', where));
  expect(again).toMatchObject({ status: 'rejected', code: 'conflict' });
  expect(again.message).toContain(`edit ${first}`);
  expect(t.ai('edit_module_item', { project: p, id: first, content: { text: '在排查大文件超时。' } })).toMatchObject({ status: 'applied' });

  const replacement = t.user('add_module_item', addArgs(p, '排查完了，等评审。', { ...where, rank: 0 }));
  expect(replacement).toMatchObject({ status: 'applied' });
  expect(slotOnBoard(p, 'status', 'sentence')).toMatchObject({ shown: [{ id: replacement.id }], below_line: 1 });

  t.user('delete_module_item', { project: p, id: first });
  t.user('complete_module_item', { project: p, id: replacement.id });
  expect(t.ai('add_module_item', addArgs(p, '评审通过。', where))).toMatchObject({ status: 'applied' });
});

test('an item can be filed straight into history as archived, and the user restores it to the end of its list', () => {
  const p = project('build');
  aiAdds(p, 'a', { slot: 'next' });
  const old = t.ai('add_module_item', { ...(addArgs(p, '旧看板留下的任务', { slot: 'next' }) as object), archived: true });
  expect(old).toMatchObject({ status: 'applied' });
  expect(item(old.id)).toMatchObject({ state: 'archived', ended_at: NOW });
  expect(order(p, 'now_next', 'next')).toEqual(['a']);
  expect(slotOnBoard(p, 'now_next', 'next')).toMatchObject({ archived: 1, done: 0, below_line: 0 });
  expect(getModuleItems(t.db, p, 'now_next')[1].archived.map((entry) => entry.id)).toEqual([old.id]);
  expect(t.ai('complete_module_item', { project: p, id: old.id })).toMatchObject({ status: 'rejected', code: 'invalid' });

  expect(t.ai('restore_module_item', { project: p, id: old.id })).toMatchObject({ status: 'rejected', code: 'user_only' });
  const restored = t.user('restore_module_item', { project: p, id: old.id });
  expect(restored).toMatchObject({ status: 'applied' });
  expect(item(old.id)).toMatchObject({ state: 'active', ended_at: null });
  expect(order(p, 'now_next', 'next')).toEqual(['a', '旧看板留下的任务']);
  revert(restored);
  expect(item(old.id)).toMatchObject({ state: 'archived', ended_at: NOW });
});

// ---- what only the user may do -----------------------------------------------------------------------------------

test('an AI may never delete, clear below the line, restore, or remove a project from its area', () => {
  const p = project();
  const id = aiAdds(p, '排查大文件超时');
  expect(t.ai('delete_module_item', { project: p, id })).toMatchObject({ status: 'rejected', code: 'user_only' });
  expect(t.ai('clear_module_overflow', { project: p, module: 'now_next' })).toMatchObject({ status: 'rejected', code: 'user_only' });
  expect(t.ai('restore_module_item', { project: p, id })).toMatchObject({ status: 'rejected', code: 'user_only' });
  expect(t.ai('set_area', { project: p, area: null })).toMatchObject({ status: 'rejected', code: 'user_only' });
  expect(item(id).deleted_at).toBeNull();
});

test("the user's delete is a tombstone an AI can neither edit nor add again in other spacing or case", () => {
  const p = project();
  const id = aiAdds(p, 'Ship the importer');
  expect(t.user('delete_module_item', { project: p, id })).toMatchObject({ status: 'applied' });
  expect(item(id)).toMatchObject({ deleted_at: NOW, vetoed: 1 });
  expect(lastEvent(t.db)).toMatchObject({ op: 'delete_module_item', is_veto: 1 });
  expect(order(p)).toEqual([]);

  expect(t.ai('edit_module_item', { project: p, id, content: { text: 'Ship it' } })).toMatchObject({ status: 'rejected', code: 'vetoed' });
  expect(t.ai('add_module_item', addArgs(p, '  ship the   Importer ', {}))).toMatchObject({ status: 'rejected', code: 'vetoed' });
  expect(t.ai('add_module_item', addArgs(p, 'Ship the importer', { slot: 'next' }))).toMatchObject({ status: 'applied' });
  expect(t.ai('add_module_item', addArgs(p, 'Write the error report', {}))).toMatchObject({ status: 'applied' });
});

test('a deleted item may come back on a new fact: a source from a conversation after the deletion', () => {
  const p = project();
  const id = aiAdds(p, 'Ship the importer');
  addTurn(1, EARLIER);
  addTurn(2, LATER);
  t.user('delete_module_item', { project: p, id });

  expect(t.ai('add_module_item', addArgs(p, 'Ship the importer', {}), { evidence: ['s:abcd1234#1'] })).toMatchObject({ status: 'rejected', code: 'vetoed' });
  expect(t.ai('add_module_item', addArgs(p, 'Ship the importer', {}), { evidence: ['s:nobody#1'] })).toMatchObject({ status: 'rejected', code: 'vetoed' });
  const again = t.ai('add_module_item', addArgs(p, 'Ship the importer', {}), { evidence: ['s:abcd1234#1', 's:abcd1234#2'] });
  expect(again).toMatchObject({ status: 'applied' });
  expect(again.id).not.toBe(id);
  expect(item(id).deleted_at).toBe(NOW);
});

test('a chapter is a source: one whose last turn is after the deletion is a new fact, an older one is not', () => {
  const p = project();
  const id = aiAdds(p, 'Ship the importer');
  addTurn(1, EARLIER);
  addTurn(2, LATER);
  const chapter = t.db.prepare(
    `INSERT INTO session_chapters (session_key, position, title, asked, outcome, key_moments, turn_start, turn_end, closed, updated_at)
     VALUES ('claude:abcd1234', ?, 't', '{}', '{}', '[]', ?, ?, ?, ?)`,
  );
  chapter.run(1, 1, 1, 1, NOW);
  chapter.run(2, 2, 2, 0, NOW);
  t.user('delete_module_item', { project: p, id });

  expect(t.ai('add_module_item', addArgs(p, 'Ship the importer', {}), { evidence: ['s:abcd1234#c1'] })).toMatchObject({ status: 'rejected', code: 'vetoed' });
  expect(t.ai('add_module_item', addArgs(p, 'Ship the importer', {}), { evidence: ['s:abcd1234#c9'] })).toMatchObject({ status: 'rejected', code: 'vetoed' });
  const again = t.ai('add_module_item', addArgs(p, 'Ship the importer', {}), { evidence: ['s:abcd1234#c2'] });
  expect(again).toMatchObject({ status: 'applied' });
  expect(sources(again.id)).toEqual(['s:abcd1234#c2']);
  expect(t.ai('add_module_item', addArgs(p, 'Something else', {}), { evidence: ['s:abcd1234#chapter2'] })).toMatchObject({ status: 'rejected', code: 'missing_evidence' });
});

test('the user may add again what they deleted', () => {
  const p = project();
  t.user('delete_module_item', { project: p, id: aiAdds(p, 'Ship the importer') });
  expect(t.user('add_module_item', addArgs(p, 'Ship the importer', {}))).toMatchObject({ status: 'applied' });
});

test('an AI adding what its list already holds is told to edit that item', () => {
  const p = project();
  const id = aiAdds(p, 'Ship the importer');
  const r = t.ai('add_module_item', addArgs(p, 'ship the importer', {}));
  expect(r).toMatchObject({ status: 'rejected', code: 'conflict' });
  expect(r.message).toContain(id);
  t.ai('complete_module_item', { project: p, id });
  expect(t.ai('add_module_item', addArgs(p, 'ship the importer', {}))).toMatchObject({ status: 'applied' });
});

test('clearing below the line deletes exactly the items not shown, in every list of the module', () => {
  const p = project();
  const now = ['a', 'b', 'c', 'd', 'e'].map((text) => aiAdds(p, text));
  const next = ['n1', 'n2', 'n3', 'n4', 'n5', 'n6'].map((text) => aiAdds(p, text, { slot: 'next' }));
  const r = t.user('clear_module_overflow', { project: p, module: 'now_next' });
  expect(r).toMatchObject({ status: 'applied' });
  expect(order(p)).toEqual(['a', 'b', 'c']);
  expect(order(p, 'now_next', 'next')).toEqual(['n1', 'n2', 'n3', 'n4', 'n5']);
  for (const id of [now[3], now[4], next[5]]) expect(item(id)).toMatchObject({ deleted_at: NOW, vetoed: 1 });
  expect(t.ai('add_module_item', addArgs(p, 'e', {}))).toMatchObject({ status: 'rejected', code: 'vetoed' });

  expect(t.user('revert_event', { event_id: r.event_id })).toMatchObject({ status: 'applied' });
  expect(order(p)).toEqual(['a', 'b', 'c', 'd', 'e']);
  expect(order(p, 'now_next', 'next')).toHaveLength(6);
  expect(t.user('clear_module_overflow', { project: p, module: 'goal' })).toMatchObject({ status: 'applied', event_id: null });
});

test('clearing below the line of one list leaves the other lists of the module as they are', () => {
  const p = project();
  for (const text of ['a', 'b', 'c', 'd']) aiAdds(p, text);
  const next = ['n1', 'n2', 'n3', 'n4', 'n5', 'n6'].map((text) => aiAdds(p, text, { slot: 'next' }));
  expect(t.user('clear_module_overflow', { project: p, module: 'now_next', slot: 'next' })).toMatchObject({ status: 'applied' });
  expect(order(p)).toEqual(['a', 'b', 'c', 'd']);
  expect(order(p, 'now_next', 'next')).toEqual(['n1', 'n2', 'n3', 'n4', 'n5']);
  expect(item(next[5])).toMatchObject({ deleted_at: NOW, vetoed: 1 });
  expect(t.user('clear_module_overflow', { project: p, module: 'now_next', slot: 'later' })).toMatchObject({ status: 'rejected', code: 'invalid' });
});

test('the user restores a deleted item to where it was', () => {
  const p = project();
  const [, b] = ['a', 'b', 'c'].map((text) => aiAdds(p, text));
  t.user('delete_module_item', { project: p, id: b });
  expect(getModuleItems(t.db, p, 'now_next')[0].deleted.map((entry) => entry.id)).toEqual([b]);
  expect(t.user('restore_module_item', { project: p, id: b })).toMatchObject({ status: 'applied' });
  expect(item(b)).toMatchObject({ deleted_at: null, vetoed: 0 });
  expect(order(p)).toEqual(['a', 'b', 'c']);
  expect(t.user('restore_module_item', { project: p, id: b })).toMatchObject({ status: 'applied', event_id: null });
  expect(t.user('restore_module_item', { project: p, id: 'mi_none' })).toMatchObject({ status: 'rejected', code: 'not_found' });
});

// ---- references --------------------------------------------------------------------------------------------------

test('an outcome may depend only on other outcomes of its project that are not deleted, and never in a loop', () => {
  const p = project();
  const a = outcome(p, 'ai', 'Schema is agreed').id;
  const b = outcome(p, 'ai', 'Parser is written', [a]).id;
  const c = outcome(p, 'ai', 'Importer ships', [b]).id;
  expect(stored(c).depends_on).toEqual([b]);

  expect(outcome(p, 'ai', 'Docs are written', ['mi_none'])).toMatchObject({ status: 'rejected', code: 'invalid' });
  expect(t.ai('edit_module_item', { project: p, id: a, content: { depends_on: [a] } })).toMatchObject({ status: 'rejected', code: 'invalid' });
  expect(t.ai('edit_module_item', { project: p, id: a, content: { depends_on: [c] } })).toMatchObject({ status: 'rejected', code: 'invalid' });
  expect(stored(a).depends_on).toEqual([]);

  const other = project();
  expect(outcome(other, 'ai', 'Docs are written', [a])).toMatchObject({ status: 'rejected', code: 'invalid' });
  t.user('delete_module_item', { project: p, id: c });
  expect(outcome(p, 'ai', 'Docs are written', [c])).toMatchObject({ status: 'rejected', code: 'invalid' });
});

test('the chosen option of a decision must be one of its options', () => {
  const p = project('decision');
  const queue = t.ai('add_module_item', { project: p, module: 'options', slot: 'options', content: { title: 'Managed queue' } }).id;
  const choose = (chosen: string) => t.ai('add_module_item', { project: p, module: 'options', slot: 'choice', content: { chosen, reason: '运维投入最小。' } });
  expect(choose('mi_none')).toMatchObject({ status: 'rejected', code: 'invalid' });
  expect(choose(queue)).toMatchObject({ status: 'applied' });
});

// ---- template, area, priority ------------------------------------------------------------------------------------

test('an AI gives a new project its template, and only the user may change it afterwards', () => {
  const p = project(null);
  expect(projectRow(p).template).toBeNull();
  expect(t.ai('set_template', { project: p, template: 'research' })).toMatchObject({ status: 'applied' });
  expect(t.ai('set_template', { project: p, template: 'build' })).toMatchObject({ status: 'rejected', code: 'user_only' });
  expect(projectRow(p).template).toBe('research');
  expect(t.user('set_template', { project: p, template: 'build' })).toMatchObject({ status: 'applied' });
  expect(t.user('set_template', { project: p, template: 'weekly' })).toMatchObject({ status: 'rejected', code: 'invalid' });
});

test('switching the template keeps the old modules stored, and switching back shows them again', () => {
  const p = project('build');
  const shipped = outcome(p, 'ai', 'Importer ships').id;
  aiAdds(p, '排查大文件超时');
  const modules = (): string[] => getProjectBoard(t.db, new Date(NOW), p)!.modules.map((module) => module.id);
  expect(modules()).toEqual(['status', 'sessions', 'now_next', 'path', 'decisions', 'goal']);

  expect(t.user('set_template', { project: p, template: 'operations' })).toMatchObject({ status: 'applied' });
  expect(modules()).toEqual(['status', 'sessions', 'now_next', 'readiness', 'goal']);
  expect(order(p)).toEqual(['排查大文件超时']);
  expect(item(shipped)).toMatchObject({ state: 'active', deleted_at: null });
  expect(order(p, 'path', 'outcomes')).toEqual(['Importer ships']);
  expect(outcome(p, 'ai', 'Errors are downloadable')).toMatchObject({ status: 'rejected', code: 'invalid' });

  expect(t.user('set_template', { project: p, template: 'build' })).toMatchObject({ status: 'applied' });
  expect(slotOnBoard(p, 'path', 'outcomes').shown.map((entry) => entry.id)).toEqual([shipped]);
});

test('a project is filed under one of the areas the user defined; an AI may only initialize it from existing areas and user changes lock it', () => {
  const p = project();
  expect(readAreas(t.db)).toEqual([]);
  expect(t.user('set_area', { project: p, area: '公司' })).toMatchObject({ status: 'rejected', code: 'invalid' });
  expect(t.ai('set_area', { project: p, area: '公司' })).toMatchObject({ status: 'rejected', code: 'invalid' });
  expect(writeAreas(t.db, ['公司', ' 个人 '], new Date(NOW))).toEqual(['公司', '个人']);
  expect(readAreas(t.db)).toEqual(['公司', '个人']);

  // An AI initializes an unset area from the configured list, never inventing a new one, and cannot replace it once set.
  expect(t.ai('set_area', { project: p, area: '副业' })).toMatchObject({ status: 'rejected', code: 'invalid' });
  const initialized = t.ai('set_area', { project: p, area: '公司' });
  expect(initialized).toMatchObject({ status: 'applied' });
  expect(projectRow(p)).toMatchObject({ area: '公司' });
  expect(JSON.parse(String(projectRow(p).locks))).not.toContain('area');
  expect(t.ai('set_area', { project: p, area: '个人' })).toMatchObject({ status: 'rejected', code: 'user_only' });
  expect(t.ai('set_area', { project: p, area: '公司' })).toMatchObject({ status: 'applied', event_id: null });

  // The user's change locks area so an AI may not change it afterwards, even if cleared to null.
  expect(t.user('set_area', { project: p, area: '个人' })).toMatchObject({ status: 'applied' });
  expect(projectRow(p)).toMatchObject({ area: '个人', user_touched: 1 });
  expect(JSON.parse(String(projectRow(p).locks))).toContain('area');
  expect(getProjectBoard(t.db, new Date(NOW), p)!.project.area_locked).toBe(true);
  expect(t.user('set_area', { project: p, area: null })).toMatchObject({ status: 'applied' });
  expect(projectRow(p)).toMatchObject({ area: null });
  expect(JSON.parse(String(projectRow(p).locks))).toContain('area');
  expect(t.ai('set_area', { project: p, area: '公司' })).toMatchObject({ status: 'rejected', code: 'not_allowed' });

  // Reverting an AI's area initialization restores null and locks area.
  const other = project();
  const r = t.ai('set_area', { project: other, area: '公司' });
  revert(r);
  expect(projectRow(other)).toMatchObject({ area: null });
  expect(JSON.parse(String(projectRow(other).locks))).toContain('area');
  expect(t.ai('set_area', { project: other, area: '公司' })).toMatchObject({ status: 'rejected', code: 'not_allowed' });
});

test('an experiment run records its run date when known and defaults it to null', () => {
  const p = project('research');
  const dated = t.ai('add_module_item', {
    project: p, module: 'experiments', slot: 'recent',
    content: { change: 'Double batch size.', metric: 'accuracy', value: 73.1, unit: '%', conclusion: 'Faster.', ran_on: '2026-10-12' },
  });
  expect(dated).toMatchObject({ status: 'applied' });
  expect(stored(dated.id)).toMatchObject({ ran_on: '2026-10-12' });
  const undated = t.ai('add_module_item', {
    project: p, module: 'experiments', slot: 'baseline',
    content: { change: 'Default setup.', metric: 'accuracy', value: 71.2, unit: '%', conclusion: 'Baseline.' },
  });
  expect(undated).toMatchObject({ status: 'applied' });
  expect(stored(undated.id)).toMatchObject({ ran_on: null });
  expect(t.ai('add_module_item', {
    project: p, module: 'experiments', slot: 'recent',
    content: { change: 'Bad date.', metric: 'accuracy', value: 70, unit: '%', conclusion: 'Bad.', ran_on: 'Oct 12' },
  })).toMatchObject({ status: 'rejected', code: 'invalid' });
});

test("an AI's run that spells the baseline's metric or unit another way takes the baseline's spelling", () => {
  const p = project('research');
  const run = (slot: string, metric: string, unit: string | null): Record<string, unknown> =>
    ({ project: p, module: 'experiments', slot, content: { change: `A run of ${metric} in ${unit}.`, metric, value: 70, unit, conclusion: 'It ran.' } });
  t.user('add_module_item', run('baseline', 'Dev 验收通过率', '%'));
  // Width, case, spacing and punctuation aside, these are the baseline's own words.
  const alike = t.ai('add_module_item', run('recent', 'ｄｅｖ验收-通过率', '％'));
  expect(stored(alike.id)).toMatchObject({ metric: 'Dev 验收通过率', unit: '%' });
  // Another measure, or the same measure in another unit, is kept as written: there is nothing to compare.
  const other = t.ai('add_module_item', run('recent', 'Dev 验收失败率', '%'));
  expect(stored(other.id)).toMatchObject({ metric: 'Dev 验收失败率' });
  const seconds = t.ai('add_module_item', run('best', 'dev 验收通过率', 'pp'));
  expect(stored(seconds.id)).toMatchObject({ metric: 'Dev 验收通过率', unit: 'pp' });
  // An edit is aligned the same way, but a field the user set stays theirs, and the user's own writes are taken as given.
  expect(t.ai('edit_module_item', { project: p, id: other.id, content: { metric: 'dev 验收通过率 ' } })).toMatchObject({ status: 'applied' });
  expect(stored(other.id)).toMatchObject({ metric: 'Dev 验收通过率' });
  t.user('edit_module_item', { project: p, id: alike.id, content: { metric: 'dev-验收通过率' } });
  expect(stored(alike.id)).toMatchObject({ metric: 'dev-验收通过率' });
  expect(t.ai('edit_module_item', { project: p, id: alike.id, content: { value: 71 } })).toMatchObject({ status: 'applied' });
  expect(stored(alike.id)).toMatchObject({ metric: 'dev-验收通过率', value: 71 });
});

test('the list of areas rejects a repeat, and cannot drop an area that still has projects', () => {
  const p = project();
  writeAreas(t.db, ['公司', '个人'], new Date(NOW));
  t.user('set_area', { project: p, area: '公司' });
  expect(() => writeAreas(t.db, ['个人', '个人'], new Date(NOW))).toThrow(OpRejected);
  expect(() => writeAreas(t.db, ['个人'], new Date(NOW))).toThrow(/still has projects/);
  expect(readAreas(t.db)).toEqual(['公司', '个人']);
  t.user('set_area', { project: p, area: '个人' });
  expect(writeAreas(t.db, ['个人'], new Date(NOW))).toEqual(['个人']);
});

test('a model sets the priority of a project until the user does, which locks it', () => {
  const p = t.ai('create_project', { title: 'Importer' }).id;
  expect(t.ai('set_priority', { project: p, priority: 'P2' })).toMatchObject({ status: 'applied' });
  expect(t.ai('set_priority', { project: p, priority: 'P1' })).toMatchObject({ status: 'applied' });
  expect(projectRow(p)).toMatchObject({ priority: 'P1', locks: '[]' });

  expect(t.user('set_priority', { project: p, priority: 'P0' })).toMatchObject({ status: 'applied' });
  expect(projectRow(p)).toMatchObject({ priority: 'P0', locks: '["priority"]', user_touched: 1 });
  expect(t.ai('set_priority', { project: p, priority: 'P3' })).toMatchObject({ status: 'rejected', code: 'not_allowed' });
  expect(t.ai('set_priority', { project: p, priority: 'P0' })).toMatchObject({ status: 'applied', event_id: null });
  expect(projectRow(p).priority).toBe('P0');
});

// ---- undoing each operation --------------------------------------------------------------------------------------


test("undoing an AI's add deletes the item for good: the AI may not add it again", () => {
  const p = project();
  const r = t.ai('add_module_item', addArgs(p, 'Ship the importer', {}));
  revert(r);
  expect(item(r.id)).toMatchObject({ deleted_at: NOW, vetoed: 1 });
  expect(t.ai('add_module_item', addArgs(p, 'Ship the importer', {}))).toMatchObject({ status: 'rejected', code: 'vetoed' });
});

test("undoing the user's own add removes the item without forbidding it", () => {
  const p = project();
  const r = t.user('add_module_item', addArgs(p, 'Ship the importer', {}));
  revert(r);
  expect(item(r.id)).toMatchObject({ deleted_at: NOW, vetoed: 0 });
  expect(t.ai('add_module_item', addArgs(p, 'Ship the importer', {}))).toMatchObject({ status: 'applied' });
});

test("undoing an AI's edit restores the item and locks the fields the edit had changed", () => {
  const p = project();
  const id = outcome(p, 'ai', 'Importer handles big files').id;
  const r = t.ai('edit_module_item', { project: p, id, content: { title: 'Importer is fast', status: 'doing' } }, { evidence: ['chunk:2'] });
  revert(r);
  expect(stored(id)).toMatchObject({ title: 'Importer handles big files', status: 'planned' });
  expect(sources(id)).toEqual(['chunk:1']);
  expect(locks(id)).toEqual(['status', 'title']);
  expect(t.ai('edit_module_item', { project: p, id, content: { status: 'doing' } })).toMatchObject({ status: 'rejected', code: 'not_allowed' });
  expect(t.ai('edit_module_item', { project: p, id, content: { done_when: '十万行两分钟内导完。' } })).toMatchObject({ status: 'applied' });
});

test("undoing an AI's ranking restores the order, which the AI may not change again", () => {
  const p = project();
  const [a, , c] = ['a', 'b', 'c'].map((text) => aiAdds(p, text));
  const r = t.ai('rank_module_items', { project: p, module: 'now_next', slot: 'now', ids: [c] });
  expect(order(p)).toEqual(['c', 'a', 'b']);
  revert(r);
  expect(order(p)).toEqual(['a', 'b', 'c']);
  expect(t.ai('rank_module_items', { project: p, module: 'now_next', slot: 'now', ids: [c, a] })).toMatchObject({ status: 'rejected', code: 'not_allowed' });
});

test("undoing an AI's done puts the item back, and the AI may not end it again until the user unlocks it", () => {
  const p = project();
  const id = aiAdds(p, '排查大文件超时');
  const r = t.ai('complete_module_item', { project: p, id }, { evidence: ['chunk:9'] });
  revert(r);
  expect(item(id)).toMatchObject({ state: 'active', ended_at: null });
  expect(sources(id)).toEqual(['chunk:1']);
  expect(order(p)).toEqual(['排查大文件超时']);
  expect(t.ai('complete_module_item', { project: p, id })).toMatchObject({ status: 'rejected', code: 'not_allowed' });
  expect(t.ai('supersede_module_item', { project: p, id })).toMatchObject({ status: 'rejected', code: 'not_allowed' });
  expect(t.user('unlock_field', { table: 'module_items', id, field: 'state' })).toMatchObject({ status: 'applied' });
  expect(t.ai('complete_module_item', { project: p, id })).toMatchObject({ status: 'applied' });
});

test('undoing a supersede, a delete and a restore each puts the item back as it was', () => {
  const p = project();
  const id = userAdds(p, '排查大文件超时');
  revert(t.user('supersede_module_item', { project: p, id }));
  expect(item(id)).toMatchObject({ state: 'active', ended_at: null });

  const deleted = t.user('delete_module_item', { project: p, id });
  revert(deleted);
  expect(item(id)).toMatchObject({ deleted_at: null, vetoed: 0 });

  t.user('delete_module_item', { project: p, id });
  revert(t.user('restore_module_item', { project: p, id }));
  expect(item(id)).toMatchObject({ deleted_at: NOW, vetoed: 1 });
});

test('undoing a template, an area or a priority change restores the one before', () => {
  const p = project('build');
  writeAreas(t.db, ['公司'], new Date(NOW));
  revert(t.user('set_template', { project: p, template: 'research' }));
  expect(projectRow(p).template).toBe('build');
  revert(t.user('set_area', { project: p, area: '公司' }));
  expect(projectRow(p).area).toBeNull();
  t.user('set_priority', { project: p, priority: 'P1' });
  revert(t.user('set_priority', { project: p, priority: 'P3' }));
  expect(projectRow(p).priority).toBe('P1');
});

test("undoing an AI's project is refused while it holds items the user wrote", () => {
  const created = t.ai('create_project', { title: 'Importer' });
  t.ai('set_template', { project: created.id, template: 'build' });
  const id = userAdds(created.id, '排查大文件超时');
  expect(t.user('revert_event', { event_id: created.event_id })).toMatchObject({ status: 'rejected', code: 'conflict' });
  t.user('delete_module_item', { project: created.id, id });
  expect(t.user('revert_event', { event_id: created.event_id })).toMatchObject({ status: 'applied' });
});
