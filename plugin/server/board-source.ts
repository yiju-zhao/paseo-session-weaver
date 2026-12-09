import type { DatabaseSync } from 'node:sqlite';

import { entityKey, readRow } from '../../src/domain/changes.ts';
import { EVIDENCE_CHUNK_CHARS, getEvidence } from '../../src/domain/evidence.ts';
import { getSession } from '../../src/server/sessions-repo.ts';
import { readWorkEvidence } from '../../src/domain/work-evidence.ts';

const workItems = {
  t: { table: 'todos', kind: 'task' },
  m: { table: 'milestones', kind: 'milestone' },
  b: { table: 'blockers', kind: 'blocker' },
  d: { table: 'decisions', kind: 'decision' },
} as const;

function references(json: unknown): string[] {
  if (typeof json !== 'string') return [];
  try {
    const list: unknown = JSON.parse(json);
    return Array.isArray(list) ? list.filter((ref): ref is string => typeof ref === 'string' && !!ref) : [];
  } catch { return []; }
}

function projectLink(db: DatabaseSync, id: unknown) {
  if (typeof id !== 'string') return null;
  const project = db.prepare('SELECT id, title FROM projects WHERE id=? AND deleted_at IS NULL').get(id);
  return project ? { id, title: String(project.title) } : null;
}

function sessionLink(db: DatabaseSync, now: Date, key: unknown) {
  if (typeof key !== 'string') return null;
  const session = getSession(db, key, now);
  return session && { short_id: session.short_id, title: session.title };
}

function readWorkItem(db: DatabaseSync, ref: string, { table, kind }: typeof workItems[keyof typeof workItems]) {
  const record = readRow(db, table, ref);
  if (!record || record.deleted_at !== null) return null;
  const project = projectLink(db, record.project_id);
  if (!project) return null;
  const entity = entityKey(table, ref);
  const eventRefs = readWorkEvidence(db, project.id, entity)[entity] ?? [];
  return { kind, text: String(record.title ?? record.text), actor: String(record.created_by), at: String(record.created_at),
    status: typeof record.status === 'string' ? record.status : null, checked_at: typeof record.checked_at === 'string' ? record.checked_at : null,
    detail: null, project_id: project.id, project_title: project.title, session: null,
    evidence: [...new Set([...references(record.evidence), ...(typeof record.checked_ref === 'string' ? [record.checked_ref] : []), ...eventRefs])] };
}

function readConversationEvidence(db: DatabaseSync, now: Date, ref: string, base: string) {
  // The plugin's screens are in English, so is what a turn says in place of an original the center does not hold.
  const source = getEvidence(db, now, ref.startsWith('s:') ? ref : base, 'en');
  const lines = /#L([1-9]\d*)(?:-L([1-9]\d*))?$/.exec(ref);
  if (source?.kind !== 'chunk' || !lines) return source;
  // A valid citation can refer to a line beyond the standard 4,000-character preview.
  const text = db.prepare('SELECT text FROM chunks WHERE id=?').get(source.id)?.text;
  const original = typeof text === 'string' ? text.split(/\r?\n/) : [];
  const first = Number(lines[1]), last = Number(lines[2] ?? lines[1]);
  const excerpt = first >= 1 && last >= first && last <= original.length
    ? original.slice(first - 1, last).join('\n') : null;
  return { ...source, cited_lines: excerpt === null ? null : excerpt.length > EVIDENCE_CHUNK_CHARS
    ? excerpt.slice(0, EVIDENCE_CHUNK_CHARS) + '…' : excerpt };
}

export function readBoardSource(db: DatabaseSync, now: Date, ref: string) {
  const item = /^([tmbd])_[\w-]+$/.exec(ref);
  if (item) return readWorkItem(db, ref, workItems[item[1] as keyof typeof workItems]);

  const base = ref.split('#', 1)[0];
  const event = /^event:([1-9]\d*)$/.exec(base);
  const question = /^(?:question:)?(q_[\w-]+)$/.exec(base);
  if (!event && !question) return readConversationEvidence(db, now, ref, base);

  const record = event
    ? db.prepare('SELECT op AS text, reason AS detail, occurred_at AS at, actor, project_id, evidence, entity, question_id, reverted_by FROM events WHERE id=?').get(event[1])
    : db.prepare('SELECT prompt AS text, context AS detail, created_at AS at, created_by AS actor, project_id, evidence, status, session_key FROM questions WHERE id=?').get(question![1]);
  if (!record) return null;
  const project = projectLink(db, record.project_id);
  const evidence = references(record.evidence);
  let key = record.session_key;
  if (typeof record.entity === 'string') {
    const [table, ...rest] = record.entity.split(':');
    const id = rest.join(':');
    if (table === 'sessions') key = id;
    if (table === 'contributions') key = db.prepare('SELECT session_key FROM contributions WHERE id=?').get(id)?.session_key ?? null;
    if (['todos', 'milestones', 'decisions', 'blockers'].includes(table)) evidence.push(id);
  }
  if (typeof record.question_id === 'string') evidence.push('question:' + record.question_id);
  if (typeof record.reverted_by === 'number') evidence.push('event:' + record.reverted_by);
  return { kind: event ? 'event' as const : 'question' as const, text: String(record.text), detail: typeof record.detail === 'string' ? record.detail : null,
    actor: String(record.actor), at: String(record.at), checked_at: null, status: typeof record.status === 'string' ? record.status : null,
    project_id: project?.id ?? null, project_title: project?.title ?? null, session: sessionLink(db, now, key),
    evidence: [...new Set(evidence)].filter(address => address !== base) };
}
