import type { DatabaseSync } from 'node:sqlite';

import type { ItemState, ModuleId } from '../domain/modules/definition.ts';
import { listLabel, slotOf } from '../domain/modules/templates.ts';
import type { TemplateId } from '../domain/modules/templates.ts';
import { sessionTitles } from './sessions-repo.ts';
import { assignShortIds } from '../shared/session-key.ts';

/** `projects`: projects and their module items. `records`: what was said, messages and digests. */
export type SearchScope = 'all' | 'ledger' | 'digests' | 'messages' | 'projects' | 'records';
export type SearchHit = {
  ref: string;
  source_ref?: string;
  kind: 'project' | 'milestone' | 'todo' | 'decision' | 'blocker' | 'module_item' | 'digest' | 'message';
  project_id: string | null;
  session_key: string | null;
  ts: string | null;
  snippet: string;
};

const indexedTables = ['projects', 'milestones', 'todos', 'decisions', 'blockers', 'digests', 'turn_items', 'module_items'];
const columns = 'rowid, body, ref, kind, project_id, session_key, ts';

export function rebuildSearchIndex(db: DatabaseSync): void {
  db.exec('SAVEPOINT rebuild_search');
  try {
    db.exec('DELETE FROM search_index');
    for (const table of indexedTables)
      db.exec(`INSERT INTO search_index(${columns})
      SELECT docid, body, ref, kind, project_id, session_key, ts FROM search_${table}`);
    db.exec('RELEASE rebuild_search');
  } catch (error) {
    db.exec('ROLLBACK TO rebuild_search; RELEASE rebuild_search');
    throw error;
  }
}

export function searchContext(
  db: DatabaseSync,
  query: string,
  options: {
    scope: SearchScope;
    projectId?: string;
    sessionKey?: string;
    /** Only what belongs to a project of this area, or to a session linked to one. */
    area?: string;
    limit: number;
  },
): SearchHit[] {
  const term = query.trim();
  if (!term) return [];
  const short = Array.from(term).length < 3;
  const match = short ? "body LIKE ? ESCAPE '\\'" : 'search_index MATCH ?';
  const needle = short ? '%' + term.replace(/[\\%_]/g, '\\$&') + '%' : '"' + term.replaceAll('"', '""') + '"';
  const scopes = {
    all: '1', ledger: 'i.project_id IS NOT NULL', messages: "kind='message'", digests: "kind='digest'", projects: "kind IN ('project','module_item')", records: 'i.project_id IS NULL',
  };
  const rows = db
    .prepare(
      `SELECT i.ref, i.kind, i.session_key, i.ts, i.body,
    coalesce(i.project_id, (SELECT c.project_id FROM contributions c JOIN projects p ON p.id=c.project_id
      WHERE c.session_key=i.session_key AND c.deleted_at IS NULL AND p.deleted_at IS NULL AND (? IS NULL OR c.project_id=?) ORDER BY c.project_id LIMIT 1)) AS linked_project
    FROM search_index i WHERE ${match} AND ${scopes[options.scope]}
    AND (i.project_id IS NULL OR EXISTS(SELECT 1 FROM projects p WHERE p.id=i.project_id AND p.deleted_at IS NULL))
    AND (? IS NULL OR linked_project=?) AND (? IS NULL OR i.session_key=?)
    AND (? IS NULL OR EXISTS(SELECT 1 FROM projects p WHERE p.area=? AND p.deleted_at IS NULL AND (p.id=i.project_id
      OR p.id IN (SELECT c.project_id FROM contributions c WHERE c.session_key=i.session_key AND c.deleted_at IS NULL))))
    ORDER BY i.ts DESC, i.rowid LIMIT ?`,
    )
    .all(
      options.projectId ?? null,
      options.projectId ?? null,
      needle,
      options.projectId ?? null,
      options.projectId ?? null,
      options.sessionKey ?? null,
      options.sessionKey ?? null,
      options.area ?? null,
      options.area ?? null,
      options.limit,
    ) as Array<Omit<SearchHit, 'snippet' | 'project_id'> & { body: string; linked_project: string | null }>;
  // A later session can extend an earlier short ID. Resolve the display address against today's complete directory.
  const shortIds = assignShortIds(
    db
      .prepare('SELECT key FROM sessions')
      .all()
      .map((s) => String(s.key)),
  );
  return rows.map(({ body, linked_project, ...hit }) => {
    const start = Math.max(0, body.toLowerCase().indexOf(term.toLowerCase()) - 40);
    const snippet = (start ? '…' : '') + body.slice(start, start + Math.max(120, term.length + 40));
    const shortId = hit.session_key && shortIds.get(hit.session_key);
    let ref = hit.ref;
    if (shortId && hit.kind === 'message') ref = 's:' + shortId + hit.ref.slice(hit.ref.lastIndexOf('#'));
    else if (shortId && hit.kind === 'digest') ref = 's:' + shortId;
    return { ...hit, ref, ...(hit.kind === 'digest' ? { source_ref: hit.ref } : {}), project_id: linked_project, snippet };
  });
}

/** What the base's search finds: a project, an item of one of its modules, or something said in a session. */
export type BaseSearchHit =
  | { kind: 'project'; project_id: string; title: string; snippet: string }
  | { kind: 'module_item'; project_id: string; project_title: string; module: ModuleId; list: string; item_id: string; state: ItemState; snippet: string }
  | { kind: 'message' | 'digest'; address: string; session_title: string | null; project_id: string | null; project_title: string | null; at: string | null; snippet: string };

/** How many hits each half of the base's search lists: the projects and their items, then the records. */
const BASE_SEARCH_LIMIT = 20;

/**
 * The search of the Task Manager's home page: projects by title, then module items, then the messages and digests
 * that match, each with what opens it (a project id, or an evidence address). `area` limits all three to its projects.
 */
export function searchBase(db: DatabaseSync, query: string, area?: string): BaseSearchHit[] {
  const ledger = searchContext(db, query, { scope: 'projects', area, limit: BASE_SEARCH_LIMIT });
  const records = searchContext(db, query, { scope: 'records', area, limit: BASE_SEARCH_LIMIT });
  const project = db.prepare('SELECT title FROM projects WHERE id = ?');
  const item = db.prepare('SELECT m.module, m.slot, m.state, p.title, p.template FROM module_items m JOIN projects p ON p.id = m.project_id WHERE m.id = ?');
  const sessions = sessionTitles(db);
  const titleOf = (id: string): string => String(project.get(id)!.title);
  return [
    ...ledger.filter((hit) => hit.kind === 'project').map((hit) => ({ kind: 'project' as const, project_id: hit.ref, title: titleOf(hit.ref), snippet: hit.snippet })),
    ...ledger.filter((hit) => hit.kind === 'module_item').map((hit) => {
      const found = item.get(hit.ref) as { module: ModuleId; slot: string; state: ItemState; title: string; template: TemplateId | null };
      return {
        kind: 'module_item' as const, project_id: hit.project_id!, project_title: found.title, module: found.module,
        list: listLabel(found.module, slotOf(found.module, found.slot)!, found.template), item_id: hit.ref, state: found.state, snippet: hit.snippet,
      };
    }),
    ...records.map((hit) => ({
      kind: hit.kind as 'message' | 'digest', address: hit.source_ref ?? hit.ref, session_title: sessions.get(hit.session_key!) || null,
      project_id: hit.project_id, project_title: hit.project_id === null ? null : titleOf(hit.project_id), at: hit.ts, snippet: hit.snippet,
    })),
  ];
}
