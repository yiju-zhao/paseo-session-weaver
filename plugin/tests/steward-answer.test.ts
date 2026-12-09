import { expect, test } from 'vitest';

import { answerSections, parseStewardAnswer } from '../client/steward-answer-model.ts';

test('Historical workstream tables keep their source events, code, bullets and every row and column', () => {
  const result = parseStewardAnswer([
    'The dLLM work is tracked as the **diffusion-model** project (`p_4cf2f44b094f`).',
    '## By workstream',
    '| Workstream | Status | Source |',
    '| :--- | --- | ---: |',
    '| ↳ Still open | • `preset_10t()` (`t_fa4f9cfad4af`)<br>• Expert count | timeline #3147, #3157 |',
    '| Compatibility | `std::a|b` and a\\|b | PR #8 | additional context |',
    '## Waiting on your decisions',
    '1. The official name (`b_323a65e15dac`)',
    '- **Fastest unblock:** decide #6 then pull `8d6aaf3`.',
  ].join('\n'));
  expect(result.blocks.map(b => b.kind)).toEqual(['paragraph', 'heading', 'table', 'heading', 'list', 'list']);
  const table = result.blocks[2];
  if (table.kind !== 'table') throw new Error('Expected a workstream table');
  expect(table.headers.map(cell => cell.map(span => span.text).join(''))).toEqual(['Workstream', 'Status', 'Source']);
  expect(table.rows.map(row => row.map(cell => cell.map(span => span.text).join('')))).toEqual([
    ['↳ Still open', '• preset_10t() (t_fa4f9cfad4af)\n• Expert count', 'timeline #3147, #3157'],
    ['Compatibility', 'std::a|b and a|b', 'PR #8', 'additional context'],
  ]);
  expect(result.batches.flat()).toEqual(['event:3147', 'event:3157', 'p_4cf2f44b094f']);
});

test('Explicit linked flow and chart steps preserve their order and exact source destinations', () => {
  const { blocks, references, namedLabels, batches } = parseStewardAnswer('流程：[Import](event:12) → [Review](s:abc12345#4.2)\nChart: [Open](p_first) = 0 | [Done](p_second) = 12');
  expect(references).toEqual(['event:12', 's:abc12345#4.2', 'p_first', 'p_second']);
  expect(namedLabels).toMatchObject({ 'event:12': 'Import', p_first: 'Open' });
  expect(batches).toEqual([]);
  expect(blocks).toEqual([
    { kind: 'flow', steps: [expect.objectContaining({ text: 'Import', address: 'event:12', route: { screenId: 'base-record', params: { address: 'event:12' } } }),
      expect.objectContaining({ text: 'Review', route: { screenId: 'base-record', params: { address: 's:abc12345#4.2' } } })] },
    { kind: 'chart', bars: [{ count: 0, source: expect.objectContaining({ text: 'Open', address: 'p_first', route: { screenId: 'base-project', params: { id: 'p_first' } } }) },
      { count: 12, source: expect.objectContaining({ text: 'Done', address: 'p_second', route: { screenId: 'base-project', params: { id: 'p_second' } } }) }] },
  ]);
});
test.each([
  'Flow: [Import](event:12) → an unlinked step',
  'Flow: [Import](event:12) → [Public site](https://example.org)',
  '[A](p_a) → [B](p_b)',
  'Chart: [Open](p_a) = -1 | [Done](p_b) = 3',
  'Chart: [Open](p_a) = 1 | [Done](p_b) = 300000000000000000000',
  'Chart: [Open](p_a) = 1 | Done = 3',
  'Chart: [Open](p_a) = 1% | [Done](p_b) = 3ms',
])('Other prose retains its inline text and cannot imply a graph: %s', source => {
  expect(parseStewardAnswer(source).blocks[0].kind).toBe('paragraph');
});

test('Flow accepts ASCII arrows and bold-wrapped steps; Chart accepts decimals and approximate ~ prefixes', () => {
  const { blocks } = parseStewardAnswer([
    'Flow: **[Smoke test](s:f85186fa#14)** -> **[Follow-up](s:e9118dfd#8)** --> [Digest](digest:239)',
    'Chart: **[Nov 19 MTP](s:f85186fa#14)** = ~118 | [Nov 20 untrained](s:e9118dfd#8) = 39.5',
  ].join('\n'));
  expect(blocks[0]).toEqual({
    kind: 'flow',
    steps: [
      expect.objectContaining({ text: 'Smoke test', address: 's:f85186fa#14' }),
      expect.objectContaining({ text: 'Follow-up', address: 's:e9118dfd#8' }),
      expect.objectContaining({ text: 'Digest', address: 'digest:239' }),
    ],
  });
  expect(blocks[1]).toEqual({
    kind: 'chart',
    bars: [
      { count: 118, display: '~118', source: expect.objectContaining({ text: 'Nov 19 MTP', address: 's:f85186fa#14' }) },
      { count: 39.5, source: expect.objectContaining({ text: 'Nov 20 untrained', address: 's:e9118dfd#8' }) },
    ],
  });
});

