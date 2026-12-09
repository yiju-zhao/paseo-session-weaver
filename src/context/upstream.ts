import type { DatabaseSync } from 'node:sqlite';
import { readItem, readTurn, textPage } from './read.ts';
import type { RecordLanguage } from './read.ts';

export type EventPointer = { server_id: string; agent_id: string; event_key: string; ts: string | null; hash: string };
export type Upstream = (pointer: EventPointer, signal: AbortSignal) => Promise<{ text: string } | { reason: string }>;
const READ_TIMEOUT_MS = 15_000;

/** Why a cleared original could not be read back from Paseo, and where to open it instead. */
const UPSTREAM_TEXT: Record<RecordLanguage, { timeout: string; unreadable: string; open(host: string, agent: string): string }> = {
  zh: { timeout: '回源读取超时', unreadable: '无法读取上游时间线', open: (host, agent) => `在 Paseo 的主机 ${host} 中打开 agent ${agent}` },
  en: { timeout: 'Reading it back from Paseo timed out.', unreadable: 'The Paseo timeline could not be read.', open: (host, agent) => `Open agent ${agent} on the Paseo host ${host}.` },
};

export async function explicitItem(db: DatabaseSync, session: string, turn: number, item: number, offset: number, upstream?: Upstream,
  { signal = AbortSignal.timeout(READ_TIMEOUT_MS), language = 'zh' }: { signal?: AbortSignal; language?: RecordLanguage } = {}) {
  const raw = readItem(db, session, turn, item, { offset, language });
  const words = UPSTREAM_TEXT[language];
  if (!upstream || !raw.cleared) return raw;
  const expired = Promise.withResolvers<never>();
  const abort = () => expired.reject(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  let reason: string;
  try {
    signal.throwIfAborted();
    const result = await Promise.race([upstream({ ...raw.pointer, ...raw.cleared }, signal), expired.promise]);
    if ('text' in result) return { ...raw, ...textPage(result.text, offset), missing: false, truncated: null };
    reason = result.reason;
  } catch {
    reason = signal.aborted ? words.timeout : words.unreadable;
  } finally {
    signal.removeEventListener('abort', abort);
  }
  return { ...raw, text: [raw.text, reason, words.open(raw.pointer.server_id, raw.pointer.agent_id)].join('\n') };
}

export async function explicitTurn(db: DatabaseSync, session: string, n: number, turn: ReturnType<typeof readTurn>, upstream?: Upstream) {
  if (!upstream) return turn;
  const signal = AbortSignal.timeout(READ_TIMEOUT_MS);
  for (const [index, item] of turn.items.entries()) {
    if (!item.cleared) continue;
    const raw = await explicitItem(db, session, n, index + 1, 0, upstream, { signal });
    item.detail = raw.text + (raw.next_offset === null ? '' : `\n更多原文：pm_read_raw ${item.address} offset=${raw.next_offset}`);
  }
  return turn;
}
