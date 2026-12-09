import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { writeAreas } from '../../src/domain/modules/ops.ts';
import { readTools } from '../../src/mcp/read-tools.ts';
import type { ToolDef, ToolOutput } from '../../src/understand/tool-def.ts';
import { NOW, setup } from '../domain/helpers.ts';
import type { Setup } from '../domain/helpers.ts';

let t: Setup;
let tools: ToolDef[];

beforeEach(() => {
  t = setup();
  t.db.prepare("INSERT INTO machines (label, last_heartbeat, collector_version) VALUES ('laptop', ?, 'test')").run(NOW);
  tools = readTools(t.db, t.deps, 'local', undefined, 'en');
});

afterEach(() => {
  t.db.close();
});

function call(name: string, args: Record<string, unknown> = {}): Promise<ToolOutput> {
  return tools.find((tool) => tool.name === name)!.handler(args);
}

const lines = async (name: string, args: Record<string, unknown> = {}): Promise<string[]> => (await call(name, args)).text.split('\n');
const says = (text: string, ...turns: number[]): string => JSON.stringify({ text, turns });
const HOUR_MS = 3_600_000;

/** A session of `laptop` with two turns and one closed chapter over them, an hour old. */
function session(key: string, status: 'working' | 'blocked' | 'idle', project?: string): void {
  const at = new Date(Date.parse(NOW) - HOUR_MS).toISOString();
  t.db
    .prepare(
      `INSERT INTO sessions (key, agent_kind, machine, title, lifecycle, live_status, ignored, first_seen, last_seen, status_changed_at)
       VALUES (?, 'claude', 'laptop', ?, 'live', ?, 0, ?, ?, ?)`,
    )
    .run(key, `session ${key.slice('claude:'.length)}`, status, at, NOW, at);
  for (const n of [1, 2]) {
    t.db
      .prepare("INSERT INTO turns (session_key, n, first_key, last_key, ts_start, ts_end, tool_calls, tool_failures, has_user) VALUES (?, ?, 'a', 'b', ?, ?, 0, 0, 1)")
      .run(key, n, at, at);
  }
  t.db.prepare('INSERT INTO session_maps (session_key, header, as_of_turn, updated_at) VALUES (?, ?, 2, ?)').run(key, `{"goal":${says('Import the sheet.', 1)},"state":${says('Done.', 2)},"next":null}`, NOW);
  t.db
    .prepare(
      `INSERT INTO session_chapters (session_key, position, title, asked, outcome, key_moments, turn_start, turn_end, closed, updated_at)
       VALUES (?, 1, 'First import', ?, ?, '[]', 1, 2, 1, ?)`,
    )
    .run(key, says('The user asked for an import.', 1), says('The sheet was imported.', 2), NOW);
  if (project) expect(t.user('link_session', { session: key, project }).status).toBe('applied');
}

function project(title: string, template: string, priority?: string): string {
  const id = t.user('create_project', { title }).id;
  t.user('set_template', { project: id, template });
  if (priority) t.user('set_priority', { project: id, priority });
  return id;
}

function add(p: string, module: string, slot: string, content: Record<string, unknown>, sources = ['s:aaaa1111#c1']): string {
  const added = t.ai('add_module_item', { project: p, module, slot, content }, { evidence: sources });
  expect(added.status).toBe('applied');
  return added.id;
}

