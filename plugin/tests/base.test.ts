import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { readItem, readOverview, readTurn } from '../../src/context/read.ts';
import { getSessionMap, readChapter } from '../../src/context/session-map.ts';
import { extractSessionExtras } from '../../src/context/session-nodes.ts';
import { execute } from '../../src/domain/execute.ts';
import { briefing, homeLines } from '../../src/domain/modules/home.ts';
import { getModuleItems, getProjectBoard } from '../../src/domain/modules/read.ts';
import type { OpName } from '../../src/domain/ops.ts';
import { ChangeFeed } from '../../src/server/change-feed.ts';
import { collectionHealth } from '../../src/server/coverage.ts';
import { disabledStatus } from '../../src/understand/status.ts';
import type { Scheduler } from '../../src/understand/scheduler.ts';
import { agent, config, event, OTHER_SOURCE, OTHER_TOKEN, PaseoWriter, startCenter, type Center } from '../../tests/helpers/center.ts';
import { registerBase } from '../server/base.ts';
import { citationLabels } from '../server/citation-labels.ts';

let center: Center;
let feed: ChangeFeed;
let writer: PaseoWriter;
let isRunning: boolean;
let ids: number;
let scheduler: Scheduler | null;
const handle = vi.fn();
const remote = config.paseoCollectors![OTHER_SOURCE].serverId;
const KEY = 'claude:abcd1234';
const address = 's:abcd1234';
const project = 'p_1';
const deps = { now: () => center.now, newId: (prefix: string) => `${prefix}_${++ids}` };
const says = (text: string, ...turns: number[]) => JSON.stringify({ text, turns });

async function call(name: string, input: object = {}) {
  const fullName = name.includes('.') && name.startsWith('board.') ? name : 'base.' + name;
  const [contract, invoke] = handle.mock.calls.find(([rpc]) => rpc.name === fullName)!;
  return contract.output.parse(await invoke(contract.input.parse(input)));
}
function user(op: OpName, args: object) {
  const done = execute(center.db, deps, { op, args, actor: 'user' });
  if (done.status !== 'applied') throw new Error(op + ' was ' + done.status);
  return done;
}
function curator(op: OpName, args: object, evidence = [address + '#c1']) {
  const done = execute(center.db, deps, { op, args, actor: 'ai:curator', reason: 'from the chapter', evidence });
  if (done.status !== 'applied') throw new Error(op + ' was ' + done.status);
  return done;
}
/** Listens to `base.changes` and returns what was pushed so far. */
async function subscribe() {
  const subscription = handle.mock.calls.find(([rpc]) => rpc.name === 'base.changes')![1];
  const controller = new AbortController();
  const push = vi.fn().mockResolvedValue(undefined);
  subscription({}, { signal: controller.signal, push });
  await vi.waitFor(() => expect(push).toHaveBeenCalledWith('ready'));
  push.mockClear();
  return { push, controller };
}

beforeEach(async () => {
  center = startCenter();
  ids = 0;
  isRunning = true;
  feed = new ChangeFeed(center.db, { now: () => center.now, status: disabledStatus });
  writer = new PaseoWriter(center, 'remote-writer', OTHER_TOKEN, OTHER_SOURCE, remote);
  await writer.lease();
  await writer.snapshot([agent('agent-remote', { native_id: 'abcd1234', native_id_origin: 'runtime', title: 'Importer work' })]);
  await writer.batch(writer.batchBody('agent-remote', null, { epoch: 'epoch-1', seq: 2 }, [
    event('prompt', 1, { kind: 'user', text: 'Import the old sheet' }), event('reply', 2, { text: 'Imported it' }),
  ]));
  center.db.prepare('INSERT INTO session_maps (session_key, header, as_of_turn, updated_at) VALUES (?, ?, 1, ?)')
    .run(KEY, `{"goal":${says('Import the old sheet.', 1)},"state":${says('Imported.', 1)},"next":null}`, center.now.toISOString());
  center.db.prepare(`INSERT INTO session_chapters (session_key, position, title, asked, outcome, key_moments, turn_start, turn_end, closed, updated_at)
    VALUES (?, 1, 'First import', ?, ?, ?, 1, 1, 1, ?)`)
    .run(KEY, says('The user asked for an import.', 1), says('The sheet was imported.', 1), JSON.stringify([{ kind: 'result', text: 'Import ran', turn: 1 }]), center.now.toISOString());
  user('create_project', { title: 'Importer' });
  user('link_session', { project, session: KEY });
  user('set_template', { project, template: 'build' });
  handle.mockClear();
  scheduler = null;
  registerBase({ handle }, {
    center: async () => isRunning ? { db: center.db, feed, sources: { config, startedAt: center.now } } : { reason: 'The center is not ready yet.' },
    writer: async () => ({ db: center.db, deps, scheduler }),
    now: () => center.now, whenReady: () => () => {},
  });
});
afterEach(() => { feed.stop(); center.close(); });

test('The home page returns the domain lines in the asked language and area.', async () => {
  await call('areas.write', { areas: ['company', 'personal'] });
  user('set_area', { project, area: 'company' });
  curator('add_module_item', { project, module: 'path', slot: 'outcomes', content: { title: 'Sheet import works', done_when: 'A sheet imports.', status: 'done' } });
  const home = (await call('home', { language: 'zh' })).value;
  expect(home).toEqual({ ...homeLines(center.db, center.now, {}, 'zh'), sources: collectionHealth(center.db, config, center.now) });
  expect(home.lines).toMatchObject([{ project_id: project, area: 'company', template: 'build', position: expect.stringContaining('1') }]);
  expect((await call('home', { language: 'en', area: 'personal' })).value).toMatchObject({ lines: [], no_project: null, closed: [] });
});

test('The home page says how many configured sources are not ok and the worst of them.', async () => {
  // Four sources are configured and only the remote Paseo collector has ever reported.
  expect((await call('home', { language: 'en' })).value.sources).toEqual({ total: 4, not_ok: 3, worst: 'never_reported' });
});

test('The home page lists the closed projects, the latest to end first, with how and when each ended.', async () => {
  const shipped = user('create_project', { title: 'Old importer', priority: 'P2' }).id!;
  user('transition_stage', { project: shipped, stage: 'done' });
  center.advance(60_000);
  const dropped = user('create_project', { title: 'Sheet exporter' }).id!;
  user('set_template', { project: dropped, template: 'research' });
  user('transition_stage', { project: dropped, stage: 'abandoned' });
  center.advance(60_000);
  user('add_module_item', { project: shipped, module: 'now_next', slot: 'now', content: { text: 'Written after it ended' } });
  expect((await call('home', { language: 'en' })).value.closed).toEqual([
    { project_id: dropped, title: 'Sheet exporter', template: 'research', area: null, stage: 'abandoned', ended_at: new Date(center.now.getTime() - 60_000).toISOString(), hosts: [] },
    { project_id: shipped, title: 'Old importer', template: null, area: null, stage: 'done', ended_at: new Date(center.now.getTime() - 120_000).toISOString(), hosts: [] },
  ]);
});

test('The project page returns the board: shown items with their locks and source counts, and counts of the rest.', async () => {
  user('add_module_item', { project, module: 'now_next', slot: 'now', content: { text: 'Check the import' } });
  for (const text of ['One', 'Two', 'Three', 'Four', 'Five', 'Six']) curator('add_module_item', { project, module: 'now_next', slot: 'next', content: { text } });
  const board = (await call('project', { id: project, language: 'en' })).value;
  expect(board).toMatchObject(getProjectBoard(center.db, center.now, project, 'en')!);
  const nowNext = board.modules.find((module: { id: string }) => module.id === 'now_next');
  expect(nowNext.slots[0].shown).toMatchObject([{ content: { text: 'Check the import' }, locks: ['text'], source_count: 0, created_by: 'user' }]);
  expect(nowNext.slots[1]).toMatchObject({ cap: 5, below_line: 1, done: 0 });
  expect(nowNext.slots[1].shown[0]).toMatchObject({ source_count: 1, created_by: 'ai:curator', locks: [] });
  expect((await call('project', { id: 'p_missing', language: 'en' })).value).toBeNull();
});

test('The Sessions card lists the sessions a project counts, with host metadata, recent ended sessions on request, and the agent Paseo opens.', async () => {
  expect((await call('sessions', { project })).value).toEqual([
    { address, title: 'Importer work', bucket: 'running', reason: null, since: center.now.toISOString(), host: 'gx10-090e', agent: { agentId: 'agent-remote', serverId: remote } },
  ]);
  expect((await call('sessions')).value).toEqual([]);
  user('unlink_session', { project, session: KEY });
  expect((await call('sessions')).value).toMatchObject([{ address, host: 'gx10-090e' }]);
  // Ended sessions appear only when include_recent is requested, so project pages can still open their Maps.
  center.db.prepare("INSERT INTO sessions(key, machine, title, lifecycle, live_status, last_seen) VALUES ('codex:ended0001', 'mbp', 'Finished work', 'ended', 'idle', ?)").run(center.now.toISOString());
  expect((await call('sessions')).value.map((s: { title: string }) => s.title)).toEqual(['Importer work']);
  expect((await call('sessions', { include_recent: true })).value).toMatchObject([
    { title: 'Importer work', host: 'gx10-090e' },
    { title: 'Finished work', host: 'mbp', ended: true },
  ]);
});

