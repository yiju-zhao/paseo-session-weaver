import type { DatabaseSync } from 'node:sqlite';

import type { PluginServerContext } from '@getpaseo/plugin/server';

import { ContextAddressError, parseAddress, parseChapterAddress } from '../../src/context/address.ts';
import { markOverviewRead, readOverview, resolveSession } from '../../src/context/read.ts';
import { getSessionMap, readChapter } from '../../src/context/session-map.ts';
import { extractSessionExtras } from '../../src/context/session-nodes.ts';
import { explicitItem } from '../../src/context/upstream.ts';
import { executeUserOperation } from '../../src/domain/execute.ts';
import type { ModuleId, ModuleItem } from '../../src/domain/modules/definition.ts';
import { briefing, homeLines, projectChanges, USER_READER } from '../../src/domain/modules/home.ts';
import { readAreas, writeAreas } from '../../src/domain/modules/ops.ts';
import { deltaFromBaseline, type ExperimentContent } from '../../src/domain/modules/progress.ts';
import { getModuleItems, getProjectBoard, listBoardSessions } from '../../src/domain/modules/read.ts';
import { sessionLinks } from '../../src/domain/read.ts';
import { OpRejected, type DomainDeps } from '../../src/domain/types.ts';
import type { OverviewSources } from '../../src/mcp/context-tools.ts';
import type { RunningCenter } from '../../src/server/center.ts';
import type { ChangeFeed } from '../../src/server/change-feed.ts';
import { collectionHealth, configuredSources, sourceState } from '../../src/server/coverage.ts';
import { requestSync } from '../../src/server/http.ts';
import { searchBase } from '../../src/server/search.ts';
import { listSessions, mergeTarget, sessionTitles } from '../../src/server/sessions-repo.ts';
import { sourceHealth, type SourceRow } from '../../src/server/sources-repo.ts';
import { assignShortIds } from '../../src/shared/session-key.ts';
import type { StreamMessage } from '../../src/shared/stream-protocol.ts';
import {
  isHostWeavingPaused, MAP_MAX_FAILURES, mapQueue, mapQueueProgress, normalizeHostKey, onlineHosts, purgeOfflineHostData,
  queueMapBackfill, readMapLanguage, retryFailedMaps, reweaveSessionMap, setHostWeavingPaused, writeMapLanguage,
} from '../../src/understand/chapters.ts';
import type { SchedulerActivity } from '../../src/understand/scheduler.ts';
import {
  baseAreas, baseAreasWrite, baseBriefing, baseChanges, baseHome, baseMapQueue, baseModule, baseOperate, baseProject, baseProjectChanges, baseRecord, baseSearch,
  baseSeen, baseSessionMap, baseSessions, baseWorkspace, boardCitationLabels, boardOverview, boardSessionMaps, boardSync,
  type sessionMapWeaving,
} from '../shared/base.ts';
import type { z } from 'zod';

import { readBoardSource } from './board-source.ts';
import { citationLabels } from './citation-labels.ts';

type Available = { db: DatabaseSync; feed: ChangeFeed; sources: OverviewSources };
type AgentLocation = { agentId: string; serverId: string };
type BaseOptions = {
  center(): Promise<Available | { reason: string }>;
  /** The center for a write; rejects while there is none. */
  writer(): Promise<{ db: DatabaseSync; deps: DomainDeps; scheduler?: RunningCenter['scheduler'] }>;
  now(): Date;
  whenReady(listen: () => void): () => void;
  /** Optional hook invoked when a session map is opened so missing/stale maps and turn headers can be prioritized. */
  onSessionMapViewed?(sessionKey: string): void;
  /** Optional live scheduler activity snapshot used to enrich `base.map-queue` with progress and worker state. */
  schedulerActivity?(): SchedulerActivity;
};
type Change = { home: boolean; projects: string[]; sessions: string[] };

/**
 * The columns of a project an event of the base may change: its settings and stage, its deletion when its creation is
 * undone, and what the user's write of one carries along.
 */
