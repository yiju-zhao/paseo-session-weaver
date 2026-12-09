import { boardAddressRoute } from './base/address.ts';
import { stewardCitations, type Citation } from './steward-citations.ts';

type Span = { text: string; citation?: Citation; style?: 'strong' | 'italic' | 'code' };
export type Inline = Span[];
export type ChartBar = { source: Citation; count: number; display?: string };
export type AnswerBlock =
  | { kind: 'heading'; depth: number; text: Inline }
  | { kind: 'paragraph'; text: Inline }
  | { kind: 'list'; marker: string; indent: number; text: Inline }
  | { kind: 'code'; text: string; language: string }
  | { kind: 'divider' }
  | { kind: 'table'; headers: Inline[]; rows: Inline[][] }
  | { kind: 'flow'; steps: Citation[] }
  | { kind: 'chart'; bars: ChartBar[] };

const TECHNICAL_LABEL = /^(?:session\s+[0-9a-f]{4,}|session\s+\d+|(?:digest|chunk|excerpt|event|turn|item|question)\s*#?\d+(?:\.\d+)?(?:\s*#L\d+(?:-L\d+)?)?)$/i;

/** True when a citation's visible text is just a raw address or technical ID label that benefits from title lookup. */
export function rawCitation(part: Citation): boolean {
  const text = part.text.trim();
  return text === part.address
    || (text.startsWith('#') && part.address === 'event:' + text.slice(1))
    || TECHNICAL_LABEL.test(text);
}

function unwrapBoldLabel(text: string): { text: string; strong: boolean } {
  const match = /^\*\*([^\n]+?)\*\*$/.exec(text.trim());
  return match ? { text: match[1], strong: true } : { text, strong: false };
}

function inline(text: string, record: (citation: Citation) => void): Inline {
  const spans: Inline = [];
  const append = (source: string, style?: Span['style']) => {
    for (const part of stewardCitations(source)) {
      if (typeof part === 'string') spans.push({ text: part, style });
      else {
        const unwrapped = unwrapBoldLabel(part.text);
        const normalized: Citation = unwrapped.strong ? { ...part, text: unwrapped.text } : part;
        record(normalized);
        spans.push({ text: normalized.text, citation: normalized, style: unwrapped.strong ? 'strong' : style });
      }
    }
  };
  // Keep link destinations and external URLs whole even when their labels or paths contain markup.
  const emphasis = /!?\[[^\]\n]*\]\([^()\s]+\)|https?:\/\/[^\s<>)]+|`([^`\n]+)`|\*\*([^\n]+?)\*\*|(?<!\*)\*([^\s*\n](?:[^\n*]*?[^\s*\n])?)\*(?!\*)/g;
  let end = 0;
  for (const match of text.matchAll(emphasis)) {
    append(text.slice(end, match.index));
    if (match[1] !== undefined) {
      const part = stewardCitations(match[0])[0];
      if (typeof part === 'object') {
        record(part);
        spans.push({ text: part.text, citation: part });
      } else spans.push({ text: match[1], style: 'code' });
    } else if (match[2] !== undefined) {
      append(match[2], 'strong');
    } else if (match[3] !== undefined) {
      append(match[3], 'italic');
    } else {
      append(match[0]);
    }
    end = match.index + match[0].length;
  }
  append(text.slice(end));
  return spans;
}

function linkedStep(text: string): Citation | undefined {
  let candidate = text.trim();
  const wrapped = /^(?:\*\*([^\n]+?)\*\*|`([^`\n]+)`)$/.exec(candidate);
  if (wrapped) candidate = (wrapped[1] ?? wrapped[2]).trim();
  const match = /^\[([^\]\n]+)\]\(([^()\s]+)\)$/.exec(candidate);
  const route = match && boardAddressRoute(match[2]);
  if (match && route) {
    const label = unwrapBoldLabel(match[1]).text;
    return { text: label, address: match[2], route };
  }
}

function visual(line: string): Extract<AnswerBlock, { kind: 'flow' | 'chart' }> | undefined {
  const flow = /^\s*(?:Flow|流程)\s*[:：]\s*(.+)$/i.exec(line);
  if (flow) {
    const parts = flow[1].split(/\s*(?:→|-->|->)\s*/);
    if (parts.length >= 2) {
      const steps: Citation[] = [];
      for (const text of parts) {
        const step = linkedStep(text);
        if (!step) return;
        steps.push(step);
      }
      return { kind: 'flow', steps };
    }
  }
  const chart = /^\s*(?:Chart|图表)\s*[:：]\s*(.+)$/i.exec(line);
  if (chart) {
    const bars: ChartBar[] = [];
    for (const entry of chart[1].split('|')) {
      const pair = /^(.+?)\s*=\s*(~)?((?:0|[1-9]\d*)(?:\.\d+)?)\s*$/.exec(entry);
      const source = pair && linkedStep(pair[1]);
      if (!source || !pair) return;
      const numeric = Number(pair[3]);
      if (!Number.isFinite(numeric) || numeric < 0 || numeric > Number.MAX_SAFE_INTEGER) return;
      bars.push(pair[2] ? { source, count: numeric, display: '~' + pair[3] } : { source, count: numeric });
    }
    if (bars.length >= 2) return { kind: 'chart', bars };
  }
}