test('A module read returns every list with what is below the line, done and deleted.', async () => {
  const kept = curator('add_module_item', { project, module: 'now_next', slot: 'now', content: { text: 'Keep' } }).id!;
  const finished = curator('add_module_item', { project, module: 'now_next', slot: 'now', content: { text: 'Finish' } }).id!;
  const dropped = curator('add_module_item', { project, module: 'now_next', slot: 'now', content: { text: 'Drop' } }).id!;
  curator('complete_module_item', { project, id: finished });
  user('delete_module_item', { project, id: dropped });
  const lists = (await call('module', { project, module: 'now_next' })).value;
  expect(lists).toMatchObject(getModuleItems(center.db, project, 'now_next'));
  expect(lists[0]).toMatchObject({ id: 'now', active: [{ id: kept, sources: [address + '#c1'] }], done: [{ id: finished }], deleted: [{ id: dropped }] });
  expect((await call('module', { project: 'p_missing', module: 'now_next' })).value).toBeNull();
});

test('Each run of Experiments says how far it is from the baseline, when both measured the same thing the same way.', async () => {
  user('set_template', { project, template: 'research' });
  const run = (slot: string, value: number, metric = 'accuracy', unit: string | null = '%') =>
    curator('add_module_item', { project, module: 'experiments', slot, content: { change: `Run at ${value}`, metric, value, unit, conclusion: 'Noted.' } }).id!;
  const baseline = run('baseline', 61.3);
  const best = run('best', 72.5);
  const latency = run('recent', 40, 'latency', 'ms');
  const latest = run('recent', 70.1);
  curator('add_module_item', { project, module: 'now_next', slot: 'now', content: { text: 'Run the next sweep' } });
  const deltas = (items: Array<{ id: string; delta_from_baseline?: number | null }>) => Object.fromEntries(items.map((item) => [item.id, item.delta_from_baseline]));
  const expected = { [baseline]: 0, [best]: 11.2, [latency]: null, [latest]: 8.8 };

  const board = (await call('project', { id: project, language: 'en' })).value;
  const card = (id: string) => board.modules.find((module: { id: string }) => module.id === id);
  expect(deltas(card('experiments').slots.flatMap((slot: { shown: [] }) => slot.shown))).toEqual(expected);
  expect(card('now_next').slots[0].shown[0]).not.toHaveProperty('delta_from_baseline');
  const lists = (await call('module', { project, module: 'experiments' })).value;
  expect(deltas(lists.flatMap((list: { active: [] }) => list.active))).toEqual(expected);
});

test('The session map is read by the session address and refuses any other address.', async () => {
  const map = (await call('session-map', { session: address })).value;
  const expectedMap = getSessionMap(center.db, center.now, KEY);
  const { nodes, resources, active_goal, turn_headers } = extractSessionExtras(center.db, KEY, expectedMap);
  expect(map).toEqual({
    ...expectedMap,
    nodes,
    resources,
    active_goal,
    turn_headers,
    projects: [{ id: project, title: 'Importer' }],
    agent: { agentId: 'agent-remote', serverId: remote },
  });
  expect(map.chapters).toMatchObject([{ title: 'First import', asked: { sources: [address + '#1'] } }]);
  await expect(call('session-map', { session: address + '#1' })).rejects.toThrow('Expected a session address');
});

test('The session map is also read by the agent Paseo runs the session in; an unknown agent or session has none.', async () => {
  expect((await call('session-map', { agentId: 'agent-remote', serverId: remote })).value).toEqual((await call('session-map', { session: address })).value);
  expect((await call('session-map', { agentId: 'agent-remote', serverId: 'srv_elsewhere' })).value).toBeNull();
  expect((await call('session-map', { agentId: 'agent-gone', serverId: remote })).value).toBeNull();
  expect((await call('session-map', { session: 's:nosuchsession' })).value).toBeNull();
  user('unlink_session', { project, session: KEY });
  expect((await call('session-map', { agentId: 'agent-remote', serverId: remote })).value.projects).toEqual([]);
});

test('Each item of a project page and a module read names its sources: a chapter, a turn, a stored record, or the address itself.', async () => {
  const chunk = center.db.prepare('SELECT id FROM chunks LIMIT 1').get()!;
  const sources = [address + '#c1', address + '#1', 'chunk:' + chunk.id, 's:nosuchsession#c1'];
  const added = curator('add_module_item', { project, module: 'now_next', slot: 'now', content: { text: 'Check the totals' } }, sources);
  // The turns were said on 6 November.
  const source_labels = {
    [address + '#c1']: 'Importer work › First import · 6 Nov', [address + '#1']: 'Importer work · Turn 1', ['chunk:' + chunk.id]: 'Importer work · Excerpt · 6 Nov',
    's:nosuchsession#c1': 's:nosuchsession#c1',
  };
  const board = (await call('project', { id: project, language: 'en' })).value;
  expect(board.modules.find((module: { id: string }) => module.id === 'now_next').slots[0].shown).toEqual([expect.objectContaining({ id: added.id, sources, source_labels })]);
  expect((await call('module', { project, module: 'now_next' })).value[0].active).toEqual([expect.objectContaining({ id: added.id, sources, source_labels })]);
});

test('The week of the model’s changes lists each of its events newest first, with the list and the item as the change left it.', async () => {
  curator('add_module_item', { project, module: 'now_next', slot: 'now', content: { text: 'Older than a week' } });
  center.advance(8 * 86_400_000);
  const notes = curator('add_module_item', { project, module: 'now_next', slot: 'next', content: { text: 'Draft the notes' } }).id!;
  curator('edit_module_item', { project, id: notes, content: { text: 'Draft the release notes' } });
  const tag = curator('add_module_item', { project, module: 'now_next', slot: 'next', content: { text: 'Tag the release' } }).id!;
  curator('rank_module_items', { project, module: 'now_next', slot: 'next', ids: [tag] });
  curator('complete_module_item', { project, id: notes });
  curator('supersede_module_item', { project, id: tag });
  user('add_module_item', { project, module: 'decisions', slot: 'decisions', content: { decision: 'Ship weekly.', reason: 'Smaller releases.', decided_on: '2026-11-14' } });
  const week = (await call('project-changes', { project })).value;
  expect(week.since).toBe(new Date(center.now.getTime() - 7 * 86_400_000).toISOString());
  expect(week.changes.map(({ event_id, at, ...change }: { event_id: number; at: string }) => change)).toEqual([
    { op: 'supersede_module_item', module: 'now_next', list: 'Now / Next · Next', text: 'Tag the release', reverted_by: null },
    { op: 'complete_module_item', module: 'now_next', list: 'Now / Next · Next', text: 'Draft the release notes', reverted_by: null },
    { op: 'rank_module_items', module: 'now_next', list: 'Now / Next · Next', text: 'Tag the release', reverted_by: null },
    { op: 'add_module_item', module: 'now_next', list: 'Now / Next · Next', text: 'Tag the release', reverted_by: null },
    { op: 'edit_module_item', module: 'now_next', list: 'Now / Next · Next', text: 'Draft the release notes', reverted_by: null },
    { op: 'add_module_item', module: 'now_next', list: 'Now / Next · Next', text: 'Draft the notes', reverted_by: null },
  ]);
  expect(week.changes[0]).toMatchObject({ event_id: expect.any(Number), at: center.now.toISOString() });
  expect((await call('project-changes', { project: 'p_missing' })).value.changes).toEqual([]);
});

test('A choice among options is named by the option it picked.', async () => {
  user('set_template', { project, template: 'decision' });
  const option = curator('add_module_item', { project, module: 'options', slot: 'options', content: { title: 'Keep the sheet', pros: [], cons: [] } }).id!;
  curator('add_module_item', { project, module: 'options', slot: 'choice', content: { chosen: option, reason: 'It is enough.' } });
  expect((await call('project-changes', { project })).value.changes[0]).toMatchObject({ op: 'add_module_item', module: 'options', list: 'Options · Decided', text: 'Keep the sheet' });
});