const PROJECT_COLUMNS = ['template', 'area', 'priority', 'stage', 'stage_before_park', 'merged_into', 'deleted_at', 'vetoed', 'locks', 'user_touched'];

// The same lookup the board uses to open a session's agent in Paseo.
const agentObservation = `SELECT o.external_id AS agentId, s.server_id AS serverId FROM session_sources o
  JOIN ingest_sources s USING(source_id) JOIN sessions session ON session.key=o.session_key
  WHERE s.kind='paseo' AND s.server_id IS NOT NULL AND o.session_key=?
  ORDER BY (o.source_id=session.content_owner) DESC, o.last_seen DESC, o.external_id LIMIT 1`;

/** The center's note on a turn the summary model refused (`REFUSAL_NOTE`), in the language of the plugin's screens. */
const REFUSAL_NOTE = 'The summary model refused this passage, so the center has no summary of it.';

/** Gives an item a label for each of its sources, looked up for all the items at once; a source that names nothing keeps its address. */
function sourceLabeller(db: DatabaseSync, items: Array<{ sources: string[] }>) {
  const labels = citationLabels(db, items.flatMap((item) => item.sources));
  return <Item extends { sources: string[] }>(item: Item): Item & { source_labels: Record<string, string> } =>
    ({ ...item, source_labels: Object.fromEntries(item.sources.map((source) => [source, labels[source] ?? source])) });
}

/** Gives each run of Experiments how far it is from `baseline`; the items of any other module stay as they are. */
function measurer(module: ModuleId, baseline: Record<string, unknown> | undefined) {
  return <Item extends { content: Record<string, unknown> }>(item: Item): Item & { delta_from_baseline?: number | null } => module === 'experiments'
    ? { ...item, delta_from_baseline: deltaFromBaseline(item.content as ExperimentContent, baseline as ExperimentContent | undefined) }
    : item;
}

/** What a feed message means for the base's reads; `null` when it touches none of them (questions, scheduler status). */
function changeOf(db: DatabaseSync, message: StreamMessage, sessionKeys: string[]): Change | null {
  if (message.type === 'events') {
    const projects = new Set(message.events.flatMap((event) => event.project_id ?? []));
    if (message.more) {
      const unlisted = db.prepare('SELECT DISTINCT project_id FROM events WHERE id > ? AND project_id IS NOT NULL').all(message.events.at(-1)!.id);
      for (const event of unlisted) projects.add(String(event.project_id));
    }
    return { home: true, projects: [...projects], sessions: [] };
  }
  if (message.type !== 'sessions') return null;
  // A session's state counts on the pages of the projects it is linked to.
  const projects = db
    .prepare('SELECT DISTINCT project_id FROM contributions WHERE deleted_at IS NULL AND session_key IN (SELECT value FROM json_each(?))')
    .all(JSON.stringify(sessionKeys))
    .map((link) => String(link.project_id));
  const shortIds = assignShortIds(db.prepare('SELECT key FROM sessions').all().map((session) => String(session.key)));
  // A session that is gone has no address left to read.
  return { home: true, projects, sessions: sessionKeys.flatMap((key) => (shortIds.has(key) ? ['s:' + shortIds.get(key)] : [])) };
}

type SessionMapWeaving = z.output<typeof sessionMapWeaving>;

