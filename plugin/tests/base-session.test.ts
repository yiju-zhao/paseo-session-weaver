import { expect, test } from 'vitest';

import { collectHostCounts, hostColor, matchesHostFilter, toggleHostSelection } from '../client/base/host-model.ts';
import { addressLabel, citedRange, sessionOf } from '../client/base/record-model.ts';
import {
  advanceRegroup, advanceReweave, CHAPTER_TAG_PALETTE, chaptersSignature, chapterTopicOf, collectChapterTopics,
  filterChaptersByTopic, groupByTurn, IDLE_REGROUP_STATE, IDLE_REWEAVE_STATE, liveRoadmapChildren, normalizeTopicKey,
  railDotOpacity, railTitleOpacity, REGROUP_RECOMMEND_CHAPTERS, REGROUP_UI_MIN_CHAPTERS, REWEAVE_TIMEOUT_MS,
  reweaveNoteOf, roadmapChildren, shortTurnSpan, shouldHighlightRegroup, shouldShowRegroupButton, stamp, startRegroup,
  startReweave, summarizeSessionMapWeaving, timeSpan, turnOf, turnSpan, type MapChapter, type SessionNode,
} from '../client/base/session-map-model.ts';
import { createFakeBase } from '../preview/fake-base.ts';
import { baseMapQueue, baseSessionMap } from '../shared/base.ts';
import { boardSessionMaps } from '../shared/base.ts';

const CLOCK = new Date('2026-12-01T09:30:00Z');
// Built from local parts, so the expected text holds in any time zone.
const local = (month: number, day: number, hours: number, minutes: number, year = 2026): string => new Date(year, month - 1, day, hours, minutes).toISOString();
const NOW = new Date(2026, 11, 1, 9, 30).getTime();

test('a moment is written as the mockups write it, with the year only when it is not this one', () => {
  expect(stamp(local(11, 28, 9, 15), NOW)).toBe('28 Nov 09:15');
  expect(stamp(local(12, 30, 23, 5, 2025), NOW)).toBe('30 Dec 2025 23:05');
});

test('a chapter runs from its first time to its last, the day written once, and to now while open', () => {
  expect(timeSpan(local(11, 28, 9, 15), local(11, 28, 17, 30), false, NOW)).toBe('28 Nov 09:15–17:30');
  expect(timeSpan(local(11, 22, 11, 5), local(11, 24, 16, 20), false, NOW)).toBe('22 Nov 11:05–24 Nov 16:20');
  expect(timeSpan(local(11, 30, 9, 40), null, true, NOW)).toBe('30 Nov 09:40–now');
  expect(timeSpan(local(11, 30, 9, 40), null, false, NOW)).toBe('30 Nov 09:40');
  expect(timeSpan(local(12, 1, 8, 52), local(12, 1, 8, 52), false, NOW)).toBe('1 Dec 08:52');
  expect(timeSpan(null, null, true, NOW)).toBeNull();
});

test('a chapter names its turns, and a turn address its number whatever host or item it carries', () => {
  expect(turnSpan('s:ab12#40', 's:ab12#52')).toBe('turns 40–52');
  expect(turnSpan('s:ab12#9', 's:ab12#9')).toBe('turn 9');
  expect(shortTurnSpan('s:ab12#40', 's:ab12#52')).toBe('t40–52');
  expect(shortTurnSpan('s:ab12#9', 's:ab12#9')).toBe('t9');
  expect([turnOf('s:ab12#44'), turnOf('s:ab12@studio.lan#44.2')]).toEqual([44, 44]);
});

test('the lines an excerpt address cites are found when the excerpt holds them, and said to be missing when it does not', () => {
  expect(citedRange('chunk:12', 30)).toBeUndefined();
  expect(citedRange('chunk:12#L14-L16', 30)).toEqual({ first: 14, last: 16 });
  expect(citedRange('chunk:12#L7', 30)).toEqual({ first: 7, last: 7 });
  expect(citedRange('chunk:12#L29-L31', 30)).toBeNull();
  expect(citedRange('chunk:12#L5-L3', 30)).toBeNull();
});

