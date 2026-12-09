import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { projectChanges } from '../../src/domain/modules/home.ts';
import { writeAreas } from '../../src/domain/modules/ops.ts';
import { getModuleItems, getProjectBoard } from '../../src/domain/modules/read.ts';
import type { ModuleId } from '../../src/domain/modules/definition.ts';
import { inEnglish } from '../../src/server/center.ts';
import type { LlmCall, LlmResult, LlmRunner } from '../../src/understand/llm.ts';
import { FILL_CHAPTERS, FILL_MAX_REJECTIONS, pickFills, runModuleFill } from '../../src/understand/module-fill.ts';
import { KEPT_TODOS, migrateProject, projectsToMigrate, queueGapFills, repairExperimentRuns, runDueRepairs } from '../../src/understand/module-migration.ts';
import { pickAreaProjects, pickRoutingProjects, pickTemplateProjects, ROUTE_CHAPTERS, runAreaPick, runChapterRouting, runTemplatePick } from '../../src/understand/module-route.ts';
import { Scheduler, SESSION_COOLDOWN_MS } from '../../src/understand/scheduler.ts';
import { lastEvent, NOW, row, rows, setup } from '../domain/helpers.ts';
import type { Setup } from '../domain/helpers.ts';

const MODEL = 'claude-sonnet-5-5';
const S = 'claude:abcd1234';
const SUCCESS: LlmResult = { ok: true, text: '', structured: undefined, usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0 }, costUsd: 0, durationMs: 1 };
const FAILURE: LlmResult = { ok: false, kind: 'other', message: 'the model stopped', durationMs: 1 };

let t: Setup;

beforeEach(() => {
  t = setup();
  t.db.prepare("INSERT INTO machines (label, last_heartbeat, collector_version) VALUES ('laptop', ?, 'test')").run(NOW);
});

afterEach(() => {
  t.db.close();
});

// ---- fixtures ----------------------------------------------------------------------------------------------------

const says = (text: string, ...turns: number[]): string => JSON.stringify({ text, turns });