test('Inline parser unwraps bold-inside-link citations and supports *italic* emphasis', () => {
  const { blocks, references } = parseStewardAnswer('See [**Nov 19 run**](s:f85186fa#14) for *tentative* numbers.');
  expect(references).toEqual(['s:f85186fa#14']);
  const para = blocks[0];
  if (para.kind !== 'paragraph') throw new Error('Expected paragraph');
  expect(para.text).toContainEqual(expect.objectContaining({
    text: 'Nov 19 run',
    style: 'strong',
    citation: expect.objectContaining({ address: 's:f85186fa#14' }),
  }));
  expect(para.text).toContainEqual({ text: 'tentative', style: 'italic' });
});

test('User-reported speculative decoding answer parses all citations, interactive tabs, trimmed divider, and queues technical labels for lookup', () => {
  const reply = [
    '### 1. Is there any session with a successful speculative decoding run?',
    '',
    '**Yes — one session has a successful rollout-only smoke run:**',
    '- **[Session f85186fa](s:f85186fa#14)** (2026-11-19, on **a3-2**): A scaled-down rollout-only smoke test of `run_qwen36_35b_a3b_swe_npu.sh` succeeded.',
    '',
    '**Other speculative decoding runs did not succeed:**',
    '- **[Session e9118dfd](s:e9118dfd#8)** (2026-11-20, **a3-2**): crashed at batch splitting.',
    '- **[Session 62](digest:239) / [digest 240](digest:240)** (2026-12-07): failed with `400 Bad Request` ([chunk 790](chunk:790)).',
    '',
    '---',
    '',
    '### 2. Did any run have improvement data?',
    '',
    '**Throughput and acceptance metrics were recorded:**',
    '- The successful Nov 19 MTP smoke run in **[session f85186fa](s:f85186fa#14)** recorded ~118 tokens/s.',
    '- By contrast, **[session e9118dfd](s:e9118dfd#8)** ran at ~39 tokens/s. While **[session e9118dfd](s:e9118dfd#11)** notes no baseline was measured.',
  ].join('\n');

  const parsed = parseStewardAnswer(reply);
  expect(parsed.references).toEqual([
    's:f85186fa#14',
    's:e9118dfd#8',
    'digest:239',
    'digest:240',
    'chunk:790',
    's:e9118dfd#11',
  ]);
  // Technical labels ("Session f85186fa", "Session 62", "digest 240", "chunk 790", etc.) are queued for human title upgrade.
  expect(parsed.batches.flat()).toEqual([
    'chunk:790',
    'digest:239',
    'digest:240',
    's:e9118dfd#11',
    's:e9118dfd#8',
    's:f85186fa#14',
  ]);
  const doc = answerSections(parsed.blocks);
  expect(doc?.sections.map(s => s.title)).toEqual([
    '1. Is there any session with a successful speculative decoding run?',
    '2. Did any run have improvement data?',
  ]);
  // Trailing horizontal divider at the end of section 1 is stripped cleanly.
  expect(doc?.sections[0].blocks.at(-1)?.kind).not.toBe('divider');
});

test('Code fences preserve examples and never request titles for them', () => {
  const body = 'Flow: [Import](event:12) → [Review](p_review)\n| Hello | p_test |';
  expect(parseStewardAnswer('~~~~md\n' + body + '\n~~~~')).toMatchObject({ blocks: [{ kind: 'code', text: body, language: 'md' }], batches: [], references: [] });
});

test('Historical raw references are unique and sorted into bounded requests; descriptive labels require no lookup', () => {
  const refs = Array.from({ length: 165 }, (_, i) => 'event:' + (i + 1));
  const { batches } = parseStewardAnswer('[Named source](p_named) ' + [...refs, ...refs].join(' '));
  expect(batches.map(batch => batch.length)).toEqual([80, 80, 5]);
  expect(batches.flat()).toEqual(refs.sort());
});

test('Section navigation preserves the report title, preamble and nested content', () => {
  const { blocks } = parseStewardAnswer('# Brief\nSummary\n## Progress\nOne line\n### Detail\nMore\n## Decisions\n- Approve');
  const result = answerSections(blocks);
  expect(result?.sections.map(s => s.title)).toEqual(['Progress', 'Decisions']);
  expect(result?.intro).toEqual(blocks.slice(0, 2));
  expect(result?.sections[0].blocks).toEqual(blocks.slice(3, 6));
  expect(answerSections(parseStewardAnswer('## [Linked](p_one)\nA\n## Other\nB').blocks)).toBeUndefined();
});
