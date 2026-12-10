import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { getSessionMap } from '../../src/context/session-map.ts';
import { sessionTools } from '../../src/mcp/context-tools.ts';
import {
  buildMapPrompt,
  buildRegroupPrompt,
  canRegroupSessionMap,
  closeEndedChapters,
  isHostWeavingPaused,
  KEY_MOMENTS_MAX,
  MAP_ATTEMPTS,
  MAP_MAX_FAILURES,
  MAP_TIMEOUT_MS,
  mapQueueProgress,
  mapSlice,
  mapViolations,
  normalizeChapterTag,
  onlineHosts,
  pickSessionMap,
  pickUntitledMaps,
  purgeOfflineHostData,
  queueMapBackfill,
  readMapLanguage,
  readPausedWeavingHosts,
  REGROUP_MIN_CHAPTERS,
  regroupTargetRange,
  regroupViolations,
  requestSessionMapNow,
  retryFailedMaps,
  reweaveSessionMap,
  runRegroupSessionMap,
  runSessionMap,
  SENTENCE_MAX_CHARS,
  setHostWeavingPaused,
  SLICE_TURNS,
  TAG_MAX_CJK_CHARS,
  titleLength,
  writeMapLanguage,
} from '../../src/understand/chapters.ts';
import { buildTurnHeadersPrompt, pickTurnHeaderSession, TURN_HEADERS_TIMEOUT_MS } from '../../src/understand/turn-headers.ts';
import type { MapDraft, MapSlice, RegroupDraft, RegroupSourceChapter } from '../../src/understand/chapters.ts';
import { MIN_DIGEST_CHARS, nextWindow, runDigest } from '../../src/understand/digest.ts';
import type { LlmCall, LlmResult, LlmRunner } from '../../src/understand/llm.ts';
import { DEBOUNCE_MS, Scheduler } from '../../src/understand/scheduler.ts';
import type { DomainDeps } from '../../src/domain/types.ts';
import { sessionTitles } from '../../src/server/sessions-repo.ts';
import { agent, event, PaseoWriter, startCenter } from '../helpers/center.ts';
import type { Center } from '../helpers/center.ts';

const MODEL = 'claude-haiku-5-5';
const SHORT = 'abcd1234';
const SUCCESS: LlmResult = { ok: true, text: '', structured: undefined, usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0 }, costUsd: 0, durationMs: 1 };

let center: Center;
let writer: PaseoWriter;
let deps: DomainDeps;
let key: string;
let delivered: number;

beforeEach(async () => {
  center = startCenter();
  deps = { now: () => center.now, newId: (prefix) => `${prefix}_1` };
  writer = new PaseoWriter(center);
  await writer.lease();
  await writer.snapshot([agent('a', { native_id: SHORT, native_id_origin: 'runtime', raw_status: 'idle', status: 'idle', title: 'map me' })]);
  delivered = 0;
});
afterEach(() => center.close());

/** Delivers turns up to `to`: each a user request and the agent's answer (`detail` makes the answers longer). */
async function turnsThrough(to: number, detail = ''): Promise<void> {
  const events = [];
  for (let n = delivered + 1; n <= to; n++) {
    events.push(event(`u:${n}`, 2 * n - 1, { kind: 'user', turn_id: `turn-${n}`, text: `request ${n}` }));
    events.push(event(`a:${n}`, 2 * n, { turn_id: `turn-${n}`, text: `answer ${n}${detail}` }));
  }
  const batch = await writer.batch(writer.batchBody('a', delivered ? { epoch: 'epoch-1', seq: 2 * delivered } : null, { epoch: 'epoch-1', seq: 2 * to }, events));
  expect(batch.status).toBe(200);
  key = String(batch.json.session_key);
  delivered = to;
}

/** What a digest does for a session: its map becomes due, and a map that kept failing gets a new try. */
function due(): void {
  const nowIso = center.now.toISOString();
  center.db
    .prepare(
      `INSERT INTO session_maps (session_key, due_since, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(session_key) DO UPDATE SET due_since=coalesce(due_since, excluded.due_since), failures=0`,
    )
    .run(key, nowIso, nowIso);
}

const says = (text: string, ...turns: number[]) => ({ text, turns });
const chapter = (first: number, last: number, over: Partial<MapDraft['chapters'][number]> = {}): MapDraft['chapters'][number] => ({
  tag: 'Core flow',
  title: `Chapter ${first} to ${last}`,
  asked: says(`The user asked for ${first}.`, first),
  outcome: says(`It ended at ${last}.`, last),
  key_moments: [],
  first_turn: first,
  last_turn: last,
  ...over,
});
const draftOf = (chapters: MapDraft['chapters'], last = chapters.at(-1)!.last_turn): MapDraft => ({
  header: { title: 'Ship the feature', goal: says('Ship the feature.', 1), state: says(`Reached turn ${last}.`, last), next: null },
  chapters,
});

/** A model that submits `drafts` in order through the tool, as far as it is let. */
function submitting(...drafts: MapDraft[]): { runner: LlmRunner; calls: LlmCall[]; replies: string[] } {
  const calls: LlmCall[] = [];
  const replies: string[] = [];
  const runner: LlmRunner = async (call) => {
    calls.push(call);
    for (const draft of drafts) replies.push((await call.tools![0].handler(draft)).text);
    return SUCCESS;
  };
  return { runner, calls, replies };
}

const update = (...drafts: MapDraft[]) => {
  const model = submitting(...drafts);
  return runSessionMap(center.db, deps, model.runner, key, { model: MODEL }).then((outcome) => ({ outcome, ...model }));
};
const stored = () => center.db.prepare('SELECT * FROM session_chapters WHERE session_key=? ORDER BY position').all(key);
const map = () => getSessionMap(center.db, center.now, key);
/** The slice the next update may write and the prompt the model gets for it. */
const next = () => {
  const slice = mapSlice(center.db, key)!;
  return { slice, prompt: buildMapPrompt(center.db, key, slice).prompt };
};

describe("the session's title", () => {
  test('is written with the header and shown instead of the first message Paseo titled the session with', async () => {
    await writer.snapshot([agent('a', { native_id: SHORT, native_id_origin: 'runtime', raw_status: 'idle', status: 'idle', title: 'request 1' })]);
    await turnsThrough(3);
    due();
    expect(map().title).toBe('request 1');
    const { calls } = await update(draftOf([chapter(1, 3)]));
    expect(calls[0].system).toContain('title 是这个会话的简短标题');
    expect(map().title).toBe('Ship the feature');
    await turnsThrough(4);
    due();
    expect(next().prompt).toContain('{"title":"Ship the feature","goal"');
  });

  test('set by the user in Paseo wins over the one written with the map', async () => {
    await turnsThrough(3);
    due();
    await update(draftOf([chapter(1, 3)]));
    expect(map().title).toBe('map me');
  });
});

describe("a session's title before its map has one", () => {
  const OPENING = 'Take over agent 0f1e2d3c-4b5a-4968-8776-655443322110 and continue the importer work from where it stopped';

  test('is the start of its first message without the ids in it, cut to the length of a title', async () => {
    await writer.snapshot([agent('a', { native_id: SHORT, native_id_origin: 'runtime', title: OPENING })]);
    const batch = await writer.batch(writer.batchBody('a', null, { epoch: 'epoch-1', seq: 2 }, [
      event('u:1', 1, { kind: 'user', turn_id: 'turn-1', text: OPENING }), event('a:1', 2, { turn_id: 'turn-1', text: 'On it.' }),
    ]));
    key = String(batch.json.session_key);
    expect(map().title).toBe('Take over agent and continue the importer work…');
    expect(sessionTitles(center.db).get(key)).toBe('Take over agent and continue the importer work…');
  });

  test('is backfilled for maps written before they carried one, a batch per call, held to the same rules', async () => {
    await writer.snapshot([agent('a', { native_id: SHORT, native_id_origin: 'runtime', title: 'request 1' })]);
    await turnsThrough(3);
    due();
    await update(draftOf([chapter(1, 3)]));
    center.db.prepare('UPDATE session_maps SET title = NULL').run();
    expect(pickUntitledMaps(center.db)).toEqual([key]);

    const replies: string[] = [];
    const calls: LlmCall[] = [];
    const runner: LlmRunner = async (call) => {
      calls.push(call);
      const submit = call.tools![0].handler;
      replies.push((await submit({ titles: [{ session: 's:abcd1234', title: 'Agent 0f1e2d3c-4b5a-4968-8776-655443322110' }] })).text);
      replies.push((await submit({ titles: [{ session: 's:abcd1234', title: 'Ship the importer' }] })).text);
      return SUCCESS;
    };
    const scheduler = new Scheduler(center.db, deps, runner, { digest: MODEL, curate: MODEL });
    expect(await scheduler.tick()).toBe('mapped');
    expect(replies).toEqual([expect.stringContaining('s:abcd1234 的标题 里有 UUID 或哈希'), '已接受。']);
    expect(calls[0]).toMatchObject({ role: 'digest', model: MODEL, keepsSourceLanguage: true });
    expect(calls[0].prompt).toContain('<session address="s:abcd1234">\n目标：Ship the feature.\n状态：Reached turn 3.\n章节：Chapter 1 to 3\n</session>');
    expect(map().title).toBe('Ship the importer');
    expect(pickUntitledMaps(center.db)).toEqual([]);
  });
});