/** A tracked session with `turns` turns, an hour apart starting two days before NOW, linked to `project`. */
function session(key: string, turns: number, project?: string): void {
  t.db
    .prepare(
      `INSERT INTO sessions (key, agent_kind, machine, title, lifecycle, live_status, ignored, first_seen, last_seen)
       VALUES (?, 'claude', 'laptop', ?, 'live', 'idle', 0, ?, ?)`,
    )
    .run(key, `session ${key}`, NOW, NOW);
  const start = Date.parse(NOW) - 48 * 3_600_000;
  for (let n = 1; n <= turns; n++) {
    const at = new Date(start + n * 3_600_000).toISOString();
    t.db
      .prepare("INSERT INTO turns (session_key, n, first_key, last_key, ts_start, ts_end, tool_calls, tool_failures, has_user) VALUES (?, ?, 'a', 'b', ?, ?, 0, 0, 1)")
      .run(key, n, at, at);
  }
  t.db
    .prepare('INSERT INTO session_maps (session_key, header, title, as_of_turn, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run(key, `{"goal":${says('把旧表格导入新系统。', 1)},"state":${says('大文件还会超时。', turns)},"next":null}`, '导入旧表格', turns, NOW);
  if (project) expect(t.user('link_session', { session: key, project }).status).toBe('applied');
}

type ChapterOpts = { closed?: boolean; moments?: Array<{ kind: string; text: string; turn: number }>; outcome?: string; key?: string };

/** Writes (or rewrites) chapter `position` of a session, covering turns `first` to `last`. */
function chapter(position: number, first: number, last: number, opts: ChapterOpts = {}): void {
  t.db
    .prepare(
      `INSERT OR REPLACE INTO session_chapters (session_key, position, title, asked, outcome, key_moments, turn_start, turn_end, closed, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(opts.key ?? S, position, `第 ${position} 章`, says(`用户要求做第 ${position} 件事。`, first), says(opts.outcome ?? `第 ${position} 件事做完了。`, last),
      JSON.stringify(opts.moments ?? []), first, last, opts.closed === false ? 0 : 1, NOW);
}

function project(template: string | null = 'build', title = 'Importer'): string {
  const id = t.user('create_project', { title, summary: '让团队用一条命令把旧表格导入新系统。', done_criteria: '十万行两分钟内导完。' }).id;
  if (template !== null) expect(t.user('set_template', { project: id, template }).status).toBe('applied');
  return id;
}

type Tools = Record<string, (args: unknown) => Promise<{ text: string; isError?: boolean }>>;

/** A model that does what `act` says with the call's tools, then ends the call with `result`. */
function model(act: (tools: Tools, call: LlmCall) => Promise<void> | void, result: LlmResult = SUCCESS): { runner: LlmRunner; calls: LlmCall[] } {
  const calls: LlmCall[] = [];
  const runner: LlmRunner = async (call) => {
    calls.push(call);
    await act(Object.fromEntries(call.tools!.map((tool) => [tool.name, tool.handler])), call);
    return result;
  };
  return { runner, calls };
}

const pending = (p: string, module: string): unknown => {
  const found = t.db.prepare('SELECT pending, due_since FROM module_fills WHERE project_id = ? AND module = ?').get(p, module) as { pending: string; due_since: string | null } | undefined;
  return found && { pending: JSON.parse(found.pending), due: found.due_since !== null };
};
const texts = (p: string, module: ModuleId, slot: string): unknown[] =>
  getModuleItems(t.db, p, module).find((list) => list.id === slot)!.active.map((item) => item.content.text ?? item.content.title ?? item.content.decision);

/** Marks chapters as routed to a module without a model, the way an accepted routing would. */
async function route(p: string, routes: Array<{ chapter: string; modules: string[] }>): Promise<void> {
  const routed = await runChapterRouting(t.db, t.deps, model((tools) => void tools.route_chapters({ routes, looks_like: null })).runner, p, { model: MODEL });
  expect(routed.status).toBe('routed');
}

// ---- the template ------------------------------------------------------------------------------------------------

describe('choosing a template', () => {
  test('a project without one gets it from its brief and session headers, applied at once as the curator', async () => {
    const p = project(null);
    session(S, 3, p);
    const { runner, calls } = model(async (tools) => {
      expect((await tools.choose_template({ template: 'build', reason: '有明确的交付物：导入功能。', sources: ['s:abcd1234#1'] })).text).toBe('已接受。');
    });
    const outcome = await runTemplatePick(t.db, t.deps, runner, p, { model: MODEL });

    expect(outcome).toEqual({ status: 'picked', template: 'build', reason: '有明确的交付物：导入功能。' });
    expect(row(t.db, 'projects', p).template).toBe('build');
    expect(lastEvent(t.db)).toMatchObject({ op: 'set_template', actor: 'ai:curator', reason: '有明确的交付物：导入功能。', evidence: '["s:abcd1234#1"]' });
    expect(calls[0].prompt).toContain('让团队用一条命令把旧表格导入新系统。');
    expect(calls[0].prompt).toContain('目标：把旧表格导入新系统。（s:abcd1234#1）');
    expect(calls[0].system).toContain('operations：运维');
    expect(pickTemplateProjects(t.db)).toEqual([]);
  });

  test('a choice must cite a source it was shown, in one sentence', async () => {
    const p = project(null);
    session(S, 3, p);
    const created = `event:${(t.db.prepare('SELECT min(id) AS id FROM events WHERE project_id = ?').get(p) as { id: number }).id}`;
    const replies: string[] = [];
    const { runner } = model(async (tools) => {
      replies.push((await tools.choose_template({ template: 'build', reason: 'r', sources: [] })).text);
      replies.push((await tools.choose_template({ template: 'build', reason: 'r', sources: ['s:abcd1234#99'] })).text);
      replies.push((await tools.choose_template({ template: 'research', reason: '在回答一个问题。', sources: [created] })).text);
    });
    expect(await runTemplatePick(t.db, t.deps, runner, p, { model: MODEL })).toMatchObject({ status: 'picked', template: 'research' });
    expect(replies[0]).toContain('sources 是空的');
    expect(replies[1]).toContain('s:abcd1234#99');
    expect(replies[2]).toBe('已接受。');
  });

  test('an existing template is never changed, and a model that chooses nothing fails the call', async () => {
    const p = project('build');
    const stubborn = model((tools) => void tools.choose_template({ template: 'operations', reason: '看起来在维护。', sources: [`event:1`] }));
    expect(await runTemplatePick(t.db, t.deps, stubborn.runner, p, { model: MODEL })).toMatchObject({ status: 'failed', kind: 'bad_output' });
    expect(row(t.db, 'projects', p).template).toBe('build');

    const bare = project(null, 'Bare');
    expect(await runTemplatePick(t.db, t.deps, model(() => undefined).runner, bare, { model: MODEL })).toEqual({ status: 'failed', kind: 'bad_output', message: 'the model chose no template' });
    expect(await runTemplatePick(t.db, t.deps, model(() => undefined, FAILURE).runner, bare, { model: MODEL })).toEqual({ status: 'failed', kind: 'other', message: 'the model stopped' });
  });

  test('only open projects without a template wait for one, the most important first', () => {
    const later = project(null, 'Later');
    const urgent = project(null, 'Urgent');
    t.user('set_priority', { project: urgent, priority: 'P0' });
    project('build', 'Has one');
    t.user('transition_stage', { project: project(null, 'Finished'), stage: 'done' });
    expect(pickTemplateProjects(t.db)).toEqual([urgent, later]);
  });

  test('when areas exist, template selection also initializes the best-fitting existing area and rejects invented ones', async () => {
    writeAreas(t.db, ['Work', 'Personal'], new Date(NOW));
    const p = project(null);
    session(S, 3, p);
    const replies: string[] = [];
    const { runner, calls } = model(async (tools) => {
      replies.push((await tools.choose_template({ template: 'build', area: 'Side', reason: 'r', sources: ['s:abcd1234#1'] })).text);
      replies.push((await tools.choose_template({ template: 'build', area: 'Work', reason: '公司内部导入工具。', sources: ['s:abcd1234#1'] })).text);
    });
    const outcome = await runTemplatePick(t.db, t.deps, runner, p, { model: MODEL });
    expect(outcome).toEqual({ status: 'picked', template: 'build', area: 'Work', reason: '公司内部导入工具。' });
    expect(replies[0]).toContain('不能新建');
    expect(replies[1]).toBe('已接受。');
    expect(calls[0].prompt).toContain('可选领域');
    expect(row(t.db, 'projects', p)).toMatchObject({ template: 'build', area: 'Work' });
    expect(JSON.parse(String(row(t.db, 'projects', p).locks))).not.toContain('area');
    expect(pickAreaProjects(t.db)).toEqual([]);
  });

  test('runAreaPick initializes area on a project that already has a template and skips locked or assigned ones', async () => {
    writeAreas(t.db, ['Work', 'Personal'], new Date(NOW));
    const open = project('build', 'Open');
    const locked = project('build', 'Locked');
    t.user('set_area', { project: locked, area: null });
    expect(pickAreaProjects(t.db)).toEqual([open]);

    const replies: string[] = [];
    const { runner } = model(async (tools, call) => {
      const src = call.prompt.match(/event:\d+/)![0];
      replies.push((await tools.choose_area({ area: 'NewArea', reason: 'r', sources: [src] })).text);
      replies.push((await tools.choose_area({ area: 'Personal', reason: '个人工具。', sources: [src] })).text);
    });
    expect(await runAreaPick(t.db, t.deps, runner, open, { model: MODEL })).toEqual({ status: 'picked', area: 'Personal', reason: '个人工具。' });
    expect(replies[0]).toContain('不能新建');
    expect(row(t.db, 'projects', open)).toMatchObject({ area: 'Personal' });
    expect(JSON.parse(String(row(t.db, 'projects', open).locks))).not.toContain('area');
    expect(await runAreaPick(t.db, t.deps, runner, locked, { model: MODEL })).toEqual({ status: 'skipped', area: null });
  });
});

// ---- routing -----------------------------------------------------------------------------------------------------

describe('routing chapters', () => {
  test('each new chapter is handed to the modules it bears on, which become due', async () => {
    const p = project();
    session(S, 6, p);
    chapter(1, 1, 3);
    chapter(2, 4, 6, { closed: false });
    expect(pickRoutingProjects(t.db)).toEqual([p]);

    const { runner, calls } = model(async (tools) => {
      const reply = await tools.route_chapters({ routes: [{ chapter: 's:abcd1234#c1', modules: ['path', 'now_next'] }, { chapter: 's:abcd1234#c2', modules: [] }], looks_like: null });
      expect(reply.text).toBe('已接受。');
    });
    expect(await runChapterRouting(t.db, t.deps, runner, p, { model: MODEL })).toEqual({ status: 'routed', chapters: 2, modules: ['path', 'now_next'], remaining: false });

    expect(pending(p, 'path')).toEqual({ pending: [{ session_key: S, position: 1 }], due: true });
    expect(pending(p, 'now_next')).toEqual({ pending: [{ session_key: S, position: 1 }], due: true });
    expect(pending(p, 'decisions')).toBeUndefined();
    expect(pickRoutingProjects(t.db)).toEqual([]);
    expect(calls[0].prompt).toContain('<chapter address="s:abcd1234#c1" session="导入旧表格" turns="s:abcd1234#1 至 s:abcd1234#3"');
    expect(calls[0].prompt).toContain('<chapter address="s:abcd1234#c2"');
    expect(calls[0].prompt).toContain('open="true"');
    expect(calls[0].prompt).toContain('- path（Path：Which outcomes make it up, and how far is each?）');
    expect(calls[0].prompt).not.toContain('- status（');
    expect(calls[0].prompt).not.toContain('- sessions（');
  });

  test("the routing is told while the project's progress module is empty, so chapters that can fill it reach it", async () => {
    const p = project();
    session(S, 6, p);
    chapter(1, 1, 3);
    const seen = model((tools) => void tools.route_chapters({ routes: [{ chapter: 's:abcd1234#c1', modules: [] }], looks_like: null }));
    await runChapterRouting(t.db, t.deps, seen.runner, p, { model: MODEL });
    expect(seen.calls[0].prompt).toContain('- path（Path：Which outcomes make it up, and how far is each?）【现在是空的】');
    expect(seen.calls[0].system).toContain('标了"现在是空的"的进度模块');

    t.ai('add_module_item', { project: p, module: 'path', slot: 'outcomes', content: { title: 'Importer ships', done_when: 'It works.', status: 'doing' } });
    chapter(2, 4, 6);
    await runChapterRouting(t.db, t.deps, seen.runner, p, { model: MODEL });
    expect(seen.calls[1].prompt).not.toContain('【现在是空的】');
  });

  test('a chapter is read again only when it closes or gains a key moment', async () => {
    const p = project();
    session(S, 6, p);
    chapter(1, 1, 3, { closed: false });
    await route(p, [{ chapter: 's:abcd1234#c1', modules: [] }]);

    chapter(1, 1, 4, { closed: false, outcome: '同一件事，换了个说法。' });
    expect(pickRoutingProjects(t.db)).toEqual([]);
    chapter(1, 1, 4, { closed: false, moments: [{ kind: 'decision', text: '导入走后台队列。', turn: 4 }] });
    expect(pickRoutingProjects(t.db)).toEqual([p]);
    await route(p, [{ chapter: 's:abcd1234#c1', modules: ['decisions'] }]);
    expect(pickRoutingProjects(t.db)).toEqual([]);
    chapter(1, 1, 4, { moments: [{ kind: 'decision', text: '导入走后台队列。', turn: 4 }] });
    expect(pickRoutingProjects(t.db)).toEqual([p]);
  });

  test('a routing that leaves out a chapter, invents one, or names a module that is not filled from chapters is sent back', async () => {
    const p = project();
    session(S, 6, p);
    chapter(1, 1, 3);
    chapter(2, 4, 6);
    const replies: string[] = [];
    const { runner } = model(async (tools) => {
      replies.push((await tools.route_chapters({ routes: [{ chapter: 's:abcd1234#c1', modules: ['status'] }, { chapter: 's:abcd1234#c7', modules: [] }], looks_like: { template: 'build', reason: '还是开发。' } })).text);
      replies.push((await tools.route_chapters({ routes: [{ chapter: 's:abcd1234#c1', modules: ['readiness'] }, { chapter: 's:abcd1234#c2', modules: [] }], looks_like: null })).text);
      replies.push((await tools.route_chapters({ routes: [{ chapter: 's:abcd1234#c1', modules: [] }], looks_like: null })).text);
      replies.push((await tools.route_chapters({ routes: [{ chapter: 's:abcd1234#c1', modules: [] }, { chapter: 's:abcd1234#c2', modules: [] }], looks_like: null })).text);
    });
    expect(await runChapterRouting(t.db, t.deps, runner, p, { model: MODEL })).toMatchObject({ status: 'failed', kind: 'bad_output' });
    expect(replies[0]).toContain('章节 s:abcd1234#c2 必须出现一次');
    expect(replies[0]).toContain('s:abcd1234#c7 不是这一批里的章节');
    expect(replies[0]).toContain('s:abcd1234#c1 → status');
    expect(replies[0]).toContain('looks_like 不能是项目现在的模板 build');
    expect(replies[1]).toContain('s:abcd1234#c1 → readiness');
    expect(replies[3]).toBe('重试次数已用完。');
    expect(pickRoutingProjects(t.db)).toEqual([p]);
    expect(rows(t.db, 'module_fills')).toEqual([]);
  });

  test('a project that looks like another kind keeps its template and gets a remark for the weekly review', async () => {
    const p = project();
    session(S, 3, p);
    chapter(1, 1, 3);
    const { runner } = model((tools) => void tools.route_chapters({ routes: [{ chapter: 's:abcd1234#c1', modules: [] }], looks_like: { template: 'operations', reason: ' 搭建已经完成，现在只在维护。 ' } }));
    await runChapterRouting(t.db, t.deps, runner, p, { model: MODEL });
    const board = getProjectBoard(t.db, new Date(NOW), p)!;
    expect(board.project).toMatchObject({ template: 'build', template_remark: { template: 'operations', reason: '搭建已经完成，现在只在维护。', at: NOW } });
  });

  test('a long backlog is routed over several calls, oldest chapters first', async () => {
    const p = project();
    session(S, ROUTE_CHAPTERS + 2, p);
    for (let n = 1; n <= ROUTE_CHAPTERS + 2; n++) chapter(n, n, n);
    const all = model((tools, call) => {
      const shown = [...call.prompt.matchAll(/<chapter address="([^"]+)"/g)].map((match) => match[1]);
      return void tools.route_chapters({ routes: shown.map((address) => ({ chapter: address, modules: ['now_next'] })), looks_like: null });
    });
    expect(await runChapterRouting(t.db, t.deps, all.runner, p, { model: MODEL })).toMatchObject({ chapters: ROUTE_CHAPTERS, remaining: true });
    expect(await runChapterRouting(t.db, t.deps, all.runner, p, { model: MODEL })).toMatchObject({ chapters: 2, remaining: false });
    expect(all.calls[0].prompt).toContain('"s:abcd1234#c1"');
    expect(all.calls[0].prompt).not.toContain(`"s:abcd1234#c${ROUTE_CHAPTERS + 1}"`);
    expect((pending(p, 'now_next') as { pending: unknown[] }).pending).toHaveLength(ROUTE_CHAPTERS + 2);
  });

  test('chapters of ignored sessions, closed projects and projects without a template are not routed', async () => {
    const closed = project('build', 'Closed');
    session(S, 3, closed);
    chapter(1, 1, 3);
    t.user('transition_stage', { project: closed, stage: 'done' });
    const bare = project(null, 'Bare');
    session('claude:bare0001', 3, bare);
    chapter(1, 1, 3, { key: 'claude:bare0001' });
    const muted = project('build', 'Muted');
    session('claude:mute0001', 3, muted);
    chapter(1, 1, 3, { key: 'claude:mute0001' });
    t.db.prepare("UPDATE sessions SET ignored = 1 WHERE key = 'claude:mute0001'").run();
    expect(pickRoutingProjects(t.db)).toEqual([]);
  });
});

// ---- filling -----------------------------------------------------------------------------------------------------

describe('filling a module', () => {
  /** A Build project whose session has two closed chapters, both routed to Now / Next. */
  async function routed(): Promise<string> {
    const p = project();
    session(S, 6, p);
    chapter(1, 1, 3, { moments: [{ kind: 'result', text: '导入合并了。', turn: 3 }] });
    chapter(2, 4, 6);
    await route(p, [{ chapter: 's:abcd1234#c1', modules: ['now_next'] }, { chapter: 's:abcd1234#c2', modules: ['now_next', 'path'] }]);
    return p;
  }
  const nowItem = (text: string) => ({ list: 'now', content: { text }, sources: ['s:abcd1234#c2'], reason: '章节里开始做了' });

  test('the model sees the definition, the items with the fold line, what the user deleted, and only the pending chapters', async () => {
    const p = await routed();
    for (const text of ['a', 'b', 'c', 'd']) t.ai('add_module_item', { project: p, module: 'now_next', slot: 'now', content: { text } });
    const gone = t.ai('add_module_item', { project: p, module: 'now_next', slot: 'next', content: { text: '重写解析器' } }).id;
    t.user('delete_module_item', { project: p, id: gone });
    const mine = t.user('add_module_item', { project: p, module: 'now_next', slot: 'next', content: { text: '我自己写的下一步' } }).id;
    chapter(3, 7, 7);

    const { runner, calls } = model(() => undefined);
    await runModuleFill(t.db, t.deps, runner, p, 'now_next', { model: MODEL });
    const { system, prompt } = calls[0];
    expect(calls[0]).toMatchObject({ role: 'curate', model: MODEL, keepsSourceLanguage: true });
    expect(system).toContain('只动这一个模块');
    expect(prompt).toContain('## 模块 Now / Next：What is in progress, and what comes after?');
    expect(prompt).toContain('- 列表 `now`（界面上叫 Now）：显示前 3 条');
    expect(prompt).toContain('    - text：文字，最长 200 个字符，必填。一句话');
    expect(prompt).toContain('    示例：{"text":"排查大文件导入超时。"}');
    expect(prompt).toMatch(/3\. \{"id":"mi_3".*\n—— 以下折叠在线下 ——\n4\. \{"id":"mi_4"/);
    expect(prompt).toContain(`{"id":"${mine}","content":{"text":"我自己写的下一步"},"locked":["text"],"sources":[]}`);
    expect(prompt).toContain('- next：「重写解析器」（删除于 2026-10-29）');
    expect(prompt).toContain('<chapter address="s:abcd1234#c1"');
    expect(prompt).toContain('- 结果：导入合并了。（s:abcd1234#3）');
    expect(prompt).toContain('<chapter address="s:abcd1234#c2"');
    expect(prompt).not.toContain('s:abcd1234#c3');
    expect(prompt).not.toContain('<record');
  });

  test('a list with a status of its own says so, and which statuses take none of its places', async () => {
    const p = await routed();
    const { runner, calls } = model(() => undefined);
    await runModuleFill(t.db, t.deps, runner, p, 'path', { model: MODEL });
    expect(calls[0].prompt).toContain('- 列表 `outcomes`（界面上叫 Outcomes）：显示前 7 条；状态字段 status：条目留在原位，做完了改它；状态是 done、dropped 的条目始终显示，不占这 7 条的名额');
    expect(calls[0].prompt).toContain('    - status：planned | doing | done | dropped，必填。计划、进行、完成、放弃');
    expect(calls[0].prompt).toContain('    - depends_on：数组，最多 7 项，每项最长 60 个字符，可省略。');
  });

  test("the model's operations are applied as the curator with their sources, the chapters are taken off, and Status becomes due", async () => {
    const p = await routed();
    const { runner } = model(async (tools) => {
      const added = JSON.parse((await tools.add_item(nowItem('排查大文件超时。'))).text) as { id: string };
      await tools.add_item({ list: 'next', content: { text: '加错误报告。' }, sources: ['s:abcd1234#c1', 's:abcd1234#c2'], reason: 'r' });
      await tools.add_item({ list: 'next', content: { text: '先补回归测试。' }, rank: 0, sources: ['s:abcd1234#5'], reason: 'r' });
      await tools.edit_item({ id: added.id, content: { text: '排查十万行文件的导入超时。' }, sources: ['s:abcd1234#c2'], reason: '更具体' });
      await tools.complete_item({ id: added.id, sources: ['s:abcd1234#c2'], reason: '章节里做完了' });
    });
    expect(await runModuleFill(t.db, t.deps, runner, p, 'now_next', { model: MODEL })).toEqual({
      status: 'filled', applied: 5, rejected: 0, cited: ['s:abcd1234#c2', 's:abcd1234#c1', 's:abcd1234#5'], called: true,
    });
    expect(texts(p, 'now_next', 'next')).toEqual(['先补回归测试。', '加错误报告。']);
    const [done] = getModuleItems(t.db, p, 'now_next')[0].done;
    expect(done).toMatchObject({ content: { text: '排查十万行文件的导入超时。' }, sources: ['s:abcd1234#c2'], created_by: 'ai:curator' });
    // The second chapter ended at its sixth turn: that is when the item was finished.
    expect(done.ended_at).toBe(new Date(Date.parse(NOW) - 42 * 3_600_000).toISOString());
    expect(pending(p, 'now_next')).toEqual({ pending: [], due: false });
    expect(pending(p, 'status')).toEqual({ pending: [], due: true });
    expect(pending(p, 'path')).toMatchObject({ due: true });
  });

  test('what the operation layer rejects goes back to the model, and after enough rejections the call writes nothing more', async () => {
    const p = await routed();
    const replies: Array<{ text: string; isError?: boolean }> = [];
    const { runner } = model(async (tools) => {
      replies.push(await tools.add_item(nowItem('字'.repeat(201))));
      replies.push(await tools.add_item({ ...nowItem('x'), list: 'someday' }));
      replies.push(await tools.add_item({ ...nowItem('x'), sources: [] }));
      replies.push(await tools.add_item({ ...nowItem('x'), sources: ['s:abcd1234#c9', 's:abcd1234#7'] }));
      for (let n = replies.length; n < FILL_MAX_REJECTIONS; n++) replies.push(await tools.complete_item({ id: 'mi_none', sources: ['s:abcd1234#c1'], reason: 'r' }));
      replies.push(await tools.add_item(nowItem('排查大文件超时。')));
    });
    expect(await runModuleFill(t.db, t.deps, runner, p, 'now_next', { model: MODEL })).toMatchObject({ status: 'filled', applied: 0, rejected: FILL_MAX_REJECTIONS });
    expect(replies.every((reply) => reply.isError)).toBe(true);
    expect(replies[0].text).toContain('被拒收：invalid: invalid now item');
    expect(replies[1].text).toContain('module now_next has no list "someday"');
    expect(replies[2].text).toContain('sources 是空的');
    expect(replies[3].text).toBe('被拒收：这些出处不在这次给出的材料里：s:abcd1234#c9、s:abcd1234#7');
    expect(replies.at(-1)!.text).toBe('被拒收的次数已用完，这次调用到此为止。');
    expect(texts(p, 'now_next', 'now')).toEqual([]);
    expect(pending(p, 'status')).toBeUndefined();
  });

  test('a fill touches only its own module', async () => {
    const p = await routed();
    const elsewhere = t.ai('add_module_item', { project: p, module: 'goal', slot: 'objective', content: { text: '一条命令导入。' } }).id;
    const replies: string[] = [];
    const { runner } = model(async (tools) => {
      replies.push((await tools.edit_item({ id: elsewhere, content: { text: '改掉目标' }, sources: ['s:abcd1234#c1'], reason: 'r' })).text);
      replies.push((await tools.complete_item({ id: elsewhere, sources: ['s:abcd1234#c1'], reason: 'r' })).text);
    });
    await runModuleFill(t.db, t.deps, runner, p, 'now_next', { model: MODEL });
    expect(replies).toEqual([`被拒收：条目 ${elsewhere} 不在 now_next 模块里；这一次只维护这个模块`, `被拒收：条目 ${elsewhere} 不在 now_next 模块里；这一次只维护这个模块`]);
    expect(texts(p, 'goal', 'objective')).toEqual(['一条命令导入。']);
  });

  test('the rules of the lists reach the model as rejections: no completing in place, one sentence of status; an eighth outcome is taken', async () => {
    const p = await routed();
    const outcomes = Array.from({ length: 7 }, (_, n) => t.ai('add_module_item', { project: p, module: 'path', slot: 'outcomes', content: { title: `Outcome ${n + 1} ships`, done_when: 'x', status: 'planned' } }).id);
    const replies: string[] = [];
    const path = model(async (tools) => {
      replies.push((await tools.complete_item({ id: outcomes[0], sources: ['s:abcd1234#c2'], reason: 'r' })).text);
      replies.push((await tools.add_item({ list: 'outcomes', content: { title: 'One more ships', done_when: 'x', status: 'planned' }, sources: ['s:abcd1234#c2'], reason: 'r' })).text);
      replies.push((await tools.edit_item({ id: outcomes[0], content: { status: 'done' }, sources: ['s:abcd1234#c2'], reason: '章节里做完了' })).text);
    });
    await runModuleFill(t.db, t.deps, path.runner, p, 'path', { model: MODEL });
    expect(replies[0]).toContain('change status instead of marking one done');
    expect(JSON.parse(replies[1])).toMatchObject({ status: 'applied' });
    expect(JSON.parse(replies[2])).toMatchObject({ status: 'applied' });

    const first = t.ai('add_module_item', { project: p, module: 'status', slot: 'sentence', content: { text: '导入已合并。' } }).id;
    const status = model(async (tools, call) => {
      expect(call.prompt).toContain('<item module="path" list="outcomes" sources="chunk:1 s:abcd1234#c2">{"title":"Outcome 1 ships","done_when":"x","status":"done","depends_on":[]}</item>');
      expect(call.prompt).not.toContain('<chapter');
      expect(call.system).toContain('这一次维护的是 Status 模块的那一句话');
      replies.push((await tools.add_item({ list: 'sentence', content: { text: '第一个成果做完了。' }, sources: ['s:abcd1234#c2'], reason: 'r' })).text);
      replies.push((await tools.edit_item({ id: first, content: { text: '第一个成果做完了，还有六个。' }, sources: ['s:abcd1234#c2'], reason: 'r' })).text);
    });
    expect(await runModuleFill(t.db, t.deps, status.runner, p, 'status', { model: MODEL })).toMatchObject({ status: 'filled', applied: 1 });
    expect(replies[3]).toContain(`edit ${first} instead of adding another`);
    expect(texts(p, 'status', 'sentence')).toEqual(['第一个成果做完了，还有六个。']);
    expect(pending(p, 'status')).toEqual({ pending: [], due: false });
  });

  test('a call that fails leaves its chapters pending and keeps what it had applied', async () => {
    const p = await routed();
    const failing = model((tools) => void tools.add_item(nowItem('排查大文件超时。')), FAILURE);
    expect(await runModuleFill(t.db, t.deps, failing.runner, p, 'now_next', { model: MODEL })).toEqual({ status: 'failed', kind: 'other', message: 'the model stopped', applied: 1 });
    expect(texts(p, 'now_next', 'now')).toEqual(['排查大文件超时。']);
    expect((pending(p, 'now_next') as { pending: unknown[]; due: boolean })).toMatchObject({ due: true, pending: [{ position: 1 }, { position: 2 }] });
    expect(pending(p, 'status')).toMatchObject({ due: true });
  });

  test('tools stop working once the call has returned', async () => {
    const p = await routed();
    let late: Tools = {};
    await runModuleFill(t.db, t.deps, model((tools) => void (late = tools)).runner, p, 'now_next', { model: MODEL });
    expect(await late.add_item(nowItem('太晚了。'))).toEqual({ text: '这次调用已经结束。', isError: true });
    expect(await late.get_session({ session: 's:abcd1234' })).toEqual({ text: '这次调用已经结束。', isError: true });
  });

  test('a backlog longer than one call takes stays pending for the next', async () => {
    const p = project();
    session(S, FILL_CHAPTERS + 1, p);
    for (let n = 1; n <= FILL_CHAPTERS + 1; n++) chapter(n, n, n);
    await route(p, Array.from({ length: FILL_CHAPTERS + 1 }, (_, n) => ({ chapter: `s:abcd1234#c${n + 1}`, modules: ['now_next'] })));
    const quiet = model(() => undefined);
    await runModuleFill(t.db, t.deps, quiet.runner, p, 'now_next', { model: MODEL });
    expect(pending(p, 'now_next')).toEqual({ pending: [{ session_key: S, position: FILL_CHAPTERS + 1 }], due: true });
    await runModuleFill(t.db, t.deps, quiet.runner, p, 'now_next', { model: MODEL });
    expect(pending(p, 'now_next')).toEqual({ pending: [], due: false });
    expect(quiet.calls[1].prompt).toContain(`"s:abcd1234#c${FILL_CHAPTERS + 1}"`);
    expect(quiet.calls[1].prompt).not.toContain('"s:abcd1234#c1"');
  });

  test('a module with nothing to read, or one that left the template, is settled without a model call', async () => {
    const p = await routed();
    const never = model(() => undefined);
    expect(await runModuleFill(t.db, t.deps, never.runner, p, 'decisions', { model: MODEL })).toEqual({ status: 'filled', applied: 0, rejected: 0, cited: [], called: false });
    expect(await runModuleFill(t.db, t.deps, never.runner, p, 'status', { model: MODEL })).toMatchObject({ called: false });
    t.user('set_template', { project: p, template: 'operations' });
    expect(await runModuleFill(t.db, t.deps, never.runner, p, 'path', { model: MODEL })).toMatchObject({ called: false });
    expect(pending(p, 'path')).toEqual({ pending: [], due: false });
    expect(never.calls).toEqual([]);
  });

  test('a Status sentence that rests on what the user wrote cites the project itself', async () => {
    const p = project();
    t.user('add_module_item', { project: p, module: 'now_next', slot: 'now', content: { text: '手写的一条。' } });
    const created = `event:${(t.db.prepare('SELECT min(id) AS id FROM events WHERE project_id = ?').get(p) as { id: number }).id}`;
    const { runner, calls } = model((tools) => void tools.add_item({ list: 'sentence', content: { text: '在做手写的那一条。' }, sources: [created], reason: 'r' }));
    expect(await runModuleFill(t.db, t.deps, runner, p, 'status', { model: MODEL })).toMatchObject({ status: 'filled', applied: 1 });
    expect(calls[0].prompt).toContain(`<item module="now_next" list="now" sources="${created}">{"text":"手写的一条。"}</item>`);
  });

  test('Status waits until no other module of its project is due', async () => {
    const p = await routed();
    await runModuleFill(t.db, t.deps, model((tools) => void tools.add_item(nowItem('排查大文件超时。'))).runner, p, 'now_next', { model: MODEL });
    expect(pickFills(t.db)).toEqual([{ project: p, module: 'path' }]);
    await runModuleFill(t.db, t.deps, model(() => undefined).runner, p, 'path', { model: MODEL });
    expect(pickFills(t.db)).toEqual([{ project: p, module: 'status' }]);
  });
});

