import type { DatabaseSync } from 'node:sqlite';

import { QUESTION_TTL_DAYS } from '../domain/questions.ts';
import { sessionLinks } from '../domain/read.ts';
import { listReminders } from '../domain/reminders.ts';
import { configuredSources, PENDING_DIGEST_CHUNKS, sourceState, type SourceConfig } from '../server/coverage.ts';
import { getSession, listSessions, mergeTarget } from '../server/sessions-repo.ts';
import type { SourceRow } from '../server/sources-repo.ts';
import type { Turn } from '../server/turns.ts';
import type { ToolInfo, Truncation } from '../shared/ingest-v2.ts';
import { assignShortIds, isShortIdOf } from '../shared/session-key.ts';
import { ContextAddressError } from './address.ts';

export const REFUSAL_NOTE = '此段曾被摘要模型拒绝，中心没有它的摘要';
export const ISOLATED_TEXT = '因摘要被拒而隔离，后台不提供正文';

/** Who reads a record: agents over MCP read Chinese, the plugin's screens English. */
export type RecordLanguage = 'zh' | 'en';
/** What a record says in place of an original the center does not hold, in the reader's language. */
export const RECORD_TEXT: Record<RecordLanguage, { missing: string; cleared: string; input: string; output: string; error: string }> = {
  zh: { missing: '原文不在库里', cleared: '中心已清除这段详情', input: '【输入】', output: '【输出】', error: '【错误】' },
  en: { missing: 'The original is not stored in the center.', cleared: 'The center cleared this detail.', input: '[Input]', output: '[Output]', error: '[Error]' },
};

export function resolveSession(db: DatabaseSync, shortId: string): { key: string; short: string } {
  const ids = assignShortIds(
    db
      .prepare('SELECT key FROM sessions')
      .all()
      .map((s) => String(s.key)),
  );
  const candidates = [...ids].filter(([key, id]) => id === shortId || isShortIdOf(shortId, key));
  const keys = [...new Set(candidates.map(([key]) => mergeTarget(db, key)))];
  if (keys.length !== 1) throw new ContextAddressError(keys.length ? `session 短 ID 不唯一：${shortId}` : `找不到 session：${shortId}`);
  return { key: keys[0], short: ids.get(keys[0])! };
}

type ChangeSummary = {
  project_title: string;
  project_id: string;
  stages: number;
  decisions: number;
  completed_todos: number;
  new_blockers: number;
  cleared_blockers: number;
};
type Pending = { reminder_key: string | null; text: string; since: string | null; ref: string };
type SessionCard = { goal: string; state: string; waiting_on: string | null; next: string | null; note: string | null };
type SessionOutline = Turn & {
  address: string;
  user: string;
  assistant: string;
  user_refused: boolean;
  assistant_refused: boolean;
  refused: boolean;
  in_progress: boolean;
};
type Overview = {
  sources: { id: string; state: string; last_sync: string | null }[];
  healthySources: number;
  undigested: number;
  refusals: number;
  pending: Pending[];
  running: { address: string; title: string; machine: string; projects: string[]; turn: number | null; age_ms: number | null; user: string }[];
  changes: ChangeSummary[];
  last_event_id: number;
};