test('An undone change names the revert in effect; redone it holds again, and undone once more it names the newest revert.', async () => {
  const added = curator('add_module_item', { project, module: 'now_next', slot: 'now', content: { text: 'Not wanted' } });
  const migrated = execute(center.db, deps, {
    op: 'add_module_item', args: { project, module: 'now_next', slot: 'next', content: { text: 'From migration' } },
    actor: 'ai:migration', reason: 'migration', evidence: [address + '#c1'],
  });
  expect(migrated.status).toBe('applied');
  expect((await call('project-changes', { project })).value.changes.map((change: { text: string }) => change.text)).toEqual(['Not wanted']);
  const revertedBy = async () => (await call('project-changes', { project })).value.changes.map((change: { reverted_by: number | null }) => change.reverted_by);
  const undo = await call('operate', { op: 'revert_event', args: { event_id: added.event_id } });
  expect(await revertedBy()).toEqual([undo.event_id]);
  const redo = await call('operate', { op: 'revert_event', args: { event_id: undo.event_id } });
  expect(await revertedBy()).toEqual([null]);
  const again = await call('operate', { op: 'revert_event', args: { event_id: redo.event_id } });
  expect(await revertedBy()).toEqual([again.event_id]);
});

test('The search lists matching projects, then module items, then what was said, each with what opens it; an area narrows all three.', async () => {
  await call('areas.write', { areas: ['company', 'personal'] });
  user('set_area', { project, area: 'company' });
  const item = curator('add_module_item', { project, module: 'now_next', slot: 'now', content: { text: 'Check the Importer totals' } }).id!;
  const said = { kind: 'message', address: address + '#1', session_title: 'Importer work', project_id: project, project_title: 'Importer', at: expect.any(String) };
  const hits = [
    { kind: 'project', project_id: project, title: 'Importer', snippet: 'Importer' },
    { kind: 'module_item', project_id: project, project_title: 'Importer', module: 'now_next', list: 'Now / Next · Now', item_id: item, state: 'active', snippet: 'Check the Importer totals' },
    { ...said, snippet: 'Imported it' }, { ...said, snippet: 'Import the old sheet' },
  ];
  expect((await call('search', { query: 'import' })).value).toEqual(hits);
  expect((await call('search', { query: 'import', area: 'company' })).value).toEqual(hits);
  expect((await call('search', { query: 'import', area: 'personal' })).value).toEqual([]);
  await expect(call('search', { query: '  ' })).rejects.toThrow();
});

test('The session-map queue says how many maps are due, how many of them stopped, and how many sessions have none.', async () => {
  expect((await call('map-queue')).value).toEqual({ due: 0, stopped: 0, unmapped: 0 });
  center.db.prepare("INSERT INTO sessions(key, lifecycle) VALUES ('codex:other0001', 'ended')").run();
  center.db.prepare("INSERT INTO turns(session_key, n, first_key, last_key, tool_calls, tool_failures, has_user) VALUES ('codex:other0001', 1, 'msg:1', 'msg:1', 0, 0, 1)").run();
  center.db.prepare('UPDATE session_maps SET due_since=?, failures=3 WHERE session_key=?').run(center.now.toISOString(), KEY);
  expect((await call('map-queue')).value).toEqual({ due: 1, stopped: 1, unmapped: 1 });
});

test('The briefing counts from the user’s last visit, which only base.seen moves.', async () => {
  curator('add_module_item', { project, module: 'path', slot: 'outcomes', content: { title: 'Sheet import works', done_when: 'A sheet imports.', status: 'doing' } });
  const first = (await call('briefing', { language: 'en' })).value;
  expect(first).toEqual(briefing(center.db, center.now, { reader: 'user' }, 'en'));
  expect(first.items).toMatchObject([{ kind: 'position_changed', project_id: project }]);
  expect((await call('briefing', { language: 'en' })).value).toEqual(first);
  expect(center.db.prepare('SELECT count(*) AS n FROM reader_cursors').get()).toEqual({ n: 0 });

  expect(await call('seen', { through: first.through_event_id + 100 })).toEqual({ ok: true });
  expect(center.db.prepare('SELECT reader, last_event_id FROM reader_cursors').all()).toEqual([{ reader: 'user', last_event_id: first.through_event_id }]);
  expect((await call('briefing', { language: 'en' })).value.items).toEqual([]);
});

test('The areas are the user’s list; one a project is filed under cannot be dropped.', async () => {
  expect((await call('areas')).value).toEqual([]);
  expect(await call('areas.write', { areas: ['company', 'personal'] })).toEqual({ areas: ['company', 'personal'] });
  expect((await call('areas')).value).toEqual(['company', 'personal']);
  user('set_area', { project, area: 'company' });
  expect(await call('areas.write', { areas: ['personal'] })).toMatchObject({ status: 'rejected', code: 'conflict' });
  expect((await call('areas')).value).toEqual(['company', 'personal']);
});

test('A turn address opens the turn with its session; refused text is marked, not hidden.', async () => {
  const turn = readTurn(center.db, 'abcd1234', 1);
  const opened = (await call('record', { address: address + '#1' })).value;
  expect(opened).toEqual({ kind: 'turn', address: address + '#1', session: { short_id: 'abcd1234', title: 'Importer work' }, refusal_note: null,
    ts_start: expect.any(String), ts_end: expect.any(String), items: turn.items, previous: null, next: null });
  expect(opened.items.map((item: { text: string }) => item.text)).toEqual(['Import the old sheet', 'Imported it']);

  // The digest of the chunk these messages are in was refused.
  center.db.exec('UPDATE chunks SET digest_block_id=1');
  const refused = (await call('record', { address: address + '#1' })).value;
  expect(refused).toMatchObject({ items: [{ text: 'Import the old sheet', refused: true }, { text: 'Imported it', refused: true }] });
  expect(refused.refusal_note).toBe('The summary model refused this passage, so the center has no summary of it.');
});

test('A turn names the turns before and after it, across a gap in the numbers, and none at either end.', async () => {
  await writer.batch(writer.batchBody('agent-remote', { epoch: 'epoch-1', seq: 2 }, { epoch: 'epoch-1', seq: 6 }, [
    event('prompt-2', 3, { kind: 'user', text: 'Check the totals' }), event('reply-2', 4, { text: 'They match' }),
    event('prompt-3', 5, { kind: 'user', text: 'Ship it' }), event('reply-3', 6, { text: 'Shipped' }),
  ]));
  center.db.prepare('UPDATE turn_items SET n=5 WHERE session_key=? AND n=3').run(KEY);
  center.db.prepare('UPDATE turns SET n=5 WHERE session_key=? AND n=3').run(KEY);
  const neighbours = async (turn: number) => {
    const { previous, next } = (await call('record', { address: `${address}#${turn}` })).value;
    return [previous, next];
  };
  expect(await neighbours(1)).toEqual([null, address + '#2']);
  expect(await neighbours(2)).toEqual([address + '#1', address + '#5']);
  expect(await neighbours(5)).toEqual([address + '#2', null]);
});

test('An item address opens one item of a turn, a page at a time, with the kind of item it is.', async () => {
  expect((await call('record', { address: address + '#1.2', offset: 4 })).value)
    .toEqual({ kind: 'item', address: address + '#1.2', item_kind: 'assistant', text: 'rted it', total: 11, next_offset: null, refused: false, missing: false });
  expect((await call('record', { address: address + '#1.1' })).value).toMatchObject({ item_kind: 'user', text: readItem(center.db, 'abcd1234', 1, 1, { offset: 0 }).text });
});

test('A record whose detail the center cleared says so in English; agents keep reading it in Chinese.', async () => {
  center.db.exec("UPDATE source_events SET meta=json_set(coalesce(meta, '{}'), '$.detail_cleared_at', 'fixture') WHERE kind='assistant'");
  const turn = (await call('record', { address: address + '#1' })).value;
  expect(turn.items[1]).toMatchObject({ cleared: true, detail: 'The center cleared this detail.' });
  expect((await call('record', { address: address + '#1.2' })).value).toMatchObject({ missing: true, text: 'The original is not stored in the center.' });
  expect(readTurn(center.db, 'abcd1234', 1).items[1].detail).toBe('中心已清除这段详情');
  expect(readItem(center.db, 'abcd1234', 1, 2, { offset: 0 }).text).toBe('原文不在库里');
});

test("A tool's record labels its input and output in English; agents keep the Chinese labels.", async () => {
  center.db.exec(`UPDATE source_events SET kind='tool', meta=json_object('tool', json_object('name', 'shell', 'input', 'ls', 'output', 'a.txt', 'error', NULL, 'status', 'completed', 'exit_code', 0)) WHERE kind='assistant'`);
  expect((await call('record', { address: address + '#1.2' })).value).toMatchObject({ text: '[Input]\nls\n\n[Output]\na.txt' });
  expect(readItem(center.db, 'abcd1234', 1, 2, { offset: 0 }).text).toBe('【输入】\nls\n\n【输出】\na.txt');
});