describe('one update', () => {
  test('writes the header and chapters, and only the last chapter stays open', async () => {
    await turnsThrough(5);
    due();
    const moments = [{ kind: 'decision' as const, text: 'Chose the simple path.', turn: 2 }];
    const { outcome } = await update(draftOf([chapter(1, 3, { key_moments: moments }), chapter(4, 5)]));

    expect(outcome).toEqual({ status: 'mapped', asOfTurn: 5 });
    expect(map()).toEqual({
      session: 's:abcd1234',
      title: 'map me',
      bucket: 'done',
      bucket_reason: null,
      bucket_since: '2026-11-06T10:00:00.000Z',
      header: {
        goal: { text: 'Ship the feature.', sources: ['s:abcd1234#1'] },
        state: { text: 'Reached turn 5.', sources: ['s:abcd1234#5'] },
        next: null,
      },
      chapters: [
        {
          position: 1,
          tag: 'Core flow',
          title: 'Chapter 1 to 3',
          asked: { text: 'The user asked for 1.', sources: ['s:abcd1234#1'] },
          outcome: { text: 'It ended at 3.', sources: ['s:abcd1234#3'] },
          key_moments: [{ kind: 'decision', text: 'Chose the simple path.', turn: 's:abcd1234#2' }],
          first_turn: 's:abcd1234#1',
          last_turn: 's:abcd1234#3',
          started_at: '2026-11-06T09:00:01.000Z',
          ended_at: '2026-11-06T09:00:06.000Z',
          closed: true,
        },
        {
          position: 2,
          tag: 'Core flow',
          title: 'Chapter 4 to 5',
          asked: { text: 'The user asked for 4.', sources: ['s:abcd1234#4'] },
          outcome: { text: 'It ended at 5.', sources: ['s:abcd1234#5'] },
          key_moments: [],
          first_turn: 's:abcd1234#4',
          last_turn: 's:abcd1234#5',
          started_at: '2026-11-06T09:00:07.000Z',
          ended_at: '2026-11-06T09:00:10.000Z',
          closed: false,
        },
      ],
      as_of_turn: 5,
      turns: 5,
      turns_behind: 0,
    });
  });

  test('a session nothing was written for reads as an empty map', async () => {
    await turnsThrough(2);
    expect(map()).toMatchObject({ header: null, chapters: [], as_of_turn: 0, turns: 2 });
  });

  test('a rejected draft can be corrected within the same model call', async () => {
    await turnsThrough(3);
    due();
    const { outcome, replies, calls } = await update(draftOf([chapter(1, 2)]), draftOf([chapter(1, 3)]));

    expect(outcome.status).toBe('mapped');
    expect(replies[0]).toContain('最后一个章节必须结束于回合 3');
    expect(calls).toHaveLength(1);
    expect(center.db.prepare('SELECT count(*) AS n FROM llm_runs').get()).toEqual({ n: 1 });
  });

  test('gives up after the allowed attempts and writes nothing', async () => {
    await turnsThrough(3);
    due();
    const bad = draftOf([chapter(1, 2)]);
    const { outcome, replies } = await update(...Array.from({ length: MAP_ATTEMPTS }, () => bad), draftOf([chapter(1, 3)]));

    expect(outcome).toMatchObject({ status: 'failed', kind: 'bad_output' });
    expect(replies.at(-1)).toContain('重试次数已用完');
    expect(stored()).toEqual([]);
    expect(center.db.prepare('SELECT as_of_turn, failures FROM session_maps WHERE session_key=?').get(key)).toEqual({ as_of_turn: 0, failures: 1 });
  });

  test('a call the provider failed is not counted against the session when it pauses the scheduler', async () => {
    await turnsThrough(3);
    due();
    const runner: LlmRunner = async () => ({ ok: false, kind: 'rate_limit', message: '429', durationMs: 1 });
    expect(await runSessionMap(center.db, deps, runner, key, { model: MODEL })).toMatchObject({ status: 'failed', kind: 'rate_limit' });
    expect(center.db.prepare('SELECT failures FROM session_maps WHERE session_key=?').get(key)).toEqual({ failures: 0 });
  });
});

describe('closed chapters are frozen', () => {
  beforeEach(async () => {
    await turnsThrough(5);
    due();
    await update(draftOf([chapter(1, 3), chapter(4, 5)]));
    center.advance(60_000);
    await turnsThrough(8);
    due();
  });

  test('a draft that reaches back into a closed chapter is rejected and changes nothing', async () => {
    const before = stored();
    const rewrite = draftOf([chapter(1, 8, { title: 'Everything at once' })]);
    const { outcome, replies } = await update(rewrite, rewrite, rewrite);

    expect(outcome.status).toBe('failed');
    expect(replies[0]).toContain('必须从回合 4 开始：更早的章节已结束，不可更改');
    expect(stored()).toEqual(before);
  });

  test('new turns extend the open chapter or open new ones; closed rows stay byte for byte', async () => {
    const [closedBefore] = stored();
    const { outcome } = await update(draftOf([chapter(4, 6, { title: 'Rewritten open chapter' }), chapter(7, 8)]));

    expect(outcome).toEqual({ status: 'mapped', asOfTurn: 8 });
    const rows = stored();
    expect(rows[0]).toEqual(closedBefore);
    expect(rows.map((row) => [row.position, row.title, row.turn_start, row.turn_end, row.closed])).toEqual([
      [1, 'Chapter 1 to 3', 1, 3, 1],
      [2, 'Rewritten open chapter', 4, 6, 1],
      [3, 'Chapter 7 to 8', 7, 8, 0],
    ]);
  });

  test('the prompt shows closed chapters as reference, the open one in full, and only turns from the last one read', () => {
    const { prompt, slice } = next();

    expect(slice).toMatchObject({ firstTurn: 4, lastTurn: 8 });
    expect(prompt).toContain('- 1. [Core flow] Chapter 1 to 3（回合 1–3）：It ended at 3.');
    expect(prompt).toContain('你提交的第一章必须从回合 4 开始');
    expect(prompt).toContain('"title":"Chapter 4 to 5"');
    expect(prompt).not.toContain('【回合 4】');
    expect(prompt).toMatch(/【回合 5】[^]*request 5[^]*answer 5[^]*【回合 8】[^]*request 8/);
  });
});

describe('a session that has ended', () => {
  const observed = (lifecycle: 'live' | 'archived') =>
    writer.snapshot([agent('a', { native_id: SHORT, native_id_origin: 'runtime', raw_status: 'idle', status: 'idle', title: 'map me', lifecycle })]);
  const closedFlags = () => stored().map((row) => row.closed);

  test('has no open chapter: an update after it ended closes the last one too', async () => {
    await turnsThrough(5);
    due();
    await observed('archived');
    await update(draftOf([chapter(1, 3), chapter(4, 5)]));

    expect(closedFlags()).toEqual([1, 1]);
    expect(map().chapters.map((c) => c.closed)).toEqual([true, true]);
  });

  test('keeps the last chapter of a slice open while more of its turns are still to be read', async () => {
    await turnsThrough(SLICE_TURNS + 2);
    due();
    await observed('archived');
    await update(draftOf([chapter(1, SLICE_TURNS)]));
    expect(closedFlags()).toEqual([0]);
    await update(draftOf([chapter(1, SLICE_TURNS + 2)]));
    expect(closedFlags()).toEqual([1]);
  });

  test('reads as closed as soon as it ends, and is frozen once nothing is left to take in', async () => {
    await turnsThrough(5);
    due();
    await update(draftOf([chapter(1, 3), chapter(4, 5)]));
    expect(map().chapters.map((c) => c.closed)).toEqual([true, false]);

    await observed('archived');
    expect(map().chapters.map((c) => c.closed)).toEqual([true, true]);
    center.db.exec('UPDATE chunks SET digested=1');
    closeEndedChapters(center.db);
    expect(closedFlags()).toEqual([1, 1]);
  });

  test('is not frozen while its last turns still wait for a digest or for the map', async () => {
    await turnsThrough(5);
    due();
    await update(draftOf([chapter(1, 5)]));
    await observed('archived');
    closeEndedChapters(center.db);
    expect(closedFlags()).toEqual([0]);

    center.db.exec('UPDATE chunks SET digested=1');
    due();
    closeEndedChapters(center.db);
    expect(closedFlags()).toEqual([0]);
  });

  test('starts a new chapter when it is resumed, leaving the ones it had untouched', async () => {
    await turnsThrough(5);
    due();
    await observed('archived');
    await update(draftOf([chapter(1, 5)]));
    const before = stored();

    await observed('live');
    await turnsThrough(7);
    due();
    const { slice, prompt } = next();
    expect(slice).toMatchObject({ firstTurn: 6, lastTurn: 7 });
    expect(prompt).not.toContain('【回合 5】');
    const reopened = draftOf([chapter(1, 7)]);
    expect((await update(reopened, reopened, reopened)).outcome.status).toBe('failed');
    await update(draftOf([chapter(6, 7)]));
    expect(stored()).toEqual([...before, expect.objectContaining({ position: 2, turn_start: 6, turn_end: 7, closed: 0 })]);
  });

  test('stops being due without a model call when a late digest finds every chapter closed', async () => {
    await turnsThrough(5);
    due();
    await observed('archived');
    await update(draftOf([chapter(1, 5)]));
    due();
    const { outcome, calls } = await update();

    expect(outcome).toEqual({ status: 'mapped', asOfTurn: 5 });
    expect(calls).toEqual([]);
    expect(pickSessionMap(center.db, false)).toBeNull();
  });
});