test('a record names its session by its address when it can, else by what the record says', () => {
  expect(sessionOf('s:ab12@studio#c3', 's:ab12@studio')).toBe('s:ab12@studio');
  expect(sessionOf('s:ab12#7.3', null)).toBe('s:ab12');
  expect(sessionOf('chunk:12#L3', { short_id: 'ab12' })).toBe('s:ab12');
  expect(sessionOf('event:5001', null)).toBeNull();
});

test('a source list names a session\'s addresses by what they are, and leaves any other address as it is', () => {
  expect(['s:ab12#c2', 's:ab12@studio#14', 's:ab12#14.3', 'chunk:12#L3', 's:ab12'].map(addressLabel)).toEqual(['Chapter 2', 'Turn 14', 'Turn 14 · item 3', 'chunk:12#L3', 's:ab12']);
});

test('the preview answers a map by agent with its projects and agent, an agent it does not know with null', async () => {
  const fake = createFakeBase(CLOCK);
  const read = async (input: object) => baseSessionMap.output.parse(await fake.invoke(baseSessionMap.name, input));
  const known = await read({ agentId: 'agent-daa66d13', serverId: 'preview-host' });
  expect('value' in known && known.value && [known.value.title, known.value.projects.map((project) => project.title), known.value.agent, known.value.chapters.length, known.value.turns_behind])
    .toEqual(['Relay replay ordering', ['Tidewater offline sync'], { agentId: 'agent-daa66d13', serverId: 'preview-host' }, 10, 2]);
  expect(await read({ agentId: 'agent-unknown', serverId: 'preview-host' })).toEqual({ value: null });
});

test('the preview queues backfills and retries as the server counts them', async () => {
  const fake = createFakeBase(CLOCK);
  const run = async (input: object) => boardSessionMaps.output.parse(await fake.invoke(boardSessionMaps.name, input));
  expect(await run({ action: 'backfill', limit: 50 })).toEqual({ changed: 40, due: 43, stopped: 1, unmapped: 0 });
  expect(await run({ action: 'retry' })).toEqual({ changed: 1, due: 43, stopped: 0, unmapped: 0 });
  expect(baseMapQueue.output.parse(await fake.invoke(baseMapQueue.name, {}))).toEqual({ value: { due: 43, stopped: 0, unmapped: 0 } });
});

const sampleChapter = (
  position: number,
  title: string,
  moments: MapChapter['key_moments'],
  asked = `Asked in chapter ${position}`,
  outcome = `Ended chapter ${position}`,
): MapChapter => ({
  position,
  title,
  asked: { text: asked },
  outcome: { text: outcome },
  key_moments: moments,
  first_turn: `s:ab12#${position * 5 - 4}`,
  last_turn: `s:ab12#${position * 5}`,
  closed: true,
});

