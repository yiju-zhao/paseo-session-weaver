import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { readSessionTurnHeaders } from '../../src/context/session-nodes.ts';
import type { DomainDeps } from '../../src/domain/types.ts';
import { readFeedState } from '../../src/server/change-feed.ts';
import type { LlmCall, LlmResult, LlmRunner } from '../../src/understand/llm.ts';
import { Scheduler } from '../../src/understand/scheduler.ts';
import { disabledStatus } from '../../src/understand/status.ts';
import {
  buildTurnHeadersPrompt,
  cleanTurnHeaderTitle,
  hasPendingTurnHeaders,
  pendingTurnsForHeaders,
  pickTurnHeaderSession,
  runTurnHeaders,
  TURN_HEADER_BATCH,
  turnHeaderViolations,
  type TurnHeadersDraft,
} from '../../src/understand/turn-headers.ts';
import { agent, event, PaseoWriter, startCenter } from '../helpers/center.ts';
import type { Center } from '../helpers/center.ts';

const MODEL = 'claude-haiku-5-5';
const SHORT = 'abcd1234';
const SUCCESS: LlmResult = {
  ok: true,
  text: '',
  structured: undefined,
  usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0 },
  costUsd: 0,
  durationMs: 1,
};

let center: Center;
let writer: PaseoWriter;
let deps: DomainDeps;
let key: string;
let seq: number;

beforeEach(async () => {
  center = startCenter();
  deps = { now: () => center.now, newId: (prefix) => `${prefix}_1` };
  writer = new PaseoWriter(center);
  await writer.lease();
  await writer.snapshot([agent('a', { native_id: SHORT, native_id_origin: 'runtime', raw_status: 'idle', status: 'idle', title: 'turn headers test' })]);
  seq = 0;
});
afterEach(() => center.close());

async function pushEvents(events: Array<ReturnType<typeof event>>): Promise<void> {
  const from = seq > 0 ? { epoch: 'epoch-1', seq } : null;
  seq += events.length;
  const batch = await writer.batch(writer.batchBody('a', from, { epoch: 'epoch-1', seq }, events));
  expect(batch.status).toBe(200);
  key = String(batch.json.session_key);
}

function submitting(...drafts: TurnHeadersDraft[]): { runner: LlmRunner; calls: LlmCall[]; replies: string[] } {
  const calls: LlmCall[] = [];
  const replies: string[] = [];
  const runner: LlmRunner = async (call) => {
    calls.push(call);
    for (const draft of drafts) {
      replies.push((await call.tools![0]!.handler(draft)).text);
    }
    return SUCCESS;
  };
  return { runner, calls, replies };
}

describe('cleanTurnHeaderTitle and turnHeaderViolations', () => {
  test('strips quotes, newlines, and accidental turn prefixes', () => {
    expect(cleanTurnHeaderTitle('  "t12: Fix virtualized scroll jump"  ')).toBe('Fix virtualized scroll jump');
    expect(cleanTurnHeaderTitle('回合 5：优化 Overview 排版与图例位置')).toBe('优化 Overview 排版与图例位置');
    expect(cleanTurnHeaderTitle('Turn 3 - Run tests and commit')).toBe('Run tests and commit');
  });

  test('validates exact coverage, duplicates, unknown turns, newlines, and length limits', () => {
    expect(turnHeaderViolations({ headers: [{ turn: 1, title: '修复虚拟列表跳转' }, { turn: 2, title: '验证并重载插件' }] }, [1, 2])).toEqual([]);

    const problems = turnHeaderViolations(
      {
        headers: [
          { turn: 1, title: 'line one\nline two' },
          { turn: 1, title: 'duplicate' },
          { turn: 99, title: 'unknown turn' },
        ],
      },
      [1, 2],
    );
    expect(problems.some((p) => p.includes('换行'))).toBe(true);
    expect(problems.some((p) => p.includes('重复'))).toBe(true);
    expect(problems.some((p) => p.includes('99'))).toBe(true);
    expect(problems.some((p) => p.includes('缺少') && p.includes('2'))).toBe(true);

    const tooLong = turnHeaderViolations(
      { headers: [{ turn: 1, title: '这是一段远远超出二十八个汉字限制的冗长回合标题用来测试校验逻辑是否生效' }] },
      [1],
    );
    expect(tooLong.some((p) => p.includes('太长'))).toBe(true);
  });
});