describe('caps and sources are checked in code', () => {
  const slice: MapSlice = { firstTurn: 1, lastTurn: 6, turns: [1, 2, 3, 4, 5, 6], isLast: true };
  const violations = (over: Partial<MapDraft['chapters'][number]>, header?: MapDraft['header']) =>
    mapViolations({ ...draftOf([chapter(1, 6, over)]), ...(header ? { header } : {}) }, slice);

  test('a draft within every cap has no violations', () => {
    expect(violations({ key_moments: [{ kind: 'pivot', text: 'Switched to plan B.', turn: 4 }] })).toEqual([]);
  });

  test('a title holds eight Latin words or sixteen Chinese characters, a word counting as two characters', () => {
    expect(titleLength('Fix the login page crash on Safari 17')).toBe(16);
    expect(titleLength('把采集改为订阅驱动并验证端到端的')).toBe(16);
    expect(titleLength('重构 session map 的读取接口')).toBe(11);
    expect(violations({ title: 'Fix the login page crash on Safari 17' })).toEqual([]);
    expect(violations({ title: '把采集改为订阅驱动并验证端到端的' })).toEqual([]);
    expect(violations({ title: 'Fix the login page crash on Safari 17 today' })).toEqual([expect.stringContaining('标题太长')]);
    expect(violations({ title: '把采集改为订阅驱动并验证端到端的事' })).toEqual([expect.stringContaining('现在相当于 17 个字')]);
    expect(violations({ title: '重构 session map 的读取接口并补上 getSessionMap v2' })).toEqual([expect.stringContaining('现在相当于 18 个字')]);
    expect(violations({ title: ' ' })).toEqual([expect.stringContaining('没有标题')]);
  });

  test('more key moments than the cap are rejected', () => {
    const moments = Array.from({ length: KEY_MOMENTS_MAX + 1 }, (_, i) => ({ kind: 'result' as const, text: `Result ${i}.`, turn: i + 1 }));
    expect(violations({ key_moments: moments })).toEqual([expect.stringContaining(`关键节点超过 ${KEY_MOMENTS_MAX} 个`)]);
  });

  test('a statement is one sentence', () => {
    expect(violations({ outcome: says('Tests pass. The deploy is still pending.', 6) })).toEqual([expect.stringContaining('outcome 只能是一句话')]);
    expect(violations({ asked: says('修好了登录页！但是还要看日志', 1) })).toEqual([expect.stringContaining('asked 只能是一句话')]);
    expect(violations({ asked: says('x'.repeat(SENTENCE_MAX_CHARS + 1), 1) })).toEqual([expect.stringContaining(`超过 ${SENTENCE_MAX_CHARS} 个字符`)]);
    expect(violations({ outcome: says('Upgraded to node 26.1, e.g. the server, and re-ran the tests.', 6) })).toEqual([]);
    expect(violations({ key_moments: [{ kind: 'failure', text: 'CI failed. Twice.', turn: 2 }] })).toEqual([expect.stringContaining('关键节点 只能是一句话')]);
    expect(violations({ outcome: says('两轮测试均已结束 成功均为零 断线的几局待核', 6) })).toEqual([expect.stringContaining('用空格代替了标点')]);
    expect(violations({ outcome: says('两轮测试均已结束，成功均为零；断线的 5 局待核', 6) })).toEqual([]);
  });

  test('a key moment must name a real turn inside its chapter', () => {
    expect(violations({ key_moments: [{ kind: 'decision', text: 'Chose A.', turn: 9 }] })).toEqual([expect.stringContaining('回合 9 不在本章的回合 1–6 之内')]);
    const outside = mapViolations(draftOf([chapter(1, 3, { key_moments: [{ kind: 'decision', text: 'Chose A.', turn: 5 }] }), chapter(4, 6)]), slice);
    expect(outside).toEqual([expect.stringContaining('回合 5 不在本章的回合 1–3 之内')]);
  });

  test('a statement without a source, or citing a turn that does not exist, is not written', () => {
    expect(violations({ asked: says('The user asked for it.') })).toEqual([expect.stringContaining('asked 没有出处')]);
    expect(violations({ outcome: says('It ended.', 7) })).toEqual([expect.stringContaining('outcome 引用的回合 7 不在回合 1–6 之内')]);
    const header = { title: 'Ship it', goal: says('Ship it.'), state: says('Done.', 12), next: null };
    expect(violations({}, header)).toEqual([expect.stringContaining('header.goal 没有出处'), expect.stringContaining('header.state 引用的回合 12')]);
  });

  test("the session's title is short, on one line, and names no id", () => {
    const titled = (title: string) => violations({}, { ...draftOf([chapter(1, 6)]).header, title });
    expect(titled('接手迁移任务并补齐测试')).toEqual([]);
    expect(titled('Hand over the importer work to the next agent today')).toEqual([expect.stringContaining('header.title 太长')]);
    expect(titled('接手 agent 0f1e2d3c-4b5a-4968-8776-655443322110')).toEqual([expect.stringContaining('header.title 里有 UUID 或哈希')]);
    expect(titled('  ')).toEqual(['header.title 是空的']);
  });

  test('where turn numbers are missing, the next chapter starts at the next turn there is', () => {
    const gapped: MapSlice = { firstTurn: 1, lastTurn: 6, turns: [1, 2, 5, 6], isLast: true };
    expect(mapViolations(draftOf([chapter(1, 2), chapter(5, 6)]), gapped)).toEqual([]);
    expect(mapViolations(draftOf([chapter(1, 2), chapter(3, 6, { asked: says('Asked.', 5) })]), gapped)).toEqual([expect.stringContaining('第 2 个章节 必须从回合 5 开始')]);
    expect(mapViolations(draftOf([chapter(1, 3, { outcome: says('Ended.', 2) }), chapter(5, 6)]), gapped)).toEqual([expect.stringContaining('last_turn 3 不是大纲里的回合')]);
    expect(mapViolations(draftOf([chapter(1, 6, { outcome: says('Ended.', 4) })]), gapped)).toEqual([expect.stringContaining('outcome 引用的回合 4 不在')]);
  });

  test('the prompt names the turn numbers that are missing', async () => {
    await turnsThrough(6);
    due();
    center.db.prepare('DELETE FROM turns WHERE session_key=? AND n IN (2, 4, 5)').run(key);
    expect(next().prompt).toContain('回合号不连续，没有回合 2、4–5；');
  });

  test('chapters are contiguous and cover the slice', () => {
    expect(mapViolations(draftOf([chapter(1, 2), chapter(4, 6)]), slice)).toEqual([expect.stringContaining('第 2 个章节 必须从回合 3 开始')]);
    expect(mapViolations(draftOf([chapter(1, 4)], 4), slice)).toEqual([expect.stringContaining('最后一个章节必须结束于回合 6')]);
    expect(mapViolations({ ...draftOf([chapter(1, 6)]), chapters: [] }, slice)).toEqual(['chapters 是空的']);
  });
});