test('roadmap Level-2 nodes prefer server-extracted item nodes with direct match needles and fall back cleanly', () => {
  const chapter = sampleChapter(3, 'Same-turn moments', [
    { kind: 'failure', text: '  Memory spike on 50k input  ', turn: 's:ab12#12' },
    { kind: 'decision', text: 'Page in chunks of 500', turn: 's:ab12#12' },
    { kind: 'result', text: '   ', turn: 's:ab12#14' },
  ]);

  const extracted: SessionNode[] = [
    { key: 'n:12.1', chapter: 3, kind: 'user', text: 'Investigate memory spike', turn: 12, address: 's:ab12#12.1', match_texts: ['Investigate memory spike'] },
    { key: 'n:12.9', chapter: 3, kind: 'tool', status: 'failed', text: 'Failed: npm test', turn: 12, address: 's:ab12#12.9', match_texts: ['npm test'] },
    { key: 'n:12.24', chapter: 3, kind: 'output', text: 'Switched to streaming pages of 500', turn: 12, address: 's:ab12#12.24', match_texts: ['Switched to streaming pages of 500'] },
    { key: 'n:15.1', chapter: null, kind: 'user', text: 'Live follow-up', turn: 15, address: 's:ab12#15.1', match_texts: ['Live follow-up'] },
  ];

  expect(roadmapChildren(chapter, extracted)).toEqual([
    { key: 'n:12.1', kind: 'user', text: 'Investigate memory spike', turn: 12, address: 's:ab12#12.1', matchTexts: ['Investigate memory spike'] },
    { key: 'n:12.9', kind: 'tool', status: 'failed', text: 'Failed: npm test', turn: 12, address: 's:ab12#12.9', matchTexts: ['npm test'] },
    { key: 'n:12.24', kind: 'output', text: 'Switched to streaming pages of 500', turn: 12, address: 's:ab12#12.24', matchTexts: ['Switched to streaming pages of 500'] },
  ]);
  expect(liveRoadmapChildren(extracted)).toEqual([
    { key: 'n:15.1', kind: 'user', text: 'Live follow-up', turn: 15, address: 's:ab12#15.1', matchTexts: ['Live follow-up'] },
  ]);

  expect(roadmapChildren(chapter)).toEqual([
    { key: '3/0', kind: 'tool', status: 'failed', text: 'Memory spike on 50k input', turn: 12, address: 's:ab12#12', matchTexts: [] },
    { key: '3/1', kind: 'output', text: 'Page in chunks of 500', turn: 12, address: 's:ab12#12', matchTexts: [] },
  ]);
});

test('chapters with no key moments fall back to one Level-2 summary node preferring outcome over asked', () => {
  expect(roadmapChildren(sampleChapter(2, 'Quiet middle', [], 'Check skew', 'Not the cause.'))).toEqual([
    { key: '2/summary', kind: 'summary', text: 'Not the cause.', turn: 10, address: 's:ab12#10', matchTexts: [] },
  ]);
  expect(roadmapChildren(sampleChapter(4, 'Asked only', [], '  Check skew  ', '   '))).toEqual([
    { key: '4/summary', kind: 'summary', text: 'Check skew', turn: 16, address: 's:ab12#16', matchTexts: [] },
  ]);
  expect(roadmapChildren(sampleChapter(5, 'Empty', [], ' ', ''))).toEqual([]);
});

test('the long preview session produces a clean 2-level roadmap with direct item/turn addresses on every chapter', async () => {
  const fake = createFakeBase(CLOCK);
  const res = baseSessionMap.output.parse(await fake.invoke(baseSessionMap.name, { agentId: 'agent-daa66d13', serverId: 'preview-host' }));
  expect('value' in res && res.value !== null).toBe(true);
  if (!('value' in res) || res.value === null) return;
  const childCounts = res.value.chapters.map((chapter) => roadmapChildren(chapter, res.value!.nodes).length);
  expect(childCounts.every((count) => count >= 1)).toBe(true);
  const allChildren = res.value.chapters.flatMap((chapter) => roadmapChildren(chapter, res.value!.nodes));
  expect(allChildren.length).toBeGreaterThanOrEqual(28);
  expect(allChildren.every((child) => child.address.startsWith('s:') && child.address.includes('#') && Number.isFinite(child.turn))).toBe(true);
});