// ---- gaps --------------------------------------------------------------------------------------------------------

describe('a module empty where the page needs it', () => {
  test('an empty progress module is filled from the latest chapters and the old board, told to write only what a source says', async () => {
    const p = project();
    session(S, 6, p);
    chapter(1, 1, 3);
    chapter(2, 4, 6);
    t.ai('upsert_milestone', { project: p, title: 'Schema is agreed', status: 'done' });
    t.ai('add_module_item', { project: p, module: 'now_next', slot: 'next', content: { text: '补上回归测试。' }, archived: true });
    expect(queueGapFills(t.db, new Date(NOW))).toBe(2);
    expect(pickFills(t.db)).toEqual([{ project: p, module: 'goal' }, { project: p, module: 'path' }]);

    const { runner, calls } = model((tools) => void tools.add_item({
      list: 'outcomes', content: { title: 'Importer ships', done_when: '验收通过。', status: 'doing' }, sources: ['s:abcd1234#c2'], reason: '章节里在做',
    }));
    expect(await runModuleFill(t.db, t.deps, runner, p, 'path', { model: MODEL })).toMatchObject({ status: 'filled', applied: 1 });
    const { system, prompt } = calls[0];
    expect(system).toContain('这个模块的 Outcomes 还是空的');
    expect(prompt).toMatch(/<chapter address="s:abcd1234#c1"[^]*<chapter address="s:abcd1234#c2"/);
    expect(prompt).toContain('<record address="brief" kind="brief">简介：让团队用一条命令把旧表格导入新系统。；完成标准：十万行两分钟内导完。</record>');
    expect(prompt).toContain('kind="milestone">Schema is agreed（done）</record>');
    expect(prompt).toContain('kind="todo">补上回归测试。</record>');
    expect(pending(p, 'path')).toEqual({ pending: [], due: false });

    // Once it holds something, the module reads what is routed to it and nothing more.
    t.db.prepare("UPDATE module_fills SET due_since = ? WHERE project_id = ? AND module = 'path'").run(NOW, p);
    const never = model(() => undefined);
    expect(await runModuleFill(t.db, t.deps, never.runner, p, 'path', { model: MODEL })).toMatchObject({ called: false });
  });

  test('Goal without Why or Not doing reads the brief and the latest chapters, and is told what each one is', async () => {
    const p = project();
    session(S, 3, p);
    chapter(1, 1, 3);
    t.ai('add_module_item', { project: p, module: 'goal', slot: 'objective', content: { text: '一条命令导入旧表格。' } });
    t.ai('add_module_item', { project: p, module: 'goal', slot: 'why', content: { text: '手工清洗太慢。' } });
    expect(queueGapFills(t.db, new Date(NOW))).toBe(2);
    const { runner, calls } = model(() => undefined);
    await runModuleFill(t.db, t.deps, runner, p, 'goal', { model: MODEL });
    expect(calls[0].system).toContain('这个模块的 Not doing 还是空的');
    expect(calls[0].system).toContain('Not doing：用户明确说不做');
    expect(calls[0].system).not.toContain('- Why：');
    expect(calls[0].prompt).toContain('<record address="brief" kind="brief">');
    expect(calls[0].prompt).toContain('<chapter address="s:abcd1234#c1"');
  });

  test('a module with gaps and nothing to read about them is settled without a call', async () => {
    const p = t.user('create_project', { title: 'Bare' }).id;
    t.user('set_template', { project: p, template: 'pipeline' });
    expect(queueGapFills(t.db, new Date(NOW))).toBe(2);
    const never = model(() => undefined);
    expect(await runModuleFill(t.db, t.deps, never.runner, p, 'pipeline', { model: MODEL })).toMatchObject({ called: false });
    expect(pickFills(t.db)).toEqual([{ project: p, module: 'goal' }]);
  });
});