describe('turn dossiers, caching, refresh, and batching', () => {
  test('builds rich per-turn dossiers with user prompt, tools, failures, subagents, and assistant output', async () => {
    await pushEvents([
      event('u:1', 1, { kind: 'user', turn_id: 't1', text: 'Optimize Session Map and run full tests' }),
      event('t:1a', 2, {
        kind: 'tool',
        turn_id: 't1',
        tool: { name: 'run_command', input: '{"CommandLine":"npm test"}', input_truncated: null, output: '', output_truncated: null, error: '1 test failed', status: 'failed', exit_code: 1 },
      }),
      event('t:1b', 3, {
        kind: 'tool',
        turn_id: 't1',
        tool: { name: 'edit_file', input: '{"Path":"plugin/client/base/session-map.tsx"}', input_truncated: null, output: 'ok', output_truncated: null, error: null, status: 'completed', exit_code: 0 },
      }),
      event('a:1', 4, { kind: 'assistant', turn_id: 't1', text: 'Fixed the failing assertion and verified all 283 plugin tests pass.' }),
    ]);

    const pending = pendingTurnsForHeaders(center.db, key);
    expect(pending).toHaveLength(1);
    const { prompt } = buildTurnHeadersPrompt(center.db, key, pending);
    expect(prompt).toContain('Optimize Session Map and run full tests');
    expect(prompt).toContain('run_command');
    expect(prompt).toContain('edit_file');
    expect(prompt).toContain('工具报错');
    expect(prompt).toContain('Fixed the failing assertion');
  });

  test('caches turn headers, updates ChangeFeed signature, and refreshes when a turn gains new events', async () => {
    await pushEvents([
      event('u:1', 1, { kind: 'user', turn_id: 't1', text: 'Start implementing feature A' }),
      event('a:1', 2, { kind: 'assistant', turn_id: 't1', text: 'Drafted feature A.' }),
    ]);

    const beforeFeed = readFeedState(center.db, center.now, disabledStatus()).bySession.get(key);
    const model1 = submitting({ headers: [{ turn: 1, title: 'Draft feature A implementation' }] });
    const out1 = await runTurnHeaders(center.db, deps, model1.runner, key, { model: MODEL });
    expect(out1).toEqual({ status: 'summarized', count: 1, remaining: 0 });
    expect(model1.calls[0]?.keepsSourceLanguage).toBe(true);
    expect(readSessionTurnHeaders(center.db, key)).toEqual([{ turn: 1, title: 'Draft feature A implementation' }]);
    expect(hasPendingTurnHeaders(center.db, key)).toBe(false);

    // ChangeFeed sees the new turn header timestamp immediately.
    const afterFeed = readFeedState(center.db, center.now, disabledStatus()).bySession.get(key);
    expect(afterFeed).not.toBe(beforeFeed);

    // When turn 1 receives more events (advancing turns.last_key), it automatically becomes pending again.
    await pushEvents([
      event('a:1b', 3, { kind: 'assistant', turn_id: 't1', text: 'Finished feature A and all tests pass.' }),
    ]);
    expect(hasPendingTurnHeaders(center.db, key)).toBe(true);
    center.now = new Date(center.now.getTime() + 5000);
    const model2 = submitting({ headers: [{ turn: 1, title: 'Complete feature A with passing tests' }] });
    const out2 = await runTurnHeaders(center.db, deps, model2.runner, key, { model: MODEL });
    expect(out2).toEqual({ status: 'summarized', count: 1, remaining: 0 });
    expect(readSessionTurnHeaders(center.db, key)).toEqual([{ turn: 1, title: 'Complete feature A with passing tests' }]);
  });

  test('skips an actively working newest turn until the model stops outputting, while still summarizing earlier finished turns', async () => {
    await pushEvents([
      event('u:1', 1, { kind: 'user', turn_id: 't1', text: 'First finished turn' }),
      event('a:1', 2, { kind: 'assistant', turn_id: 't1', text: 'Completed turn 1.' }),
    ]);

    // Transition agent to actively working on turn 2 (even with tool calls + intermediate assistant text).
    await writer.snapshot([agent('a', { native_id: SHORT, native_id_origin: 'runtime', raw_status: 'working', status: 'working', title: 'turn headers test' })]);
    await pushEvents([
      event('u:2', 3, { kind: 'user', turn_id: 't2', text: 'Keep optimizing the sidebar' }),
      event('t:2a', 4, {
        kind: 'tool',
        turn_id: 't2',
        tool: { name: 'edit_file', input: '{"Path":"a.ts"}', input_truncated: null, output: 'ok', output_truncated: null, error: null, status: 'completed', exit_code: 0 },
      }),
      event('a:2a', 5, { kind: 'assistant', turn_id: 't2', text: 'Working on tests now…' }),
    ]);

    // Turn 1 (already finished) is eligible; active Turn 2 is skipped while working so no tokens are wasted mid-turn.
    expect(pendingTurnsForHeaders(center.db, key, TURN_HEADER_BATCH, center.now).map((t) => t.n)).toEqual([1]);

    // Summarize turn 1; turn 2 stays deferred while model is still working.
    const m1 = submitting({ headers: [{ turn: 1, title: 'Finish initial turn' }] });
    await runTurnHeaders(center.db, deps, m1.runner, key, { model: MODEL });
    expect(hasPendingTurnHeaders(center.db, key, center.now)).toBe(false);

    // Once the model stops outputting (idle), Turn 2 becomes eligible and gets summarized once with final content.
    await pushEvents([event('a:2b', 6, { kind: 'assistant', turn_id: 't2', text: 'All sidebar optimizations done and verified.' })]);
    await writer.snapshot([agent('a', { native_id: SHORT, native_id_origin: 'runtime', raw_status: 'idle', status: 'idle', title: 'turn headers test' })]);
    expect(pendingTurnsForHeaders(center.db, key, TURN_HEADER_BATCH, center.now).map((t) => t.n)).toEqual([2]);
  });

  test('includes session overview, chapter outcomes, and previous turn outline in prompt for coherent follow-up headers', async () => {
    await pushEvents([
      event('u:1', 1, { kind: 'user', turn_id: 't1', text: 'Redesign Overview and move Legend into Map section' }),
      event('a:1', 2, { kind: 'assistant', turn_id: 't1', text: 'Updated Overview typography and moved Legend to Map.' }),
      event('u:2', 3, { kind: 'user', turn_id: 't2', text: 'Remove vertical bar before MAP heading' }),
      event('a:2', 4, { kind: 'assistant', turn_id: 't2', text: 'Removed vertical bar and put Legend on its own line.' }),
      event('u:3', 5, { kind: 'user', turn_id: 't3', text: 'ok push it' }),
      event('a:3', 6, { kind: 'assistant', turn_id: 't3', text: 'Pushed all commits to origin/main.' }),
    ]);

    const nowIso = center.now.toISOString();
    center.db.prepare('INSERT INTO session_maps (session_key, header, as_of_turn, updated_at) VALUES (?, ?, 2, ?)').run(
      key,
      JSON.stringify({
        goal: { text: 'Polish Session Map sidebar UX and multi-agent tracking', turns: [1] },
        state: { text: 'Overview and Legend refined; ready to ship', turns: [2] },
        next: null,
      }),
      nowIso,
    );
    center.db.prepare(
      `INSERT INTO session_chapters (session_key, position, title, asked, outcome, key_moments, turn_start, turn_end, closed, updated_at)
       VALUES (?, 1, 'Refine Overview and Map Legend', ?, ?, '[]', 1, 2, 1, ?)`,
    ).run(
      key,
      JSON.stringify({ text: 'Redesign Overview and Legend placement.', turns: [1] }),
      JSON.stringify({ text: 'Overview typography and Map-scoped Legend shipped.', turns: [2] }),
      nowIso,
    );
    // Cache Turn 1's header; leave Turn 2 uncached to verify both cached headers and compact raw outlines appear.
    center.db.prepare('INSERT INTO session_turn_headers (session_key, n, title, last_key, updated_at) VALUES (?, 1, ?, ?, ?)').run(
      key,
      'Redesign Overview layout and relocate Legend to Map',
      'a:1',
      nowIso,
    );

    const turn3Only = pendingTurnsForHeaders(center.db, key, 1, center.now);
    expect(turn3Only.map((t) => t.n)).toEqual([3]);
    const { prompt } = buildTurnHeadersPrompt(center.db, key, turn3Only);

    expect(prompt).toContain('<overview>');
    expect(prompt).toContain('Polish Session Map sidebar UX and multi-agent tracking');
    expect(prompt).toContain('<chapters>');
    expect(prompt).toContain('Overview typography and Map-scoped Legend shipped.');
    expect(prompt).toContain('<previous_outline>');
    expect(prompt).toContain('回合 1：Redesign Overview layout and relocate Legend to Map');
    expect(prompt).toContain('回合 2：');
    expect(prompt).toContain('Remove vertical bar before MAP heading');
  });

  test('skips a live session newest turn while it only has a user prompt and summarizes once reply arrives', async () => {
    await pushEvents([
      event('u:1', 1, { kind: 'user', turn_id: 't1', text: 'Brand new prompt still thinking' }),
    ]);
    expect(hasPendingTurnHeaders(center.db, key)).toBe(false);

    await pushEvents([
      event('a:1', 2, { kind: 'assistant', turn_id: 't1', text: 'Completed the requested refactor.' }),
    ]);
    expect(hasPendingTurnHeaders(center.db, key)).toBe(true);
  });

  test('processes large sessions newest-first in batches of TURN_HEADER_BATCH in chronological prompt order', async () => {
    const total = TURN_HEADER_BATCH + 4;
    const events: Array<ReturnType<typeof event>> = [];
    let s = 1;
    for (let n = 1; n <= total; n++) {
      events.push(event(`u:${n}`, s++, { kind: 'user', turn_id: `t${n}`, text: `Prompt ${n}` }));
      events.push(event(`a:${n}`, s++, { kind: 'assistant', turn_id: `t${n}`, text: `Done ${n}` }));
    }
    await pushEvents(events);

    const firstPending = pendingTurnsForHeaders(center.db, key);
    expect(firstPending).toHaveLength(TURN_HEADER_BATCH);
    expect(firstPending[0]?.n).toBe(5);
    expect(firstPending[firstPending.length - 1]?.n).toBe(total);

    const batch1 = submitting({ headers: firstPending.map((t) => ({ turn: t.n, title: `Summary for turn ${t.n}` })) });
    const out1 = await runTurnHeaders(center.db, deps, batch1.runner, key, { model: MODEL });
    expect(out1).toEqual({ status: 'summarized', count: TURN_HEADER_BATCH, remaining: 1 });

    const secondPending = pendingTurnsForHeaders(center.db, key);
    expect(secondPending.map((t) => t.n)).toEqual([1, 2, 3, 4]);
    const batch2 = submitting({ headers: secondPending.map((t) => ({ turn: t.n, title: `Summary for turn ${t.n}` })) });
    const out2 = await runTurnHeaders(center.db, deps, batch2.runner, key, { model: MODEL });
    expect(out2).toEqual({ status: 'summarized', count: 4, remaining: 0 });
    expect(readSessionTurnHeaders(center.db, key)).toHaveLength(total);
  });

  test('Scheduler prioritizes viewed sessions and backfills recent sessions when summarizeTurns is enabled', async () => {
    await pushEvents([
      event('u:1', 1, { kind: 'user', turn_id: 't1', text: 'Redesign overview and legend' }),
      event('a:1', 2, { kind: 'assistant', turn_id: 't1', text: 'Updated overview typography and moved legend.' }),
    ]);

    expect(pickTurnHeaderSession(center.db)).toBe(key);

    const model = submitting({ headers: [{ turn: 1, title: 'Redesign Overview and relocate Map legend' }] });
    const scheduler = new Scheduler(center.db, deps, model.runner, { digest: MODEL, curate: MODEL }, undefined, {
      summarizeTurns: false,
    });
    // Without summarizeTurns and without priority, scheduler stays idle (preserving existing scheduler test behavior).
    expect(await scheduler.tick()).toBe('idle');

    // Prioritizing a viewed session triggers turn header generation immediately on next tick.
    scheduler.prioritizeTurnHeaders(key);
    expect(await scheduler.tick()).toBe('mapped');
    expect(readSessionTurnHeaders(center.db, key)).toEqual([{ turn: 1, title: 'Redesign Overview and relocate Map legend' }]);
    expect(await scheduler.tick()).toBe('idle');
  });

  test('refused turn headers cool down immediately without leaving a sticky global or map-progress error', async () => {
    await pushEvents([
      event('u:1', 1, { kind: 'user', turn_id: 't1', text: 'Trigger model refusal' }),
      event('a:1', 2, { kind: 'assistant', turn_id: 't1', text: 'Done.' }),
    ]);
    let calls = 0;
    const runner: LlmRunner = async () => {
      calls += 1;
      return { ok: false, kind: 'refused', message: "API Error: Haiku 5.5 can't help with this.", durationMs: 1 };
    };
    const scheduler = new Scheduler(center.db, deps, runner, { digest: MODEL, curate: MODEL }, undefined, {
      fillModules: true,
      summarizeTurns: true,
    });
    expect(await scheduler.tick()).toBe('skipped');
    expect(calls).toBe(1);
    expect(scheduler.status().last_error).toBeNull();
    expect(scheduler.activity().lastError).toBeNull();
    // Cooling down after a single refusal; does not waste 2 more retries.
    expect(await scheduler.tick()).toBe('idle');
    expect(calls).toBe(1);
  });

  test('transient turn-header failure clears upon recovery and never pollutes map-progress lastError', async () => {
    await pushEvents([
      event('u:1', 1, { kind: 'user', turn_id: 't1', text: 'Fix map progress error banner' }),
      event('a:1', 2, { kind: 'assistant', turn_id: 't1', text: 'Fixed stale error banner.' }),
    ]);
    let healthy = false;
    const runner: LlmRunner = async (call) => {
      if (!healthy) return { ok: false, kind: 'other', message: 'transient blip', durationMs: 1 };
      await call.tools?.[0]?.handler({ headers: [{ turn: 1, title: 'Fix stale map progress error' }] });
      return SUCCESS;
    };
    const scheduler = new Scheduler(center.db, deps, runner, { digest: MODEL, curate: MODEL }, undefined, {
      fillModules: true,
      summarizeTurns: true,
    });
    expect(await scheduler.tick()).toBe('skipped');
    expect(scheduler.status().last_error).toContain('回合标题生成失败');
    expect(scheduler.activity().lastError).toBeNull();

    healthy = true;
    expect(await scheduler.tick()).toBe('mapped');
    expect(scheduler.status().last_error).toBeNull();
    expect(scheduler.activity().lastError).toBeNull();
  });

  test('map-progress lastError clears as soon as another map succeeds or resetErrors is called', async () => {
    await writer.snapshot([
      agent('a', { native_id: SHORT, native_id_origin: 'runtime', raw_status: 'idle', status: 'idle', title: 'Session A' }),
      agent('b', { native_id: 'efgh5678', native_id_origin: 'runtime', raw_status: 'idle', status: 'idle', title: 'Session B' }),
    ]);
    const batchA = await writer.batch(writer.batchBody('a', null, { epoch: 'epoch-1', seq: 2 }, [
      event('u:1', 1, { kind: 'user', turn_id: 't1', text: 'Work on Session A' }),
      event('a:1', 2, { kind: 'assistant', turn_id: 't1', text: 'Finished Session A.' }),
    ]));
    const batchB = await writer.batch(writer.batchBody('b', null, { epoch: 'epoch-1', seq: 2 }, [
      event('u:1', 1, { kind: 'user', turn_id: 't1', text: 'Work on Session B' }),
      event('a:1', 2, { kind: 'assistant', turn_id: 't1', text: 'Finished Session B.' }),
    ]));
    const keyA = String(batchA.json.session_key);
    const keyB = String(batchB.json.session_key);
    const nowIso = center.now.toISOString();
    center.db.prepare('INSERT INTO session_maps(session_key, due_since, backfill, failures, updated_at) VALUES (?, ?, 0, 0, ?)').run(keyA, '2026-12-03T00:00:01Z', nowIso);
    center.db.prepare('INSERT INTO session_maps(session_key, due_since, backfill, failures, updated_at) VALUES (?, ?, 0, 0, ?)').run(keyB, '2026-12-03T00:00:02Z', nowIso);

    const runner: LlmRunner = async (call) => {
      if (call.prompt.includes('Work on Session A')) return { ok: false, kind: 'other', message: 'map failed on A', durationMs: 1 };
      await call.tools?.[0]?.handler({
        header: { title: 'Session B', goal: { text: 'Goal B', turns: [1] }, state: { text: 'Done B', turns: [1] }, next: null },
        chapters: [{ tag: 'Session B', title: 'Chapter B', first_turn: 1, last_turn: 1, asked: { text: 'Ask B', turns: [1] }, outcome: { text: 'Done B', turns: [1] }, key_moments: [] }],
      });
      return SUCCESS;
    };
    const scheduler = new Scheduler(center.db, deps, runner, { digest: MODEL, curate: MODEL }, undefined, { fillModules: true });

    for (let i = 0; i < 3; i++) expect(await scheduler.tick()).toBe('skipped');
    expect(scheduler.activity().lastError).toContain('map failed on A');

    // Once Session B's map succeeds, the Progress bar's stale map error clears immediately.
    expect(await scheduler.tick()).toBe('mapped');
    expect(scheduler.activity().lastError).toBeNull();

    // Resetting errors (e.g. model change or Retry) clears both status and map-progress errors immediately.
    center.db.prepare('UPDATE session_maps SET failures=0 WHERE session_key=?').run(keyA);
    expect(await scheduler.tick()).toBe('skipped');
    expect(scheduler.activity().lastError).toContain('map failed on A');
    scheduler.resetErrors();
    expect(scheduler.activity().lastError).toBeNull();
    expect(scheduler.status().last_error).toBeNull();
  });
});