export function readOverview(db: DatabaseSync, now: Date, reader: string, sources?: { config: SourceConfig; startedAt: Date }, language: 'en' | 'zh' = 'zh'): Overview {
  const rows = db.prepare('SELECT * FROM ingest_sources ORDER BY source_id').all() as SourceRow[];
  const configured = sources ? configuredSources(db, sources.config) : null;
  const coverage = rows.filter(row => !configured || configured.has(row.source_id)).map(source => ({
    id: source.source_id,
    state: sourceState(source, now),
    last_sync: source.last_snapshot_at ?? source.collector_heartbeat,
  }));
  for (const id of configured?.keys() ?? []) {
    if (!coverage.some((s) => s.id === id)) coverage.push({ id, state: 'never_reported', last_sync: null });
  }
  const sessions = listSessions(db, {}, now);
  const links = sessionLinks(db);
  const pending = listReminders(db, now, sources, language).map((r) => ({
    priority: ({ agent_waiting: 0, waiting_you: 2, stalled: 3, unpushed: 3, waiting_external: 4, source_offline: 4 })[r.category],
    reminder_key: r.key as string | null,
    text: r.text,
    since: r.since,
    ref: r.short_id ? 's:' + r.short_id : (r.project_id ?? r.key),
  }));
  pending.push(
    ...(db
      .prepare(
        `SELECT NULL AS reminder_key, prompt AS text, created_at AS since, id AS ref FROM questions WHERE status='pending'
    AND created_at>=? AND (project_id IS NULL OR project_id IN (SELECT id FROM projects WHERE deleted_at IS NULL))`,
      )
      .all(new Date(now.getTime() - QUESTION_TTL_DAYS * 86400_000).toISOString()) as Pending[]).map(q => ({ ...q, priority: 1 })),
  );
  pending.sort((a, b) => a.priority - b.priority || (a.since ?? '').localeCompare(b.since ?? ''));
  const latestTurn = db.prepare('SELECT n, ts_start FROM turns WHERE session_key=? ORDER BY n DESC LIMIT 1');
  const openingMessage = db.prepare(
    "SELECT substr(text, 1, 80) AS text FROM context_turn_events WHERE session_key=? AND n=? AND kind='user' ORDER BY first_event LIMIT 1",
  );
  const running = sessions
    .filter((s) => s.effective_status === 'working' && !s.ignored)
    .map((s) => {
      const turn = latestTurn.get(s.key);
      const user = turn && openingMessage.get(s.key, turn.n);
      return {
        address: 's:' + s.short_id,
        title: s.title,
        machine: s.machine,
        projects: (links.get(s.key) ?? []).map((p) => p.title),
        turn: turn ? Number(turn.n) : null,
        age_ms: turn?.ts_start ? Math.max(0, now.getTime() - Date.parse(String(turn.ts_start))) : null,
        user: String(user?.text ?? ''),
      };
    });
  const cursor = db.prepare('SELECT last_event_id FROM reader_cursors WHERE reader=?').get(reader);
  const dayAgo = new Date(now.getTime() - 24 * 3600_000).toISOString();
  const changes = db
    .prepare(
      `SELECT project_id, coalesce((SELECT p.title FROM projects p WHERE p.id=events.project_id), project_id) project_title, sum(op='transition_stage') stages, sum(op='record_decision') decisions,
    sum(op='upsert_todo' AND EXISTS(SELECT 1 FROM json_each(after) j WHERE json_extract(j.value, '$.status')='done')) completed_todos,
    sum(op='set_blocker' AND NOT EXISTS(SELECT 1 FROM json_each(before) WHERE type!='null')) new_blockers,
    sum(op='clear_blocker') cleared_blockers FROM events WHERE project_id IS NOT NULL AND ${cursor ? 'id>?' : 'recorded_at>=?'}
    GROUP BY project_id ORDER BY max(id) DESC`,
    )
    .all(cursor?.last_event_id ?? dayAgo) as ChangeSummary[];
  const monitored = sources?.config.paseoHostSelection && configured ? JSON.stringify([...configured.keys()]) : null;
  const gaps = db.prepare(`WITH observed AS (
      SELECT session_key FROM session_sources WHERE source_id IN (SELECT value FROM json_each($sources))
    )
    SELECT (SELECT count(DISTINCT session_key) FROM (${PENDING_DIGEST_CHUNKS})
              WHERE $sources IS NULL OR session_key IN observed) AS undigested,
           (SELECT count(*) FROM digest_blocks WHERE $sources IS NULL OR session_key IN observed) AS refusals`)
    .get({ sources: monitored })!;
  return {
    sources: coverage.filter(source => source.state !== 'ok'),
    healthySources: coverage.filter(source => source.state === 'ok').length,
    pending,
    running,
    changes,
    last_event_id: Number(db.prepare('SELECT coalesce(max(id), 0) n FROM events').get()!.n),
    undigested: Number(gaps.undigested),
    refusals: Number(gaps.refusals),
  };
}

export function markOverviewRead(db: DatabaseSync, reader: string, now: Date, through?: number): void {
  db.prepare(
    `INSERT INTO reader_cursors(reader, last_event_id, last_seen_at) VALUES (?, coalesce(?, (SELECT coalesce(max(id), 0) FROM events)), ?)
    ON CONFLICT(reader) DO UPDATE SET last_event_id=max(last_event_id, excluded.last_event_id), last_seen_at=excluded.last_seen_at`,
  ).run(reader, through ?? null, now.toISOString());
}

