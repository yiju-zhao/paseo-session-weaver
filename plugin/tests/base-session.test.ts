import { expect, test } from 'vitest';

import { collectHostCounts, hostColor, matchesHostFilter, toggleHostSelection } from '../client/base/host-model.ts';
import {
  computeFloatingThumb, FLOATING_SCROLL_INSET, FLOATING_SCROLL_MIN_THUMB, scrollTopForThumbDelta,
  scrollTopForTrackPress,
} from '../client/base/layout.ts';
import { addressLabel, citedRange, sessionOf } from '../client/base/record-model.ts';
import {
  advanceRegroup, advanceReweave, buildKeyTimeline, buildThreadMinimap, buildTopicTree, CHAPTER_TAG_PALETTE,
  chapterKeyMoments, chapterOutcomeAnchor, chaptersSignature, chapterTopicOf, collectChapterTopics,
  collectMomentCounts, collectResourceCounts, collectSessionAttention, defaultOpenKeyChapters,
  defaultOpenTopicBranches, filterChaptersByTopic, filterKeyTimelineBySearch, filterResourcesByKind,
  filterResourcesBySearch, filterResourcesByTopic, formatMapMetricsSummary, groupByTurn, IDLE_REGROUP_STATE,
  IDLE_REWEAVE_STATE, liveRoadmapChildren, localFileLinkTarget, normalizeSearchQuery, normalizeTopicKey,
  REGROUP_RECOMMEND_CHAPTERS, REGROUP_UI_MIN_CHAPTERS, resolveOutlineViewMode, REWEAVE_TIMEOUT_MS, reweaveNoteOf,
  roadmapChildren, shortTurnSpan, shouldHighlightRegroup, shouldShowRegroupButton, stamp, startRegroup, startReweave,
  summarizeSessionMapWeaving, timeSpan, turnOf, turnSpan, UNTAGGED_TOPIC_KEY, UNTAGGED_TOPIC_LABEL,
  type MapChapter, type SessionNode, type SessionResource,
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

test('groupByTurn prefers LLM turn headers with user prompt fallback', () => {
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

test('signal-first Key moments model anchors moments to model replies, folds routine chapters, and picks smart defaults', () => {
  const ch1 = {
    ...sampleChapter(1, 'Initial architecture', [
      { kind: 'decision', text: 'Use single-host SQLite pull as source of truth', turn: 's:ab12#3' },
      { kind: 'failure', text: 'TLS cert mismatch on self-signed host', turn: 's:ab12#4' },
      { kind: 'result', text: '   ', turn: 's:ab12#5' },
    ]),
    outcome: { text: 'Architecture locked with TLS pinning', sources: ['s:ab12#5'] },
  };
  const ch2 = { ...sampleChapter(2, 'Lint & format cleanup', []), outcome: { text: 'Formatted 4 files', sources: ['s:ab12#10'] } };
  const ch3 = { ...sampleChapter(3, 'Bump patch version', []), outcome: { text: 'Bumped package.json', sources: ['s:ab12#15'] } };
  const ch4 = {
    ...sampleChapter(4, 'Pivot to streaming diff', [
      { kind: 'pivot', text: 'Switched from full snapshot to incremental diff', turn: 's:ab12#18' },
      { kind: 'result', text: 'Reduced sync payload by 84%', turn: 's:ab12#20' },
    ]),
    outcome: { text: 'Incremental diff shipped', sources: ['s:ab12#20'] },
  };
  const ch5Open = { ...sampleChapter(5, 'Live verification', []), closed: false, outcome: { text: 'Checking live daemon', sources: ['s:ab12#25'] } };

  const ch1Children = [
    { key: 'n:3.1', kind: 'user' as const, text: 'Which sync mode?', turn: 3, address: 's:ab12#3.1', matchTexts: ['Which sync mode?'] },
    { key: 'n:3.2', kind: 'output' as const, text: 'Single-host pull keeps daemon authoritative', turn: 3, address: 's:ab12#3.2', matchTexts: ['Single-host pull keeps daemon authoritative'] },
    { key: 'n:4.1', kind: 'tool' as const, status: 'failed' as const, text: 'Failed: tls handshake', turn: 4, address: 's:ab12#4.1', matchTexts: ['ERR_TLS_CERT_ALTNAME_INVALID'] },
    { key: 'n:4.2', kind: 'output' as const, text: 'Root cause is missing SAN on self-signed cert', turn: 4, address: 's:ab12#4.2', matchTexts: ['Root cause is missing SAN on self-signed cert'] },
    { key: 'n:5.2', kind: 'output' as const, text: 'Pinned cert fingerprint and verified handshake', turn: 5, address: 's:ab12#5.2', matchTexts: ['Pinned cert fingerprint and verified handshake'] },
  ];

  // Key moments anchor to the model's reply (merging failed tool needle on failure) and skip blank items.
  const moments = chapterKeyMoments(ch1, ch1Children);
  expect(moments).toEqual([
    {
      key: 'km/1/0',
      kind: 'decision',
      text: 'Use single-host SQLite pull as source of truth',
      turn: 3,
      address: 's:ab12#3.2',
      matchTexts: ['Single-host pull keeps daemon authoritative'],
    },
    {
      key: 'km/1/1',
      kind: 'failure',
      text: 'TLS cert mismatch on self-signed host',
      turn: 4,
      address: 's:ab12#4.2',
      matchTexts: ['Root cause is missing SAN on self-signed cert', 'ERR_TLS_CERT_ALTNAME_INVALID'],
    },
  ]);

  expect(chapterOutcomeAnchor(ch1, ch1Children)).toEqual({
    turn: 5,
    address: 's:ab12#5.2',
    matchTexts: ['Pinned cert fingerprint and verified handshake'],
  });
  expect(chapterOutcomeAnchor(ch2, [])).toEqual({
    turn: 10,
    address: 's:ab12#10',
    matchTexts: [],
  });

  const counts = collectMomentCounts([ch1, ch2, ch3, ch4, ch5Open]);
  expect(counts).toEqual({ total: 4, decision: 1, result: 1, pivot: 1, failure: 1 });

  // Unfiltered Key timeline folds consecutive closed zero-moment chapters (ch2 + ch3) into one routine group,
  // while keeping non-zero chapters (ch1, ch4) and open tail chapters (ch5Open) visible.
  const groups = [
    { chapter: ch1, children: ch1Children },
    { chapter: ch2, children: [] },
    { chapter: ch3, children: [] },
    { chapter: ch4, children: [] },
    { chapter: ch5Open, children: [] },
  ];
  const timeline = buildKeyTimeline(groups, null);
  expect(timeline.map((e) => (e.kind === 'routine_group' ? `routine:${e.groups.length}:${e.firstTurn}-${e.lastTurn}` : `chapter:${e.group.chapter.position}:${e.moments.length}`))).toEqual([
    'chapter:1:2',
    'routine:2:s:ab12#6-s:ab12#15',
    'chapter:4:2',
    'chapter:5:0',
  ]);

  // Kind filter surfaces ONLY matching chapters (no routine groups).
  const onlyPivots = buildKeyTimeline(groups, 'pivot');
  expect(onlyPivots).toHaveLength(1);
  expect(onlyPivots[0]?.kind === 'chapter' && onlyPivots[0].group.chapter.position).toBe(4);
  expect(onlyPivots[0]?.kind === 'chapter' && onlyPivots[0].moments.map((m) => m.kind)).toEqual(['pivot']);

  // Fallback: when a session has zero key moments anywhere, keep all chapters visible rather than collapsing everything.
  const zeroOnly = buildKeyTimeline([{ chapter: ch2, children: [] }, { chapter: ch3, children: [] }], null);
  expect(zeroOnly.every((e) => e.kind === 'chapter')).toBe(true);
  expect(zeroOnly).toHaveLength(2);

  // Default expansion: compact (<=12 moments) expands every chapter with moments + tail;
  // long (>12 moments) expands only the latest 2 chapters with moments + tail; active filter expands all matches.
  expect([...defaultOpenKeyChapters(timeline, counts.total, false)]).toEqual(['chapter/1', 'chapter/4', 'chapter/5']);

  const manyChapters = Array.from({ length: 6 }, (_, i) => ({
    chapter: {
      ...sampleChapter(i + 1, `Phase ${i + 1}`, [
        { kind: 'decision', text: `Decision ${i + 1}a`, turn: `s:ab12#${i * 5 + 1}` },
        { kind: 'result', text: `Result ${i + 1}b`, turn: `s:ab12#${i * 5 + 2}` },
        { kind: 'pivot', text: `Pivot ${i + 1}c`, turn: `s:ab12#${i * 5 + 3}` },
      ]),
      outcome: { text: `Done ${i + 1}`, sources: [`s:ab12#${i * 5 + 3}`] },
    },
    children: [],
  }));
  const longTimeline = buildKeyTimeline(manyChapters, null);
  expect([...defaultOpenKeyChapters(longTimeline, 18, false)]).toEqual(['chapter/5', 'chapter/6']);
  expect([...defaultOpenKeyChapters(longTimeline, 18, true)]).toEqual([
    'chapter/1', 'chapter/2', 'chapter/3', 'chapter/4', 'chapter/5', 'chapter/6',
  ]);
});

test('resource summary helpers, attention spotlight, and Paseo native file link target encoding work cleanly', () => {
  const resources: SessionResource[] = [
    { key: 'file:/repo/docs/spec.md', kind: 'artifact', role: 'new', title: 'spec.md', subtitle: 'docs/spec.md', path: '/repo/docs/spec.md', chapter: 1, turn: 4, address: 's:ab12#4.1', match_texts: ['spec.md'], mentions: 2 },
    { key: 'file:/repo/src/app.ts', kind: 'file', role: 'edited', title: 'app.ts', subtitle: 'src/app.ts', path: '/repo/src/app.ts', chapter: 2, turn: 8, address: 's:ab12#8.2', match_texts: ['app.ts'], mentions: 3 },
    { key: 'url:https://github.com/org/repo/pull/7', kind: 'pr', role: 'pr', title: 'org/repo#7', subtitle: 'PR · org/repo', url: 'https://github.com/org/repo/pull/7', chapter: 3, turn: 10, address: 's:ab12#10.1', match_texts: ['org/repo#7'], mentions: 1 },
    { key: 'url:https://paseo.sh/docs', kind: 'link', role: 'link', title: 'Paseo Docs', subtitle: 'paseo.sh', url: 'https://paseo.sh/docs', chapter: 3, turn: 11, address: 's:ab12#11.1', match_texts: ['Paseo Docs'], mentions: 1 },
  ];

  const resCounts = collectResourceCounts(resources);
  expect(resCounts).toEqual({ total: 4, artifact: 1, file: 1, pr: 1, link: 1 });
  expect(filterResourcesByKind(resources, null)).toBe(resources);
  expect(filterResourcesByKind(resources, 'pr').map((r) => r.title)).toEqual(['org/repo#7']);
  expect(formatMapMetricsSummary({ moments: 5, resources: resCounts, turns: 12 })).toBe(
    '5 key moments · 1 artifact · 1 file · 1 PR · 1 link · 12 turns',
  );

  // Attention spotlight stays empty on settled sessions and surfaces active `/goal` + waiting/failed items when live.
  expect(collectSessionAttention({ bucket: 'done', bucket_reason: null, active_goal: null, header: null, nodes: [], chapters: [] })).toEqual([]);
  const attention = collectSessionAttention({
    bucket: 'needs_input',
    bucket_reason: 'Awaiting plan choice',
    active_goal: 'Ship Resources tab',
    header: null,
    nodes: [{ key: 'n:5.1', chapter: 1, kind: 'question', text: 'Approve layout A?', turn: 5, address: 's:ab12#5.1', match_texts: ['Approve layout A?'] }],
    chapters: [],
  });
  expect(attention).toMatchObject([
    { kind: 'goal', badge: '/goal', text: 'Ship Resources tab' },
    { kind: 'needs_input', badge: 'Waiting', text: 'Approve layout A?', turn: 5 },
  ]);

  // Native Paseo Markdown link target resolves relative paths and encodes spaces/parens while preserving Windows drive colons.
  expect(localFileLinkTarget('src/map.ts', '/Users/eason/repo/')).toBe('/Users/eason/repo/src/map.ts');
  expect(localFileLinkTarget('/Users/eason/my docs/spec (v2).md')).toBe('/Users/eason/my%20docs/spec%20%28v2%29.md');
  expect(localFileLinkTarget('C:\\Users\\demo\\plan.md')).toBe('C:/Users/demo/plan.md');

  // Inline search across Resources and Outline (Key + All modes) supports multi-token case-insensitive matching.
  expect(normalizeSearchQuery('  SQLite   WAL  ')).toEqual(['sqlite', 'wal']);
  expect(filterResourcesBySearch(resources, 'paseo docs').map((r) => r.title)).toEqual(['Paseo Docs']);
  expect(filterResourcesBySearch(resources, 'pull 7').map((r) => r.title)).toEqual(['org/repo#7']);
  expect(filterResourcesBySearch(resources, 't8 app').map((r) => r.title)).toEqual(['app.ts']);
  expect(filterResourcesBySearch(resources, 'missing-token')).toEqual([]);

  const chA = {
    ...sampleChapter(1, 'Database design', [
      { kind: 'decision', text: 'Adopt SQLite WAL mode for concurrent reads', turn: 's:ab12#2' },
      { kind: 'failure', text: 'TLS handshake timeout on remote host', turn: 's:ab12#4' },
    ]),
    outcome: { text: 'WAL shipped cleanly', sources: ['s:ab12#4'] },
  };
  const chRoutine = { ...sampleChapter(2, 'Lint cleanup', []), outcome: { text: 'Formatted prettier config', sources: ['s:ab12#8'] } };
  const groups = [
    { chapter: chA, children: [{ key: 'n:2.1', kind: 'output' as const, text: 'Enabled WAL pragma', turn: 2, address: 's:ab12#2.1', matchTexts: [] }] },
    { chapter: chRoutine, children: [] },
  ];
  const timeline = buildKeyTimeline(groups, null);
  const hitMoment = filterKeyTimelineBySearch(timeline, 'tls timeout');
  expect(hitMoment).toHaveLength(1);
  expect(hitMoment[0]?.kind === 'chapter' && hitMoment[0].moments.map((m) => m.kind)).toEqual(['failure']);

  const hitRoutine = filterKeyTimelineBySearch(timeline, 'prettier');
  expect(hitRoutine).toHaveLength(1);
  expect(hitRoutine[0]?.kind).toBe('routine_group');

  const hitTurnHeader = filterKeyTimelineBySearch(timeline, 'configure pragma', [{ turn: 2, title: 'Configure WAL pragma' }]);
  expect(hitTurnHeader).toHaveLength(1);
  expect(hitTurnHeader[0]?.kind === 'chapter' && hitTurnHeader[0].group.chapter.position).toBe(1);
  expect(filterKeyTimelineBySearch(timeline, 'nonexistent')).toEqual([]);

  // Topic-scoped resource filtering isolates resources belonging to one topic's chapters.
  expect(filterResourcesByTopic(resources, null)).toBe(resources);
  expect(
    filterResourcesByTopic(resources, { key: 'docs', label: 'Docs', color: '#4f6ef7', chapterPositions: [1, 3] }).map((r) => r.title),
  ).toEqual(['spec.md', 'org/repo#7', 'Paseo Docs']);
});

test('Topic Evolution Tree groups interleaved chapters, computes resume gaps, builds Thread Minimap, and scopes defaults', () => {
  // Multi-topic sessions default to `topics`, while single-topic/untagged sessions stay on `timeline`.
  expect(resolveOutlineViewMode(null, 0)).toBe('timeline');
  expect(resolveOutlineViewMode(null, 1)).toBe('timeline');
  expect(resolveOutlineViewMode('topics', 1)).toBe('timeline');
  expect(resolveOutlineViewMode(null, 2)).toBe('topics');
  expect(resolveOutlineViewMode('timeline', 3)).toBe('timeline');

  const ch1 = {
    ...sampleChapter(1, 'Initial Auth flow', [
      { kind: 'decision', text: 'Use Ed25519 JWT signing', turn: 's:ab12#2' },
    ]),
    tag: 'Auth',
    first_turn: 's:ab12#1',
    last_turn: 's:ab12#4',
    outcome: { text: 'JWT flow drafted', sources: ['s:ab12#4'] },
  };
  const ch2 = {
    ...sampleChapter(2, 'Auth lint & tests', []),
    tag: 'auth',
    first_turn: 's:ab12#5',
    last_turn: 's:ab12#6',
    outcome: { text: 'Formatted auth tests', sources: ['s:ab12#6'] },
  };
  const ch3 = {
    ...sampleChapter(3, 'Sidebar visual redesign', [
      { kind: 'result', text: 'Shipped bordered card layout', turn: 's:ab12#9' },
    ]),
    tag: 'Session Map',
    first_turn: 's:ab12#7',
    last_turn: 's:ab12#10',
    outcome: { text: 'Cards shipped', sources: ['s:ab12#10'] },
  };
  const ch4 = {
    ...sampleChapter(4, 'Release notes cleanup', []),
    tag: null,
    first_turn: 's:ab12#11',
    last_turn: 's:ab12#12',
    outcome: { text: 'Updated README', sources: ['s:ab12#12'] },
  };
  const ch5 = {
    ...sampleChapter(5, 'Refresh token race fix', [
      { kind: 'failure', text: 'Concurrent refresh invalidated session', turn: 's:ab12#14' },
      { kind: 'decision', text: 'Serialize refresh calls per device', turn: 's:ab12#16' },
    ]),
    tag: 'Auth',
    first_turn: 's:ab12#13',
    last_turn: 's:ab12#17',
    closed: false,
    outcome: { text: 'Serialized refresh mutex', sources: ['s:ab12#17'] },
  };

  const chapters = [ch1, ch2, ch3, ch4, ch5];
  const topics = collectChapterTopics(chapters);
  const groups = chapters.map((chapter) => ({ chapter, children: [] as [] }));
  const resources: SessionResource[] = [
    { key: 'file:/repo/src/auth.ts', kind: 'file', role: 'edited', title: 'auth.ts', subtitle: 'src/auth.ts', path: '/repo/src/auth.ts', chapter: 1, turn: 3, address: 's:ab12#3.1', match_texts: ['auth.ts'], mentions: 1 },
    { key: 'file:/repo/src/map.tsx', kind: 'file', role: 'edited', title: 'map.tsx', subtitle: 'src/map.tsx', path: '/repo/src/map.tsx', chapter: 3, turn: 9, address: 's:ab12#9.1', match_texts: ['map.tsx'], mentions: 1 },
    { key: 'file:/repo/src/refresh.ts', kind: 'file', role: 'edited', title: 'refresh.ts', subtitle: 'src/refresh.ts', path: '/repo/src/refresh.ts', chapter: 5, turn: 16, address: 's:ab12#16.1', match_texts: ['refresh.ts'], mentions: 2 },
  ];

  // Thread minimap merges consecutive same-topic chapters (ch1 + ch2 -> one Auth span) and preserves interleaving.
  const minimap = buildThreadMinimap(chapters, topics);
  expect(minimap.map((s) => ({ topicKey: s.topicKey, label: s.label, positions: s.chapterPositions, turns: s.turnCount }))).toEqual([
    { topicKey: 'auth', label: 'Auth', positions: [1, 2], turns: 6 },
    { topicKey: 'session map', label: 'Session Map', positions: [3], turns: 4 },
    { topicKey: UNTAGGED_TOPIC_KEY, label: UNTAGGED_TOPIC_LABEL, positions: [4], turns: 2 },
    { topicKey: 'auth', label: 'Auth', positions: [5], turns: 5 },
  ]);

  // Topic tree orders most-recently-active branch first (Auth with open ch5, then General ch4, then Session Map ch3).
  const tree = buildTopicTree(groups, topics, resources);
  expect(tree.map((b) => ({
    key: b.key,
    label: b.label,
    isMostRecent: b.isMostRecent,
    hasOpenChapter: b.hasOpenChapter,
    chapterCount: b.chapterCount,
    momentCount: b.momentCount,
    resourceCount: b.resourceCount,
    positions: b.chapterPositions,
  }))).toEqual([
    { key: 'auth', label: 'Auth', isMostRecent: true, hasOpenChapter: true, chapterCount: 3, momentCount: 3, resourceCount: 2, positions: [1, 2, 5] },
    { key: UNTAGGED_TOPIC_KEY, label: UNTAGGED_TOPIC_LABEL, isMostRecent: false, hasOpenChapter: false, chapterCount: 1, momentCount: 0, resourceCount: 0, positions: [4] },
    { key: 'session map', label: 'Session Map', isMostRecent: false, hasOpenChapter: false, chapterCount: 1, momentCount: 1, resourceCount: 1, positions: [3] },
  ]);

  // Inside Auth branch: ch1 -> routine(ch2) -> ch5 with exact interleaved resume gap after Session Map + General.
  const authBranch = tree[0]!;
  expect(authBranch.entries.map((item) => ({
    kind: item.kind,
    gap: item.gapFromPrevious,
  }))).toEqual([
    { kind: 'chapter', gap: null },
    { kind: 'routine_group', gap: null },
    { kind: 'chapter', gap: { interleavedChapters: 2, interleavedTopics: ['Session Map', UNTAGGED_TOPIC_LABEL] } },
  ]);

  // Moment-kind filter keeps only matching branches and omits same-topic skipped chapters from interleaved gap count.
  const decisionTree = buildTopicTree(groups, topics, resources, 'decision');
  expect(decisionTree).toHaveLength(1);
  expect(decisionTree[0]!.key).toBe('auth');
  expect(decisionTree[0]!.entries.map((e) => e.gapFromPrevious)).toEqual([
    null,
    { interleavedChapters: 2, interleavedTopics: ['Session Map', UNTAGGED_TOPIC_LABEL] },
  ]);

  // Multi-token search matching a topic name preserves the full branch; matching a specific moment narrows cleanly.
  const searchTopic = buildTopicTree(groups, topics, resources, null, 'session map');
  expect(searchTopic.map((b) => b.key)).toEqual(['session map']);
  const searchFailure = buildTopicTree(groups, topics, resources, null, 'concurrent refresh');
  expect(searchFailure.map((b) => b.key)).toEqual(['auth']);
  expect(searchFailure[0]!.entries).toHaveLength(1);
  expect(searchFailure[0]!.entries[0]!.kind === 'chapter' && searchFailure[0]!.entries[0]!.entry.moments.map((m) => m.kind)).toEqual(['failure']);

  // Default expansion: 3+ branches opens only the most recent; active filter opens all; compact 2-branch opens both.
  expect([...defaultOpenTopicBranches(tree, false)]).toEqual(['auth']);
  expect([...defaultOpenTopicBranches(tree, true)]).toEqual(['auth', UNTAGGED_TOPIC_KEY, 'session map']);
  const twoBranchTree = buildTopicTree(groups.filter((g) => g.chapter.position !== 4), topics, resources);
  expect([...defaultOpenTopicBranches(twoBranchTree, false)]).toEqual(['auth', 'session map']);
});

test('floating overlay scrollbar geometry hides when content fits and maps scroll/drag/track presses cleanly', () => {
  expect(computeFloatingThumb(400, 400, 0)).toBeNull();
  expect(computeFloatingThumb(400, 402, 0)).toBeNull();
  expect(computeFloatingThumb(0, 800, 0)).toBeNull();

  // 400px viewport, 1200px content -> track = 392px, thumb = round(400/1200 * 392) = 131px.
  const topGeom = computeFloatingThumb(400, 1200, 0);
  expect(topGeom).toEqual({
    top: FLOATING_SCROLL_INSET,
    height: 131,
    maxScroll: 800,
    maxThumbTop: 261,
  });

  const bottomGeom = computeFloatingThumb(400, 1200, 800);
  expect(bottomGeom?.top).toBe(FLOATING_SCROLL_INSET + 261);

  // Very long content clamps thumb height at FLOATING_SCROLL_MIN_THUMB.
  const hugeGeom = computeFloatingThumb(300, 30_000, 15_000);
  expect(hugeGeom?.height).toBe(FLOATING_SCROLL_MIN_THUMB);

  // Dragging halfway across the track scrolls halfway through maxScroll and clamps cleanly at bounds.
  expect(Math.round(scrollTopForThumbDelta(0, 130.5, 800, 261))).toBe(400);
  expect(scrollTopForThumbDelta(0, -100, 800, 261)).toBe(0);
  expect(scrollTopForThumbDelta(400, 999, 800, 261)).toBe(800);

  // Clicking the middle of the track centers the thumb and scrolls halfway.
  expect(Math.round(scrollTopForTrackPress(200, topGeom!))).toBe(400);
  expect(scrollTopForTrackPress(0, topGeom!)).toBe(0);
  expect(scrollTopForTrackPress(400, topGeom!)).toBe(800);
});