test('A chapter address opens the chapter with the outline of its turns.', async () => {
  const chapter = (await call('record', { address: address + '#c1' })).value;
  expect(chapter).toMatchObject({ kind: 'chapter', address: address + '#c1', session: address, session_title: 'Importer work', earlier: 0,
    chapter: getSessionMap(center.db, center.now, KEY).chapters[0],
    turns: [{ address: address + '#1', n: 1, user: 'Import the old sheet', assistant: 'Imported it', refused: false }] });
  expect(chapter.turns).toHaveLength(readChapter(center.db, center.now, 'abcd1234', 1)!.turns.length);
  expect((await call('record', { address: address + '#c9' })).value).toBeNull();
});

test('Chunk, digest, event and question addresses open the stored record.', async () => {
  const chunk = center.db.prepare('SELECT id, text FROM chunks LIMIT 1').get()!;
  expect((await call('record', { address: 'chunk:' + chunk.id })).value).toMatchObject({
    kind: 'chunk', address: 'chunk:' + chunk.id, session: { short_id: 'abcd1234', title: 'Importer work' }, cited_lines: null, digest: null,
    chunks: [{ id: chunk.id, kind: 'transcript', text: chunk.text, truncated: false }],
  });
  expect((await call('record', { address: 'chunk:' + chunk.id + '#L1' })).value.cited_lines).toBe(String(chunk.text).split('\n')[0]);

  const digest = { progress: ['Imported'], decisions: [{ text: 'Keep imports idempotent', turns: [1] }] };
  const stored = center.db.prepare("INSERT INTO digests(session_key, json, chunk_ids) VALUES(?, ?, ?)").run(KEY, JSON.stringify(digest), JSON.stringify([chunk.id]));
  expect((await call('record', { address: 'digest:' + stored.lastInsertRowid })).value).toMatchObject({ kind: 'digest', digest, chunks: [{ id: chunk.id }] });

  const added = curator('add_module_item', { project, module: 'now_next', slot: 'now', content: { text: 'Check' } });
  expect((await call('record', { address: 'event:' + added.event_id })).value).toEqual({
    kind: 'event', address: 'event:' + added.event_id, text: 'add_module_item', detail: 'from the chapter', at: center.now.toISOString(), actor: 'ai:curator',
    status: null, project_id: project, project_title: 'Importer', session: null, evidence: [address + '#c1'],
  });

  center.db.prepare(`INSERT INTO questions (id, project_id, session_key, status, created_by, created_at, prompt, evidence)
    VALUES ('q_cited', ?, ?, 'answered', 'ai:curator', ?, 'Ship today?', '[]')`).run(project, KEY, center.now.toISOString());
  expect((await call('record', { address: 'question:q_cited' })).value).toMatchObject({ kind: 'question', text: 'Ship today?', status: 'answered', session: { short_id: 'abcd1234' } });
});

test('An address with nothing behind it is null; one that is no evidence address is refused.', async () => {
  for (const missing of ['chunk:987654', 'digest:987654', 'event:987654', address + '#99', address + '#1.9', 's:nosuchsession#1', 's:nosuchsession#1.1', 's:nosuchsession#c1']) {
    expect((await call('record', { address: missing })).value, missing).toBeNull();
  }
  await expect(call('record', { address })).rejects.toThrow('Expected a turn, turn item or chapter address');
  await expect(call('record', { address: 'p_1' })).rejects.toThrow('Expected an evidence address');
});

test('The user adds, deletes and restores module items through base.operate, and what they write is locked.', async () => {
  const added = await call('operate', { op: 'add_module_item', args: { project, module: 'now_next', slot: 'now', content: { text: 'Mine' } } });
  expect(added).toMatchObject({ status: 'applied', id: expect.any(String) });
  expect(center.db.prepare('SELECT created_by, locks FROM module_items WHERE id=?').get(added.id)).toEqual({ created_by: 'user', locks: '["text"]' });
  expect(await call('operate', { op: 'delete_module_item', args: { project, id: added.id } })).toMatchObject({ status: 'applied' });
  expect(await call('operate', { op: 'restore_module_item', args: { project, id: added.id } })).toMatchObject({ status: 'applied' });
  expect(await call('operate', { op: 'unlock_field', args: { table: 'module_items', id: added.id, field: 'text' } })).toMatchObject({ status: 'applied' });
  expect(center.db.prepare('SELECT locks, deleted_at FROM module_items WHERE id=?').get(added.id)).toEqual({ locks: '[]', deleted_at: null });
  expect(await call('operate', { op: 'set_priority', args: { project, priority: 'P0' } })).toMatchObject({ status: 'applied' });
  expect(await call('operate', { op: 'set_template', args: { project, template: 'operations' } })).toMatchObject({ status: 'applied' });
  expect(await call('operate', { op: 'edit_module_item', args: { project, id: 'mi_missing', content: { text: 'x' } } })).toMatchObject({ status: 'rejected', code: 'not_found' });
});

test('The user clears below the line of one list through base.operate; the module’s other lists keep theirs.', async () => {
  for (const text of ['A', 'B', 'C', 'D']) curator('add_module_item', { project, module: 'now_next', slot: 'now', content: { text } });
  for (const text of ['1', '2', '3', '4', '5', '6']) curator('add_module_item', { project, module: 'now_next', slot: 'next', content: { text } });
  expect(await call('operate', { op: 'clear_module_overflow', args: { project, module: 'now_next', slot: 'next' } })).toMatchObject({ status: 'applied' });
  const [now, next] = (await call('project', { id: project, language: 'en' })).value.modules.find((module: { id: string }) => module.id === 'now_next').slots;
  expect([now.below_line, next.below_line]).toEqual([1, 0]);
});

test('The user undoes a model’s change to a module and a change of a project setting, and can undo the undo.', async () => {
  const added = curator('add_module_item', { project, module: 'now_next', slot: 'now', content: { text: 'Not wanted' } });
  const undone = await call('operate', { op: 'revert_event', args: { event_id: added.event_id } });
  expect(undone).toMatchObject({ status: 'applied' });
  expect(center.db.prepare('SELECT deleted_at, vetoed FROM module_items WHERE id=?').get(added.id!)).toEqual({ deleted_at: center.now.toISOString(), vetoed: 1 });
  expect(await call('operate', { op: 'revert_event', args: { event_id: undone.event_id } })).toMatchObject({ status: 'applied' });
  expect(center.db.prepare('SELECT deleted_at FROM module_items WHERE id=?').get(added.id!)).toEqual({ deleted_at: null });

  const ranked = await call('operate', { op: 'set_priority', args: { project, priority: 'P0' } });
  expect(await call('operate', { op: 'revert_event', args: { event_id: ranked.event_id } })).toMatchObject({ status: 'applied' });
  expect(center.db.prepare('SELECT priority FROM projects WHERE id=?').get(project)).toEqual({ priority: null });
  expect(await call('operate', { op: 'revert_event', args: { event_id: 987654 } })).toMatchObject({ status: 'rejected', code: 'not_found' });
});

test('The user creates a project, parks, resumes and closes it through base.operate, and can undo each move and the creation.', async () => {
  const created = await call('operate', { op: 'create_project', args: { title: 'Launch notes', priority: 'P1' } });
  const id = created.id;
  expect(center.db.prepare('SELECT title, priority, stage, created_by FROM projects WHERE id=?').get(id)).toEqual({ title: 'Launch notes', priority: 'P1', stage: 'idea', created_by: 'user' });
  expect(await call('operate', { op: 'transition_stage', args: { project: id, stage: 'parked' } })).toMatchObject({ status: 'applied' });
  expect((await call('project', { id, language: 'en' })).value.project).toMatchObject({ stage: 'parked', stage_before_park: 'idea' });
  expect(await call('operate', { op: 'transition_stage', args: { project: id, stage: 'idea' } })).toMatchObject({ status: 'applied' });
  const closed = await call('operate', { op: 'transition_stage', args: { project: id, stage: 'done' } });
  expect((await call('home', { language: 'en' })).value.closed).toMatchObject([{ project_id: id, stage: 'done' }]);
  expect(await call('operate', { op: 'revert_event', args: { event_id: closed.event_id } })).toMatchObject({ status: 'applied' });
  expect(await call('operate', { op: 'revert_event', args: { event_id: created.event_id } })).toMatchObject({ status: 'applied' });
  expect(center.db.prepare('SELECT stage, deleted_at FROM projects WHERE id=?').get(id)).toEqual({ stage: 'idea', deleted_at: center.now.toISOString() });
});

test('A merge through base.operate carries the project’s sessions along, and undoing it brings them back.', async () => {
  const other = user('create_project', { title: 'Exporter' }).id!;
  const merged = await call('operate', { op: 'transition_stage', args: { project, stage: 'merged', merge_into: other } });
  expect((await call('sessions', { project: other })).value).toMatchObject([{ address }]);
  expect(await call('operate', { op: 'revert_event', args: { event_id: merged.event_id } })).toMatchObject({ status: 'applied' });
  expect((await call('sessions', { project })).value).toMatchObject([{ address }]);
  expect((await call('sessions', { project: other })).value).toEqual([]);
});