/** Live Session Map weaving/queue/failure state for one session, surfaced directly inside the Session Map panel. */
function sessionMapWeavingStatus(
  db: DatabaseSync,
  sessionKey: string,
  map: { chapters: readonly unknown[]; turns: number; turns_behind: number },
  activity: SchedulerActivity,
): SessionMapWeaving {
  const row = db
    .prepare(
      `SELECT s.machine, m.due_since, m.failures
       FROM sessions s
       LEFT JOIN session_maps m ON m.session_key = s.key
       WHERE s.key=?`,
    )
    .get(sessionKey) as { machine: string | null; due_since: string | null; failures: number | null } | undefined;
  const failures = row?.failures ?? 0;
  const isDue = row?.due_since !== null && row?.due_since !== undefined;
  const isRegroupQueued = Boolean(activity.pendingRegroupKeys?.includes(sessionKey));
  const regroupError = activity.regroupErrors?.[sessionKey];
  const needsMap = map.chapters.length === 0 || map.turns_behind > 0 || isDue || isRegroupQueued;

  if (map.turns === 0) {
    const source = db
      .prepare(
        `SELECT EXISTS (SELECT 1 FROM session_sources WHERE session_key=? AND content_state='unloaded') AS has_unloaded,
                (SELECT lifecycle FROM sessions WHERE key=?) AS lifecycle`,
      )
      .get(sessionKey, sessionKey) as { has_unloaded: number; lifecycle: string | null } | undefined;
    if (source && (source.has_unloaded === 1 || (source.lifecycle !== null && source.lifecycle !== 'live'))) {
      return { state: 'unloaded' };
    }
    return { state: 'waiting_turn' };
  }

  if (!activity.enabled) {
    return needsMap ? { state: 'model_disabled' } : { state: 'ready' };
  }

  if ((activity.activeKind === 'map' || activity.activeKind === 'turn_headers') && activity.activeSessionKey === sessionKey) {
    return { state: 'weaving' };
  }

  if (regroupError) {
    return { state: 'failed', last_error: regroupError };
  }

  if (failures >= MAP_MAX_FAILURES) {
    return {
      state: 'failed',
      failures,
      ...(activity.lastError ? { last_error: activity.lastError } : {}),
    };
  }

  if (activity.weavingMode === 'paused' && needsMap) {
    return { state: 'paused' };
  }

  if (needsMap && isHostWeavingPaused(db, row?.machine)) {
    return { state: 'paused', reason: `host:${normalizeHostKey(row?.machine)}` };
  }

  if (activity.pausedUntil && needsMap) {
    return {
      state: 'cooling_down',
      paused_until: activity.pausedUntil,
      ...(activity.pauseReason ? { reason: activity.pauseReason } : {}),
    };
  }

  if (isDue || isRegroupQueued) {
    const busyElsewhere = activity.activeKind !== null && activity.activeSessionKey !== sessionKey;
    return {
      state: 'queued',
      ahead: busyElsewhere ? 1 : 0,
      ...(failures > 0 ? { failures } : {}),
      ...(failures > 0 && activity.lastError ? { last_error: activity.lastError } : {}),
    };
  }

  if (map.chapters.length === 0 || map.turns_behind > 0) {
    return { state: 'waiting_turn' };
  }

  return { state: 'ready' };
}