describe('the queue', () => {
  test('a long backlog is taken one slice at a time', async () => {
    await turnsThrough(SLICE_TURNS + 5);
    due();
    expect(mapSlice(center.db, key)).toMatchObject({ firstTurn: 1, lastTurn: SLICE_TURNS, isLast: false });
    await update(draftOf([chapter(1, SLICE_TURNS)]));
    expect(pickSessionMap(center.db, false)).toBe(key);
    expect(mapSlice(center.db, key)).toMatchObject({ firstTurn: 1, lastTurn: SLICE_TURNS + 5, isLast: true });
    await update(draftOf([chapter(1, SLICE_TURNS + 5)]));
    expect(pickSessionMap(center.db, false)).toBeNull();
  });

  test('a digest that adds no turn still has the map read its last turn again, which may have gone on', async () => {
    await turnsThrough(3);
    due();
    await update(draftOf([chapter(1, 3)]));
    expect(pickSessionMap(center.db, false)).toBeNull();

    due();
    const { prompt, slice } = next();
    expect(pickSessionMap(center.db, false)).toBe(key);
    expect(slice).toMatchObject({ firstTurn: 1, lastTurn: 3, isLast: true });
    expect(prompt).toContain('【回合 3】');
    expect(prompt).not.toContain('【回合 2】');
  });

  test('a digest makes the map due', async () => {
    await turnsThrough(3);
    const digest = { topics: [], decisions: [], progress: [], todos_added: [], todos_done: [], blockers: [], open_questions: [], trivial: true,
      session_state: { goal: 'g', state: 's', waiting_on: null, next: null, note: null } };
    const runner: LlmRunner = async () => ({ ...SUCCESS, structured: digest });
    await runDigest(center.db, deps, runner, nextWindow(center.db, key, 'realtime')!, { model: MODEL, force: false });

    expect(center.db.prepare('SELECT due_since, as_of_turn, backfill FROM session_maps WHERE session_key=?').get(key)).toEqual({ due_since: center.now.toISOString(), as_of_turn: 0, backfill: 0 });
    expect(pickSessionMap(center.db, false)).toBe(key);
  });

  test('an ignored session and one that used up its failures are not picked; a new digest gives it another try', async () => {
    await turnsThrough(2);
    due();
    center.db.prepare('UPDATE session_maps SET failures=? WHERE session_key=?').run(MAP_MAX_FAILURES, key);
    expect(pickSessionMap(center.db, false)).toBeNull();
    due();
    expect(pickSessionMap(center.db, false)).toBe(key);
    center.db.prepare('UPDATE sessions SET ignored=1 WHERE key=?').run(key);
    expect(pickSessionMap(center.db, false)).toBeNull();
  });

  test('a map that stopped after its failures can be given another round of tries', async () => {
    await turnsThrough(2);
    due();
    center.db.prepare('UPDATE session_maps SET failures=? WHERE session_key=?').run(MAP_MAX_FAILURES, key);
    expect(pickSessionMap(center.db, false)).toBeNull();

    expect(retryFailedMaps(center.db)).toBe(1);
    expect(pickSessionMap(center.db, false)).toBe(key);
    expect(retryFailedMaps(center.db)).toBe(0);
  });

  test('the backfill queues sessions of P0 and P1 projects first, then the newest, within its limit, and never an ignored one', async () => {
    const keys: Record<string, string> = {};
    for (const [index, id] of ['old-focus', 'new-other', 'mid-other', 'ignored'].entries()) {
      center.advance(60_000);
      await writer.snapshot([agent(id, { native_id: `${id}-native`, native_id_origin: 'runtime' })], { complete: false });
      const batch = await writer.batch(writer.batchBody(id, null, { epoch: 'epoch-1', seq: 1 }, [event(`u:${id}`, 1, { kind: 'user', turn_id: 't1' })]));
      keys[id] = String(batch.json.session_key);
      center.db.prepare('UPDATE sessions SET last_seen=? WHERE key=?').run(`2026-11-0${index + 1}T00:00:00.000Z`, keys[id]);
    }
    center.db.prepare('UPDATE sessions SET last_seen=? WHERE key=?').run('2026-11-09T00:00:00.000Z', keys['new-other']);
    center.db.prepare('UPDATE sessions SET ignored=1 WHERE key=?').run(keys.ignored);
    center.db.prepare("INSERT INTO projects (id, title, priority) VALUES ('p_1', 'focus', 'P1')").run();
    center.db.prepare("INSERT INTO contributions (id, session_key, project_id, created_at) VALUES ('c_1', ?, 'p_1', ?)").run(keys['old-focus'], center.now.toISOString());

    expect(queueMapBackfill(center.db, center.now, 2)).toBe(2);
    expect(pickSessionMap(center.db, true)).toBe(keys['old-focus']);
    center.db.prepare('UPDATE session_maps SET due_since=NULL WHERE session_key=?').run(keys['old-focus']);
    expect(pickSessionMap(center.db, true)).toBe(keys['new-other']);
    expect(pickSessionMap(center.db, false)).toBeNull();

    // Running it again resumes with the sessions not queued yet.
    expect(queueMapBackfill(center.db, center.now, 10)).toBe(1);
    expect(center.db.prepare('SELECT count(*) AS n FROM session_maps WHERE session_key=?').get(keys.ignored)).toEqual({ n: 0 });
    expect(center.db.prepare('SELECT due_since, backfill FROM session_maps WHERE session_key=?').get(keys['mid-other'])).toEqual({ due_since: center.now.toISOString(), backfill: 1 });
  });

  test('the scheduler maps a session in the tick after its digest, one call at a time', async () => {
    // Enough text for the digester to take the window without being forced.
    await turnsThrough(3, ' with details'.repeat(MIN_DIGEST_CHARS / 10));
    center.advance(DEBOUNCE_MS + 1000);
    const digest = { topics: [], decisions: [], progress: [], todos_added: [], todos_done: [], blockers: [], open_questions: [], trivial: true,
      session_state: { goal: 'g', state: 's', waiting_on: null, next: null, note: null } };
    let inFlight = 0;
    const roles: string[] = [];
    const runner: LlmRunner = async (call) => {
      expect(++inFlight).toBe(1);
      roles.push(call.tools ? 'map' : 'digest');
      if (call.tools) await call.tools[0].handler(draftOf([chapter(1, 3)]));
      inFlight -= 1;
      return call.tools ? SUCCESS : { ...SUCCESS, structured: digest };
    };
    const scheduler = new Scheduler(center.db, deps, runner, { digest: MODEL, curate: MODEL });

    expect(await scheduler.tick()).toBe('digested');
    expect(await scheduler.tick()).toBe('mapped');
    expect(await scheduler.tick()).toBe('idle');
    expect(roles).toEqual(['digest', 'map']);
    expect(map().chapters).toHaveLength(1);
  });
});

test('the map follows a session whose provider id only appears later', async () => {
  await writer.snapshot([agent('late', { native_id: null })], { complete: false });
  const first = await writer.batch(writer.batchBody('late', null, { epoch: 'epoch-1', seq: 1 }, [event('u:late', 1, { kind: 'user', turn_id: 't1' })]));
  key = String(first.json.session_key);
  due();
  await update(draftOf([chapter(1, 1)]));

  await writer.snapshot([agent('late', { native_id: 'late5678', native_id_origin: 'runtime' })], { complete: false });
  const renamed = String(center.db.prepare('SELECT merged_into FROM sessions WHERE key=?').get(key)!.merged_into);
  expect(center.db.prepare('SELECT session_key FROM session_chapters').all()).toEqual([{ session_key: renamed }]);
  expect(getSessionMap(center.db, center.now, key)).toMatchObject({ session: 's:late5678', as_of_turn: 1, chapters: [{ first_turn: 's:late5678#1' }] });
});

describe('the MCP session read', () => {
  test('leads with the map, every line ending in an address, before the turn outline', async () => {
    await turnsThrough(5);
    due();
    await update(draftOf([chapter(1, 3, { key_moments: [{ kind: 'failure', text: 'The first build failed.', turn: 2 }] }), chapter(4, 5)]));
    await turnsThrough(6);

    const [getSession] = sessionTools(center.db, deps, false);
    const lines = (await getSession.handler({ session: SHORT })).text.split('\n');

    expect(lines.slice(1, 12)).toEqual([
      '目标：Ship the feature. · s:abcd1234#1',
      '状态：Reached turn 5. · s:abcd1234#5',
      '第 1 章 · Chapter 1 to 3 · 2026-11-06T09:00:01.000Z–2026-11-06T09:00:06.000Z · s:abcd1234#1 至 s:abcd1234#3',
      '  要求：The user asked for 1. · s:abcd1234#1',
      '  结果：It ended at 3. · s:abcd1234#3',
      '  - 失败：The first build failed. · s:abcd1234#2',
      '第 2 章 · Chapter 4 to 5 · 2026-11-06T09:00:07.000Z–2026-11-06T09:00:10.000Z · 未结束 · s:abcd1234#4 至 s:abcd1234#5',
      '  要求：The user asked for 4. · s:abcd1234#4',
      '  结果：It ended at 5. · s:abcd1234#5',
      '概要截至回合 5，之后的 1 回合只在下面的大纲里 · s:abcd1234',
      '- 2026-11-06T09:00:01.000Z–2026-11-06T09:00:02.000Z · request 1 → answer 1 · 工具 0/失败 0 · s:abcd1234#1',
    ]);
  });
});

test('the map call writes in the language of its session, so a host adds no rule about the output language', async () => {
  await turnsThrough(2);
  due();
  const { calls } = await update(draftOf([chapter(1, 2)]));
  expect(calls[0].keepsSourceLanguage).toBe(true);
  expect(calls[0].system).toContain('全部文字用会话里用户自己所用的语言写');
  expect(calls[0].system).not.toContain('优先于');
});

