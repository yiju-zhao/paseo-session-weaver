import { describe, expect, it } from 'vitest';

import { extractActiveGoalFromItems, extractTurnNodes, needlesFromText, selectChapterNodes, summarizeMessage, type ParsedItem } from '../../src/context/session-nodes.ts';
import { extractSessionResources, extractTurnSignalSummary } from '../../src/context/session-resources.ts';

describe('session-nodes item-level roadmap extractor', () => {
  it('extracts user prompts, final model output, high-signal tools, subagents, and questions while filtering exploratory noise', () => {
    const items = [
      { turn: 8, index: 1, kind: 'user', text: '帮我继续优化两个点 1. session map 2. settings https://github.com/example/repo', refused: false, tool: null },
      { turn: 8, index: 2, kind: 'tool', text: '', refused: false, tool: { name: 'read_file', input: 'plugin/client/index.tsx', output: '', error: 'file does not exist', status: 'failed', exit_code: null } },
      { turn: 8, index: 3, kind: 'tool', text: '', refused: false, tool: { name: 'run_command', input: 'ls -la /tmp/missing', output: '', error: 'No such file', status: 'failed', exit_code: 1 } },
      { turn: 8, index: 4, kind: 'tool', text: '', refused: false, tool: { name: 'invoke_subagent', input: JSON.stringify({ Prompt: 'Optimize sidebar UX', Role: 'Session Map UX Optimizer' }), output: '', error: '', status: 'completed', exit_code: 0 } },
      { turn: 8, index: 5, kind: 'assistant', text: '已并行派出两个 subagent，等待汇报中。', refused: false, tool: null },
      { turn: 8, index: 6, kind: 'tool', text: '', refused: false, tool: { name: 'run_command', input: 'npm run typecheck && npm test', output: '', error: 'TS2322', status: 'failed', exit_code: 1 } },
      { turn: 8, index: 7, kind: 'tool', text: '', refused: false, tool: { name: 'run_command', input: 'npm run typecheck && npm test', output: '282 passed', error: '', status: 'completed', exit_code: 0 } },
      { turn: 8, index: 8, kind: 'tool', text: '', refused: false, tool: { name: 'run_command', input: 'npm run preview:db', output: 'Command was terminated by signal or canceled.', error: '', status: 'failed', exit_code: 143 } },
      { turn: 8, index: 9, kind: 'tool', text: '', refused: false, tool: { name: 'run_command', input: 'git commit -m "Redesign Session Map sidebar"', output: '', error: '', status: 'completed', exit_code: 0 } },
      { turn: 8, index: 10, kind: 'tool', text: '', refused: false, tool: { name: 'ask_question', input: JSON.stringify({ questions: [{ question: 'Level 2 路线图节点你更倾向哪种方案？' }] }), output: '', error: '', status: 'completed', exit_code: 0 } },
      { turn: 8, index: 11, kind: 'assistant', text: '两项前端体验优化已完成并重载到线上 Paseo 插件。\n\n### 详情\n- 全部测试通过', refused: false, tool: null },
    ];

    const nodes = extractTurnNodes('s:ab12', 5, 8, items);
    expect(nodes.map((n) => [n.kind, n.status ?? null, n.address, n.text])).toEqual([
      ['user', null, 's:ab12#8.1', '帮我继续优化两个点 1. session map 2. settings https://github.com/example/repo'],
      ['subagent', 'ok', 's:ab12#8.4', 'Subagent · Session Map UX Optimizer'],
      ['tool', 'failed', 's:ab12#8.6', 'Failed: npm run typecheck'],
      ['tool', 'ok', 's:ab12#8.7', 'Passed: npm run typecheck'],
      ['tool', 'ok', 's:ab12#8.9', 'Commit: Redesign Session Map sidebar'],
      ['question', null, 's:ab12#8.10', 'Level 2 路线图节点你更倾向哪种方案？'],
      ['output', null, 's:ab12#8.11', '两项前端体验优化已完成并重载到线上 Paseo 插件。'],
    ]);

    // Bare URLs are stripped from match needles; final output matches item #11 directly, not item #1.
    expect(nodes[0]!.match_texts[0]).toBe('帮我继续优化两个点 1. session map 2. settings');
    expect(nodes[nodes.length - 1]!.match_texts[0]).toContain('两项前端体验优化已完成并重载到线上');
  });

  it('skips automated watcher/heartbeat user prompts and boilerplate headers', () => {
    const items = [
      { turn: 40, index: 1, kind: 'user', text: '[repo-watch event 9ca3e1f1d07643a68bb4af2c1c5d2e57]\nstatus check', refused: false, tool: null },
      { turn: 40, index: 2, kind: 'assistant', text: 'mxpilot 已收官，正式 A 已发布 READY。', refused: false, tool: null },
    ];
    const nodes = extractTurnNodes('s:ab12', 2, 40, items);
    expect(nodes.map((n) => n.kind)).toEqual(['output']);
    expect(nodes[0]!.address).toBe('s:ab12#40.2');

    expect(summarizeMessage('Answers to your questions:\n选方案 A 推荐的')).toBe('选方案 A 推荐的');
    expect(needlesFromText('推送')).toEqual(['推送']);
  });

  it('detects active /goal slash commands only at message start and clears them when stopped', () => {
    const item = (turn: number, text: string) => ({ turn, index: 1, kind: 'user', text, refused: false, tool: null });

    // Casual mention of /goal mid-sentence does NOT activate Goal display.
    expect(extractActiveGoalFromItems(new Map([[1, [item(1, '如果有 /goal 激活才显示')]]]), 'Session overview')).toBeNull();

    // Real /goal invocation sets active_goal.
    expect(extractActiveGoalFromItems(new Map([[1, [item(1, '/goal 继续推进不到目标不要停')]]]), 'Session overview')).toBe('继续推进不到目标不要停');

    // Bare /goal falls back to overview text.
    expect(extractActiveGoalFromItems(new Map([[1, [item(1, '/goal')]]]), 'Ship v2 cleanly')).toBe('Ship v2 cleanly');

    // Stopping /goal clears it.
    expect(extractActiveGoalFromItems(new Map([
      [1, [item(1, '/goal Finish migration')]],
      [2, [item(2, '/goal stop')]],
    ]))).toBeNull();
  });

  it('always preserves verbatim assistant-reply anchors for cited key_moments and outcomes across long/condensed chapters', () => {
    const byTurn = new Map<number, ParsedItem[]>();
    // 14 turns (above AUTONOMOUS_TURN_THRESHOLD = 8 and MAX_CHAPTER_NODES = 12):
    // early turn 2 has a key decision, turn 5 has a failure (failed tool + assistant diagnosis),
    // turns 6..13 are busy human+assistant turns that would otherwise evict early nodes, and turn 14 is the outcome.
    for (let t = 1; t <= 14; t += 1) {
      const items: ParsedItem[] = [];
      if (t === 2) {
        items.push({ turn: t, index: 1, kind: 'assistant', text: 'Decided to store chapters in SQLite WAL mode for lock-free concurrent reads.', refused: false, tool: null });
      } else if (t === 5) {
        items.push({ turn: t, index: 1, kind: 'tool', text: '', refused: false, tool: { name: 'run_command', input: 'npm test', output: '', error: 'SQLITE_BUSY', status: 'failed', exit_code: 1 } });
        items.push({ turn: t, index: 2, kind: 'assistant', text: 'Hit SQLITE_BUSY under parallel workers; adding busy_timeout=5000.', refused: false, tool: null });
      } else if (t === 14) {
        items.push({ turn: t, index: 1, kind: 'assistant', text: 'All 42 concurrency tests pass cleanly after WAL migration.', refused: false, tool: null });
      } else {
        items.push({ turn: t, index: 1, kind: 'user', text: `Routine follow-up prompt number ${t} checking logs`, refused: false, tool: null });
        items.push({ turn: t, index: 2, kind: 'assistant', text: `Completed routine check step ${t} with no regressions.`, refused: false, tool: null });
      }
      byTurn.set(t, items);
    }

    const chapter = {
      position: 1,
      title: 'WAL concurrency migration',
      tag: 'Storage',
      asked: { text: 'Fix SQLITE_BUSY', sources: ['s:ab12#1'] },
      outcome: { text: 'WAL migration passes 42 concurrency tests', sources: ['s:ab12#14'] },
      key_moments: [
        { kind: 'decision' as const, text: 'Adopt SQLite WAL mode for concurrent reads', turn: 's:ab12#2' },
        { kind: 'failure' as const, text: 'SQLITE_BUSY under parallel workers', turn: 's:ab12#5' },
      ],
      first_turn: 's:ab12#1',
      last_turn: 's:ab12#14',
      started_at: null,
      ended_at: null,
      closed: true,
    };

    const nodes = selectChapterNodes('s:ab12', chapter, byTurn);
    expect(nodes.length).toBeLessThanOrEqual(12);

    const decisionReply = nodes.find((n) => n.turn === 2 && n.kind === 'output');
    expect(decisionReply).toBeDefined();
    expect(decisionReply!.address).toBe('s:ab12#2.1');
    expect(decisionReply!.match_texts[0]).toContain('SQLite WAL mode');

    const failureTool = nodes.find((n) => n.turn === 5 && n.kind === 'tool' && n.status === 'failed');
    const failureReply = nodes.find((n) => n.turn === 5 && n.kind === 'output');
    expect(failureTool?.address).toBe('s:ab12#5.1');
    expect(failureReply?.address).toBe('s:ab12#5.2');
    expect(failureReply?.match_texts[0]).toContain('SQLITE_BUSY');

    const outcomeReply = nodes.find((n) => n.turn === 14 && n.kind === 'output');
    expect(outcomeReply?.address).toBe('s:ab12#14.1');
    expect(outcomeReply?.match_texts[0]).toContain('42 concurrency tests');
  });

  it('extracts deduplicated high-signal session resources and turn signal summaries while filtering noise & secrets', () => {
    const cwd = '/Users/eason/Developer/repos/demo';
    const byTurn = new Map<number, ParsedItem[]>([
      [1, [
        { turn: 1, index: 1, kind: 'tool', text: '', refused: false, tool: { name: 'read_file', input: JSON.stringify({ Path: `${cwd}/src/noise.ts` }), output: '', error: '', status: 'completed', exit_code: 0 } },
        { turn: 1, index: 2, kind: 'tool', text: '', refused: false, tool: { name: 'write_file', input: JSON.stringify({ Path: `${cwd}/docs/architecture.md`, Content: '# Plan' }), output: '', error: '', status: 'completed', exit_code: 0 } },
        { turn: 1, index: 3, kind: 'tool', text: '', refused: false, tool: { name: 'edit_file', input: JSON.stringify({ Path: `${cwd}/src/map.ts` }), output: '', error: '', status: 'completed', exit_code: 0 } },
        { turn: 1, index: 4, kind: 'tool', text: '', refused: false, tool: { name: 'edit_file', input: JSON.stringify({ Path: `${cwd}/.env` }), output: '', error: '', status: 'completed', exit_code: 0 } },
        { turn: 1, index: 5, kind: 'assistant', text: 'Wrote [architecture.md](file:///Users/eason/Developer/repos/demo/docs/architecture.md) and updated `src/map.ts:10-24`. See [Paseo Docs](https://paseo.sh/docs/plugins) (not http://127.0.0.1:6767/api/health or https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc).', refused: false, tool: null },
      ]],
      [2, [
        { turn: 2, index: 1, kind: 'tool', text: '', refused: false, tool: { name: 'ask_question', input: JSON.stringify({ questions: [{ question: 'Use passive or active map?' }] }), output: '', error: '', status: 'completed', exit_code: 0 } },
        { turn: 2, index: 2, kind: 'tool', text: '', refused: false, tool: { name: 'run_command', input: JSON.stringify({ CommandLine: 'gh pr create --fill' }), output: 'Creating pull request...\nhttps://github.com/getpaseo/plugins/pull/5222\n', error: '', status: 'completed', exit_code: 0 } },
        { turn: 2, index: 3, kind: 'tool', text: '', refused: false, tool: { name: 'run_command', input: JSON.stringify({ CommandLine: 'git commit -m "Add Resources tab"' }), output: '', error: '', status: 'completed', exit_code: 0 } },
        { turn: 2, index: 4, kind: 'assistant', text: 'Opened PR and verified screenshot `/Users/eason/shots/panel.png`.', refused: false, tool: null },
      ]],
    ]);
    const chapters = [{
      position: 1,
      title: 'Design & ship',
      tag: 'Map',
      asked: { text: 'Add resources', sources: ['s:ab12#1'] },
      outcome: { text: 'Shipped', sources: ['s:ab12#2'] },
      key_moments: [],
      first_turn: 's:ab12#1',
      last_turn: 's:ab12#2',
      started_at: null,
      ended_at: null,
      closed: true,
    }];

    const resources = extractSessionResources('s:ab12', chapters, byTurn, cwd);
    const byTitle = new Map(resources.map((r) => [r.title, r]));

    // Exploratory read_file, sensitive .env, localhost probe, and grounding redirect are all excluded.
    expect(resources.some((r) => r.subtitle.includes('noise.ts'))).toBe(false);
    expect(resources.some((r) => r.subtitle.includes('.env'))).toBe(false);
    expect(resources.some((r) => r.url?.includes('127.0.0.1'))).toBe(false);
    expect(resources.some((r) => r.url?.includes('vertexaisearch'))).toBe(false);

    // High-signal artifacts, edited files (deduplicated with prose line ref), PRs, and clean links are kept.
    expect(byTitle.get('architecture.md')).toMatchObject({ kind: 'artifact', role: 'new', subtitle: 'docs/architecture.md', mentions: 2, chapter: 1 });
    expect(byTitle.get('panel.png')).toMatchObject({ kind: 'artifact', role: 'cited', turn: 2 });
    expect(byTitle.get('map.ts')).toMatchObject({ kind: 'file', role: 'edited', line_ref: 'L10-24', mentions: 2 });
    expect(byTitle.get('getpaseo/plugins#5222')).toMatchObject({ kind: 'pr', role: 'pr', turn: 2 });
    expect(byTitle.get('Paseo Docs')).toMatchObject({ kind: 'link', role: 'link', subtitle: 'paseo.sh', url: 'https://paseo.sh/docs/plugins' });

    const sig1 = extractTurnSignalSummary(byTurn.get(1)!, cwd);
    expect(sig1).toContain('产物：architecture.md');
    expect(sig1).toContain('改动文件：map.ts');

    const sig2 = extractTurnSignalSummary(byTurn.get(2)!, cwd);
    expect(sig2).toContain('PR/发布：getpaseo/plugins#5222');
    expect(sig2).toContain('提交：Add Resources tab');
    expect(sig2).toContain('向用户确认：Use passive or active map?');

    // Pure exploratory turn yields null signal summary.
    expect(extractTurnSignalSummary([
      { turn: 3, index: 1, kind: 'tool', text: '', refused: false, tool: { name: 'read_file', input: '{"Path":"src/a.ts"}', output: '', error: '', status: 'completed', exit_code: 0 } },
    ], cwd)).toBeNull();
  });
});