export function registerBase(server: Pick<PluginServerContext, 'handle'>, options: BaseOptions): void {
  async function read<V>(query: (center: Available, now: Date) => V | Promise<V>): Promise<{ value: V } | { reason: string }> {
    const center = await options.center();
    if ('reason' in center) return center;
    return { value: await query(center, options.now()) };
  }
  // The areas and the user's last visit are written with no event and no session change, so the feed never sees them.
  const homeListeners = new Set<() => void>();
  const homeChanged = (): void => {
    for (const notify of homeListeners) notify();
  };

  // When running as a Paseo plugin (`paseoHostSelection` set), only surface currently connected Paseo daemons
  // across Dashboard, Project Pages, and Session rows — never stale disconnected or legacy non-Paseo hosts.
  const allowedHostsOf = (db: DatabaseSync, sources: OverviewSources, now: Date): ReadonlySet<string> | undefined =>
    sources.config.paseoHostSelection ? onlineHosts(db, now) : undefined;

  server.handle(baseHome, ({ area, language }) => read(({ db, sources }, now) => ({
    ...homeLines(db, now, { area }, language, { allowedHosts: allowedHostsOf(db, sources, now) }),
    sources: collectionHealth(db, sources.config, now),
  })));
  server.handle(baseWorkspace, ({ directory, serverId, language }) => read(({ db, sources }, now) => {
    const sessions = db.prepare(`SELECT DISTINCT o.session_key FROM session_sources o JOIN ingest_sources s USING(source_id)
      WHERE s.kind='paseo' AND s.server_id=? AND o.cwd=?`).all(serverId, directory);
    if (!sessions.length) return [];
    const links = sessionLinks(db);
    const ids = new Set(sessions.flatMap((observation) => links.get(String(observation.session_key)) ?? []).map((project) => project.id));
    if (ids.size === 0) return [];
    return homeLines(db, now, {}, language, { allowedHosts: allowedHostsOf(db, sources, now) }).lines.filter((line) => ids.has(line.project_id));
  }));
  server.handle(baseProject, ({ id, language }) => read(({ db, sources }, now) => {
    const board = getProjectBoard(db, now, id, language, { allowedHosts: allowedHostsOf(db, sources, now) });
    if (board === null) return null;
    const labelled = sourceLabeller(db, board.modules.flatMap((module) => module.slots.flatMap((slot) => slot.shown)));
    const baseline = board.modules.find((module) => module.id === 'experiments')?.slots.find((slot) => slot.id === 'baseline')?.shown[0]?.content;
    return {
      ...board, modules: board.modules.map((module) => {
        const measured = measurer(module.id, baseline);
        return { ...module, slots: module.slots.map((slot) => ({ ...slot, shown: slot.shown.map((item) => measured(labelled(item))) })) };
      }),
    };
  }));
  server.handle(baseSessions, ({ project, include_recent }) => read(({ db, sources }, now) => {
    const agent = db.prepare(agentObservation);
    const allowedHosts = allowedHostsOf(db, sources, now);
    return listBoardSessions(db, now, project ?? null, { includeRecent: include_recent, allowedHosts }).map(({ key, ...session }) => ({
      ...session, agent: (agent.get(key) as { agentId: string; serverId: string } | undefined) ?? null,
    }));
  }));
  server.handle(baseModule, ({ project, module }) => read(({ db }) => {
    if (!db.prepare('SELECT 1 FROM projects WHERE id=? AND deleted_at IS NULL').get(project)) return null;
    const lists = getModuleItems(db, project, module);
    const labeller = sourceLabeller(db, lists.flatMap((list) => [...list.active, ...list.done, ...list.superseded, ...list.archived, ...list.deleted]));
    const measured = measurer(module, lists.find((list) => list.id === 'baseline')?.active[0]?.content);
    const labelled = <Item extends ModuleItem>(item: Item) => measured(labeller(item));
    return lists.map((list) => ({
      ...list, active: list.active.map(labelled), done: list.done.map(labelled), superseded: list.superseded.map(labelled), archived: list.archived.map(labelled),
      deleted: list.deleted.map(labelled),
    }));
  }));
  server.handle(baseSessionMap, (input) => read(({ db }, now) => {
    let observed: string;
    if ('session' in input) {
      const parsed = parseAddress(input.session);
      if (parsed.kind !== 'session') throw new ContextAddressError('Expected a session address');
      try {
        observed = resolveSession(db, parsed.session).key;
      } catch (error) {
        // An address outlives its session the way a citation does: nothing is there.
        if (error instanceof ContextAddressError) return null;
        throw error;
      }
    } else {
      // The session overview beside a conversation knows only the agent Paseo runs it in.
      const row = db.prepare(`SELECT o.session_key FROM session_sources o JOIN ingest_sources s USING(source_id)
        WHERE s.kind='paseo' AND s.server_id=? AND o.external_id=?`).get(input.serverId, input.agentId) as { session_key: string } | undefined;
      if (row === undefined) return null;
      observed = row.session_key;
    }
    const key = mergeTarget(db, observed);
    const map = getSessionMap(db, now, key);
    const { nodes, resources, active_goal, turn_headers } = extractSessionExtras(db, key, map);
    options.onSessionMapViewed?.(key);
    const weaving = options.schedulerActivity
      ? sessionMapWeavingStatus(db, key, map, options.schedulerActivity())
      : undefined;
    return {
      ...map,
      nodes,
      resources,
      active_goal,
      turn_headers,
      projects: sessionLinks(db).get(key) ?? [],
      agent: (db.prepare(agentObservation).get(key) as { agentId: string; serverId: string } | undefined) ?? null,
      ...(weaving ? { weaving } : {}),
    };
  }));
  server.handle(baseProjectChanges, ({ project }) => read(({ db }, now) => projectChanges(db, now, project)));
  server.handle(baseSearch, ({ query, area }) => read(({ db }) => searchBase(db, query, area)));
  server.handle(baseMapQueue, () => read(({ db }, now) => {
    const queue = mapQueueProgress(db, now);
    if (!options.schedulerActivity) return { due: queue.due, stopped: queue.stopped, unmapped: queue.unmapped };
    const activity = options.schedulerActivity();
    let activeLabel: string | null = null;
    let activeHost: string | null = null;
    if (activity.activeSessionKey) {
      const row = db.prepare('SELECT machine FROM sessions WHERE key = ?').get(activity.activeSessionKey) as { machine: string | null } | undefined;
      activeLabel = sessionTitles(db).get(activity.activeSessionKey) || null;
      activeHost = row?.machine?.trim() || null;
    } else if (activity.activeProjectId) {
      const row = db.prepare('SELECT title FROM projects WHERE id = ?').get(activity.activeProjectId) as { title: string | null } | undefined;
      activeLabel = row?.title?.trim() || null;
    }
    return {
      due: queue.due,
      stopped: queue.stopped,
      unmapped: queue.unmapped,
      progress: {
        mapped: queue.mapped,
        total: queue.total,
        dueLive: queue.due_live,
        dueBackfill: queue.due_backfill,
        enabled: activity.enabled,
        weavingMode: activity.weavingMode,
        mapLanguage: readMapLanguage(db),
        activeKind: activity.activeKind,
        activeLabel,
        activeHost,
        aheadReviews: activity.aheadReviews,
        aheadCurates: activity.aheadCurates,
        aheadRealtimeDigests: activity.aheadRealtimeDigests,
        aheadModules: activity.aheadModules,
        aheadBackfillDigests: activity.aheadBackfillDigests,
        pausedUntil: activity.pausedUntil,
        pauseReason: activity.pauseReason,
        lastError: activity.lastError,
        lastMappedAt: queue.last_mapped_at,
        byHost: queue.by_host.map((item) => ({
          host: item.host,
          mapped: item.mapped,
          due: item.due,
          stopped: item.stopped,
          unmapped: item.unmapped,
          total: item.total,
          lastMappedAt: item.last_mapped_at,
          online: item.online,
          paused: item.paused,
        })),
      },
    };
  }));
  server.handle(baseBriefing, ({ area, language }) => read(({ db }, now) => briefing(db, now, { area, reader: USER_READER }, language)));
  server.handle(baseAreas, () => read(({ db }) => readAreas(db)));
  server.handle(baseRecord, ({ address, offset }) => read(async ({ db, sources }, now) => {
    const chapter = parseChapterAddress(address);
    const parsed = chapter === null && address.startsWith('s:') ? parseAddress(address) : null;
    if (parsed?.kind === 'session') throw new ContextAddressError('Expected a turn, turn item or chapter address');
    if (chapter === null && parsed === null && !/^(?:event|question|chunk|digest):/.test(address)) throw new ContextAddressError('Expected an evidence address');
    try {
      if (chapter) {
        const found = readChapter(db, now, chapter.session, chapter.chapter);
        return found && { kind: 'chapter' as const, address, ...found };
      }
      if (parsed?.kind === 'item') {
        const { kind: itemKind, ...item } = await explicitItem(db, parsed.session, parsed.turn, parsed.item, offset ?? 0, sources.upstream, { language: 'en' });
        return { kind: 'item' as const, item_kind: itemKind, ...item };
      }
    } catch (error) {
      // A citation outlives what it points at: its session or item may be gone, which is "nothing there", not a fault.
      if (error instanceof ContextAddressError) return null;
      throw error;
    }
    const source = readBoardSource(db, now, address);
    if (source === null) return null;
    if (source.kind === 'event' || source.kind === 'question') return { ...source, kind: source.kind, address };
    // The prefixes above leave only conversation evidence: a turn, a chunk or a digest.
    if (!('chunks' in source) || source.missing) return null;
    const located = { address, session: source.session && { short_id: source.session.short_id, title: source.session.title }, ts_start: source.ts_start, ts_end: source.ts_end };
    if (source.kind === 'turn') {
      // Turn numbers can have gaps, so the neighbours are looked up rather than counted.
      const { previous, next } = db.prepare(`SELECT (SELECT max(n) FROM turns WHERE session_key=?1 AND n<?2) AS previous,
        (SELECT min(n) FROM turns WHERE session_key=?1 AND n>?2) AS next`).get(source.session_key, source.id) as { previous: number | null; next: number | null };
      const turnAddress = (n: number | null): string | null => n === null ? null : source.turn!.address.slice(0, source.turn!.address.lastIndexOf('#') + 1) + n;
      return {
        kind: 'turn' as const, ...located, refusal_note: source.refusal_note === undefined ? null : REFUSAL_NOTE, items: source.turn!.items,
        previous: turnAddress(previous), next: turnAddress(next),
      };
    }
    return {
      kind: source.kind, ...located, cited_lines: 'cited_lines' in source && typeof source.cited_lines === 'string' ? source.cited_lines : null,
      digest: source.digest, chunks: source.chunks.map(({ id, kind, text, truncated }) => ({ id, kind, text, truncated })),
    };
  }));

  server.handle(baseOperate, async ({ op, args }) => {
    const { db, deps, scheduler } = await options.writer();
    if (op === 'revert_event') {
      // Undo reaches as far as this surface writes; an event of the old ledger is undone where that is shown. An event
      // that does not exist is left to the operation to refuse.
      const event = db.prepare('SELECT before, after FROM events WHERE id = ?').get(args.event_id) as { before: string; after: string } | undefined;
      const inserted = JSON.parse(event?.before ?? '{}') as Record<string, unknown>;
      const changed = Object.entries(JSON.parse(event?.after ?? '{}') as Record<string, Record<string, unknown>>);
      const hasProject = changed.some(([entity]) => entity.startsWith('projects:'));
      const isOfBase = changed.every(([entity, columns]) =>
        entity.startsWith('module_items:') ||
        (entity.startsWith('projects:') && (inserted[entity] === null || Object.keys(columns).every((column) => PROJECT_COLUMNS.includes(column)))) ||
        // A project created from a session links it in the same event, and a merge carries the project's sessions along.
        (entity.startsWith('contributions:') && hasProject));
      if (!isOfBase) {
        return {
          status: 'rejected' as const, code: 'not_allowed',
          message: `event ${args.event_id} changed more than module items and a project's settings, stage or creation`,
        };
      }
    }
    const outcome = executeUserOperation(db, deps, op, args);
    if (outcome.status === 'applied' && outcome.project_review_queued) {
      scheduler?.requestProjectReview?.();
    }
    return outcome;
  });
  server.handle(baseAreasWrite, async ({ areas }) => {
    const { db, deps } = await options.writer();
    try {
      const saved = writeAreas(db, areas, deps.now());
      homeChanged();
      return { areas: saved };
    } catch (error) {
      if (error instanceof OpRejected) return { status: 'rejected' as const, code: error.code, message: error.message };
      throw error;
    }
  });
  server.handle(baseSeen, async ({ through }) => {
    const { db, deps } = await options.writer();
    // A cursor past the newest event would hide changes that have not happened yet.
    const { newest } = db.prepare('SELECT coalesce(max(id), 0) AS newest FROM events').get() as { newest: number };
    markOverviewRead(db, USER_READER, deps.now(), Math.min(through, newest));
    homeChanged();
    return { ok: true as const };
  });

  server.handle(boardOverview, ({ markRead }) => read(({ db, sources }, now) => {
    const overview = readOverview(db, now, 'panel', sources, 'en');
    const sessions = listSessions(db, {}, now);
    const byKey = new Map(sessions.map((session) => [session.key, session]));
    const byAddress = new Map(sessions.map((session) => ['s:' + session.short_id, session]));
    const agent = db.prepare(agentObservation);
    const question = db.prepare('SELECT project_id, session_key FROM questions WHERE id=?');
    const title = db.prepare('SELECT title FROM projects WHERE id=? AND deleted_at IS NULL');
    const targets = Object.fromEntries(overview.pending.map(({ ref }) => {
      const q = ref.startsWith('q_') ? question.get(ref) : undefined;
      const session = q?.session_key ? byKey.get(String(q.session_key)) : byAddress.get(ref);
      const project = q?.project_id ? String(q.project_id) : ref.startsWith('p_') ? ref : null;
      const projectTitle = project ? title.get(project)?.title : null;
      return [ref, {
        address: session ? 's:' + session.short_id : null,
        agent: session ? (agent.get(session.key) as AgentLocation | undefined) ?? null : null,
        project,
        projectTitle: typeof projectTitle === 'string' ? projectTitle : null,
      }];
    }));
    const gaps = new Map(overview.sources.map((s) => [s.id, s]));
    const configured = configuredSources(db, sources.config);
    const sourceRows = new Map(
      (db.prepare('SELECT * FROM ingest_sources WHERE retired_at IS NULL').all() as SourceRow[])
        .map((row) => [row.source_id, row]),
    );
    const activeSourceIds = new Set(configured.keys());
    // Include actively connected Client Mode pushing Paseo companions alongside directly collected hosts.
    const clientPushRows: SourceRow[] = [];
    if (sources.config.paseoHostSelection) {
      for (const row of sourceRows.values()) {
        if (row.kind !== 'paseo' || activeSourceIds.has(row.source_id)) continue;
        const health = sourceHealth(row, now);
        if (health.collectorAlive && health.daemonOk) {
          activeSourceIds.add(row.source_id);
          clientPushRows.push(row);
        }
      }
    }
    const observations = sessions.flatMap((s) => s.sources).filter((o) => activeSourceIds.has(o.source_id));
    const contentGaps = observations.reduce((count, o) => count + o.gaps, 0);
    const incomplete = observations.filter((o) => o.content_state && o.content_state !== 'current').length;
    const machines = [
      ...[...configured].map(([id, source]) => {
        const row = sourceRows.get(id);
        return {
          id,
          machine: source.machine,
          state: gaps.get(id)?.state ?? sourceState(row, now),
          last_sync: row?.last_snapshot_at ?? row?.collector_heartbeat ?? gaps.get(id)?.last_sync ?? null,
          serverId: row?.server_id ?? null,
          mode: 'direct' as const,
        };
      }),
      ...clientPushRows.map((row) => ({
        id: row.source_id,
        machine: row.machine,
        state: 'ok' as const,
        last_sync: row.last_snapshot_at ?? row.collector_heartbeat ?? null,
        serverId: row.server_id ?? null,
        mode: 'client_push' as const,
      })),
    ];
    const hosts = sources.config.paseoHostSelection?.();
    if (markRead) markOverviewRead(db, 'panel', now, overview.last_event_id);
    return {
      overview,
      targets,
      contentGaps,
      incomplete,
      at: now.toISOString(),
      machines,
      excluded: hosts ? hosts.total - hosts.selected.length : 0,
      usage: sources.toolUsage?.() ?? null,
    };
  }));
  server.handle(boardCitationLabels, ({ refs }) => read(({ db }) => citationLabels(db, refs)));
  server.handle(boardSync, async () => {
    const sync = requestSync((await options.writer()).scheduler ?? null);
    if ('error' in sync) return { status: 'rejected' as const, code: sync.error, message: 'Enable analysis to sync.' };
    return sync;
  });
  server.handle(boardSessionMaps, async (request) => {
    const { db, deps, scheduler } = await options.writer();
    let changed = 0;
    let pausedHosts: string[] | undefined;
    if (request.action === 'backfill') {
      changed = queueMapBackfill(db, deps.now(), request.limit);
      scheduler?.requestManualWeave?.();
    } else if (request.action === 'retry') {
      changed = retryFailedMaps(db);
      scheduler?.resetErrors?.();
      scheduler?.requestManualWeave?.();
    } else if (request.action === 'set_mode') {
      scheduler?.setWeavingMode?.(request.mode);
    } else if (request.action === 'set_language') {
      writeMapLanguage(db, request.language, deps.now());
    } else if (request.action === 'resume') {
      scheduler?.resumeNow?.();
    } else if (request.action === 'reweave') {
      const parsed = parseAddress(request.session);
      if (parsed.kind !== 'session') throw new ContextAddressError('Expected a session address');
      const key = mergeTarget(db, resolveSession(db, parsed.session).key);
      if (reweaveSessionMap(db, deps.now(), key)) {
        changed = 1;
        scheduler?.prioritizeSessionMap?.(key);
        scheduler?.prioritizeTurnHeaders?.(key);
        scheduler?.requestManualWeave?.();
      }
    } else if (request.action === 'regroup') {
      const parsed = parseAddress(request.session);
      if (parsed.kind !== 'session') throw new ContextAddressError('Expected a session address');
      const key = mergeTarget(db, resolveSession(db, parsed.session).key);
      if (!scheduler) {
        throw new Error('Enable an analysis model in Settings → Models before regrouping.');
      }
      const sessionRow = db.prepare('SELECT machine FROM sessions WHERE key=?').get(key) as { machine: string | null } | undefined;
      if (isHostWeavingPaused(db, sessionRow?.machine)) {
        throw new Error(`Weaving is paused for ${normalizeHostKey(sessionRow?.machine)}. Resume it in Settings → Sources first.`);
      }
      if (scheduler.prioritizeRegroupSessionMap?.(key)) {
        changed = 1;
        scheduler.requestManualWeave?.();
      }
    } else if (request.action === 'set_host_paused') {
      const wasPaused = isHostWeavingPaused(db, request.host);
      pausedHosts = setHostWeavingPaused(db, request.host, request.paused, deps.now());
      changed = wasPaused === request.paused ? 0 : 1;
      if (!request.paused) scheduler?.wake?.();
      homeChanged();
    } else if (request.action === 'purge_offline_host') {
      const purged = purgeOfflineHostData(db, request.host, deps.now());
      changed = purged.sessionsDeleted + purged.sourcesDeleted;
      homeChanged();
    }
    const weavingMode = scheduler?.getWeavingMode?.();
    return {
      changed,
      ...mapQueue(db),
      ...(weavingMode ? { weavingMode } : {}),
      ...(request.action === 'set_language' ? { mapLanguage: readMapLanguage(db) } : {}),
      ...(pausedHosts ? { pausedHosts } : {}),
    };
  });

  server.handle(baseChanges, (_, { push, signal }) => {
    if (signal.aborted) return;
    let unsubscribe: (() => void) | undefined;
    const emit = (change: 'ready' | Change): void =>
      void push(change).catch((error) => { if (!signal.aborted) console.error('Base notification failed', error); });
    const notifyHome = (): void => emit({ home: true, projects: [], sessions: [] });
    async function connect(): Promise<void> {
      const center = await options.center();
      if (signal.aborted || unsubscribe) return;
      if (!('reason' in center)) {
        unsubscribe = center.feed.subscribeWithSessions((message, sessionKeys) => {
          const change = changeOf(center.db, message, sessionKeys);
          if (change) emit(change);
        });
      }
      emit('ready');
    }
    homeListeners.add(notifyHome);
    const untilReady = options.whenReady(() => void connect());
    signal.addEventListener('abort', () => { untilReady(); unsubscribe?.(); homeListeners.delete(notifyHome); }, { once: true });
    void connect();
  });
}