test('base.operate undoes nothing of the old ledger: not a task, not a project’s brief, not a session link.', async () => {
  const task = user('upsert_todo', { project, title: 'Review' });
  const brief = user('update_project', { project, fields: { title: 'Renamed', priority: 'P1' } });
  const link = center.db.prepare("SELECT id FROM events WHERE op='link_session'").get()!;
  for (const event_id of [task.event_id, brief.event_id, link.id]) {
    expect(await call('operate', { op: 'revert_event', args: { event_id } }), String(event_id)).toMatchObject({ status: 'rejected', code: 'not_allowed' });
  }
  expect(center.db.prepare('SELECT title FROM projects WHERE id=?').get(project)).toEqual({ title: 'Renamed' });
  expect(center.db.prepare("SELECT count(*) AS n FROM events WHERE op='revert_event'").get()).toEqual({ n: 0 });
});

test.each([
  ['an old-board operation', { op: 'upsert_todo', args: { project, title: 'Review' } }],
  ['unlocking a project field', { op: 'unlock_field', args: { table: 'projects', id: project, field: 'title' } }],
  ['arguments the operation does not take', { op: 'set_priority', args: { project, priority: 'P0', stage: 'build' } }],
  ['a new project’s brief, which the modules hold now', { op: 'create_project', args: { title: 'Brief', summary: 'An old field' } }],
  ['a project without a title', { op: 'create_project', args: { title: '  ' } }],
])('base.operate does not take %s.', async (_, input) => {
  await expect(call('operate', input)).rejects.toThrow();
});

test('An operation tells subscribers which project to read again.', async () => {
  const { push, controller } = await subscribe();
  curator('add_module_item', { project, module: 'now_next', slot: 'now', content: { text: 'Check' } });
  feed.poll();
  expect(push.mock.calls).toEqual([[{ home: true, projects: [project], sessions: [] }]]);
  controller.abort();
  curator('add_module_item', { project, module: 'now_next', slot: 'now', content: { text: 'After release' } });
  feed.poll();
  expect(push).toHaveBeenCalledTimes(1);
});

test('A session that changes names itself and the projects it is linked to.', async () => {
  const { push } = await subscribe();
  await writer.snapshot([agent('agent-remote', { native_id: 'abcd1234', native_id_origin: 'runtime', title: 'Importer work', raw_status: 'idle', status: 'idle',
    state: { pending_permissions: 0, has_pending_question: false, requires_attention: true, attention_reason: 'finished', attention_at: center.now.toISOString(),
      last_error: null, last_user_message_at: null, has_active_turn: false, background_running: 0 } })]);
  feed.poll();
  expect(push.mock.calls).toEqual([[{ home: true, projects: [project], sessions: [address] }]]);
  expect((await call('sessions', { project })).value).toMatchObject([{ bucket: 'review', reason: 'finished' }]);
});

test('A rewritten session map reaches the subscribers of that session.', async () => {
  const { push } = await subscribe();
  center.db.prepare('UPDATE session_maps SET as_of_turn=2, updated_at=? WHERE session_key=?').run(new Date(center.now.getTime() + 1000).toISOString(), KEY);
  feed.poll();
  expect(push.mock.calls).toEqual([[{ home: true, projects: [project], sessions: [address] }]]);
});

test('Saving the areas or marking the briefing read tells subscribers to read the home page again; a question does not.', async () => {
  const { push } = await subscribe();
  center.db.prepare("INSERT INTO questions (id, status, created_by, created_at, prompt, evidence) VALUES ('q_new', 'pending', 'ai:curator', ?, 'Ship?', '[]')").run(center.now.toISOString());
  feed.poll();
  expect(push).not.toHaveBeenCalled();
  await call('areas.write', { areas: ['company'] });
  await call('seen', { through: 0 });
  expect(push.mock.calls).toEqual([[{ home: true, projects: [], sessions: [] }], [{ home: true, projects: [], sessions: [] }]]);
});

test('While the center is not running a read answers with the reason.', async () => {
  isRunning = false;
  expect(await call('home', { language: 'en' })).toEqual({ reason: 'The center is not ready yet.' });
});

test('Citation labels name a chapter by its session, its title and the day of its last turn.', async () => {
  expect(citationLabels(center.db, [address + '#c1', address + '#c9'])).toEqual({ [address + '#c1']: 'Importer work › First import · 6 Nov' });
});

test('base.workspace returns open Home lines linked to sessions in that Paseo workspace directory.', async () => {
  const { server_id: serverId, cwd } = center.db.prepare(`SELECT s.server_id, o.cwd FROM session_sources o JOIN ingest_sources s USING(source_id) WHERE s.kind='paseo' LIMIT 1`).get() as { server_id: string; cwd: string };
  expect((await call('workspace', { directory: cwd, serverId, language: 'en' })).value).toMatchObject([{ project_id: project, title: 'Importer', template: 'build' }]);
  expect((await call('workspace', { directory: '/no-such-workspace', serverId, language: 'en' })).value).toEqual([]);
});

test('base.map-queue enriches coverage and live worker activity when schedulerActivity is wired.', async () => {
  center.db.prepare("INSERT INTO sessions(key, title, lifecycle) VALUES ('codex:backfill01', 'Historical import', 'ended')").run();
  center.db.prepare("INSERT INTO turns(session_key, n, first_key, last_key, tool_calls, tool_failures, has_user) VALUES ('codex:backfill01', 1, 'm:1', 'm:1', 0, 0, 1)").run();
  center.db.prepare("INSERT INTO session_maps (session_key, due_since, backfill, failures, updated_at) VALUES ('codex:backfill01', ?, 1, 0, ?)").run(center.now.toISOString(), center.now.toISOString());
  center.db.prepare("INSERT INTO sessions(key, title, lifecycle) VALUES ('codex:unmapped01', 'Brand new', 'ended')").run();
  center.db.prepare("INSERT INTO turns(session_key, n, first_key, last_key, tool_calls, tool_failures, has_user) VALUES ('codex:unmapped01', 1, 'm:2', 'm:2', 0, 0, 1)").run();

  const localHandle = vi.fn();
  registerBase({ handle: localHandle }, {
    center: async () => ({ db: center.db, feed, sources: { config, startedAt: center.now } }),
    writer: async () => ({ db: center.db, deps }),
    now: () => center.now,
    whenReady: () => () => {},
    schedulerActivity: () => ({
      enabled: true,
      weavingMode: 'auto',
      activeKind: 'module',
      activeSessionKey: null,
      activeProjectId: project,
      aheadReviews: 0,
      aheadCurates: 0,
      aheadRealtimeDigests: 0,
      aheadModules: 10,
      aheadBackfillDigests: 25,
      pausedUntil: null,
      pauseReason: null,
      lastError: null,
    }),
  });
  const [contract, fn] = localHandle.mock.calls.find(([c]) => c.name === 'base.map-queue')!;
  const result = contract.output.parse(await fn({}));
  expect(result.value).toEqual({
    due: 1,
    stopped: 0,
    unmapped: 1,
    progress: {
      mapped: 1,
      total: 3,
      dueLive: 0,
      dueBackfill: 1,
      enabled: true,
      weavingMode: 'auto',
      mapLanguage: 'auto',
      activeKind: 'module',
      activeLabel: 'Importer',
      activeHost: null,
      aheadReviews: 0,
      aheadCurates: 0,
      aheadRealtimeDigests: 0,
      aheadModules: 10,
      aheadBackfillDigests: 25,
      pausedUntil: null,
      pauseReason: null,
      lastError: null,
      lastMappedAt: center.now.toISOString(),
      byHost: [
        { host: 'gx10-090e', mapped: 1, due: 0, stopped: 0, unmapped: 0, total: 1, lastMappedAt: center.now.toISOString(), online: true, paused: false },
        { host: 'unknown', mapped: 0, due: 1, stopped: 0, unmapped: 1, total: 2, lastMappedAt: null, online: false, paused: false },
      ],
    },
  });
});

test('board.overview preserves overview order, panel reader unread window, and remote agent targets.', async () => {
  const sources = { config, startedAt: center.now };
  const first = (await call('board.overview')).value;
  expect(first.overview).toEqual(readOverview(center.db, center.now, 'panel', sources, 'en'));
  expect(first.machines.some((m: { id: string }) => m.id === OTHER_SOURCE)).toBe(true);
  // Adding a user blocker creates an unread change that markRead clears for subsequent reads.
  user('set_blocker', { project, text: 'Approve scope', kind: 'user' });
  expect((await call('board.overview', { markRead: true })).value.overview.changes).toHaveLength(1);
  expect((await call('board.overview')).value.overview.changes).toEqual([]);
});