describe('repairing the runs of Experiments', () => {
  const run = (change: string, metric: string, extra: Record<string, unknown> = {}) =>
    ({ change, metric, value: 70, unit: '%', conclusion: 'It ran.', ...extra });

  test("a run takes the baseline's spelling of its metric and the day of its latest chapter or turn, as the curator's edit", async () => {
    const p = project('research');
    session(S, 6, p);
    chapter(1, 1, 3);
    chapter(2, 4, 6);
    const add = (slot: string, content: Record<string, unknown>, evidence: string[]) =>
      t.ai('add_module_item', { project: p, module: 'experiments', slot, content }, { evidence }).id;
    // Written before there was a baseline to align with.
    const variant = add('recent', run('Bigger batch.', 'dev验收-通过率'), ['s:abcd1234#c1', 's:abcd1234#5']);
    const baseline = add('baseline', run('Default setup.', 'Dev 验收通过率'), ['s:abcd1234#c2']);
    const dated = add('best', run('Halved the rate.', 'Dev 验收通过率', { ran_on: '2026-10-01' }), ['s:abcd1234#c2']);
    const unsourced = add('recent', run('Smaller batch.', 'Dev 验收通过率'), ['chunk:1']);

    expect(repairExperimentRuns(t.db, t.deps)).toBe(2);
    const content = (id: string) => getModuleItems(t.db, p, 'experiments').flatMap((list) => list.active).find((item) => item.id === id)!.content;
    // Its latest source decides: turn 5 ended after chapter 1 did, on the 27th.
    expect(content(variant)).toMatchObject({ metric: 'Dev 验收通过率', ran_on: '2026-10-27' });
    expect(content(baseline)).toMatchObject({ ran_on: '2026-10-27' });
    expect(content(dated)).toMatchObject({ ran_on: '2026-10-01' });
    expect(content(unsourced)).toMatchObject({ ran_on: null });
    expect(lastEvent(t.db)).toMatchObject({ op: 'edit_module_item', actor: 'ai:curator', evidence: '["s:abcd1234#c1","s:abcd1234#5"]' });
    expect(repairExperimentRuns(t.db, t.deps)).toBe(0);
  });

  test('the repairs a migration left due run once', () => {
    const p = project();
    t.user('add_module_item', { project: p, module: 'goal', slot: 'why', content: { text: '手工清洗太慢。' } });
    t.user('add_module_item', { project: p, module: 'goal', slot: 'non_goals', content: { text: '不支持别家格式。' } });
    expect(runDueRepairs(t.db, t.deps)).toEqual({ gaps: 1, runs: 0 });
    expect(pickFills(t.db)).toEqual([{ project: p, module: 'path' }]);
    expect(runDueRepairs(t.db, t.deps)).toBeNull();
  });
});