test('groupByTurn prefers LLM turn headers with prompt fallback and railDotOpacity fades smoothly', () => {
  const children = [
    { key: 'n:8.1', kind: 'user' as const, text: 'Optimize map and settings', turn: 8, address: 's:ab12#8.1', matchTexts: [] },
    { key: 'n:8.11', kind: 'subagent' as const, text: 'Subagents (2) · Map, Settings', turn: 8, address: 's:ab12#8.11', matchTexts: [] },
    { key: 'n:8.118', kind: 'output' as const, text: 'Done and reloaded', turn: 8, address: 's:ab12#8.118', matchTexts: [] },
    { key: 'n:9.12', kind: 'output' as const, text: 'Autonomous milestone output', turn: 9, address: 's:ab12#9.12', matchTexts: [] },
  ];
  const groups = groupByTurn(children, [{ turn: 8, title: 'Redesign Session Map & Settings via parallel subagents' }]);
  expect(groups.map((g) => [g.key, g.turn, g.title, g.items.length])).toEqual([
    ['turn/8', 8, 'Redesign Session Map & Settings via parallel subagents', 3],
    ['turn/9', 9, 'Autonomous milestone output', 1],
  ]);

  const fallbackGroups = groupByTurn(children);
  expect(fallbackGroups[0]?.title).toBe('Optimize map and settings');

  expect([0, 1, 2, 3, 4].map((i) => railDotOpacity(i, 5))).toEqual([0.2, 0.41, 0.61, 0.82, 1]);
  expect(railDotOpacity(0, 1)).toBe(1);
  expect([railDotOpacity(0, 2), railDotOpacity(1, 2)]).toEqual([0.72, 1]);

  expect([0, 1, 2, 3, 4].map((i) => railTitleOpacity(i, 5))).toEqual([0.38, 0.55, 0.71, 0.88, 1]);
  expect(railTitleOpacity(0, 1)).toBe(1);
  expect([railTitleOpacity(0, 2), railTitleOpacity(1, 2)]).toEqual([0.78, 1]);
});

test('groupByTurn ignores blank turn headers and falls back through user, output, then first item', () => {
  const children = [
    { key: 'n:1.1', kind: 'tool' as const, text: 'Ran vitest', turn: 1, address: 's:ab12#1.1', matchTexts: [] },
    { key: 'n:2.1', kind: 'tool' as const, text: 'Read file', turn: 2, address: 's:ab12#2.1', matchTexts: [] },
    { key: 'n:2.2', kind: 'output' as const, text: 'Explained root cause', turn: 2, address: 's:ab12#2.2', matchTexts: [] },
  ];
  const groups = groupByTurn(children, [
    { turn: 1, title: '   ' },
    { turn: 2, title: '' },
  ]);
  expect(groups.map((g) => [g.turn, g.title])).toEqual([
    [1, 'Ran vitest'],
    [2, 'Explained root cause'],
  ]);
});

test('host color assignment is stable and multi-select host filtering works cleanly', () => {
  expect(hostColor('mac-mini')).toBe(hostColor('MAC-MINI'));
  expect(new Set(['mac-mini', 'gx10-090e', 'gx10-c757', 'mbp', 'laptop'].map(hostColor)).size).toBe(5);

  const items = [
    { id: '1', hosts: ['mac-mini', 'gx10-090e'] },
    { id: '2', hosts: ['gx10-090e'] },
    { id: '3', hosts: ['mbp'] },
    { id: '4', hosts: [] },
  ];
  expect(collectHostCounts(items).map(({ host, count }) => [host, count])).toEqual([
    ['gx10-090e', 2],
    ['mac-mini', 1],
    ['mbp', 1],
  ]);

  let selected: string[] = [];
  selected = toggleHostSelection(selected, 'mac-mini');
  expect(selected).toEqual(['mac-mini']);
  selected = toggleHostSelection(selected, 'mbp');
  expect(selected).toEqual(['mac-mini', 'mbp']);
  expect(items.filter((i) => matchesHostFilter(i.hosts, selected)).map((i) => i.id)).toEqual(['1', '3']);

  selected = toggleHostSelection(selected, 'mac-mini');
  expect(selected).toEqual(['mbp']);
  expect(items.filter((i) => matchesHostFilter(i.hosts, [])).map((i) => i.id)).toEqual(['1', '2', '3', '4']);
});