test('board.citation.labels resolves exact records across mixed kinds, follows merges, and caps batch size at 80.', async () => {
  const { db } = center;
  db.prepare('UPDATE sessions SET title=? WHERE key=?').run('Review imports', KEY);
  const named = { now: () => center.now, newId: (prefix: string) => prefix + '_named' };
  execute(db, named, { op: 'upsert_todo', args: { project, title: 'Ship the collector' }, actor: 'user' });
  execute(db, named, { op: 'upsert_milestone', args: { project, title: 'First release' }, actor: 'user' });
  execute(db, named, { op: 'set_blocker', args: { project, text: 'Waiting for approval', kind: 'user' }, actor: 'user' });
  execute(db, named, { op: 'record_decision', args: { project, text: 'Use SQLite' }, actor: 'user' });
  db.prepare("INSERT INTO questions (id,prompt) VALUES ('q_named','Ready to publish?')").run();
  const ev = db.prepare("SELECT id FROM events WHERE op='upsert_todo'").get()!;
  const chunk = db.prepare('SELECT id FROM chunks LIMIT 1').get()!;
  const digest = db.prepare("INSERT INTO digests (session_key, json) VALUES (?, '{}')").run(KEY).lastInsertRowid;
  const expected = {
    [project]: 'Importer',
    t_named: 'Ship the collector',
    m_named: 'First release',
    b_named: 'Waiting for approval',
    d_named: 'Use SQLite',
    q_named: 'Ready to publish?',
    'question:q_named': 'Ready to publish?',
    ['event:' + ev.id]: 'Save task · 6 Nov',
    ['chunk:' + chunk.id + '#L1']: 'Review imports · Excerpt · 6 Nov · L1',
    ['digest:' + digest]: 'Review imports · Digest',
    [address]: 'Review imports',
    [address + '#1']: 'Review imports · Turn 1',
    [address + '#1.1']: 'Review imports · Turn 1 · Item 1',
  };
  expect((await call('board.citation.labels', {
    refs: [...Object.keys(expected), address + '#2', address + '#1.3', address + '#bad', 't_missing', 'chunk:987654321', '__proto__', project],
  })).value).toEqual(expected);

  // Follow merged session keys and omit ambiguous short-id prefixes.
  db.prepare("INSERT INTO sessions(key,title,merged_into) VALUES ('pending:mac:old-alias','Old title',?)").run(KEY);
  db.prepare("INSERT INTO sessions(key,title) VALUES ('codex:abcd1234-other','Other session')").run();
  const mergedDigest = db.prepare("INSERT INTO digests (session_key,json) VALUES ('pending:mac:old-alias','{}')").run().lastInsertRowid;
  expect((await call('board.citation.labels', { refs: [address, address + '#1', 's:old-alias#1.1', 'digest:' + mergedDigest] })).value).toEqual({
    's:old-alias#1.1': 'Review imports · Turn 1 · Item 1',
    ['digest:' + mergedDigest]: 'Review imports · Digest',
  });

  db.prepare("UPDATE projects SET deleted_at=? WHERE id=?").run(center.now.toISOString(), project);
  expect((await call('board.citation.labels', { refs: [project, 't_named', 'm_named', 'd_named', 'b_named'] })).value).toEqual({});
  await expect(call('board.citation.labels', { refs: Array(81).fill(address) })).rejects.toThrow();
});

test('board.sync rejects when analysis is disabled and requests one manual sync when scheduler is wired.', async () => {
  expect(await call('board.sync', {})).toEqual({ status: 'rejected', code: 'understanding_disabled', message: 'Enable analysis to sync.' });
  const requestSync = vi.fn();
  scheduler = { requestSync } as unknown as Scheduler;
  expect(await call('board.sync', {})).toEqual({ accepted: true });
  expect(requestSync).toHaveBeenCalledTimes(1);
});

test('board.session-maps supports backfill, retry, mode/language switching, resume, and reweave.', async () => {
  const turn = center.db.prepare("INSERT INTO turns(session_key, n, first_key, last_key, tool_calls, tool_failures, has_user) VALUES (?, 1, 'msg:1', 'msg:1', 0, 0, 1)");
  for (const session of ['codex:session1', 'codex:session2']) {
    center.db.prepare('INSERT OR IGNORE INTO sessions(key, lifecycle) VALUES (?, ?)').run(session, 'ended');
    turn.run(session);
  }
  let mode: 'auto' | 'on_demand' | 'paused' = 'auto';
  const requestManualWeave = vi.fn();
  const resetErrors = vi.fn();
  const resumeNow = vi.fn();
  const prioritizeSessionMap = vi.fn();
  const prioritizeTurnHeaders = vi.fn();
  scheduler = {
    getWeavingMode: () => mode,
    setWeavingMode: (next: 'auto' | 'on_demand' | 'paused') => { mode = next; },
    requestManualWeave,
    resetErrors,
    resumeNow,
    prioritizeSessionMap,
    prioritizeTurnHeaders,
  } as unknown as Scheduler;

  expect(await call('board.session-maps', { action: 'backfill', limit: 1 })).toEqual({ changed: 1, due: 1, stopped: 0, unmapped: 1, weavingMode: 'auto' });
  expect(await call('board.session-maps', { action: 'backfill', limit: 5 })).toEqual({ changed: 1, due: 2, stopped: 0, unmapped: 0, weavingMode: 'auto' });

  center.db.exec("UPDATE session_maps SET failures=3 WHERE session_key IN ('codex:session1', 'codex:session2')");
  expect(await call('board.session-maps', { action: 'backfill', limit: 5 })).toEqual({ changed: 0, due: 2, stopped: 2, unmapped: 0, weavingMode: 'auto' });
  expect(await call('board.session-maps', { action: 'retry' })).toEqual({ changed: 2, due: 2, stopped: 0, unmapped: 0, weavingMode: 'auto' });
  expect(resetErrors).toHaveBeenCalledTimes(1);

  expect(await call('board.session-maps', { action: 'set_mode', mode: 'on_demand' })).toMatchObject({ changed: 0, weavingMode: 'on_demand' });
  expect(await call('board.session-maps', { action: 'set_language', language: 'zh' })).toMatchObject({ changed: 0, weavingMode: 'on_demand', mapLanguage: 'zh' });
  expect(await call('board.session-maps', { action: 'resume' })).toMatchObject({ changed: 0 });
  expect(resumeNow).toHaveBeenCalledTimes(1);

  expect(await call('board.session-maps', { action: 'reweave', session: address })).toMatchObject({ changed: 1 });
  expect(prioritizeSessionMap).toHaveBeenCalledWith(KEY);
  expect(prioritizeTurnHeaders).toHaveBeenCalledWith(KEY);
  expect(requestManualWeave).toHaveBeenCalled();
});

test('base.operate wakes scheduler.requestProjectReview when an applied operation queues a project review.', async () => {
  const requestProjectReview = vi.fn();
  scheduler = { requestProjectReview } as unknown as Scheduler;

  const priority = await call('operate', { op: 'set_priority', args: { project, priority: 'P1' } });
  expect(priority).toMatchObject({ status: 'applied' });
  expect(requestProjectReview).not.toHaveBeenCalled();

  const other = user('create_project', { title: 'Exporter' }).id!;
  const merged = await call('operate', { op: 'transition_stage', args: { project, stage: 'merged', merge_into: other } });
  expect(merged).toMatchObject({ status: 'applied', project_review_queued: true });
  expect(requestProjectReview).toHaveBeenCalledTimes(1);

  const reverted = await call('operate', { op: 'revert_event', args: { event_id: merged.event_id } });
  expect(reverted).toMatchObject({ status: 'applied', project_review_queued: true });
  expect(requestProjectReview).toHaveBeenCalledTimes(2);
});