// Embedded and escaped pipes are cell contents. Keep surplus cells as well as short rows.
function tableCells(line: string): string[] | undefined {
  if (!line.includes('|')) return;
  const content = line.trim();
  const cells: string[] = [];
  let cell = '';
  let code = '';
  for (const match of content.matchAll(/\\.|`+|\||[^\\`|]+|\\/g)) {
    const token = match[0];
    if (token === '|' && !code) {
      cells.push(cell.trim());
      cell = '';
    } else {
      if (token.startsWith('`')) code = code === token ? '' : code || token;
      cell += token === '\\|' ? '|' : token;
    }
  }
  if (!cells.length) return;
  cells.push(cell.trim());
  if (content.startsWith('|')) cells.shift();
  if (!cells.at(-1) && content.endsWith('|')) cells.pop();
  return cells;
}

export function parseStewardAnswer(message: string) {
  const refs = new Set<string>();
  const raw = new Set<string>();
  const namedLabels: Record<string, string> = {};
  const record = (citation: Citation) => {
    refs.add(citation.address);
    if (rawCitation(citation)) raw.add(citation.address);
    else namedLabels[citation.address] ??= citation.text;
  };
  const blocks: AnswerBlock[] = [];
  const lines = message.split(/\r\n?|\n/);
  let paragraph: string[] = [];
  const flush = () => {
    if (paragraph.length) blocks.push({ kind: 'paragraph', text: inline(paragraph.join('\n'), record) });
    paragraph = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) { flush(); continue; }
    const fence = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      flush();
      const body: string[] = [];
      const close = new RegExp('^\\s{0,3}' + fence[1][0] + '{' + fence[1].length + ',}\\s*$');
      while (++i < lines.length && !close.test(lines[i])) body.push(lines[i]);
      blocks.push({ kind: 'code', language: fence[2].trim(), text: body.join('\n') });
      continue;
    }
    const figure = visual(line);
    if (figure) {
      flush();
      if (figure.kind === 'flow') figure.steps.forEach(record);
      else figure.bars.forEach(bar => record(bar.source));
      blocks.push(figure);
      continue;
    }

    const headers = tableCells(line);
    const separator = headers && tableCells(lines[i + 1] ?? '');
    if (headers?.length && separator?.length === headers.length && separator.every(cell => /^:?-+:?$/.test(cell))) {
      flush();
      i++;
      const formatCell = (cell: string) => inline(cell.replace(/<br\s*\/?\s*>/gi, '\n'), record);
      const table: Extract<AnswerBlock, { kind: 'table' }> = { kind: 'table', headers: headers.map(formatCell), rows: [] };
      for (let cells; (cells = tableCells(lines[i + 1] ?? '')) && !visual(lines[i + 1]); i++) {
        table.rows.push(cells.map(formatCell));
      }
      blocks.push(table);
      continue;
    }
    const heading = /^\s{0,3}(#{1,6})\s+(.+)$/.exec(line);
    if (heading) {
      flush(); blocks.push({ kind: 'heading', depth: heading[1].length, text: inline(heading[2], record) });
      continue;
    }
    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { flush(); blocks.push({ kind: 'divider' }); continue; }
    const item = /^(\s*)([-*+]|\d+[.)])\s+(.+)$/.exec(line);
    if (item) {
      flush();
      blocks.push({ kind: 'list', indent: item[1].length, marker: item[2].length === 1 ? '•' : item[2], text: inline(item[3], record) });
      continue;
    }
    paragraph.push(line);
  }
  flush();
  const addresses = [...raw].sort();
  const batches: string[][] = [];
  for (let i = 0; i < addresses.length; i += 80) batches.push(addresses.slice(i, i + 80));
  return { blocks, batches, references: [...refs], namedLabels };
}

// Offer navigation only for sibling sections with plain headings. Linked headings stay in the document.
export function answerSections(blocks: AnswerBlock[]) {
  const headings = blocks.flatMap((block, index) => block.kind === 'heading' ? [{ ...block, index }] : []);
  if (!headings.length) return;
  const titled = headings[0].index === 0 && headings[0].depth === 1 && headings.slice(1).every(h => h.depth > 1);
  const candidates = titled ? headings.slice(1) : headings;
  const depth = Math.min(...candidates.map(heading => heading.depth));
  const top = candidates.filter(heading => heading.depth === depth);
  if (top.length < 2 || top.length > 5 || top.some(h => h.text.some(span => span.citation))) return;
  return {
    intro: blocks.slice(0, top[0].index),
    sections: top.map((heading, i) => {
      const sectionBlocks = blocks.slice(heading.index + 1, top[i + 1]?.index);
      while (sectionBlocks.at(-1)?.kind === 'divider') sectionBlocks.pop();
      return {
        title: heading.text.map(span => span.text).join(''),
        blocks: sectionBlocks,
      };
    }),
  };
}