test('session-scoped chapter topics preserve first-appearance colors, wrap palette cleanly, and filter deterministically', async () => {
  expect(normalizeTopicKey(undefined)).toBeNull();
  expect(normalizeTopicKey('   ')).toBeNull();
  expect(normalizeTopicKey('  Session Map  ')).toBe('session map');

  const topics = collectChapterTopics([
    { tag: 'Session Map' },
    { tag: 'Settings' },
    { tag: 'session map' },
    { tag: null },
    { tag: '   ' },
    { tag: 'Docs & Media' },
  ]);
  expect(topics).toEqual([
    { key: 'session map', label: 'Session Map', color: CHAPTER_TAG_PALETTE[0], count: 2 },
    { key: 'settings', label: 'Settings', color: CHAPTER_TAG_PALETTE[1], count: 1 },
    { key: 'docs & media', label: 'Docs & Media', color: CHAPTER_TAG_PALETTE[2], count: 1 },
  ]);
  expect(chapterTopicOf('SESSION MAP', topics)?.color).toBe(CHAPTER_TAG_PALETTE[0]);
  expect(chapterTopicOf(null, topics)).toBeUndefined();

  // Palette wraps deterministically once a session has more distinct topics than palette slots.
  const manyTopics = collectChapterTopics(
    Array.from({ length: CHAPTER_TAG_PALETTE.length + 2 }, (_, idx) => ({ tag: `Topic ${idx}` })),
  );
  expect(manyTopics[CHAPTER_TAG_PALETTE.length]?.color).toBe(CHAPTER_TAG_PALETTE[0]);
  expect(manyTopics[CHAPTER_TAG_PALETTE.length + 1]?.color).toBe(CHAPTER_TAG_PALETTE[1]);

  const groups = [
    { chapter: { position: 1, tag: 'Session Map' } },
    { chapter: { position: 2, tag: 'Settings' } },
    { chapter: { position: 3, tag: 'session map' } },
    { chapter: { position: 4, tag: null } },
  ];
  expect(filterChaptersByTopic(groups, null)).toBe(groups);
  expect(filterChaptersByTopic(groups, 'session map').map((g) => g.chapter.position)).toEqual([1, 3]);
  expect(filterChaptersByTopic(groups, 'nonexistent')).toEqual([]);

  const fake = createFakeBase(CLOCK);
  const res = boardSessionMaps.output.parse(await fake.invoke(boardSessionMaps.name, { action: 'reweave', session: 's:daa66d13' }));
  expect(res.changed).toBe(1);
  const langRes = boardSessionMaps.output.parse(await fake.invoke(boardSessionMaps.name, { action: 'set_language', language: 'zh' }));
  expect(langRes.mapLanguage).toBe('zh');
});

test('pure reweave state machine tracks paused, empty-wipe completion, signature-change completion, and timeout', () => {
  const initialChapters = [
    { position: 1, tag: 'Auth', title: 'Investigate login failure', last_turn: 's:ab12#4' },
    { position: 2, tag: null, title: 'Fix token refresh', last_turn: 's:ab12#9' },
  ];
  const baseline = chaptersSignature(initialChapters);
  expect(baseline).toBe('1:Auth:Investigate login failure:s:ab12#4|2::Fix token refresh:s:ab12#9');
  expect(reweaveNoteOf(IDLE_REWEAVE_STATE)).toBeNull();

  // Paused weaving mode records paused note and does not auto-clear on chapter updates.
  const paused = startReweave('paused', baseline, 1000);
  expect(paused).toEqual({ status: 'paused' });
  expect(reweaveNoteOf(paused)).toBe('paused');
  expect(advanceReweave(paused, [], 5000)).toBe(paused);

  // Active weaving stays identical in reference while chapters have not changed yet.
  const weaving = startReweave('auto', baseline, 1000);
  expect(reweaveNoteOf(weaving)).toBe('weaving');
  expect(advanceReweave(weaving, initialChapters, 4500)).toBe(weaving);

  // Path A: server clears old chapters first, then writes rebuilt chapters (even with same signature).
  const afterWipe = advanceReweave(weaving, [], 5000);
  expect(afterWipe).toEqual({ status: 'weaving', baselineSignature: baseline, sawEmpty: true, startedAt: 1000 });
  expect(advanceReweave(afterWipe, [], 8500)).toBe(afterWipe);
  expect(advanceReweave(afterWipe, initialChapters, 9000)).toBe(IDLE_REWEAVE_STATE);

  // Path B: chapters change directly without ever observing an empty intermediate state.
  const updatedChapters = [
    { position: 1, tag: 'Auth', title: 'Root cause & token refresh fix', last_turn: 's:ab12#9' },
  ];
  expect(advanceReweave(weaving, updatedChapters, 6000)).toBe(IDLE_REWEAVE_STATE);

  // Path C: stalled or identical rebuild without empty wipe times out cleanly instead of polling forever.
  expect(advanceReweave(weaving, initialChapters, 1000 + REWEAVE_TIMEOUT_MS - 1)).toBe(weaving);
  expect(advanceReweave(weaving, initialChapters, 1000 + REWEAVE_TIMEOUT_MS)).toBe(IDLE_REWEAVE_STATE);
});