describe('on-demand Session Map prioritization', () => {
  test('builds and incrementally updates a viewed session map immediately without waiting for digest', async () => {
    // Brand-new live turn with only a user prompt and no reply yet is skipped.
    const batch1 = await writer.batch(
      writer.batchBody('a', null, { epoch: 'epoch-1', seq: 1 }, [event('u:1', 1, { kind: 'user', turn_id: 'turn-1', text: 'start feature' })]),
    );
    key = String(batch1.json.session_key);
    expect(requestSessionMapNow(center.db, center.now, key)).toBe(false);

    // Once assistant responds, prioritizing builds Overview + chapters immediately on the next tick (even before DEBOUNCE_MS).
    await writer.batch(
      writer.batchBody('a', { epoch: 'epoch-1', seq: 1 }, { epoch: 'epoch-1', seq: 2 }, [event('a:1', 2, { turn_id: 'turn-1', text: 'implemented feature' })]),
    );
    delivered = 1;

    const firstModel = submitting(draftOf([chapter(1, 1)]));
    const s1 = new Scheduler(center.db, deps, firstModel.runner, { digest: MODEL, curate: MODEL });
    s1.prioritizeSessionMap(key);
    expect(await s1.tick()).toBe('mapped');
    expect(map()).toMatchObject({ as_of_turn: 1, chapters: [{ first_turn: `s:${SHORT}#1`, last_turn: `s:${SHORT}#1` }] });

    // Up-to-date map returns false and is a no-op.
    expect(requestSessionMapNow(center.db, center.now, key)).toBe(false);

    // New turn arrives: prioritizing refreshes immediately without waiting for digest.
    await turnsThrough(2);
    const secondModel = submitting(draftOf([chapter(1, 2)]));
    const s2 = new Scheduler(center.db, deps, secondModel.runner, { digest: MODEL, curate: MODEL });
    s2.prioritizeSessionMap(key);
    expect(await s2.tick()).toBe('mapped');
    expect(map()).toMatchObject({ as_of_turn: 2, chapters: [{ last_turn: `s:${SHORT}#2` }] });

    // Sessions that already reached MAP_MAX_FAILURES are not re-triggered merely by viewing.
    await turnsThrough(3);
    center.db.prepare('UPDATE session_maps SET due_since=?, failures=? WHERE session_key=?').run(center.now.toISOString(), MAP_MAX_FAILURES, key);
    expect(requestSessionMapNow(center.db, center.now, key)).toBe(false);
  });

  test('priorityMap preempts curation, preserves priority across 429 cooldowns, chains immediately after in-flight work, and weaves queued backfill maps before backfill digests', async () => {
    await turnsThrough(2, ' with enough content'.repeat(MIN_DIGEST_CHARS / 10));
    expect(MAP_TIMEOUT_MS).toBe(180_000);
    expect(TURN_HEADERS_TIMEOUT_MS).toBe(180_000);

    // Queue an uncurated batch that would normally run first in Auto mode.
    const createdAt = new Date(center.now.getTime() - 10 * 60_000).toISOString();
    for (let i = 0; i < 8; i++) {
      center.db.prepare(
        `INSERT INTO digests (session_key, chunk_ids, json, model, ts_start, ts_end, backfill, trivial, skipped, curated, created_at)
         VALUES (?, '[]', '{"topics":[],"decisions":[],"session_state":{"goal":"g","state":"s","waiting_on":null,"next":null,"note":null},"progress":[],"todos_added":[],"todos_done":[],"blockers":[],"open_questions":[],"trivial":false}', ?, ?, ?, 0, 0, 0, 0, ?)`,
      ).run(key, MODEL, createdAt, createdAt, createdAt);
    }

    const calls: LlmCall[] = [];
    let rateLimitFirstMap = true;
    const runner: LlmRunner = async (call) => {
      calls.push(call);
      if (call.tools?.[0]?.name === 'write_session_map') {
        expect(call.timeoutMs).toBe(MAP_TIMEOUT_MS);
        if (rateLimitFirstMap) {
          rateLimitFirstMap = false;
          return { ok: false, kind: 'rate_limit', message: '429 rate limit', durationMs: 1 };
        }
        await call.tools[0].handler(draftOf([chapter(1, 2)]));
        return SUCCESS;
      }
      return SUCCESS;
    };

    const s = new Scheduler(center.db, deps, runner, { digest: MODEL, curate: MODEL });
    s.setWeavingMode('on_demand');
    s.prioritizeSessionMap(key);

    // First attempt hits 429; key MUST stay in priorityMaps so it resumes once cooldown ends.
    expect(await s.tick()).toBe('paused');
    center.advance(120_000);
    expect(await s.tick()).toBe('mapped');
    expect(calls.filter((c) => c.tools?.[0]?.name === 'write_session_map')).toHaveLength(2);

    // In Auto mode, a newly prioritized map preempts pending curation.
    await turnsThrough(3);
    s.setWeavingMode('auto');
    s.prioritizeSessionMap(key);
    const autoCalls: string[] = [];
    const sAuto = new Scheduler(center.db, deps, async (call) => {
      autoCalls.push(call.tools?.[0]?.name === 'write_session_map' ? 'map' : call.role);
      if (call.tools?.[0]?.name === 'write_session_map') await call.tools[0].handler(draftOf([chapter(1, 3)]));
      return SUCCESS;
    }, { digest: MODEL, curate: MODEL });
    sAuto.prioritizeSessionMap(key);
    expect(await sAuto.tick()).toBe('mapped');
    expect(autoCalls).toEqual(['map']);

    // Queued backfill map runs before historical backfill digest chunks (once realtime chunks are cleared).
    center.db.prepare('UPDATE digests SET curated=1').run();
    center.db.prepare('UPDATE chunks SET digested=1 WHERE backfill=0').run();
    center.db.prepare("INSERT INTO sessions(key, lifecycle) VALUES ('codex:bf0001', 'ended')").run();
    center.db.prepare("INSERT INTO turns(session_key, n, first_key, last_key, tool_calls, tool_failures, has_user) VALUES ('codex:bf0001', 1, 'm:1', 'm:1', 0, 0, 1)").run();
    center.db.prepare(
      `INSERT INTO chunks (session_key, kind, offset_start, offset_end, ts_start, ts_end, text, backfill, digested, received_at)
       VALUES ('codex:bf0001', 'transcript', 0, 1000, ?, ?, ?, 1, 0, ?)`,
    ).run(createdAt, createdAt, 'x'.repeat(MIN_DIGEST_CHARS + 50), createdAt);
    center.db.prepare("INSERT INTO session_maps (session_key, due_since, backfill, updated_at) VALUES ('codex:bf0001', ?, 1, ?)").run(createdAt, createdAt);

    const bfOrder: string[] = [];
    const sBf = new Scheduler(center.db, deps, async (call) => {
      bfOrder.push(call.tools?.[0]?.name === 'write_session_map' ? 'map' : call.role);
      if (call.tools?.[0]?.name === 'write_session_map') await call.tools[0].handler(draftOf([chapter(1, 1)]));
      return { ...SUCCESS, structured: { topics: [], decisions: [], progress: [], todos_added: [], todos_done: [], blockers: [], open_questions: [], trivial: true, session_state: { goal: 'g', state: 's', waiting_on: null, next: null, note: null } } };
    }, { digest: MODEL, curate: MODEL });
    expect(await sBf.tick()).toBe('mapped');
    expect(bfOrder).toEqual(['map']);

    // Immediate chaining: when an in-flight curate finishes while a priority map is waiting, scheduler chains without waiting TICK_MS.
    await turnsThrough(4);
    center.db.prepare(
      `INSERT INTO digests (session_key, chunk_ids, json, model, ts_start, ts_end, backfill, trivial, skipped, curated, created_at)
       VALUES (?, '[]', '{"topics":[],"decisions":[],"session_state":{"goal":"g","state":"s","waiting_on":null,"next":null,"note":null},"progress":[],"todos_added":[],"todos_done":[],"blockers":[],"open_questions":[],"trivial":false}', ?, ?, ?, 0, 0, 0, 0, ?)`,
    ).run(key, MODEL, createdAt, createdAt, createdAt);

    let releaseCurate!: () => void;
    const chained: string[] = [];
    const sChain = new Scheduler(center.db, deps, async (call) => {
      const kind = call.tools?.[0]?.name === 'write_session_map' ? 'map' : call.role;
      chained.push(kind);
      if (kind === 'curate') {
        await new Promise<void>((resolve) => { releaseCurate = resolve; });
        return SUCCESS;
      }
      if (call.tools?.[0]?.name === 'write_session_map') await call.tools[0].handler(draftOf([chapter(1, 4)]));
      return SUCCESS;
    }, { digest: MODEL, curate: MODEL });
    sChain.start();
    try {
      const curateTick = sChain.tick();
      await new Promise((resolve) => setTimeout(resolve, 10));
      sChain.prioritizeSessionMap(key);
      releaseCurate();
      await curateTick;
      // Allow chained microtask + async map call to complete without advancing any 30s timer.
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(chained).toEqual(['curate', 'map']);
    } finally {
      await sChain.stop();
    }
  });
});