export type SessionContext = {
  key: string;
  address: string;
  title: string;
  machine: string;
  status: string;
  projects: string[];
  turns: SessionOutline[];
  earlier: number;
  card: SessionCard | null;
  card_as_of_turn: number | null;
  card_lag: number | null;
  no_turn_index: boolean;
  earlier_digests: number;
  digests: { id: number; ts_end: string | null; json: string | null }[];
};
export function readSession(
  db: DatabaseSync,
  now: Date,
  shortId: string,
  options: { before?: number; limit?: number },
  background = false,
): SessionContext {
  const { key, short } = resolveSession(db, shortId);
  const session = getSession(db, key, now)!;
  const card = db.prepare('SELECT card, card_as_of_turn FROM sessions WHERE key=?').get(key) as {
    card: string | null;
    card_as_of_turn: number | null;
  };
  const address = 's:' + short;
  const total = Number(db.prepare('SELECT coalesce(max(n), 0) n FROM turns WHERE session_key=?').get(key)!.n);
  const turns = db
    .prepare(
      `SELECT n, turn_id, first_key, last_key, ts_start, ts_end, tool_calls, tool_failures FROM turns
    WHERE session_key=? AND n<? ORDER BY n DESC LIMIT ?`,
    )
    .all(key, options.before ?? total + 1, options.limit ?? 30) as Turn[];
  const openingMessage = db.prepare(
    "SELECT substr(text, 1, 80) AS text, refused FROM context_turn_events WHERE session_key=? AND n=? AND kind='user' ORDER BY first_event LIMIT 1",
  );
  const finalAnswer = db.prepare(
    "SELECT substr(text, 1, 120) AS text, refused FROM context_turn_events WHERE session_key=? AND n=? AND kind='assistant' ORDER BY first_event DESC LIMIT 1",
  );
  const refusedEvent = db.prepare('SELECT 1 FROM context_turn_events WHERE session_key=? AND n=? AND refused=1 LIMIT 1');
  const turnsWhere = db.prepare('SELECT count(*) AS n FROM turns WHERE session_key=? AND n>? AND n<?');
  const outline = turns.reverse().map((t) => {
    const first = openingMessage.get(key, t.n);
    const last = finalAnswer.get(key, t.n);
    const refused = !!refusedEvent.get(key, t.n);
    return {
      ...t,
      refused,
      address: address + '#' + t.n,
      user: background && first?.refused ? ISOLATED_TEXT : String(first?.text ?? ''),
      assistant: background && last?.refused ? ISOLATED_TEXT : String(last?.text ?? ''),
      user_refused: !!first?.refused,
      assistant_refused: !!last?.refused,
      in_progress: t.n === total && session.effective_status === 'working',
    };
  });
  const digests = total
    ? []
    : (db
        .prepare('SELECT id, ts_end, json FROM digests WHERE session_key=? AND (? IS NULL OR id<?) ORDER BY id DESC LIMIT ?')
        .all(key, options.before ?? null, options.before ?? null, options.limit ?? 30) as SessionContext['digests']);
  return {
    key,
    address,
    title: session.title,
    machine: session.machine,
    status: session.effective_status,
    projects: (sessionLinks(db).get(key) ?? []).map((p) => p.title),
    card: card.card ? (JSON.parse(card.card) as SessionCard) : null,
    card_as_of_turn: card.card_as_of_turn,
    // Counted, not subtracted: turn numbers can have gaps.
    card_lag: card.card_as_of_turn === null ? null : turnsWhere.get(key, card.card_as_of_turn, total + 1)!.n as number,
    turns: outline,
    earlier: turns.length ? (turnsWhere.get(key, 0, turns[0].n)!.n as number) : 0,
    no_turn_index: total === 0,
    earlier_digests: digests.length
      ? Number(db.prepare('SELECT count(*) n FROM digests WHERE session_key=? AND id<?').get(key, digests.at(-1)!.id)!.n)
      : 0,
    digests,
  };
}

type Item = {
  cleared?: boolean;
  detail?: string;
  address: string;
  kind: string;
  text: string;
  refused: boolean;
  tool: { name: string; input: string; status: string; exit_code: number | null } | null;
};
type StoredItem = {
  event_key: string;
  ts: string | null;
  content_hash: string;
  server_id: string;
  stream_id: string;
  kind: string;
  text: string | null;
  meta: string | null;
  refused: number;
};
type EventMeta = { detail_cleared_at?: string; input_preview?: string; tool?: ToolInfo | null; text_truncated?: Truncation };

/** Paseo stores inter-agent messages as a `tool_call` named `agent_message` whose body lives in `tool.output`. */
function agentMessageBody(tool: ToolInfo): string {
  return [tool.input, tool.output, tool.error].filter(Boolean).join('\n\n');
}