test('base.map-queue breaks Session Map progress down by device and includes activeHost plus connected 0-session hosts.', async () => {
  const turn = center.db.prepare("INSERT INTO turns(session_key, n, first_key, last_key, tool_calls, tool_failures, has_user) VALUES (?, 1, 'msg:1', 'msg:1', 0, 0, 1)");
  // Set machine on existing mapped session (`KEY`), add queued/unmapped sessions on a second device (`mbp`),
  // and register a third connected Client Mode host (`gx10`) that has no turn-bearing sessions yet.
  center.db.prepare('UPDATE sessions SET machine = ? WHERE key = ?').run('mac-mini', KEY);
  center.db.prepare("INSERT INTO sessions(key, machine, title, lifecycle) VALUES ('codex:mbp-1', 'mbp', 'Client sync work', 'live')").run();
  center.db.prepare("INSERT INTO sessions(key, machine, title, lifecycle) VALUES ('codex:mbp-2', 'mbp', 'Queued map', 'ended')").run();
  turn.run('codex:mbp-1');
  turn.run('codex:mbp-2');
  center.db.prepare("INSERT INTO session_maps(session_key, due_since, backfill, failures, updated_at) VALUES ('codex:mbp-1', ?, 0, 0, ?)")
    .run(center.now.toISOString(), center.now.toISOString());
  center.db.prepare(
    "INSERT OR REPLACE INTO ingest_sources(source_id, kind, machine, server_id, collector_version, collector_heartbeat, daemon_status) VALUES ('paseo:gx10', 'paseo', 'gx10', 'srv_gx10', '0.2.7', ?, 'connected')",
  ).run(center.now.toISOString());
  center.db.prepare(
    "INSERT OR REPLACE INTO ingest_sources(source_id, kind, machine, collector_heartbeat) VALUES ('herdr:old-laptop', 'herdr', 'old-laptop', '2026-10-01T00:00:00.000Z')",
  ).run();

  const localHandle = vi.fn();
  registerBase({ handle: localHandle }, {
    center: async () => ({ db: center.db, feed, sources: { config, startedAt: center.now } }),
    writer: async () => ({ db: center.db, deps, scheduler }),
    schedulerActivity: () => ({
      enabled: true,
      weavingMode: 'auto',
      activeKind: 'map',
      activeSessionKey: 'codex:mbp-1',
      activeProjectId: null,
      aheadReviews: 0,
      aheadCurates: 0,
      aheadRealtimeDigests: 0,
      aheadModules: 0,
      aheadBackfillDigests: 0,
      pausedUntil: null,
      pauseReason: null,
      lastError: null,
    }),
    now: () => center.now,
    whenReady: () => () => {},
  });

  const [contract, invoke] = localHandle.mock.calls.find(([rpc]) => rpc.name === 'base.map-queue')!;
  const res = contract.output.parse(await invoke(contract.input.parse({})));
  expect(res.value.progress?.activeHost).toBe('mbp');
  expect(res.value.progress?.activeLabel).toBe('Client sync work');
  expect(res.value.progress?.total).toBe(3);
  expect(res.value.progress?.mapped).toBe(1);
  expect(res.value.progress?.byHost).toEqual(expect.arrayContaining([
    expect.objectContaining({ host: 'gx10', mapped: 0, due: 0, stopped: 0, unmapped: 0, total: 0, online: true, paused: false }),
    expect.objectContaining({ host: 'mbp', mapped: 0, due: 1, stopped: 0, unmapped: 1, total: 2, online: false, paused: false }),
    expect.objectContaining({ host: 'mac-mini', mapped: 1, due: 0, stopped: 0, unmapped: 0, total: 1, online: false, paused: false }),
    expect.objectContaining({ host: 'old-laptop', mapped: 0, due: 0, stopped: 0, unmapped: 0, total: 0, online: false, paused: false }),
  ]));
});

test('board.session-maps pauses/resumes individual hosts and purges offline/legacy hosts while refusing online ones.', async () => {
  const wake = vi.fn();
  const prioritizeSessionMap = vi.fn();
  const prioritizeTurnHeaders = vi.fn();
  const requestManualWeave = vi.fn();
  scheduler = {
    getWeavingMode: () => 'auto',
    wake,
    prioritizeSessionMap,
    prioritizeTurnHeaders,
    requestManualWeave,
  } as unknown as Scheduler;

  // Pause the connected host `gx10-090e` (`KEY` belongs to it).
  const pausedRes = await call('board.session-maps', { action: 'set_host_paused', host: 'gx10-090e', paused: true });
  expect(pausedRes).toMatchObject({ changed: 1, pausedHosts: ['gx10-090e'] });
  // Idempotent pause reports changed=0.
  expect(await call('board.session-maps', { action: 'set_host_paused', host: 'gx10-090e', paused: true }))
    .toMatchObject({ changed: 0, pausedHosts: ['gx10-090e'] });
  // Re-weave refuses to wipe chapters while its host is paused.
  expect(await call('board.session-maps', { action: 'reweave', session: address })).toMatchObject({ changed: 0 });
  expect(prioritizeSessionMap).not.toHaveBeenCalled();

  // Base session-map surfaces per-host pause reason when a map is due.
  center.db.prepare('UPDATE session_maps SET due_since=? WHERE session_key=?').run(center.now.toISOString(), KEY);
  const localHandle = vi.fn();
  registerBase({ handle: localHandle }, {
    center: async () => ({ db: center.db, feed, sources: { config, startedAt: center.now } }),
    writer: async () => ({ db: center.db, deps, scheduler }),
    schedulerActivity: () => ({
      enabled: true,
      weavingMode: 'auto',
      activeKind: null,
      activeSessionKey: null,
      activeProjectId: null,
      aheadReviews: 0,
      aheadCurates: 0,
      aheadRealtimeDigests: 0,
      aheadModules: 0,
      aheadBackfillDigests: 0,
      pausedUntil: null,
      pauseReason: null,
      lastError: null,
    }),
    now: () => center.now,
    whenReady: () => () => {},
  });
  const [mapContract, invokeMap] = localHandle.mock.calls.find(([rpc]) => rpc.name === 'base.session-map')!;
  const mapView = mapContract.output.parse(await invokeMap(mapContract.input.parse({ session: address }))).value;
  expect(mapView.weaving).toEqual({ state: 'paused', reason: 'host:gx10-090e' });

  // Resume the host: clears pause and wakes the scheduler.
  const resumedRes = await call('board.session-maps', { action: 'set_host_paused', host: 'gx10-090e', paused: false });
  expect(resumedRes).toMatchObject({ changed: 1, pausedHosts: [] });
  expect(wake).toHaveBeenCalledTimes(1);

  // Refuses to purge an online host (`gx10-090e`).
  await expect(call('board.session-maps', { action: 'purge_offline_host', host: 'gx10-090e' })).rejects.toThrow(/online device/i);

  // Purges an offline legacy host and its sessions/sources cleanly.
  center.db.prepare("INSERT INTO ingest_sources(source_id, kind, machine, collector_heartbeat) VALUES ('herdr:legacy', 'herdr', 'legacy', '2026-10-01T00:00:00.000Z')").run();
  center.db.prepare("INSERT INTO sessions(key, machine, title, lifecycle) VALUES ('claude:legacy-a', 'legacy', 'Old session', 'ended')").run();
  const purged = await call('board.session-maps', { action: 'purge_offline_host', host: 'legacy' });
  expect(purged.changed).toBe(2);
  expect(center.db.prepare("SELECT count(*) AS n FROM ingest_sources WHERE machine='legacy'").get()).toEqual({ n: 0 });
  expect(center.db.prepare("SELECT count(*) AS n FROM sessions WHERE machine='legacy'").get()).toEqual({ n: 0 });
});

test('base.session-map surfaces live weaving status (weaving, queued, failed, paused, cooling_down, model_disabled, unloaded, ready).', async () => {
  const baseActivity = {
    enabled: true,
    weavingMode: 'auto' as 'auto' | 'on_demand' | 'paused',
    activeKind: null as 'map' | 'curate' | null,
    activeSessionKey: null as string | null,
    activeProjectId: null,
    aheadReviews: 0,
    aheadCurates: 0,
    aheadRealtimeDigests: 0,
    aheadModules: 0,
    aheadBackfillDigests: 0,
    pausedUntil: null as string | null,
    pauseReason: null as string | null,
    lastError: null as string | null,
  };
  let activity = { ...baseActivity };
  const localHandle = vi.fn();
  registerBase({ handle: localHandle }, {
    center: async () => ({ db: center.db, feed, sources: { config, startedAt: center.now } }),
    writer: async () => ({ db: center.db, deps, scheduler }),
    schedulerActivity: () => activity,
    now: () => center.now,
    whenReady: () => () => {},
  });
  const [contract, invoke] = localHandle.mock.calls.find(([rpc]) => rpc.name === 'base.session-map')!;
  const readMap = async (session = address) => contract.output.parse(await invoke(contract.input.parse({ session }))).value;

  // Ready when mapped and caught up.
  expect((await readMap()).weaving).toEqual({ state: 'ready' });

  // Active weaving on this session.
  activity = { ...baseActivity, activeKind: 'map', activeSessionKey: KEY };
  expect((await readMap()).weaving).toEqual({ state: 'weaving' });

  // Queued behind another in-flight job.
  center.db.prepare('UPDATE session_maps SET due_since=?, failures=0 WHERE session_key=?').run(center.now.toISOString(), KEY);
  activity = { ...baseActivity, activeKind: 'curate', activeSessionKey: null };
  expect((await readMap()).weaving).toEqual({ state: 'queued', ahead: 1 });

  // Failed after MAP_MAX_FAILURES.
  center.db.prepare('UPDATE session_maps SET failures=3 WHERE session_key=?').run(KEY);
  activity = { ...baseActivity, lastError: 'Worker timed out' };
  expect((await readMap()).weaving).toEqual({ state: 'failed', failures: 3, last_error: 'Worker timed out' });

  // Paused and cooling down while map is due.
  center.db.prepare('UPDATE session_maps SET failures=0 WHERE session_key=?').run(KEY);
  activity = { ...baseActivity, weavingMode: 'paused' };
  expect((await readMap()).weaving).toEqual({ state: 'paused' });
  activity = { ...baseActivity, pausedUntil: '2026-11-06T12:05:00.000Z', pauseReason: '限流（429）' };
  expect((await readMap()).weaving).toEqual({ state: 'cooling_down', paused_until: '2026-11-06T12:05:00.000Z', reason: '限流（429）' });

  // Disabled analysis model.
  activity = { ...baseActivity, enabled: false };
  expect((await readMap()).weaving).toEqual({ state: 'model_disabled' });

  // Unloaded closed session with 0 turns.
  center.db.prepare("INSERT INTO sessions(key, title, lifecycle) VALUES ('codex:unloaded1', 'Old chat', 'ended')").run();
  center.db.prepare("INSERT INTO session_sources(source_id, external_id, session_key, live_status, lifecycle, content_state) VALUES (?, 'agent-old', 'codex:unloaded1', 'unknown', 'ended', 'unloaded')").run(OTHER_SOURCE);
  activity = { ...baseActivity };
  expect((await readMap('s:unloaded1')).weaving).toEqual({ state: 'unloaded' });
});