test('summarizeSessionMapWeaving maps every server weaving state to an actionable status notice', () => {
  const emptyChapters = [] as never[];
  const oneChapter = [{}] as never[];

  expect(summarizeSessionMapWeaving({ chapters: oneChapter, turns: 4, weaving: { state: 'ready' } }, CLOCK)).toBeNull();
  expect(summarizeSessionMapWeaving({ chapters: oneChapter, turns: 4 }, CLOCK)).toBeNull();

  const weaving = summarizeSessionMapWeaving({ chapters: emptyChapters, turns: 4, weaving: { state: 'weaving' } }, CLOCK);
  expect(weaving).toMatchObject({ state: 'weaving', tone: 'accent', shouldPoll: true });

  const queuedAhead = summarizeSessionMapWeaving({ chapters: emptyChapters, turns: 4, weaving: { state: 'queued', ahead: 1 } }, CLOCK);
  expect(queuedAhead).toMatchObject({ state: 'queued', tone: 'accent', shouldPoll: true });
  expect(queuedAhead?.detail).toContain('Finishing the current analysis call');

  const disabled = summarizeSessionMapWeaving({ chapters: emptyChapters, turns: 4, weaving: { state: 'model_disabled' } }, CLOCK);
  expect(disabled).toMatchObject({ state: 'model_disabled', tone: 'warning', shouldPoll: false, action: { kind: 'open_models' } });

  const paused = summarizeSessionMapWeaving({ chapters: emptyChapters, turns: 4, weaving: { state: 'paused' } }, CLOCK);
  expect(paused).toMatchObject({ state: 'paused', tone: 'warning', shouldPoll: false, action: { kind: 'resume' } });

  const hostPaused = summarizeSessionMapWeaving({ chapters: emptyChapters, turns: 4, weaving: { state: 'paused', reason: 'host:gx10-090e' } }, CLOCK);
  expect(hostPaused).toMatchObject({
    state: 'paused',
    tone: 'warning',
    title: 'Weaving paused for gx10-090e',
    pausedHost: 'gx10-090e',
    shouldPoll: false,
    action: { kind: 'resume_host', label: 'Resume device' },
  });

  const cooling = summarizeSessionMapWeaving({
    chapters: emptyChapters,
    turns: 4,
    weaving: { state: 'cooling_down', paused_until: '2026-12-01T09:35:00Z', reason: '限流（429），2026-12-01T09:35:00Z 恢复' },
  }, CLOCK);
  expect(cooling).toMatchObject({ state: 'cooling_down', tone: 'warning', shouldPoll: true, action: { kind: 'resume' } });
  expect(cooling?.detail).toContain('Rate limited (429)');

  const failedEmpty = summarizeSessionMapWeaving({
    chapters: emptyChapters,
    turns: 4,
    weaving: { state: 'failed', failures: 3, last_error: 'Worker timed out' },
  }, CLOCK);
  expect(failedEmpty).toMatchObject({ state: 'failed', tone: 'warning', shouldPoll: false, action: { kind: 'weave', label: 'Retry' } });
  expect(failedEmpty?.detail).toContain('Worker timed out');

  const failedWithChapters = summarizeSessionMapWeaving({
    chapters: oneChapter,
    turns: 6,
    weaving: { state: 'failed', failures: 3 },
  }, CLOCK);
  expect(failedWithChapters?.action).toEqual({ kind: 'retry', label: 'Retry' });

  const unloaded = summarizeSessionMapWeaving({ chapters: emptyChapters, turns: 0, weaving: { state: 'unloaded' } }, CLOCK);
  expect(unloaded).toMatchObject({ state: 'unloaded', tone: 'muted', shouldPoll: false, action: { kind: 'open_sync' } });

  const waiting = summarizeSessionMapWeaving({ chapters: emptyChapters, turns: 1, weaving: { state: 'waiting_turn' } }, CLOCK);
  expect(waiting).toMatchObject({ state: 'waiting_turn', tone: 'muted', shouldPoll: true });
  expect(summarizeSessionMapWeaving({ chapters: oneChapter, turns: 2, weaving: { state: 'waiting_turn' } }, CLOCK)).toBeNull();
});