describe('the layered reads', () => {
  test('the briefing gives one sentence per thing, each ending in what to open next, and marks nothing read', async () => {
    const p = project('Importer', 'build', 'P0');
    session('claude:aaaa1111', 'blocked', p);
    session('claude:bbbb2222', 'blocked');
    add(p, 'path', 'outcomes', { title: 'Sheet import works', done_when: 'A sheet imports.', status: 'doing' });

    const first = await lines('pm_briefing');
    expect(first).toEqual([
      `- The session "session aaaa1111" in Importer needs your input and has waited 1 hour. · ${p}`,
      '- The session "session bbbb2222", in no project, needs your input and has waited 1 hour. · s:bbbb2222',
      `- Importer is now at: 0 of 1 outcomes done, working on Sheet import works. · ${p}`,
    ]);
    expect(await lines('pm_briefing')).toEqual(first);
    expect(t.db.prepare('SELECT count(*) AS n FROM reader_cursors').get()).toEqual({ n: 0 });
  });

  test('the briefing says so when there is nothing, and refuses an area the user does not have', async () => {
    expect((await call('pm_briefing')).text).toBe('Nothing needs you and no position changed. pm_home lists every project.');
    writeAreas(t.db, ['company'], t.deps.now());
    expect(await call('pm_briefing', { area: 'side' })).toEqual({ text: 'no area "side"; areas: company', isError: true });
    expect((await call('pm_home', { area: 'side' })).isError).toBe(true);
  });

  test('home lists Focus before Later, one line per project ending in its id, then the sessions of no project and the closed count', async () => {
    writeAreas(t.db, ['company'], t.deps.now());
    const focus = project('Importer', 'build', 'P0');
    const later = project('Hiring', 'pipeline');
    const closed = project('Old site', 'build');
    t.user('transition_stage', { project: closed, stage: 'abandoned' });
    t.user('set_area', { project: focus, area: 'company' });
    session('claude:aaaa1111', 'blocked', focus);
    session('claude:bbbb2222', 'working');
    add(focus, 'status', 'sentence', { text: 'The import runs.' });
    add(focus, 'now_next', 'next', { text: 'Add an error report.' });

    expect(await lines('pm_home')).toEqual([
      'Areas: company',
      'Focus',
      `- P0 · Importer · Build · needs you · Next: Add an error report. · The import runs. · next: Add an error report. · 1 needs input · area company · active 2026-10-29 12:00 · ${focus}`,
      'Later',
      `- - · Hiring · Pipeline · moving · active 2026-10-29 12:00 · ${later}`,
      'No project · moving · 1 running · s:bbbb2222',
      'Closed: 1 · pm_list_projects include_closed=true',
    ]);
    expect(await lines('pm_home', { area: 'company' })).toEqual(['Areas: company', 'Focus', expect.stringContaining(focus)]);
  });

  test('the board lists the modules in template order with the shown items, each line ending in what pm_module or pm_get_session takes', async () => {
    const p = project('Hiring', 'pipeline', 'P1');
    session('claude:aaaa1111', 'blocked', p);
    const screening = add(p, 'pipeline', 'stages', { name: 'Screening', count: 8 });
    const mine = t.user('add_module_item', { project: p, module: 'now_next', slot: 'now', content: { text: 'Call the agency.' } }).id;
    for (let n = 1; n <= 6; n++) add(p, 'now_next', 'next', { text: `Step ${n}.` });

    const board = await lines('pm_board', { project_id: p });
    expect(board[0]).toBe(`Hiring · Pipeline · P1 (set by the user) · idea · needs you · 8 in flight · updated 2026-10-29 12:00 · ${p}`);
    expect(board.filter((line) => !line.startsWith(' '))).toEqual([
      board[0],
      `Status: How is it going? · ${p}/status`,
      `Sessions: Which sessions are waiting for me, and which are running? · ${p}/sessions`,
      `Now / Next: What is in progress, and what comes after? · ${p}/now_next`,
      `Pipeline: How many items are at each stage, and which are stuck? · ${p}/pipeline`,
      `Goal: What are we doing, why, and when is it done? · ${p}/goal`,
    ]);
    expect(board).toContain('  - needs input · session aaaa1111 · since 2026-10-29 11:00 · s:aaaa1111');
    expect(board).toContain(`  Now [now] · shows 3 · ${p}/now_next`);
    expect(board).toContain(`  - Call the agency. · locked text · sources 0 · ${mine}`);
    expect(board).toContain(`  Next [next] · shows 5 · 1 below the line · ${p}/now_next`);
    expect(board).toContain(`  - Screening · count: 8 · terminal: false · sources 1 · ${screening}`);
    expect(board.filter((line) => line.includes('Step'))).toHaveLength(5);
    expect(await call('pm_board', { project_id: 'p_missing' })).toMatchObject({ isError: true });
  });

  test('a module lists every item with its state and ends each line in the sources to open', async () => {
    const p = project('Importer', 'build');
    const kept = add(p, 'now_next', 'now', { text: 'Keep.' }, ['s:aaaa1111#c1', 'chunk:7']);
    const finished = add(p, 'now_next', 'now', { text: 'Finish.' });
    const dropped = add(p, 'now_next', 'now', { text: 'Drop.' });
    t.ai('complete_module_item', { project: p, id: finished }, { evidence: ['s:aaaa1111#2'] });
    t.user('delete_module_item', { project: p, id: dropped });
    const mine = t.user('add_module_item', { project: p, module: 'now_next', slot: 'now', content: { text: 'Mine.' } }).id;

    expect(await lines('pm_module', { module: `${p}/now_next` })).toEqual([
      `Now / Next: What is in progress, and what comes after? · Importer · ${p}/now_next`,
      `Now [now] · shows 3 · fields text* · ${p}/now_next`,
      `- shown · Keep. · ai:curator 2026-10-29 · ${kept} · s:aaaa1111#c1 chunk:7`,
      `- shown · Mine. · locked text · user 2026-10-29 · ${mine}`,
      `- done 2026-10-29 12:00 · Finish. · ai:curator 2026-10-29 · ${finished} · s:aaaa1111#c1 s:aaaa1111#2`,
      `- deleted by the user 2026-10-29 12:00 · Drop. · ai:curator 2026-10-29 · ${dropped} · s:aaaa1111#c1`,
      `Next [next] · shows 5 · fields text* · ${p}/now_next`,
    ]);
    expect((await lines('pm_module', { module: `${p}/path` }))[1]).toBe(`Outcomes [outcomes] · shows 7 open and all done, dropped · fields title*, done_when, status, depends_on · ${p}/path`);
    expect(await call('pm_module', { module: 'now_next' })).toMatchObject({ isError: true });
    expect(await call('pm_module', { module: `${p}/inbox` })).toMatchObject({ isError: true });
    expect(await call('pm_module', { module: 'p_missing/now_next' })).toMatchObject({ isError: true });
  });

  test('a chapter address given to the session tool opens that chapter and the outline of its turns', async () => {
    session('claude:aaaa1111', 'idle');
    expect(await lines('pm_get_session', { session: 's:aaaa1111#c1' })).toEqual([
      'session aaaa1111 · s:aaaa1111',
      '第 1 章 · First import · 2026-10-29T11:00:00.000Z–2026-10-29T11:00:00.000Z · s:aaaa1111#1 至 s:aaaa1111#2',
      '  要求：The user asked for an import. · s:aaaa1111#1',
      '  结果：The sheet was imported. · s:aaaa1111#2',
      expect.stringMatching(/ · s:aaaa1111#1$/),
      expect.stringMatching(/ · s:aaaa1111#2$/),
    ]);
    expect(await call('pm_get_session', { session: 's:aaaa1111#c7' })).toEqual({ text: '找不到章节：s:aaaa1111#c7', isError: true });
    expect((await lines('pm_get_session', { session: 's:aaaa1111' }))[0]).toContain('session aaaa1111 · laptop');
  });

  test('a source that is not a session address opens with pm_get_source: a report, a digest, an event', async () => {
    const p = project('Hiring', 'pipeline');
    session('claude:aaaa1111', 'idle', p);
    await call('pm_report', { text: 'Screening: 8\nOnsite: 2', session_hint: 'aaaa1111' });
    const report = (t.db.prepare("SELECT id FROM chunks WHERE kind = 'report'").get() as { id: number }).id;
    expect(await lines('pm_get_source', { address: `chunk:${report}#L1` })).toEqual([`report · ${NOW} · session aaaa1111 · s:aaaa1111`, 'Screening: 8', 'Onsite: 2']);

    const digest = t.db.prepare("INSERT INTO digests (session_key, json, chunk_ids, ts_start, ts_end) VALUES ('claude:aaaa1111', ?, ?, ?, ?)").run('{"progress":["Imported"]}', `[${report}]`, NOW, NOW);
    expect(await lines('pm_get_source', { address: `digest:${digest.lastInsertRowid}` })).toEqual([`digest · ${NOW} to ${NOW} · session aaaa1111 · s:aaaa1111`, '{"progress":["Imported"]}', `chunks · chunk:${report}`]);

    const added = t.ai('add_module_item', { project: p, module: 'pipeline', slot: 'stages', content: { name: 'Screening', count: 8 } }, { reason: 'reported', evidence: [`chunk:${report}`] });
    expect(await lines('pm_get_source', { address: `event:${added.event_id}` })).toEqual([
      `event:${added.event_id} · ai:curator · add_module_item · module_items:${added.id} · reported · 2026-10-29 12:00 · ${p}`,
      `evidence · chunk:${report}`,
    ]);
    for (const address of ['chunk:98765', 'event:98765', 's:aaaa1111#1', 'nonsense']) expect(await call('pm_get_source', { address }), address).toMatchObject({ isError: true });
  });
});

test('nothing served over MCP writes a module: the one write is pm_report, which only files a report', () => {
  expect(tools.map((tool) => tool.name).filter((name) => /add|edit|rank|complete|delete|restore|clear|report/.test(name))).toEqual(['pm_report']);
});
