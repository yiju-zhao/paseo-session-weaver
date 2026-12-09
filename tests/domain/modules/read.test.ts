import { afterEach, beforeEach, expect, test } from 'vitest';

import { markOverviewRead } from '../../../src/context/read.ts';
import { BRIEFING_LIMIT, briefing, homeLines } from '../../../src/domain/modules/home.ts';
import type { HomeLine } from '../../../src/domain/modules/home.ts';
import { writeAreas } from '../../../src/domain/modules/ops.ts';
import { getModuleItems, getProjectBoard, healthOf, QUIET_AFTER_DAYS } from '../../../src/domain/modules/read.ts';
import { NOW, setup } from '../helpers.ts';
import type { Setup } from '../helpers.ts';

let t: Setup;

beforeEach(() => {
  t = setup();
  t.db.prepare("INSERT INTO machines (label, last_heartbeat, collector_version) VALUES ('laptop', ?, 'test')").run(NOW);
});

afterEach(() => {
  t.db.close();
});

const now = new Date(NOW);
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** An ISO instant `hours` hours before NOW. */
const ago = (hours: number): string => new Date(now.getTime() - hours * HOUR_MS).toISOString();

type Made = { priority?: string; template?: string; area?: string; daysOld?: number; stage?: string };

/** A project made `daysOld` days before NOW (so one with no session is quiet after a week). */
function project(title: string, made: Made = {}): string {
  t.setNow(new Date(now.getTime() - (made.daysOld ?? 0) * DAY_MS).toISOString());
  const id = t.user('create_project', { title, stage: made.stage }).id;
  if (made.priority) t.user('set_priority', { project: id, priority: made.priority });
  if (made.template) t.user('set_template', { project: id, template: made.template });
  if (made.area) t.user('set_area', { project: id, area: made.area });
  t.setNow(NOW);
  return id;
}

type Seen = { status?: 'working' | 'blocked' | 'idle'; changedHoursAgo?: number; lifecycle?: string; ignored?: number; error?: string; project?: string | string[] };