export function readTurn(db: DatabaseSync, shortId: string, turn: number, background = false, language: RecordLanguage = 'zh'): { address: string; items: Item[] } {
  const words = RECORD_TEXT[language];
  const { key, short } = resolveSession(db, shortId);
  const address = 's:' + short + '#' + turn;
  const rows = db
    .prepare('SELECT kind, text, meta, refused FROM context_turn_events WHERE session_key=? AND n=? ORDER BY first_event')
    .all(key, turn) as Pick<StoredItem, 'kind' | 'text' | 'meta' | 'refused'>[];
  if (!rows.length) throw new ContextAddressError(`找不到回合：${address}`);
  return {
    address,
    items: rows.map((r, i) => {
      const isHidden = background && !!r.refused;
      const meta: EventMeta = isHidden ? {} : JSON.parse(r.meta ?? '{}');
      const tool = meta.tool;
      if (tool?.name === 'agent_message') {
        const cleared = !!meta.detail_cleared_at;
        const body = cleared ? '' : agentMessageBody(tool) || (r.text ?? '');
        return {
          ...(cleared ? { cleared: true, detail: words.cleared } : {}),
          address: address + '.' + (i + 1),
          kind: 'assistant',
          refused: !!r.refused,
          text: isHidden ? ISOLATED_TEXT : (body || words.missing),
          tool: null,
        };
      }
      return {
        ...(meta.detail_cleared_at ? { cleared: true, detail: words.cleared } : {}),
        address: address + '.' + (i + 1),
        kind: r.kind,
        refused: !!r.refused,
        text: isHidden ? ISOLATED_TEXT : (r.text ?? words.missing),
        tool: tool
          ? { name: tool.name, input: meta.input_preview ?? Array.from(tool.input).slice(0, 200).join(''), status: tool.status, exit_code: tool.exit_code }
          : null,
      };
    }),
  };
}

export function formatToolText(tool: { input: string; output: string; error: string | null }, language: RecordLanguage = 'zh') {
  const words = RECORD_TEXT[language];
  return [tool.input && words.input + '\n' + tool.input, tool.output && words.output + '\n' + tool.output, tool.error && words.error + '\n' + tool.error]
    .filter(Boolean).join('\n\n');
}

export function textPage(text: string, offset: number) {
  const chars = Array.from(text);
  const end = offset + 4000;
  return { text: chars.slice(offset, end).join(''), total: chars.length, next_offset: end < chars.length ? end : null };
}

export function readItem(
  db: DatabaseSync,
  shortId: string,
  turn: number,
  item: number,
  { offset, language = 'zh' }: { offset: number; language?: RecordLanguage },
) {
  const { key, short } = resolveSession(db, shortId);
  const address = 's:' + short + '#' + turn + '.' + item;
  const row = db
    .prepare(`SELECT v.*, e.base_key AS event_key, e.content_hash FROM context_turn_events v JOIN source_events e ON e.id=v.latest_event
      WHERE v.session_key=? AND v.n=? ORDER BY v.first_event LIMIT 1 OFFSET ?`)
    .get(key, turn, item - 1) as StoredItem | undefined;
  if (!row) throw new ContextAddressError(`找不到回合条目：${address}`);
  const meta = JSON.parse(row.meta ?? '{}') as EventMeta;
  const tool = meta.tool;
  const isAgentMessage = tool?.name === 'agent_message';
  const cleared = meta.detail_cleared_at ? { ts: row.ts, hash: row.content_hash } : null;
  const missing = !!cleared || row.text === null || (!tool && row.text === '');
  const words = RECORD_TEXT[language];
  const rawBody = tool && !missing ? (isAgentMessage ? agentMessageBody(tool) || (row.text ?? '') : formatToolText(tool, language)) : (row.text ?? '');
  const page = textPage(rawBody, offset);
  let text = page.text;
  if (cleared && tool) text = isAgentMessage ? words.cleared : `${words.cleared} · ${tool.name} ${meta.input_preview ?? ''} · ${tool.status}`;
  else if (missing) text = words.missing;
  return {
    address,
    kind: isAgentMessage ? 'assistant' : row.kind,
    missing,
    cleared,
    ...page,
    text,
    truncated: tool ? { input: tool.input_truncated, output: tool.output_truncated } : (meta.text_truncated ?? null),
    refused: !!row.refused,
    pointer: { server_id: row.server_id, agent_id: row.stream_id, event_key: row.event_key },
  };
}