test('pure regroup state machine tracks thresholds, compression completion, failure stop, timeout, and preview RPC', async () => {
  expect(shouldShowRegroupButton(REGROUP_UI_MIN_CHAPTERS - 1)).toBe(false);
  expect(shouldShowRegroupButton(REGROUP_UI_MIN_CHAPTERS)).toBe(true);
  expect(shouldHighlightRegroup(REGROUP_RECOMMEND_CHAPTERS - 1)).toBe(false);
  expect(shouldHighlightRegroup(REGROUP_RECOMMEND_CHAPTERS)).toBe(true);

  const initialChapters = Array.from({ length: 12 }, (_, idx) => ({
    position: idx + 1,
    tag: 'Core',
    title: `Step ${idx + 1}`,
    last_turn: `s:ab12#${(idx + 1) * 2}`,
  }));
  const baseline = chaptersSignature(initialChapters);

  expect(startRegroup('paused', baseline, 12, 1000)).toEqual({ status: 'paused' });
  const active = startRegroup('auto', baseline, 12, 1000);
  expect(active).toEqual({ status: 'regrouping', baselineSignature: baseline, baselineCount: 12, startedAt: 1000 });
  // Stays active while unchanged.
  expect(advanceRegroup(active, initialChapters, 4000, 'weaving')).toBe(active);
  // Stops spinning immediately when server reports a regroup failure.
  expect(advanceRegroup(active, initialChapters, 5000, 'failed')).toBe(IDLE_REGROUP_STATE);
  // Times out cleanly when stalled.
  expect(advanceRegroup(active, initialChapters, 1000 + REWEAVE_TIMEOUT_MS)).toBe(IDLE_REGROUP_STATE);
  // Transitions to done with fromCount -> toCount once fewer chapters arrive.
  const compressed = [
    { position: 1, tag: 'Core', title: 'Phase 1', last_turn: 's:ab12#12' },
    { position: 2, tag: 'Core', title: 'Phase 2', last_turn: 's:ab12#24' },
  ];
  expect(advanceRegroup(active, compressed, 6000, 'ready')).toEqual({ status: 'done', fromCount: 12, toCount: 2 });

  const fake = createFakeBase(CLOCK);
  const res = boardSessionMaps.output.parse(await fake.invoke(boardSessionMaps.name, { action: 'regroup', session: 's:daa66d13' }));
  expect(res.changed).toBe(1);
});