// ---- the host's language -----------------------------------------------------------------------------------------

test('inside Paseo a call is asked to write in English, except one that keeps the language of its sources', async () => {
  const seen: string[] = [];
  const runner = inEnglish(async (call) => {
    seen.push(call.system);
    return SUCCESS;
  });
  const call: LlmCall = { role: 'curate', model: MODEL, system: '系统提示', prompt: 'p', maxTurns: 1 };
  await runner(call);
  await runner({ ...call, keepsSourceLanguage: true });
  expect(seen[0]).toMatch(/^系统提示\nWrite new project descriptions.* in English\./);
  expect(seen[1]).toBe('系统提示');
});

// ---- the scheduler -----------------------------------------------------------------------------------------------

describe('the scheduler', () => {
  const MODELS = { digest: 'claude-haiku-5-5', curate: MODEL };

  test('takes the module steps one call at a time: template, routing, each module, Status', async () => {
    const p = project(null);
    session(S, 3, p);
    chapter(1, 1, 3);
    // The user's link also queued a review of the project on the old board, which is not what this test is about.
    t.db.prepare('DELETE FROM project_reviews').run();
    const steps: string[] = [];
    const { runner } = model(async (tools) => {
      if (tools.choose_template) {
        steps.push('template');
        await tools.choose_template({ template: 'build', reason: '有明确的交付物。', sources: ['s:abcd1234#1'] });
      } else if (tools.route_chapters) {
        steps.push('route');
        await tools.route_chapters({ routes: [{ chapter: 's:abcd1234#c1', modules: ['now_next'] }], looks_like: null });
      } else {
        const already = texts(p, 'now_next', 'now').length > 0;
        steps.push(already ? 'status' : 'now_next');
        await tools.add_item(already
          ? { list: 'sentence', content: { text: '在排查超时。' }, sources: ['s:abcd1234#c1'], reason: 'r' }
          : { list: 'now', content: { text: '排查大文件超时。' }, sources: ['s:abcd1234#c1'], reason: 'r' });
      }
    });
    const scheduler = new Scheduler(t.db, t.deps, runner, MODELS, undefined, { fillModules: true });
    expect([await scheduler.tick(), await scheduler.tick(), await scheduler.tick(), await scheduler.tick(), await scheduler.tick()]).toEqual(['filled', 'filled', 'filled', 'filled', 'idle']);
    expect(steps).toEqual(['template', 'route', 'now_next', 'status']);
    expect(texts(p, 'status', 'sentence')).toEqual(['在排查超时。']);
  });

  test('leaves the modules alone until it is switched on', async () => {
    project(null);
    const { runner, calls } = model(() => undefined);
    expect(await new Scheduler(t.db, t.deps, runner, MODELS).tick()).toBe('idle');
    expect(calls).toEqual([]);
  });

  test('a step that keeps failing cools down, and the next project gets its turn', async () => {
    const stuck = project(null, 'Stuck');
    t.user('set_priority', { project: stuck, priority: 'P0' });
    const fine = project(null, 'Fine');
    const asked: string[] = [];
    const { runner } = model(async (tools, call) => {
      asked.push(call.prompt.includes('Stuck') ? 'stuck' : 'fine');
      if (call.prompt.includes('Fine')) await tools.choose_template({ template: 'build', reason: 'r。', sources: [call.prompt.match(/event:\d+/)![0]] });
    });
    const scheduler = new Scheduler(t.db, t.deps, runner, MODELS, undefined, { fillModules: true });
    expect([await scheduler.tick(), await scheduler.tick(), await scheduler.tick(), await scheduler.tick(), await scheduler.tick()]).toEqual(['skipped', 'skipped', 'skipped', 'filled', 'idle']);
    expect(asked).toEqual(['stuck', 'stuck', 'stuck', 'fine']);
    expect(scheduler.status().last_error).toContain(`选模板失败（${stuck}，bad_output）`);
    expect(row(t.db, 'projects', fine).template).toBe('build');
    t.setNow(new Date(Date.parse(NOW) + SESSION_COOLDOWN_MS).toISOString());
    expect(await scheduler.tick()).toBe('skipped');
  });

  test('when fillModules is on, curate only links sessions and creates projects, and skips legacy triage and restage', async () => {
    const p = project('build', 'Importer');
    session(S, 3, p);
    t.db.prepare('DELETE FROM project_reviews').run();
    // A pending legacy question and an unreviewed legacy stage should both be ignored when fillModules is on.
    t.db.prepare(`INSERT INTO questions (id, kind, project_id, prompt, context, options, status, dedupe_key, evidence, created_by, created_at) VALUES ('q_legacy', 'confirm', ?, 'Close?', 'ctx', '[]', 'pending', 'topic:legacy', '[]', 'ai:curator', ?)`).run(p, NOW);
    t.db.prepare('UPDATE projects SET stage_rules_seen = 0 WHERE id = ?').run(p);
    // An old uncurated digest triggers curate immediately.
    t.db.prepare(`INSERT INTO digests (session_key, ts_start, ts_end, json, curated, backfill, created_at) VALUES (?, ?, ?, '{}', 0, 0, '2026-01-01T00:00:00.000Z')`).run(S, NOW, NOW);

    const seenTools: string[][] = [];
    const { runner, calls } = model(async (tools, call) => {
      seenTools.push(Object.keys(tools).sort());
      expect(call.prompt).not.toContain('待回答的问题');
    });
    const scheduler = new Scheduler(t.db, t.deps, runner, MODELS, undefined, { fillModules: true });
    expect(await scheduler.tick()).toBe('curated');
    // After curate finishes, neither legacy triage nor legacy restage runs.
    expect(await scheduler.tick()).toBe('idle');
    expect(calls).toHaveLength(1);
    expect(seenTools[0]).toEqual(['create_project', 'get_project', 'get_session', 'get_turn', 'link_session', 'update_project']);
  });
});