describe('session-scoped chapter topic tags and reweaveSessionMap', () => {
  test('validates tag length/format, strips brackets, lists used tags in prompt, and canonicalizes casing', async () => {
    expect(normalizeChapterTag('  【Session Map】  ')).toBe('Session Map');
    expect(normalizeChapterTag('#多机配对')).toBe('多机配对');

    const slice: MapSlice = { firstTurn: 1, lastTurn: 2, turns: [1, 2], isLast: true };
    expect(mapViolations(draftOf([chapter(1, 2, { tag: '   ' })]), slice)).toContain('第 1 个章节 没有主题标签（tag）');
    expect(mapViolations(draftOf([chapter(1, 2, { tag: '一二三四五六七八九' })]), slice)[0]).toContain(`中文最多 ${TAG_MAX_CJK_CHARS} 个字`);
    expect(mapViolations(draftOf([chapter(1, 2, { tag: 'Line1\nLine2' })]), slice)).toContain('第 1 个章节 的 tag 不能换行');

    // First update writes two chapters with distinct topics; brackets around tag are cleaned on save.
    await turnsThrough(4);
    due();
    await update(draftOf([
      chapter(1, 2, { tag: '【Session Map】' }),
      chapter(3, 4, { tag: 'Settings' }),
    ]));
    expect(map().chapters.map((c) => c.tag)).toEqual(['Session Map', 'Settings']);

    // Next update prompt feeds previously used tags in order of first appearance for strict reuse.
    await turnsThrough(6);
    due();
    const { prompt } = next();
    expect(prompt).toContain('## 本会话已使用的标签');
    expect(prompt).toContain('- Session Map\n- Settings');
    expect(prompt).toContain('- 1. [Session Map] Chapter 1 to 2');

    // Canonicalizes casing against earlier closed chapter tags (`session map` -> `Session Map`).
    await update(draftOf([
      chapter(3, 4, { tag: 'Settings' }),
      chapter(5, 6, { tag: 'session map' }),
    ]));
    expect(map().chapters.map((c) => c.tag)).toEqual(['Session Map', 'Settings', 'Session Map']);
  });

  test('reweaveSessionMap resets chapters and map cursor while leaving chapter_routes intact', async () => {
    await turnsThrough(3);
    due();
    await update(draftOf([chapter(1, 3, { tag: 'Initial' })]));
    center.db
      .prepare("INSERT INTO chapter_routes (project_id, session_key, position, signature, routed_at) VALUES ('p1', ?, 1, 'closed', ?)")
      .run(key, center.now.toISOString());

    expect(reweaveSessionMap(center.db, center.now, key)).toBe(true);
    expect(stored()).toHaveLength(0);
    expect(map()).toMatchObject({ header: null, chapters: [], as_of_turn: 0, turns: 3, turns_behind: 3 });
    expect(center.db.prepare('SELECT count(*) AS n FROM chapter_routes WHERE session_key=?').get(key)).toEqual({ n: 1 });

    // Re-running map after reweave rebuilds tagged chapters cleanly from turn 1.
    const res = await update(draftOf([chapter(1, 2, { tag: '多机配对' }), chapter(3, 3, { tag: '文档截图' })]));
    expect(res.outcome).toEqual({ status: 'mapped', asOfTurn: 3 });
    expect(map().chapters.map((c) => c.tag)).toEqual(['多机配对', '文档截图']);
  });

  test('persisted map_language switches chapter and turn-header prompt rules between auto, zh, and en', async () => {
    await turnsThrough(2);
    due();
    expect(readMapLanguage(center.db)).toBe('auto');

    const slice = mapSlice(center.db, key)!;
    const pending = [{ n: 1, lastKey: 'a:1', toolCalls: 0, toolFailures: 0 }];
    expect(buildMapPrompt(center.db, key, slice).system).toContain('用户写中文就写中文，写英文就写英文');
    expect(buildTurnHeadersPrompt(center.db, key, pending).system).toContain('跟随会话中用户使用的语言');

    expect(writeMapLanguage(center.db, 'zh')).toBe('zh');
    expect(readMapLanguage(center.db)).toBe('zh');
    expect(buildMapPrompt(center.db, key, slice).system).toContain('统一使用简体中文撰写');
    expect(buildTurnHeadersPrompt(center.db, key, pending).system).toContain('统一使用简体中文撰写');

    expect(writeMapLanguage(center.db, 'en')).toBe('en');
    expect(readMapLanguage(center.db)).toBe('en');
    expect(buildMapPrompt(center.db, key, slice).system).toContain('统一使用简洁自然的英文撰写');
    expect(buildTurnHeadersPrompt(center.db, key, pending).system).toContain('统一使用简洁自然的英文撰写');
  });

  test('per-host weaving pause skips paused hosts across maps, turn headers, backfill, on-demand views, and scheduler digests', async () => {
    await turnsThrough(2, 'x'.repeat(200));
    const hostRow = center.db.prepare('SELECT machine FROM sessions WHERE key=?').get(key) as { machine: string };
    const activeHost = hostRow.machine;
    expect(onlineHosts(center.db, center.now).has(activeHost)).toBe(true);

    // Add a second session on another host.
    center.db
      .prepare("INSERT INTO sessions(key, machine, title, lifecycle, last_seen) VALUES ('codex:second', 'mbp', 'Second host work', 'ended', ?)")
      .run(center.now.toISOString());
    center.db
      .prepare("INSERT INTO turns(session_key, n, first_key, last_key, tool_calls, tool_failures, has_user) VALUES ('codex:second', 1, 'm1', 'm1', 0, 0, 1)")
      .run();

    expect(pickTurnHeaderSession(center.db, undefined, center.now)).toBe(key);

    // Pause the primary host (`activeHost`): its maps, turn headers, backfill, on-demand view, and reweave are all skipped.
    expect(setHostWeavingPaused(center.db, activeHost, true, center.now)).toEqual([activeHost]);
    expect(readPausedWeavingHosts(center.db)).toEqual([activeHost]);
    expect(isHostWeavingPaused(center.db, activeHost)).toBe(true);
    expect(isHostWeavingPaused(center.db, 'mbp')).toBe(false);

    expect(requestSessionMapNow(center.db, center.now, key)).toBe(false);
    expect(reweaveSessionMap(center.db, center.now, key)).toBe(false);
    expect(pickTurnHeaderSession(center.db, undefined, center.now)).toBeNull();

    // Backfill queues only the unpaused host (`mbp`).
    expect(queueMapBackfill(center.db, center.now, 10)).toBe(1);
    expect(pickSessionMap(center.db, true)).toBe('codex:second');

    // Even if a due row already exists on the paused host, pickSessionMap and mapQueueProgress runnable counts skip it.
    center.db
      .prepare('INSERT INTO session_maps(session_key, due_since, backfill, updated_at) VALUES (?, ?, 0, ?)')
      .run(key, center.now.toISOString(), center.now.toISOString());
    expect(pickSessionMap(center.db, false)).toBeNull();

    const progress = mapQueueProgress(center.db, center.now);
    expect(progress.due_live).toBe(0);
    expect(progress.due_backfill).toBe(1);
    expect(progress.by_host.find((h) => h.host === activeHost)).toMatchObject({ online: true, paused: true, due: 1 });
    expect(progress.by_host.find((h) => h.host === 'mbp')).toMatchObject({ online: false, paused: false, due: 1 });

    // Scheduler skips prioritized maps AND undigested chunks on the paused host.
    center.db.prepare("UPDATE session_maps SET due_since=NULL WHERE session_key='codex:second'").run();
    const calls: string[] = [];
    const scheduler = new Scheduler(
      center.db,
      deps,
      async (call) => {
        calls.push(call.role);
        return SUCCESS;
      },
      { digest: MODEL, curate: MODEL },
    );
    scheduler.prioritizeSessionMap(key);
    expect(await scheduler.tick()).toBe('idle');
    expect(calls).toEqual([]);

    // Resuming the host immediately makes its due map and turn headers runnable again.
    expect(setHostWeavingPaused(center.db, activeHost, false, center.now)).toEqual([]);
    expect(pickSessionMap(center.db, false)).toBe(key);
    expect(pickTurnHeaderSession(center.db, undefined, center.now)).toBe(key);
    expect(mapQueueProgress(center.db, center.now).due_live).toBe(1);
  });

  test('purgeOfflineHostData deletes offline/legacy device records cleanly, updates triggers, preserves projects, and refuses online devices', async () => {
    await turnsThrough(2);
    const activeHost = (center.db.prepare('SELECT machine FROM sessions WHERE key=?').get(key) as { machine: string }).machine;

    // Online devices cannot be purged.
    expect(() => purgeOfflineHostData(center.db, activeHost, center.now)).toThrow(/online device/i);

    // Seed an offline legacy device (`legacy-box`) with sessions, turns, source_events (tool bytes + searchable user text),
    // chunks, digests, maps, chapters, turn headers, contributions, ingest_sources, machines, and a project.
    const oldTs = '2026-10-01T00:00:00.000Z';
    center.db.prepare("INSERT INTO machines(label, last_heartbeat, collector_version) VALUES ('legacy-box', ?, '0.1.0')").run(oldTs);
    center.db.prepare("INSERT INTO ingest_sources(source_id, kind, machine, collector_heartbeat) VALUES ('herdr:legacy-box', 'herdr', 'legacy-box', ?)").run(oldTs);
    center.db.prepare("INSERT INTO sessions(key, machine, title, lifecycle, last_seen) VALUES ('claude:legacy-1', 'legacy-box', 'Old work', 'ended', ?)").run(oldTs);
    center.db.prepare("INSERT INTO sessions(key, machine, title, lifecycle, merged_into) VALUES ('pending:legacy-alias', 'legacy-box', 'Alias', 'ended', 'claude:legacy-1')").run();
    center.db.prepare("INSERT INTO session_sources(source_id, external_id, session_key, lifecycle) VALUES ('herdr:legacy-box', 'ext-1', 'claude:legacy-1', 'ended')").run();
    center.db.prepare("INSERT INTO source_offsets(source_id, session_key, offset_end) VALUES ('herdr:legacy-box', 'claude:legacy-1', 100)").run();
    const userEvId = center.db.prepare(
      "INSERT INTO source_events(source_id, stream_id, event_key, content_hash, revision, session_key, kind, ts, text, disposition) VALUES ('herdr:legacy-box', 's1', 'u1', 'h1', 1, 'claude:legacy-1', 'user', ?, 'uniqueLegacyNeedleToken', 'stored')",
    ).run(oldTs).lastInsertRowid;
    center.db.prepare(
      "INSERT INTO source_events(source_id, stream_id, event_key, content_hash, revision, session_key, kind, ts, text, meta, disposition) VALUES ('herdr:legacy-box', 's1', 't1', 'h2', 1, 'claude:legacy-1', 'tool', ?, '', ?, 'stored')",
    ).run(oldTs, JSON.stringify({ tool: { name: 'bash', input: 'echo legacy', output: '0123456789'.repeat(20) } }));
    center.db.prepare("INSERT INTO turns(session_key, n, first_key, last_key, tool_calls, tool_failures, has_user) VALUES ('claude:legacy-1', 1, 'u1', 't1', 1, 0, 1)").run();
    center.db.prepare("INSERT INTO turn_items(session_key, event_key, n, first_event, latest_event) VALUES ('claude:legacy-1', 'u1', 1, ?, ?)").run(userEvId, userEvId);
    const chunkId = center.db.prepare("INSERT INTO chunks(session_key, source_id, kind, offset_start, offset_end, text, backfill) VALUES ('claude:legacy-1', 'herdr:legacy-box', 'transcript', 0, 10, 'legacy', 0)").run().lastInsertRowid;
    center.db.prepare('INSERT INTO chunk_sources(chunk_id, source_event_id) VALUES (?, ?)').run(chunkId, userEvId);
    center.db.prepare("INSERT INTO digests(session_key, json, skipped, created_at) VALUES ('claude:legacy-1', ?, 0, ?)").run(JSON.stringify({ progress: ['uniqueLegacyDigestNeedle'] }), oldTs);
    center.db.prepare("INSERT INTO session_maps(session_key, header, as_of_turn, updated_at) VALUES ('claude:legacy-1', NULL, 1, ?)").run(oldTs);
    center.db.prepare("INSERT INTO session_chapters(session_key, position, title, asked, outcome, key_moments, turn_start, turn_end, closed, updated_at) VALUES ('claude:legacy-1', 1, 'Old', '{}', '{}', '[]', 1, 1, 1, ?)").run(oldTs);
    center.db.prepare("INSERT INTO session_turn_headers(session_key, n, title, last_key, updated_at) VALUES ('claude:legacy-1', 1, 'Old turn', 't1', ?)").run(oldTs);
    center.db.prepare("INSERT INTO projects(id, title, stage, created_by, created_at) VALUES ('p_keep', 'Keep Project', 'active', 'user', ?)").run(oldTs);
    center.db.prepare("INSERT INTO contributions(id, session_key, project_id, actor, created_at) VALUES ('c_old', 'claude:legacy-1', 'p_keep', 'user', ?)").run(oldTs);
    setHostWeavingPaused(center.db, 'legacy-box', true, center.now);

    const beforeToolUsage = Number((center.db.prepare('SELECT used FROM tool_detail_usage WHERE id=1').get() as { used: number }).used);
    expect(beforeToolUsage).toBeGreaterThan(200);
    expect(center.db.prepare("SELECT count(*) AS n FROM search_index WHERE search_index MATCH 'uniqueLegacyNeedleToken'").get()).toEqual({ n: 1 });
    expect(center.db.prepare("SELECT count(*) AS n FROM search_index WHERE search_index MATCH 'uniqueLegacyDigestNeedle'").get()).toEqual({ n: 1 });

    // Offline legacy device shows up with online: false before purge.
    expect(mapQueueProgress(center.db, center.now).by_host.find((h) => h.host === 'legacy-box')).toMatchObject({ online: false, total: 1 });

    const result = purgeOfflineHostData(center.db, 'legacy-box', center.now);
    expect(result).toEqual({ host: 'legacy-box', sessionsDeleted: 2, sourcesDeleted: 1 });

    // Legacy device records, search entries, tool detail bytes, and stale pause entry are gone.
    expect(center.db.prepare("SELECT count(*) AS n FROM sessions WHERE machine='legacy-box'").get()).toEqual({ n: 0 });
    expect(center.db.prepare("SELECT count(*) AS n FROM ingest_sources WHERE machine='legacy-box'").get()).toEqual({ n: 0 });
    expect(center.db.prepare("SELECT count(*) AS n FROM machines WHERE label='legacy-box'").get()).toEqual({ n: 0 });
    expect(center.db.prepare("SELECT count(*) AS n FROM search_index WHERE search_index MATCH 'uniqueLegacyNeedleToken'").get()).toEqual({ n: 0 });
    expect(center.db.prepare("SELECT count(*) AS n FROM search_index WHERE search_index MATCH 'uniqueLegacyDigestNeedle'").get()).toEqual({ n: 0 });
    expect(Number((center.db.prepare('SELECT used FROM tool_detail_usage WHERE id=1').get() as { used: number }).used)).toBeLessThan(beforeToolUsage);
    expect(readPausedWeavingHosts(center.db)).toEqual([]);
    expect(mapQueueProgress(center.db, center.now).by_host.some((h) => h.host === 'legacy-box')).toBe(false);

    // Projects and online host sessions remain untouched.
    expect(center.db.prepare("SELECT count(*) AS n FROM projects WHERE id='p_keep'").get()).toEqual({ n: 1 });
    expect(center.db.prepare('SELECT count(*) AS n FROM sessions WHERE key=?').get(key)).toEqual({ n: 1 });
  });
});