test('Paseo mode hides disconnected/legacy hosts from Home, Project, and Overview while including connected Client Mode push hosts with real last_sync.', async () => {
  const nowIso = center.now.toISOString();
  const staleIso = new Date(center.now.getTime() - 24 * 3600_000).toISOString();
  // Online direct Paseo source (`OTHER_SOURCE` -> machine 'gx10-090e', serverId = remote).
  center.db.prepare("UPDATE ingest_sources SET collector_heartbeat=?, last_snapshot_at=?, daemon_status='connected' WHERE source_id=?").run(nowIso, nowIso, OTHER_SOURCE);
  // Connected Client Mode push Paseo source (not in selectedHosts, still actively pushing).
  center.db.prepare(
    "INSERT INTO ingest_sources(source_id, kind, machine, server_id, collector_heartbeat, last_snapshot_at, daemon_status) VALUES ('paseo-mbp', 'paseo', 'eason-mbp', 'srv_mbp', ?, ?, 'connected')",
  ).run(nowIso, nowIso);
  // Disconnected Paseo host + legacy herdr host sitting in SQLite.
  center.db.prepare(
    "INSERT INTO ingest_sources(source_id, kind, machine, server_id, collector_heartbeat, last_snapshot_at, daemon_status) VALUES ('paseo-old', 'paseo', 'gx10-c757', 'srv_old', ?, ?, 'connected')",
  ).run(staleIso, staleIso);
  center.db.prepare(
    "INSERT INTO ingest_sources(source_id, kind, machine, collector_heartbeat, last_snapshot_at) VALUES ('herdr:laptop', 'herdr', 'laptop', ?, ?)",
  ).run(staleIso, staleIso);

  center.db.prepare("INSERT INTO sessions(key, machine, title, lifecycle, last_seen) VALUES ('claude:mbp1', 'eason-mbp', 'MBP session', 'live', ?)").run(nowIso);
  center.db.prepare("INSERT INTO sessions(key, machine, title, lifecycle, last_seen) VALUES ('claude:old1', 'gx10-c757', 'Disconnected host session', 'ended', ?)").run(staleIso);
  center.db.prepare("INSERT INTO sessions(key, machine, title, lifecycle, last_seen) VALUES ('claude:herdr1', 'laptop', 'Legacy herdr session', 'ended', ?)").run(staleIso);
  user('link_session', { project, session: 'claude:mbp1' });
  user('link_session', { project, session: 'claude:old1' });
  user('link_session', { project, session: 'claude:herdr1' });

  const paseoHandle = vi.fn();
  const paseoConfig = { ...config, paseoHostSelection: () => ({ selected: [remote], total: 1 }) };
  registerBase({ handle: paseoHandle }, {
    center: async () => ({ db: center.db, feed, sources: { config: paseoConfig, startedAt: center.now } }),
    writer: async () => ({ db: center.db, deps, scheduler }),
    now: () => center.now,
    whenReady: () => () => {},
  });
  const callPaseo = async (name: string, input: object = {}) => {
    const fullName = name.startsWith('board.') ? name : 'base.' + name;
    const [contract, invoke] = paseoHandle.mock.calls.find(([rpc]) => rpc.name === fullName)!;
    return contract.output.parse(await invoke(contract.input.parse(input)));
  };

  const home = (await callPaseo('home', { language: 'en' })).value;
  expect(home.lines.find((l: { project_id: string }) => l.project_id === project)?.hosts).toEqual(['eason-mbp', 'gx10-090e']);

  const board = (await callPaseo('project', { id: project, language: 'en' })).value;
  expect(board.hosts).toEqual(['eason-mbp', 'gx10-090e']);

  const sessions = (await callPaseo('sessions', { project, include_recent: true })).value as Array<{ title: string; host: string | null }>;
  expect(sessions.find((s) => s.title === 'MBP session')?.host).toBe('eason-mbp');
  expect(sessions.find((s) => s.title === 'Disconnected host session')?.host).toBeNull();
  expect(sessions.find((s) => s.title === 'Legacy herdr session')?.host).toBeNull();

  const overview = (await callPaseo('board.overview', {})).value;
  expect(overview.machines).toEqual([
    expect.objectContaining({ id: OTHER_SOURCE, machine: 'gx10-090e', state: 'ok', last_sync: nowIso, serverId: remote, mode: 'direct' }),
    expect.objectContaining({ id: 'paseo-mbp', machine: 'eason-mbp', state: 'ok', last_sync: nowIso, serverId: 'srv_mbp', mode: 'client_push' }),
  ]);
});

test('board.session-maps regroup queues on scheduler, surfaces queued/failed state, and rejects when disabled or host-paused', async () => {
  const prioritizeRegroupSessionMap = vi.fn(() => true);
  const requestManualWeave = vi.fn();
  const baseActivity = {
    enabled: true,
    weavingMode: 'auto' as const,
    activeKind: null as 'map' | null,
    activeSessionKey: null as string | null,
    activeProjectId: null,
    aheadReviews: 0,
    aheadCurates: 0,
    aheadRealtimeDigests: 0,
    aheadModules: 0,
    aheadBackfillDigests: 0,
    pausedUntil: null,
    pauseReason: null,
    lastError: null,
    pendingRegroupKeys: [] as string[],
    regroupErrors: {} as Record<string, string>,
  };
  let activity = { ...baseActivity };
  let activeScheduler: typeof scheduler | undefined = {
    ...scheduler,
    prioritizeRegroupSessionMap,
    requestManualWeave,
    getWeavingMode: () => 'auto' as const,
  } as unknown as typeof scheduler;

  const customHandle = vi.fn();
  registerBase({ handle: customHandle }, {
    center: async () => ({ db: center.db, feed, sources: { config, startedAt: center.now } }),
    writer: async () => ({ db: center.db, deps, scheduler: activeScheduler }),
    now: () => center.now,
    whenReady: () => () => {},
    schedulerActivity: () => activity,
  });
  const callCustom = async (name: string, input: object = {}) => {
    const fullName = name.startsWith('board.') ? name : 'base.' + name;
    const [contract, invoke] = customHandle.mock.calls.find(([rpc]) => rpc.name === fullName)!;
    return contract.output.parse(await invoke(contract.input.parse(input)));
  };

  // Queues regroup cleanly on the scheduler.
  const res = await callCustom('board.session-maps', { action: 'regroup', session: address });
  expect(res.changed).toBe(1);
  expect(prioritizeRegroupSessionMap).toHaveBeenCalledWith(KEY);
  expect(requestManualWeave).toHaveBeenCalledTimes(1);

  // Surfaces queued and failed regroup states in base.session-map.
  activity = { ...baseActivity, pendingRegroupKeys: [KEY] };
  expect((await callCustom('session-map', { session: address })).value.weaving).toEqual({ state: 'queued', ahead: 0 });
  activity = { ...baseActivity, regroupErrors: { [KEY]: '大纲压缩失败：bad_output' } };
  expect((await callCustom('session-map', { session: address })).value.weaving).toEqual({ state: 'failed', last_error: '大纲压缩失败：bad_output' });

  // Rejects cleanly when analysis model/scheduler is disabled.
  activeScheduler = undefined;
  await expect(callCustom('board.session-maps', { action: 'regroup', session: address })).rejects.toThrow(/Settings → Models/i);
});
