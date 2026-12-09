import type { DatabaseSync } from 'node:sqlite';

import type { ProjectDetail } from './read.ts';
import { mergeTarget, sessionTitles } from '../server/sessions-repo.ts';
import { assignShortIds } from '../shared/session-key.ts';

/** Item IDs survive project merges. Match the primary record of each change against its current project. */
export function readWorkEvidence(db: DatabaseSync, projectId: string, entity?: string): Record<string, string[]> {
  const rows = db.prepare(`WITH RECURSIVE work(entity) AS (
    SELECT 'todos:' || id FROM todos WHERE project_id = :project AND deleted_at IS NULL
    UNION ALL SELECT 'milestones:' || id FROM milestones WHERE project_id = :project AND deleted_at IS NULL
    UNION ALL SELECT 'decisions:' || id FROM decisions WHERE project_id = :project AND deleted_at IS NULL
    UNION ALL SELECT 'blockers:' || id FROM blockers WHERE project_id = :project AND deleted_at IS NULL
  ), revisions(id, entity, evidence, next, active) AS (
    SELECT e.id, e.entity, e.evidence, e.reverted_by, 1 FROM events e JOIN work ON work.entity = e.entity
    WHERE e.reverts IS NULL AND e.evidence <> '[]' AND (:entity IS NULL OR e.entity = :entity)
    UNION ALL
    SELECT r.id, r.entity, r.evidence, e.reverted_by, 1 - r.active
    FROM revisions r JOIN events e ON e.id = r.next AND e.id > r.id
  )
  SELECT r.entity, ref.value AS ref FROM revisions r
  JOIN json_each(CASE WHEN json_valid(r.evidence) THEN r.evidence ELSE '[]' END) ref
  WHERE r.next IS NULL AND r.active = 1 AND ref.type='text'
  GROUP BY r.entity, ref.value ORDER BY max(r.id) DESC, min(ref.key)`).all({ project: projectId, entity: entity ?? null });
  const refs: Record<string, string[]> = {};
  for (const row of rows) (refs[String(row.entity)] ??= []).push(String(row.ref));
  return refs;
}

export function projectWorkSources(db: DatabaseSync, project: ProjectDetail) {
  const work_evidence = readWorkEvidence(db, project.id);
  const refs = new Set([...Object.values(work_evidence).flat(), ...project.todos.map(t => t.checked_ref),
    ...project.milestones.map(m => m.checked_ref)]);
  const legacy = [...refs].flatMap(ref => {
    if (!ref) return [];
    const match = /^(chunk|digest):([1-9]\d*)(?:#.*)?$/.exec(ref);
    return match ? [{ ref, kind: match[1], id: match[2] }] : [];
  });
  const evidence_sessions: Record<string, { short_id: string; title: string }> = {};
  if (legacy.length) {
    const titles = sessionTitles(db);
    const ids = assignShortIds([...titles.keys()]);
    const owners = db.prepare(`SELECT r.value ->> 'ref' AS ref, coalesce(c.session_key,d.session_key) AS key
      FROM json_each(?) r
      LEFT JOIN chunks c ON r.value ->> 'kind' = 'chunk' AND c.id = r.value ->> 'id'
      LEFT JOIN digests d ON r.value ->> 'kind' = 'digest' AND d.id = r.value ->> 'id'`).all(JSON.stringify(legacy));
    for (const owner of owners) {
      if (!owner.key) continue;
      const key = mergeTarget(db, String(owner.key));
      const short_id = ids.get(key);
      if (short_id) evidence_sessions[String(owner.ref)] = { short_id, title: titles.get(key) ?? '' };
    }
  }
  return { work_evidence, evidence_sessions };
}