describe('regroup long outline into coarser Level-1 chapters', () => {
  function seedChapters(count: number, turnsPerChapter = 2, lastClosed = 0): void {
    const nowIso = center.now.toISOString();
    const totalTurns = count * turnsPerChapter;
    const header = JSON.stringify({
      goal: says('Ship the multi-phase feature cleanly', 1),
      state: says(`Completed ${count} steps`, totalTurns),
      next: null,
    });
    center.db
      .prepare(
        `INSERT INTO session_maps (session_key, header, title, as_of_turn, due_since, backfill, failures, updated_at)
         VALUES (?, ?, 'Long session', ?, NULL, 0, 0, ?)
         ON CONFLICT(session_key) DO UPDATE SET header=excluded.header, title=excluded.title, as_of_turn=excluded.as_of_turn, due_since=NULL, failures=0, updated_at=excluded.updated_at`,
      )
      .run(key, header, totalTurns, nowIso);
    center.db.prepare('DELETE FROM session_chapters WHERE session_key=?').run(key);
    const insert = center.db.prepare(
      `INSERT INTO session_chapters (session_key, position, tag, title, asked, outcome, key_moments, turn_start, turn_end, closed, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (let i = 1; i <= count; i++) {
      const start = (i - 1) * turnsPerChapter + 1;
      const end = i * turnsPerChapter;
      insert.run(
        key,
        i,
        i <= count / 2 ? 'Design' : 'Rollout',
        `Step ${i}`,
        JSON.stringify(says(`Asked for step ${i}`, start)),
        JSON.stringify(says(`Finished step ${i}`, end)),
        JSON.stringify([{ kind: 'result', text: `Verified step ${i}`, turn: end }]),
        start,
        end,
        i < count || lastClosed === 1 ? 1 : 0,
        nowIso,
      );
    }
  }

  test('regroupTargetRange scales smoothly from small outlines to 100+ chapter outlines', () => {
    expect(regroupTargetRange(6)).toEqual({ min: 1, idealMin: 2, idealMax: 3, max: 3 });
    expect(regroupTargetRange(10).max).toBeLessThanOrEqual(6);
    const hundred = regroupTargetRange(100);
    expect(hundred.idealMin).toBeGreaterThanOrEqual(8);
    expect(hundred.idealMax).toBeLessThanOrEqual(16);
    expect(hundred.max).toBeLessThanOrEqual(20);
    const huge = regroupTargetRange(250);
    expect(huge.idealMax).toBeLessThanOrEqual(20);
    expect(huge.max).toBeLessThanOrEqual(24);
  });

  test('regroupViolations enforces compression cap, exact contiguous chapter coverage, and valid turn citations', () => {
    const existing: RegroupSourceChapter[] = Array.from({ length: 10 }, (_, idx) => {
      const pos = idx + 1;
      const start = idx * 2 + 1;
      const end = start + 1;
      return {
        position: pos,
        tag: 'Core',
        title: `Step ${pos}`,
        asked: says(`Ask ${pos}`, start),
        outcome: says(`Outcome ${pos}`, end),
        key_moments: [],
        turn_start: start,
        turn_end: end,
        closed: pos < 10 ? 1 : 0,
      };
    });
    const validTurns = new Set(Array.from({ length: 20 }, (_, i) => i + 1));

    const validDraft: RegroupDraft = {
      header: {
        title: 'Multi-step core work',
        goal: says('Ship core work', 1),
        state: says('All phases finished', 20),
        next: null,
      },
      chapters: [
        {
          from_chapter: 1,
          to_chapter: 4,
          tag: 'Design',
          title: 'Initial design and scaffold',
          asked: says('Design the initial flow', 1),
          outcome: says('Scaffolded core pipeline', 8),
          key_moments: [{ kind: 'decision', text: 'Chose single-pass compression', turn: 5 }],
        },
        {
          from_chapter: 5,
          to_chapter: 10,
          tag: 'Rollout',
          title: 'Build, test, and verify',
          asked: says('Implement and verify all steps', 9),
          outcome: says('Completed full verification', 20),
          key_moments: [{ kind: 'result', text: 'All tests passed', turn: 20 }],
        },
      ],
    };
    expect(regroupViolations(validDraft, existing, validTurns)).toEqual([]);

    // Rejects when too many chapters remain (exceeds target.max).
    const tooMany: RegroupDraft = {
      ...validDraft,
      chapters: existing.slice(0, 8).map((ch, idx) => ({
        from_chapter: idx + 1,
        to_chapter: idx === 7 ? 10 : idx + 1,
        tag: 'Core',
        title: ch.title,
        asked: ch.asked,
        outcome: idx === 7 ? existing[9]!.outcome : ch.outcome,
        key_moments: [],
      })),
    };
    expect(regroupViolations(tooMany, existing, validTurns).some((v) => v.includes('压缩后章节仍然过多'))).toBe(true);

    // Rejects non-contiguous ranges and out-of-range turns.
    const badRange: RegroupDraft = {
      ...validDraft,
      chapters: [
        { ...validDraft.chapters[0]!, to_chapter: 3 },
        { ...validDraft.chapters[1]!, from_chapter: 5, asked: says('Bad turn', 2) },
      ],
    };
    const violations = regroupViolations(badRange, existing, validTurns);
    expect(violations.some((v) => v.includes('from_chapter 必须是 4'))).toBe(true);
    expect(violations.some((v) => v.includes('不在有效回合 9–20 之内'))).toBe(true);
  });

  test('runRegroupSessionMap atomically compresses chapters, preserves turn headers & trailing chapters, and leaves old chapters intact on failure', async () => {
    await turnsThrough(24);
    seedChapters(12, 2, 0);
    // Seed cached Level-2 turn headers to confirm regroup leaves them completely untouched.
    const nowIso = center.now.toISOString();
    center.db
      .prepare('INSERT INTO session_turn_headers(session_key, n, title, last_key, updated_at) VALUES (?, 1, ?, ?, ?)')
      .run(key, 'Keep this turn header', 'a:1', nowIso);
    expect(canRegroupSessionMap(center.db, key)).toBe(true);

    // Failure path: rejected drafts never wipe existing chapters.
    const failRunner: LlmRunner = async (call) => {
      const tool = call.tools![0]!;
      const invalidDraft: RegroupDraft = {
        header: { title: 'Long session', goal: says('Goal', 1), state: says('State', 24), next: null },
        chapters: [
          { from_chapter: 1, to_chapter: 5, tag: 'Design', title: 'Incomplete range', asked: says('Ask', 1), outcome: says('Out', 10), key_moments: [] },
        ],
      };
      const res = await tool.handler(invalidDraft);
      expect(res.isError).toBe(true);
      return SUCCESS;
    };
    const failed = await runRegroupSessionMap(center.db, deps, failRunner, key, { model: MODEL });
    expect(failed.status).toBe('failed');
    expect(getSessionMap(center.db, center.now, key).chapters).toHaveLength(12);

    // Success path: also simulate a brand-new chapter #13 appended while the regroup LLM call is running.
    const successRunner: LlmRunner = async (call) => {
      expect(call.prompt).toContain('#12 [Rollout] Step 12');
      // Simulate turn 25 arriving + chapter 13 being appended mid-flight.
      center.db
        .prepare(
          `INSERT INTO session_chapters (session_key, position, tag, title, asked, outcome, key_moments, turn_start, turn_end, closed, updated_at)
           VALUES (?, 13, 'Followup', 'Mid-flight chapter', ?, ?, '[]', 25, 25, 0, ?)`,
        )
        .run(key, JSON.stringify(says('New ask', 25)), JSON.stringify(says('New out', 25)), nowIso);

      const tool = call.tools![0]!;
      const draft: RegroupDraft = {
        header: { title: 'Consolidated work', goal: says('Ship feature', 1), state: says('Phase 3 complete', 24), next: null },
        chapters: [
          { from_chapter: 1, to_chapter: 4, tag: 'Design', title: 'Architecture & planning', asked: says('Plan architecture', 1), outcome: says('Design approved', 8), key_moments: [{ kind: 'decision', text: 'Selected schema', turn: 6 }] },
          { from_chapter: 5, to_chapter: 8, tag: 'design', title: 'Core implementation', asked: says('Build core', 9), outcome: says('Core implemented', 16), key_moments: [] },
          { from_chapter: 9, to_chapter: 12, tag: 'Rollout', title: 'Testing & rollout', asked: says('Verify rollout', 17), outcome: says('Rollout ready', 24), key_moments: [{ kind: 'result', text: 'Green suite', turn: 24 }] },
        ],
      };
      const res = await tool.handler(draft);
      expect(res.isError).toBeFalsy();
      return SUCCESS;
    };

    const ok = await runRegroupSessionMap(center.db, deps, successRunner, key, { model: MODEL });
    expect(ok).toEqual({ status: 'regrouped', fromCount: 12, toCount: 4 });

    const map = getSessionMap(center.db, center.now, key);
    expect(map.chapters.map((c) => [c.position, c.tag, c.title, c.first_turn, c.last_turn, c.closed])).toEqual([
      [1, 'Design', 'Architecture & planning', `s:${SHORT}#1`, `s:${SHORT}#8`, true],
      [2, 'Design', 'Core implementation', `s:${SHORT}#9`, `s:${SHORT}#16`, true],
      [3, 'Rollout', 'Testing & rollout', `s:${SHORT}#17`, `s:${SHORT}#24`, true],
      [4, 'Followup', 'Mid-flight chapter', `s:${SHORT}#25`, `s:${SHORT}#25`, false],
    ]);
    // Cached Level-2 turn header stayed intact!
    expect(center.db.prepare('SELECT title FROM session_turn_headers WHERE session_key=? AND n=1').get(key)).toEqual({ title: 'Keep this turn header' });
  });

  test('Scheduler prioritizes regroup in on_demand mode and records non-pausing errors without poisoning session_maps.failures', async () => {
    await turnsThrough(12);
    seedChapters(REGROUP_MIN_CHAPTERS, 2, 0);

    // 1) Failure does not increment session_maps.failures and surfaces in activity().regroupErrors.
    const errScheduler = new Scheduler(
      center.db,
      deps,
      async () => ({ ok: false, kind: 'other', message: 'provider timeout', usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0 }, costUsd: 0, durationMs: 1 }),
      { digest: MODEL, curate: MODEL },
    );
    errScheduler.setWeavingMode('on_demand');
    expect(errScheduler.prioritizeRegroupSessionMap(key)).toBe(true);
    expect(errScheduler.activity().pendingRegroupKeys).toContain(key);
    expect(await errScheduler.tick()).toBe('skipped');
    expect(errScheduler.activity().regroupErrors?.[key]).toContain('provider timeout');
    expect(center.db.prepare('SELECT failures FROM session_maps WHERE session_key=?').get(key)).toEqual({ failures: 0 });
    expect(getSessionMap(center.db, center.now, key).chapters).toHaveLength(REGROUP_MIN_CHAPTERS);

    // 2) Re-queuing clears the error and succeeds on the next tick.
    const okScheduler = new Scheduler(
      center.db,
      deps,
      async (call) => {
        const tool = call.tools![0]!;
        await tool.handler({
          header: { title: 'Compressed map', goal: says('Finish feature', 1), state: says('Done', 12), next: null },
          chapters: [
            { from_chapter: 1, to_chapter: 3, tag: 'Design', title: 'Phase 1', asked: says('Start phase 1', 1), outcome: says('Finished phase 1', 6), key_moments: [] },
            { from_chapter: 4, to_chapter: 6, tag: 'Rollout', title: 'Phase 2', asked: says('Start phase 2', 7), outcome: says('Finished phase 2', 12), key_moments: [] },
          ],
        } satisfies RegroupDraft);
        return SUCCESS;
      },
      { digest: MODEL, curate: MODEL },
    );
    okScheduler.setWeavingMode('on_demand');
    expect(okScheduler.prioritizeRegroupSessionMap(key)).toBe(true);
    expect(await okScheduler.tick()).toBe('mapped');
    expect(okScheduler.activity().pendingRegroupKeys).toBeUndefined();
    expect(getSessionMap(center.db, center.now, key).chapters).toHaveLength(2);
    expect(buildRegroupPrompt(center.db, key, []).prompt).toContain('当前一级章节数：0');
  });
});