// ---- migration ---------------------------------------------------------------------------------------------------

describe('migrating a project from the old board', () => {
  /** A model that fills each module from the first records it is shown, citing them by id. */
  function migrator(prompts: Record<string, string> = {}): LlmRunner {
    return model(async (tools, call) => {
      if (tools.choose_template) return void (await tools.choose_template({ template: 'build', reason: '有明确的交付物。', sources: [call.prompt.match(/event:\d+/)![0]] }));
      if (tools.route_chapters) {
        const shown = [...call.prompt.matchAll(/<chapter address="([^"]+)"/g)].map((match) => match[1]);
        return void (await tools.route_chapters({ routes: shown.map((chapter) => ({ chapter, modules: ['path'] })), looks_like: null }));
      }
      const module = /## 模块 ([^：]+)：/.exec(call.prompt)![1];
      prompts[module] = call.prompt;
      const records = [...call.prompt.matchAll(/<record address="([^"]+)" kind="([^"]+)">([^<]*)<\/record>/g)].map(([, address, kind, text]) => ({ address, kind, text }));
      const cite = (record: { address: string }, reason = '旧看板上有') => ({ sources: [record.address], reason });
      if (module === 'Goal') for (const record of records) await tools.add_item({ list: 'objective', content: { text: '一条命令导入旧表格。' }, ...cite(record) });
      if (module === 'Path') {
        for (const record of records) await tools.add_item({ list: 'outcomes', content: { title: record.text.replace(/（.*/, ''), done_when: '验收通过。', status: record.text.includes('done') ? 'done' : 'planned' }, ...cite(record) });
        for (const chapter of call.prompt.matchAll(/<chapter address="([^"]+)"/g)) await tools.add_item({ list: 'outcomes', content: { title: 'Importer ships', done_when: '验收通过。', status: 'doing' }, sources: [chapter[1]], reason: '章节里在做' });
      }
      if (module === 'Decisions') for (const record of records) await tools.add_item({ list: 'decisions', content: { decision: record.text.slice(11), reason: '当时的取舍。', decided_on: record.text.slice(0, 10) }, ...cite(record) });
      if (module === 'Now / Next') for (const [index, record] of records.entries()) await tools.add_item({ list: index < 2 ? 'now' : 'next', content: { text: record.text }, ...cite(record) });
      if (module === 'Status') await tools.add_item({ list: 'sentence', content: { text: '迁移完成。' }, sources: [call.prompt.match(/sources="([^" ]+)/)![1]], reason: 'r' });
    }).runner;
  }

  function ledger(p: string, todos: number): void {
    for (const title of ['Schema is agreed', 'Importer ships']) t.ai('upsert_milestone', { project: p, title, status: title.startsWith('Schema') ? 'done' : 'doing' }, { evidence: ['chunk:11'] });
    t.ai('record_decision', { project: p, text: '导入走后台队列。', decided_at: '2026-10-20T00:00:00Z' }, { evidence: ['digest:7', 'chunk:12'] });
    for (let n = 1; n <= todos; n++) t.ai('upsert_todo', { project: p, title: `todo ${n}` }, { evidence: [`chunk:${20 + n}`] });
    t.ai('upsert_todo', { project: p, title: 'finished long ago', status: 'done' });
    t.ai('set_blocker', { project: p, text: '等用户给测试账号', kind: 'user' });
  }

  test('a project with no chapters is filled from the old board: brief, milestones, decisions, at most eight todos', async () => {
    const p = project(null);
    ledger(p, KEPT_TODOS + 3);
    const prompts: Record<string, string> = {};
    const result = await migrateProject(t.db, t.deps, migrator(prompts), p, { model: MODEL });

    expect(result).toEqual({
      project: p, template: 'build', reason: '有明确的交付物。', source: 'ledger', calls: 6,
      todos: { kept: KEPT_TODOS, archived: 3 }, blockers_archived: 1, failures: [], isPaused: false,
    });
    expect(texts(p, 'goal', 'objective')).toEqual(['一条命令导入旧表格。']);
    expect(texts(p, 'path', 'outcomes')).toEqual(['Schema is agreed', 'Importer ships']);
    expect(texts(p, 'decisions', 'decisions')).toEqual(['导入走后台队列。']);
    expect(texts(p, 'now_next', 'now')).toEqual(['todo 1', 'todo 2']);
    expect(texts(p, 'now_next', 'next')).toEqual(['todo 3', 'todo 4', 'todo 5', 'todo 6', 'todo 7', 'todo 8']);
    expect(texts(p, 'status', 'sentence')).toEqual(['迁移完成。']);
    expect(prompts['Now / Next']).toContain('kind="todo">todo 1</record>');
    expect(prompts['Now / Next']).not.toContain('finished long ago');
    expect(prompts.Path).toContain('kind="milestone">Schema is agreed（done）</record>');
    expect(prompts.Path).toContain('<record address="brief" kind="brief">');
    expect(prompts.Goal).toContain('<record address="brief" kind="brief">简介：让团队用一条命令把旧表格导入新系统。；完成标准：十万行两分钟内导完。</record>');

    const next = getModuleItems(t.db, p, 'now_next')[1];
    expect(next.archived.map((item) => item.content.text).sort()).toEqual(['todo 10', 'todo 11', 'todo 9', '等用户给测试账号']);
    expect(next.archived.every((item) => item.created_by === 'ai:migration')).toBe(true);
    // An item cites what its record rested on: the event that made the record and its conversation evidence.
    const [decision] = getModuleItems(t.db, p, 'decisions')[0].active;
    expect(decision.sources).toEqual([expect.stringMatching(/^event:\d+$/), 'digest:7', 'chunk:12']);
    expect(rows(t.db, 'todos')).toHaveLength(KEPT_TODOS + 4);
    expect(rows(t.db, 'blockers')[0]).toMatchObject({ status: 'open', deleted_at: null });
    // Migration writes are excluded from the weekly review so the first review is not flooded.
    expect(projectChanges(t.db, new Date(NOW), p).changes).toEqual([]);
  });

  test('the ninth old todo is refused, and the user can restore an archived one', async () => {
    const p = project('build');
    ledger(p, KEPT_TODOS + 1);
    const replies: string[] = [];
    const greedy = model(async (tools, call) => {
      if (!call.prompt.includes('## 模块 Now / Next')) return;
      for (const [, address] of call.prompt.matchAll(/<record address="([^"]+)"/g)) replies.push((await tools.add_item({ list: 'next', content: { text: `keep ${address}` }, sources: [address], reason: 'r' })).text);
    });
    const result = await migrateProject(t.db, t.deps, greedy.runner, p, { model: MODEL });
    expect(result).toMatchObject({ template: 'build', reason: null, todos: { kept: KEPT_TODOS, archived: 1 } });
    expect(replies.at(-1)).toContain(`旧看板的 todo 最多保留 ${KEPT_TODOS} 条`);
    const [archived] = getModuleItems(t.db, p, 'now_next')[1].archived.filter((item) => String(item.content.text).startsWith('todo'));
    expect(t.user('restore_module_item', { project: p, id: archived.id })).toMatchObject({ status: 'applied' });
    expect(texts(p, 'now_next', 'next')).toHaveLength(KEPT_TODOS + 1);
  });

  test('a module that chapters were routed to is filled from those; one they did not bear on still reads the old board', async () => {
    const p = project(null);
    ledger(p, 2);
    session(S, 3, p);
    chapter(1, 1, 3);
    const prompts: Record<string, string> = {};
    const result = await migrateProject(t.db, t.deps, migrator(prompts), p, { model: MODEL });

    expect(result).toMatchObject({ source: 'chapters', todos: { kept: 2, archived: 0 }, blockers_archived: 1, failures: [] });
    expect(texts(p, 'path', 'outcomes')).toEqual(['Importer ships']);
    expect(getModuleItems(t.db, p, 'path')[0].active[0].sources).toEqual(['s:abcd1234#c1']);
    expect(prompts.Path).not.toContain('<record');
    expect(prompts.Goal).toContain('kind="brief"');
    expect(prompts['Now / Next']).toContain('kind="todo">todo 1</record>');
    expect(prompts.Decisions).toContain('kind="decision">2026-10-20：导入走后台队列。</record>');
    expect(prompts.Decisions).not.toContain('<chapter');
    expect(texts(p, 'decisions', 'decisions')).toEqual(['导入走后台队列。']);
  });

  test('a pause from the model runner stops the project where it is and tells the caller', async () => {
    const p = project(null);
    ledger(p, 1);
    const limited = model(() => undefined, { ok: false, kind: 'rate_limit', message: '429', durationMs: 1 });
    expect(await migrateProject(t.db, t.deps, limited.runner, p, { model: MODEL })).toMatchObject({ template: null, calls: 1, failures: ['template: rate_limit: 429'], isPaused: true });
    expect(limited.calls).toHaveLength(1);
  });

  test('every open project is migrated, the most important first', () => {
    const later = project(null, 'Later');
    const urgent = project('build', 'Urgent');
    t.user('set_priority', { project: urgent, priority: 'P0' });
    t.user('transition_stage', { project: project(null, 'Finished'), stage: 'done' });
    expect(projectsToMigrate(t.db)).toEqual([urgent, later]);
  });
});