/** A session of the machine `laptop`, whose heartbeat is NOW, so its status shows as stored. */
function session(key: string, seen: Seen = {}): void {
  const changedAt = ago(seen.changedHoursAgo ?? 1);
  t.db
    .prepare(
      `INSERT INTO sessions (key, agent_kind, machine, title, lifecycle, live_status, ignored, first_seen, last_seen, status_changed_at)
       VALUES (?, 'claude', 'laptop', ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(key, `title of ${key}`, seen.lifecycle ?? 'live', seen.status ?? 'idle', seen.ignored ?? 0, changedAt, NOW, changedAt);
  if (seen.error !== undefined) {
    t.db.prepare("INSERT OR IGNORE INTO ingest_sources (source_id, kind, machine, collector_heartbeat) VALUES ('paseo:laptop', 'paseo', 'laptop', ?)").run(NOW);
    t.db
      .prepare(
        `INSERT INTO session_sources (source_id, external_id, session_key, live_status, raw_status, attention, lifecycle, last_seen)
         VALUES ('paseo:laptop', ?, ?, 'blocked', 'error', ?, 'live', ?)`,
      )
      .run(key, key, `error:${seen.error}`, NOW);
  }
  for (const id of [seen.project ?? []].flat()) expect(t.user('link_session', { session: key, project: id }).status).toBe('applied');
}

function add(p: string, module: string, slot: string, content: Record<string, unknown>, rank?: number): string {
  const r = t.ai('add_module_item', { project: p, module, slot, content, ...(rank === undefined ? {} : { rank }) });
  expect(r).toMatchObject({ status: 'applied' });
  return r.id;
}

const outcome = (title: string, status = 'planned'): Record<string, unknown> => ({ title, done_when: 'It works.', status });

function line(id: string, scope: { area?: string } = {}): HomeLine {
  const found = homeLines(t.db, now, scope).lines.find((candidate) => candidate.project_id === id);
  if (!found) throw new Error(`no line for ${id}`);
  return found;
}

// ---- health ------------------------------------------------------------------------------------------------------

test('health is needs you while a session waits, failed or is unseen; moving while one runs or there was activity in a week; else quiet', () => {
  const none = { needs_input: 0, failed: 0, review: 0, running: 0, done: 0 };
  const recent = new Date(now.getTime() - (QUIET_AFTER_DAYS * DAY_MS - 1)).toISOString();
  const old = new Date(now.getTime() - QUIET_AFTER_DAYS * DAY_MS).toISOString();
  expect(healthOf({ ...none, needs_input: 1, running: 3 }, recent, now)).toBe('needs_you');
  expect(healthOf({ ...none, failed: 1 }, old, now)).toBe('needs_you');
  expect(healthOf({ ...none, review: 1 }, old, now)).toBe('needs_you');
  expect(healthOf({ ...none, running: 1 }, old, now)).toBe('moving');
  expect(healthOf({ ...none, done: 4 }, recent, now)).toBe('moving');
  expect(healthOf({ ...none, done: 4 }, old, now)).toBe('quiet');
  expect(healthOf(none, null, now)).toBe('quiet');
});

test("a project's health comes from its sessions: waiting, failed, running, lately active, or silent", () => {
  const waiting = project('Waiting', { daysOld: 30 });
  session('claude:wait0001', { status: 'blocked', project: waiting });
  const failed = project('Failed', { daysOld: 30 });
  session('claude:fail0001', { status: 'blocked', error: 'usage limit reached', project: failed });
  const running = project('Running', { daysOld: 30 });
  session('claude:run00001', { status: 'working', changedHoursAgo: 24 * 20, project: running });
  const recent = project('Recent', { daysOld: 30 });
  session('claude:rec00001', { status: 'idle', changedHoursAgo: 24 * 3, project: recent });
  const silent = project('Silent', { daysOld: 30 });
  session('claude:old00001', { status: 'idle', changedHoursAgo: 24 * 9, project: silent });

  expect(line(waiting)).toMatchObject({ health: 'needs_you', sessions: { needs_input: 1, failed: 0, review: 0, running: 0, done: 0 } });
  expect(line(failed)).toMatchObject({ health: 'needs_you', sessions: { needs_input: 0, failed: 1 } });
  expect(line(running)).toMatchObject({ health: 'moving', sessions: { running: 1 } });
  expect(line(recent)).toMatchObject({ health: 'moving', sessions: { done: 1 }, last_activity_at: ago(24 * 3) });
  expect(line(silent)).toMatchObject({ health: 'quiet', sessions: { done: 1 } });
});

test('the last turn of a conversation counts as activity', () => {
  const p = project('Importer', { daysOld: 30 });
  session('claude:turn0001', { status: 'idle', changedHoursAgo: 24 * 20, project: p });
  expect(line(p).health).toBe('quiet');
  t.db
    .prepare("INSERT INTO turns (session_key, n, first_key, last_key, ts_start, ts_end, tool_calls, tool_failures, has_user) VALUES ('claude:turn0001', 1, 'a', 'b', ?, ?, 0, 0, 1)")
    .run(ago(50), ago(49));
  expect(line(p)).toMatchObject({ health: 'moving', last_activity_at: ago(49) });
});

test('ended and ignored sessions are not counted, and a session of two projects counts in both', () => {
  const a = project('A');
  const b = project('B');
  session('claude:both0001', { status: 'working', project: [a, b] });
  session('claude:gone0001', { status: 'working', lifecycle: 'ended', project: a });
  session('claude:mute0001', { status: 'blocked', ignored: 1, project: a });
  expect(line(a).sessions).toEqual({ needs_input: 0, failed: 0, review: 0, running: 1, done: 0 });
  expect(line(b).sessions.running).toBe(1);
});

// ---- home lines --------------------------------------------------------------------------------------------------

test('a home line carries health, position, the sentence, the next step, session counts and when it last changed', () => {
  writeAreas(t.db, ['公司'], now);
  const p = project('Importer', { priority: 'P1', template: 'build', area: '公司' });
  add(p, 'path', 'outcomes', outcome('Schema is agreed', 'done'));
  add(p, 'path', 'outcomes', outcome('Importer handles big files', 'doing'));
  add(p, 'status', 'sentence', { text: '导入已合并，在排查大文件超时。' });
  add(p, 'now_next', 'now', { text: '排查大文件超时。' });
  add(p, 'now_next', 'next', { text: '加一份错误报告。' });
  add(p, 'now_next', 'next', { text: '先补上回归测试。' }, 0);
  session('claude:run00001', { status: 'working', project: p });
  t.setNow(ago(-1));
  add(p, 'goal', 'objective', { text: '一条命令导入旧表格。' });
  t.setNow(NOW);

  expect(line(p)).toEqual({
    project_id: p,
    title: 'Importer',
    tier: 'focus',
    priority: 'P1',
    stage: 'idea',
    template: 'build',
    area: '公司',
    health: 'moving',
    position: '1 of 2 outcomes done, working on Importer handles big files',
    sentence: '导入已合并，在排查大文件超时。',
    next_step: '先补上回归测试。',
    sessions: { needs_input: 0, failed: 0, review: 0, running: 1, done: 0 },
    hosts: ['laptop'],
    updated_at: ago(-1),
    // The project was made at NOW, later than its session last changed.
    last_activity_at: NOW,
  });
});

test('a project with no template and no items still has a line', () => {
  const p = project('Idea');
  expect(line(p)).toMatchObject({ tier: 'later', priority: null, template: null, area: null, position: null, sentence: null, next_step: null, updated_at: NOW });
});

test('when a project has no progress position, Home falls back to the first Now item, labelled, without triggering briefing diffs', () => {
  const p = project('Importer', { priority: 'P1', template: 'build' });
  markOverviewRead(t.db, 'local', now);
  add(p, 'now_next', 'next', { text: 'Add a downloadable error report.' });
  add(p, 'now_next', 'now', { text: 'Stabilise the nightly importer.' });
  expect(line(p).position).toBe('Now: Stabilise the nightly importer.');
  expect(homeLines(t.db, now, {}, 'zh').lines[0].position).toBe('正在做：Stabilise the nightly importer.');
  expect(getProjectBoard(t.db, now, p)!.position).toBeNull();
  expect(briefing(t.db, now, {}).items).toEqual([]);
  // Once a progress-module position exists, it wins over Now.
  add(p, 'path', 'outcomes', outcome('Importer ships', 'doing'));
  expect(line(p).position).toBe('0 of 1 outcomes done, working on Importer ships');
});

test('with Now empty as well, Home falls back to the first Next item, labelled as what comes next', () => {
  const p = project('Importer', { template: 'build' });
  add(p, 'now_next', 'next', { text: 'Add a downloadable error report.' });
  expect(line(p)).toMatchObject({ position: 'Next: Add a downloadable error report.', next_step: 'Add a downloadable error report.' });
});

test('Focus is P0 and P1, Later is the rest, and closed projects are listed apart, the latest to end first', () => {
  const p0 = project('P0', { priority: 'P0' });
  const p1 = project('P1', { priority: 'P1' });
  const p2 = project('P2', { priority: 'P2' });
  const p3 = project('P3', { priority: 'P3' });
  const unset = project('Unset');
  const parked = project('Parked', { priority: 'P0', stage: 'parked' });
  const done = project('Done', { priority: 'P0', stage: 'done', daysOld: 2 });
  const dropped = project('Dropped', { template: 'research', daysOld: 1 });
  t.user('transition_stage', { project: dropped, stage: 'abandoned' });
  const reverted = t.ai('create_project', { title: 'Deleted' });
  t.user('revert_event', { event_id: reverted.event_id });

  const home = homeLines(t.db, now, {});
  expect(home.closed).toEqual([
    { project_id: dropped, title: 'Dropped', template: 'research', area: null, stage: 'abandoned', ended_at: NOW, hosts: [] },
    { project_id: done, title: 'Done', template: null, area: null, stage: 'done', ended_at: ago(48), hosts: [] },
  ]);
  expect(home.lines.map((entry) => [entry.project_id, entry.tier])).toEqual([
    [p0, 'focus'], [p1, 'focus'], [parked, 'later'], [p2, 'later'], [p3, 'later'], [unset, 'later'],
  ]);
});

test('within a tier and a priority, lines that need you come first, then moving, then quiet', () => {
  const quiet = project('Quiet', { priority: 'P1', daysOld: 30 });
  const moving = project('Moving', { priority: 'P1', daysOld: 30 });
  const waiting = project('Waiting', { priority: 'P1', daysOld: 30 });
  const urgent = project('Urgent but quiet', { priority: 'P0', daysOld: 30 });
  session('claude:run00001', { status: 'working', project: moving });
  session('claude:wait0001', { status: 'blocked', project: waiting });
  expect(homeLines(t.db, now, {}).lines.map((entry) => entry.project_id)).toEqual([urgent, waiting, moving, quiet]);
});

test('an area limits the lines and the closed count to its projects and leaves out the sessions of no project', () => {
  writeAreas(t.db, ['公司', '个人'], now);
  const work = project('Work', { area: '公司' });
  project('Work, finished', { area: '公司', stage: 'done' });
  const home = project('Home', { area: '个人' });
  project('Unfiled');
  session('claude:free0001', { status: 'blocked' });

  const company = homeLines(t.db, now, { area: '公司' });
  expect(company.lines.map((entry) => entry.project_id)).toEqual([work]);
  expect(company.closed.map((closed) => closed.title)).toEqual(['Work, finished']);
  expect(company.no_project).toBeNull();
  expect(homeLines(t.db, now, { area: '个人' }).lines.map((entry) => entry.project_id)).toEqual([home]);
  expect(homeLines(t.db, now, {}).lines).toHaveLength(3);
});

test('sessions linked to no project add up to the "No project" line', () => {
  const p = project('Importer');
  session('claude:link0001', { status: 'working', project: p });
  session('claude:free0001', { status: 'blocked', changedHoursAgo: 2 });
  session('claude:free0002', { status: 'working' });
  session('claude:free0003', { status: 'idle' });
  expect(homeLines(t.db, now, {}).no_project).toEqual({
    health: 'needs_you',
    sessions: { needs_input: 1, failed: 0, review: 0, running: 1, done: 1 },
    last_activity_at: ago(1),
    hosts: ['laptop'],
  });
});

// ---- the project page --------------------------------------------------------------------------------------------

test("a project's board lists its template's modules in order, each list with what is shown and what is folded away", () => {
  const p = project('Importer', { priority: 'P1', template: 'build' });
  const [a, b] = ['a', 'b', 'c', 'd'].map((text) => add(p, 'now_next', 'now', { text }));
  t.ai('complete_module_item', { project: p, id: a });
  t.ai('supersede_module_item', { project: p, id: b });
  for (const text of ['e', 'f', 'g']) add(p, 'now_next', 'now', { text });
  const mine = t.user('add_module_item', { project: p, module: 'now_next', slot: 'now', content: { text: 'mine' }, rank: 0 }).id;
  t.ai('edit_module_item', { project: p, id: mine, sources: ['chunk:3', 'chunk:4'] });
  add(p, 'path', 'outcomes', outcome('Importer ships', 'doing'));
  session('claude:wait0001', { status: 'blocked', project: p });

  const board = getProjectBoard(t.db, now, p)!;
  expect(board.project).toEqual({
    id: p, title: 'Importer', stage: 'idea', stage_before_park: null, priority: 'P1', priority_locked: true, template: 'build', template_remark: null, area: null, area_locked: false,
  });
  expect(board).toMatchObject({ health: 'needs_you', position: '0 of 1 outcomes done, working on Importer ships', updated_at: NOW, sessions: { needs_input: 1 } });
  expect(getProjectBoard(t.db, now, p, 'zh')!.position).toBe('1 个成果完成 0 个，正在做 Importer ships');
  expect(board.modules.map((module) => [module.id, module.question])).toEqual([
    ['status', 'How is it going?'],
    ['sessions', 'Which sessions are waiting for me, and which are running?'],
    ['now_next', 'What is in progress, and what comes after?'],
    ['path', 'Which outcomes make it up, and how far is each?'],
    ['decisions', 'What was decided, and why?'],
    ['goal', 'What are we doing, why, and when is it done?'],
  ]);

  const [nowList, nextList] = board.modules[2].slots;
  expect(nowList).toMatchObject({ id: 'now', label: 'Now', cap: 3, below_line: 3, done: 1, superseded: 1, archived: 0 });
  expect(nowList.shown.map((entry) => entry.content.text)).toEqual(['mine', 'c', 'd']);
  expect(nowList.shown[0]).toEqual({
    id: mine, seq: 8, content: { text: 'mine' }, locks: ['text'], settled: false, source_count: 2, sources: ['chunk:3', 'chunk:4'], created_by: 'user', created_at: NOW,
  });
  expect(nowList.shown[1]).toMatchObject({ locks: [], source_count: 1, created_by: 'ai:curator' });
  expect(nextList).toEqual({ id: 'next', label: 'Next', cap: 5, shown: [], below_line: 0, done: 0, superseded: 0, archived: 0 });
  expect(board.modules[1].slots).toEqual([]);
});

test('decisions in effect are shown newest first, while the fold below the line still goes by rank', () => {
  const p = project('Importer', { template: 'build' });
  const decided = (decision: string, decided_on: string): Record<string, unknown> => ({ decision, reason: 'It holds.', decided_on });
  for (const [decision, day] of [['B', '2026-03-02'], ['D', '2026-03-04'], ['A', '2026-03-01'], ['E', '2026-03-05'], ['C', '2026-03-03'], ['F', '2026-03-06']]) {
    add(p, 'decisions', 'decisions', decided(decision, day));
  }
  const [list] = getProjectBoard(t.db, now, p)!.modules.find((module) => module.id === 'decisions')!.slots;
  // F is ranked sixth, past the five shown, so it stays below the line although it is the newest.
  expect(list.shown.map((item) => item.content.decision)).toEqual(['E', 'D', 'C', 'B', 'A']);
  expect(list.below_line).toBe(1);
  expect(getModuleItems(t.db, p, 'decisions')[0].active.map((item) => item.content.decision)).toEqual(['B', 'D', 'A', 'E', 'C', 'F']);
});

test("a project that never ends reads Healthy when where the others read Done when, over the same stored items", () => {
  const p = project('Backups', { template: 'build' });
  const id = add(p, 'goal', 'done_criteria', { text: '每晚备份成功并能恢复。' });
  const criteria = () => getProjectBoard(t.db, now, p)!.modules.find((module) => module.id === 'goal')!.slots.find((slot) => slot.id === 'done_criteria')!;
  expect(criteria()).toMatchObject({ label: 'Done when', shown: [{ id }] });
  t.user('set_template', { project: p, template: 'operations' });
  expect(criteria()).toMatchObject({ label: 'Healthy when', shown: [{ id }] });
  expect(getModuleItems(t.db, p, 'goal').find((slot) => slot.id === 'done_criteria')!.label).toBe('Healthy when');
});

test("the board carries a model's remark that the project looks like another kind, until the project is that kind", () => {
  const p = project('Backups', { template: 'build' });
  expect(getProjectBoard(t.db, now, p)!.project.template_remark).toBeNull();
  const remark = { template: 'operations', reason: '搭建已完成，现在只在维护。', at: NOW };
  t.db.prepare('UPDATE projects SET template_remark = ? WHERE id = ?').run(JSON.stringify(remark), p);
  expect(getProjectBoard(t.db, now, p)!.project.template_remark).toEqual(remark);
  t.user('set_template', { project: p, template: 'operations' });
  expect(getProjectBoard(t.db, now, p)!.project.template_remark).toBeNull();
});

test('a project with no template shows the four common modules; a missing project has no board', () => {
  const p = project('Idea');
  expect(getProjectBoard(t.db, now, p)!.modules.map((module) => module.id)).toEqual(['status', 'sessions', 'now_next', 'goal']);
  expect(getProjectBoard(t.db, now, p)).toMatchObject({ position: null, health: 'moving' });
  expect(getProjectBoard(t.db, now, 'p_missing')).toBeNull();
});

test('a module lists everything stored in it: active in order, history newest first, and what was deleted', () => {
  const p = project('Importer', { template: 'build' });
  const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((text) => add(p, 'now_next', 'now', { text }));
  t.ai('complete_module_item', { project: p, id: a });
  t.setNow(ago(-1));
  t.ai('complete_module_item', { project: p, id: b });
  t.user('delete_module_item', { project: p, id: c });
  t.setNow(NOW);

  const [nowList] = getModuleItems(t.db, p, 'now_next');
  expect(nowList.active.map((entry) => entry.id)).toEqual([d]);
  expect(nowList.done.map((entry) => [entry.id, entry.ended_at])).toEqual([[b, ago(-1)], [a, NOW]]);
  expect(nowList.deleted).toMatchObject([{ id: c, deleted_at: ago(-1), sources: ['chunk:1'] }]);
});

test('the reads write nothing', () => {
  const p = project('Importer', { priority: 'P0', template: 'build', daysOld: 30 });
  add(p, 'path', 'outcomes', outcome('Importer ships', 'doing'));
  session('claude:wait0001', { status: 'blocked', project: p });
  const changes = (): unknown => t.db.prepare('SELECT total_changes() AS n').get();
  const before = changes();
  homeLines(t.db, now, {});
  briefing(t.db, now, {});
  getProjectBoard(t.db, now, p);
  getModuleItems(t.db, p, 'path');
  expect(changes()).toEqual(before);
});

// ---- briefing ----------------------------------------------------------------------------------------------------

test('the briefing ranks sessions that need you, then changed positions, then Focus projects gone quiet, each by priority', () => {
  const quietP1 = project('Billing', { priority: 'P1', daysOld: 10 });
  const quietP0 = project('Search', { priority: 'P0', daysOld: 12 });
  project('Someday', { priority: 'P3', daysOld: 40 });
  const waitingP2 = project('Docs', { priority: 'P2' });
  const waitingP0 = project('Importer', { priority: 'P0', template: 'build' });
  const changedP1 = project('Exporter', { priority: 'P1', template: 'build' });
  markOverviewRead(t.db, 'local', now);

  session('claude:docs0001', { status: 'blocked', changedHoursAgo: 30, project: waitingP2 });
  session('claude:imp00001', { status: 'blocked', changedHoursAgo: 3, project: waitingP0 });
  session('claude:imp00002', { status: 'blocked', changedHoursAgo: 5, error: 'usage limit reached', project: waitingP0 });
  session('claude:free0001', { status: 'blocked', changedHoursAgo: 40 });
  add(changedP1, 'path', 'outcomes', outcome('Exporter ships', 'doing'));

  const brief = briefing(t.db, now, {});
  expect(brief.items).toEqual([
    { kind: 'needs_you', project_id: waitingP0, sentence: 'Importer has 2 sessions waiting for you: 1 awaiting input, 1 failed; the longest has waited 5 hours.', at: ago(5) },
    { kind: 'needs_you', project_id: waitingP2, sentence: 'The session "title of claude:docs0001" in Docs needs your input and has waited 30 hours.', at: ago(30) },
    { kind: 'needs_you', project_id: null, sentence: 'The session "title of claude:free0001", in no project, needs your input and has waited 40 hours.', at: ago(40) },
    { kind: 'position_changed', project_id: changedP1, sentence: 'Exporter is now at: 0 of 1 outcomes done, working on Exporter ships.', at: NOW },
    { kind: 'quiet', project_id: quietP0, sentence: 'Search has been quiet for 12 days.', at: ago(24 * 12) },
    { kind: 'quiet', project_id: quietP1, sentence: 'Billing has been quiet for 10 days.', at: ago(24 * 10) },
  ]);
  expect(brief.omitted).toBe(0);
  expect(briefing(t.db, now, {}, 'zh').items.map((entry) => entry.sentence)).toEqual([
    '「Importer」有 2 个会话在等你：1 个等输入、1 个失败，最久的等了 5 小时',
    '「Docs」的会话「title of claude:docs0001」在等你输入，已经 30 小时',
    '没有归入项目的会话「title of claude:free0001」在等你输入，已经 40 小时',
    '「Exporter」现在是：1 个成果完成 0 个，正在做 Exporter ships',
    '「Search」已经 12 天没有动静',
    '「Billing」已经 10 天没有动静',
  ]);
});

test('several sessions of no project that wait for you make one briefing sentence', () => {
  session('claude:free0001', { status: 'blocked', changedHoursAgo: 4 });
  session('claude:free0002', { status: 'blocked', changedHoursAgo: 2 });
  expect(briefing(t.db, now, {}).items.map((entry) => entry.sentence)).toEqual(['Outside any project, 2 sessions are waiting for you: 2 awaiting input; the longest has waited 4 hours.']);
  expect(briefing(t.db, now, {}, 'zh').items.map((entry) => entry.sentence)).toEqual(['没有归入项目的会话里有 2 个在等你：2 个等输入，最久的等了 4 小时']);
});

test('a position counts as changed only since the reader last visited, and says what it was', () => {
  const p = project('Importer', { priority: 'P1', template: 'build' });
  const first = add(p, 'path', 'outcomes', outcome('Schema is agreed', 'doing'));
  add(p, 'path', 'outcomes', outcome('Importer ships'));
  const changed = (reader?: string) => briefing(t.db, now, { reader }).items.filter((entry) => entry.kind === 'position_changed');

  expect(changed()).toMatchObject([{ sentence: 'Importer is now at: 0 of 2 outcomes done, working on Schema is agreed.' }]);
  const seen = briefing(t.db, now, {});
  markOverviewRead(t.db, 'local', now, seen.through_event_id);
  expect(changed()).toEqual([]);

  t.ai('edit_module_item', { project: p, id: first, content: { status: 'done' } });
  expect(changed()).toMatchObject([{ project_id: p, sentence: 'Importer went from "0 of 2 outcomes done, working on Schema is agreed" to "1 of 2 outcomes done".' }]);
  expect(changed('voice')).toMatchObject([{ sentence: 'Importer is now at: 1 of 2 outcomes done.' }]);
  expect(briefing(t.db, now, {}, 'zh').items).toMatchObject([{ sentence: '「Importer」从“2 个成果完成 0 个，正在做 Schema is agreed”变成了“2 个成果完成 1 个”' }]);
});

test('an edit that leaves the position as it was is not news, and neither is a change the user undid', () => {
  const p = project('Importer', { priority: 'P1', template: 'build' });
  const first = add(p, 'path', 'outcomes', outcome('Schema is agreed', 'doing'));
  markOverviewRead(t.db, 'local', now);
  t.ai('edit_module_item', { project: p, id: first, content: { done_when: '双方签字。' } });
  const done = t.ai('edit_module_item', { project: p, id: first, content: { status: 'done' } });
  expect(t.user('revert_event', { event_id: done.event_id })).toMatchObject({ status: 'applied' });
  expect(briefing(t.db, now, {}).items).toEqual([]);
});

test('a reader with no earlier visit hears only about the positions that changed in the last day', () => {
  const p = project('Importer', { priority: 'P1', template: 'build' });
  t.setNow(ago(30));
  add(p, 'path', 'outcomes', outcome('Schema is agreed', 'doing'));
  t.setNow(NOW);
  expect(briefing(t.db, now, {}).items).toEqual([]);
  add(p, 'path', 'outcomes', outcome('Importer ships'));
  expect(briefing(t.db, now, {}).items).toMatchObject([{ kind: 'position_changed', sentence: 'Importer went from "0 of 1 outcomes done, working on Schema is agreed" to "0 of 2 outcomes done, working on Schema is agreed".' }]);
});

test('the briefing keeps to its limit and says how many it left out', () => {
  for (let n = 1; n <= BRIEFING_LIMIT + 2; n++) project(`Quiet ${n}`, { priority: 'P1', daysOld: 10 + n });
  const brief = briefing(t.db, now, {});
  expect(brief.items).toHaveLength(BRIEFING_LIMIT);
  expect(brief.omitted).toBe(2);
  expect(brief.items[0].sentence).toBe(`Quiet ${BRIEFING_LIMIT + 2} has been quiet for ${10 + BRIEFING_LIMIT + 2} days.`);
});

test('a closed project is in the briefing only when one of its sessions needs you', () => {
  const closed = project('Shipped', { priority: 'P0', stage: 'done', daysOld: 30 });
  expect(briefing(t.db, now, {}).items).toEqual([]);
  session('claude:wait0001', { status: 'blocked', changedHoursAgo: 2, project: closed });
  expect(briefing(t.db, now, {}).items).toMatchObject([{ kind: 'needs_you', project_id: closed }]);
});

test('an area limits the briefing to its projects', () => {
  writeAreas(t.db, ['公司', '个人'], now);
  const work = project('Work', { priority: 'P0', area: '公司', daysOld: 10 });
  project('Home', { priority: 'P0', area: '个人', daysOld: 10 });
  session('claude:free0001', { status: 'blocked' });
  expect(briefing(t.db, now, { area: '公司' }).items.map((entry) => entry.project_id)).toEqual([work]);
});
