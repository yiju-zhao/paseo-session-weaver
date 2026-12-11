import type { PluginRpcContract } from '@getpaseo/plugin';

import { elapsed, foldLine, isSettled, type ItemState, type ModuleId, type ModuleItem } from '../../src/domain/modules/definition.ts';
import { deltaFromBaseline, type ExperimentContent } from '../../src/domain/modules/progress.ts';
import { listLabel, MODULES, modulesOf, positionOf, slotLabel, slotOf, type TemplateId } from '../../src/domain/modules/templates.ts';
import { PRIORITIES, type Priority, type Stage } from '../../src/shared/vocab.ts';
import {
  baseAreas, baseAreasWrite, baseBriefing, baseHome, baseMapQueue, baseModule, baseOperate, baseProject, baseProjectChanges, baseRecord, baseSearch, baseSeen, baseSessionMap,
  baseSessions, boardSessionMaps,
} from '../shared/base.ts';
import { onboardingAct, onboardingStatus } from '../shared/onboarding.ts';

import { chaptersOf, CJK, excerptRecord, sessionMapOf, sessionRecord, type Session } from './fake-sessions.ts';
import { AREAS, CLOSED_PROJECTS, projectSeeds, SOURCES, UNLINKED_SESSIONS, type Bucket, type ChangeSeed, type SessionSeed } from './fixtures.ts';

// A stand-in for the plugin's server: it answers every `base.*` call from the fixtures and applies the user's
// operations to them in memory, so a screen can be used (and undone) without a center. It follows the server's rules
// only as far as a screen can tell; the real ones live in src/domain.

type Item = ModuleItem & { module: ModuleId; slot: string; deleted_at: string | null };
type Change = ChangeSeed & { event_id: number; at: string };
type Project = {
  id: string; title: string; stage: Stage; stage_before_park: Stage | null; priority: Priority | null; priority_locked: boolean; template: TemplateId | null;
  remark: { template: TemplateId; reason: string; at: string } | null; area: string | null; area_locked: boolean; updated_at: string; items: Item[]; changes: Change[];
};
type Counts = Record<Bucket, number>;
type Notice = 'ready' | { home: boolean; projects: string[]; sessions: string[] };
type Event = { project: string; undo(): void; redo(): void };
type Refusal = { status: 'rejected'; code: string; message: string };

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const QUIET_AFTER_DAYS = 7;
const BRIEFING_LIMIT = 7;
const SEARCH_LIMIT = 20;
const BUCKETS: Bucket[] = ['needs_input', 'failed', 'review', 'running', 'done'];
const PREVIEW_HOST = 'preview-host';
const dayFormat = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short' });

export type FakeBase = {
  invoke(method: string, input: unknown): Promise<unknown>;
  subscribe(method: string, input: unknown, observer: { event(event: unknown): void }): () => void;
  /** One call of every read for every project, session and cited address: what `checkFixtures` parses. */
  reads(): Array<[PluginRpcContract, unknown]>;
};

export function createFakeBase(clock: Date): FakeBase {
  const ago = (minutes: number): string => new Date(clock.getTime() - minutes * MINUTE_MS).toISOString();
  const listeners = new Set<(notice: Notice) => void>();
  const events = new Map<number, Event>();
  /** A model's change that was undone, by the revert that undid it; and each revert, by what it reverted. */
  const revertedBy = new Map<number, number>();
  const revertOf = new Map<number, number>();
  let areas = [...AREAS];
  let ids = 0;
  let eventIds = 5000;
  let hasSeenBriefing = false;
  /** The maps waiting to be written and the sessions with none, as `base.map-queue` and `board.session-maps` count them. */
  const mapQueue = { due: 3, stopped: 1, unmapped: 40 };

  const sessions: Session[] = [];
  const addSessions = (project: string | null, seeds: SessionSeed[]): void => {
    for (const seed of seeds) {
      // Short ids are eight hex digits; a session seen on a second host carries the host after `@`.
      const short = (0x9e3779b1 * (sessions.length + 1) >>> 0).toString(16).padStart(8, '0') + (sessions.length % 9 === 4 ? '@studio' : '');
      sessions.push({ short, title: seed.title, bucket: seed.bucket, reason: seed.reason, since: ago(seed.minutesAgo), project });
    }
  };

  const projects: Project[] = projectSeeds(clock).map((seed, index) => {
    const id = 'p_' + (index + 1);
    // An item needs a source, so a project with no session listed still has the one its record came from.
    addSessions(id, seed.sessions.length > 0 ? seed.sessions : [{ title: CJK.test(seed.title) ? `${seed.title}：早先的工作` : `Earlier work on ${seed.title}`, bucket: 'done', reason: 'finished', minutesAgo: seed.idleDays * 24 * 60 }]);
    const own = sessions.filter((session) => session.project === id);
    const sequence = new Map<string, number>();
    const items = seed.items.map((item, position): Item => {
      const list = item.module + '/' + item.slot;
      sequence.set(list, (sequence.get(list) ?? 0) + 1);
      const headline = MODULES[item.module].slots.find((slot) => slot.id === item.slot)!.headline;
      const isHistory = item.state !== undefined && item.state !== 'active';
      return {
        id: 'mi_' + ++ids, seq: sequence.get(list)!, module: item.module, slot: item.slot, content: item.content, locks: item.isLocked ? [headline] : [],
        state: item.state === undefined || item.state === 'deleted' ? 'active' : item.state, ended_at: isHistory && item.state !== 'deleted' ? ago(item.endedDaysAgo! * 24 * 60) : null,
        deleted_at: item.state === 'deleted' ? ago(item.endedDaysAgo! * 24 * 60) : null,
        // One to three sources: chapters of the project's sessions, and now and then a single turn.
        sources: Array.from({ length: 1 + (position % 3) }, (_, nth) => {
          const session = own[(position + nth) % own.length];
          return `s:${session.short}#${(position + nth) % 4 === 3 ? 5 + nth : 'c' + (1 + ((position + nth) % 3))}`;
        }),
        created_by: 'ai:curator', created_at: ago((seed.idleDays + 3 + (position % 20)) * 24 * 60),
      };
    });
    const outcomes = items.filter((item) => item.module === 'path');
    seed.items.forEach((item, position) => {
      if (item.requires) items[position].content = { ...item.content, depends_on: item.requires.map((required) => outcomes[required].id) };
    });
    return {
      id, title: seed.title, stage: seed.stage ?? 'build', stage_before_park: seed.stage === 'parked' ? 'build' : null, priority: seed.priority, priority_locked: false,
      template: seed.template, area: seed.area, area_locked: false, items,
      remark: seed.remark ? { ...seed.remark, at: ago(2 * 24 * 60) } : null, updated_at: ago(seed.updatedMinutesAgo),
      changes: (seed.changes ?? []).map((change, nth) => ({ ...change, event_id: ++eventIds, at: ago((nth + 1) * 26 * 60) })),
    };
  });
  addSessions(null, UNLINKED_SESSIONS);
  // Closed projects come last, so the open ones and their sessions keep the ids and short ids they always had.
  for (const seed of CLOSED_PROJECTS) {
    const id = 'p_' + (projects.length + 1);
    projects.push({
      id, title: seed.title, stage: seed.stage, stage_before_park: null, priority: null, priority_locked: false, template: seed.template, remark: null, area: seed.area,
      area_locked: false, updated_at: ago(seed.endedDaysAgo * 24 * 60), items: [], changes: [],
    });
    addSessions(id, [{ title: CJK.test(seed.title) ? `${seed.title}：收尾` : `Wrap up ${seed.title}`, bucket: 'done', reason: 'finished', minutesAgo: seed.endedDaysAgo * 24 * 60 }]);
  }
  for (const project of projects) for (const change of project.changes) events.set(change.event_id, { project: project.id, undo() {}, redo() {} });

  const countsOf = (project: string | null): Counts => Object.fromEntries(BUCKETS.map((bucket) =>
    [bucket, sessions.filter((session) => session.project === project && session.bucket === bucket).length])) as Counts;
  const lastActivityOf = (project: string | null): string => sessions.filter((session) => session.project === project).map((session) => session.since).sort().at(-1)!;
  // The server's rule (src/domain/modules/read.ts `healthOf`); the fixtures' test holds the two together.
  const healthOf = (counts: Counts, lastActivityAt: string): 'needs_you' | 'moving' | 'quiet' => {
    if (counts.needs_input + counts.failed + counts.review > 0) return 'needs_you';
    return counts.running > 0 || clock.getTime() - Date.parse(lastActivityAt) < QUIET_AFTER_DAYS * DAY_MS ? 'moving' : 'quiet';
  };
  const itemsOf = (project: Project) => (module: ModuleId, slot: string): ModuleItem[] => {
    const list = project.items.filter((item) => item.module === module && item.slot === slot && item.deleted_at === null);
    return [...list.filter((item) => item.state === 'active'), ...list.filter((item) => item.state !== 'active').sort((a, b) => (a.ended_at! < b.ended_at! ? 1 : -1))];
  };
  const find = (id: string): Project | undefined => projects.find((project) => project.id === id);
  const isClosed = (project: Project): boolean => ['done', 'abandoned', 'merged'].includes(project.stage);
  const rank = (priority: Priority | null): number => (priority === null ? PRIORITIES.length : PRIORITIES.indexOf(priority));

  const HOST_POOL = [
    ['mac-mini', 'gpu-box'],
    ['mac-mini', 'laptop'],
    ['gpu-box'],
    ['mac-mini'],
    ['laptop', 'gpu-box'],
  ] as const;
  const hostsOf = (projectId: string): string[] => {
    const idx = Math.max(0, projects.findIndex((p) => p.id === projectId));
    return [...HOST_POOL[idx % HOST_POOL.length]!];
  };

  function lineOf(project: Project) {
    const counts = countsOf(project.id);
    const lastActivityAt = lastActivityOf(project.id);
    const first = (module: ModuleId, slot: string): string | null => {
      const [item] = itemsOf(project)(module, slot).filter((each) => each.state === 'active');
      return item ? String(item.content.text) : null;
    };
    return {
      project_id: project.id, title: project.title, tier: (project.priority === 'P0' || project.priority === 'P1') && project.stage !== 'parked' ? 'focus' as const : 'later' as const,
      priority: project.priority, stage: project.stage, template: project.template, area: project.area, health: healthOf(counts, lastActivityAt),
      position: positionOf(project.template, itemsOf(project), clock, 'en') ?? first('now_next', 'now'), sentence: first('status', 'sentence'), next_step: first('now_next', 'next'), sessions: counts,
      hosts: hostsOf(project.id),
      updated_at: project.updated_at, last_activity_at: lastActivityAt,
    };
  }

  function home(area: string | undefined) {
    const scoped = projects.filter((project) => area === undefined || project.area === area);
    const order = { needs_you: 0, moving: 1, quiet: 2 };
    const unlinked = countsOf(null);
    return {
      lines: scoped.filter((project) => !isClosed(project)).map(lineOf).sort((a, b) =>
        Number(a.tier === 'later') - Number(b.tier === 'later') || rank(a.priority) - rank(b.priority) || order[a.health] - order[b.health] || (a.last_activity_at < b.last_activity_at ? 1 : -1)),
      no_project: area === undefined ? { health: healthOf(unlinked, lastActivityOf(null)), sessions: unlinked, hosts: ['mac-mini', 'laptop'], last_activity_at: lastActivityOf(null) } : null,
      // A project closed here last changed when it closed.
      closed: scoped.filter(isClosed).sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1)).map((project) => ({
        project_id: project.id, title: project.title, template: project.template, area: project.area, stage: project.stage as 'done' | 'abandoned' | 'merged', hosts: hostsOf(project.id), ended_at: project.updated_at,
      })),
      sources: SOURCES,
    };
  }

  /** As the server names a source (plugin/server/citation-labels.ts); the fixtures cite only chapters and turns. */
  function sourceLabel(address: string): string {
    const [, short, part] = /^s:([^\s#]+)#(.+)$/.exec(address)!;
    const session = sessions.find((each) => each.short === short)!;
    if (!part.startsWith('c')) return `${session.title} · Turn ${part}`;
    const chapter = chaptersOf(session)[Number(part.slice(1)) - 1];
    return `${session.title} › ${chapter.title} · ${dayFormat.format(new Date(chapter.ended_at ?? chapter.started_at))}`;
  }
  const labelled = <Item extends { sources: string[] }>(item: Item) => ({ ...item, source_labels: Object.fromEntries(item.sources.map((source) => [source, sourceLabel(source)])) });
  /** As the server measures Experiments' runs, from the first active baseline; other modules' items stay as they are. */
  const measurer = (project: Project, module: ModuleId) => {
    const [baseline] = itemsOf(project)('experiments', 'baseline').filter((item) => item.state === 'active');
    return <Item extends { content: Record<string, unknown> }>(item: Item) => module === 'experiments'
      ? { ...item, delta_from_baseline: deltaFromBaseline(item.content as ExperimentContent, baseline?.content as ExperimentContent | undefined) } : item;
  };

  function board(project: Project) {
    const line = lineOf(project);
    return {
      project: {
        id: project.id, title: project.title, stage: project.stage, stage_before_park: project.stage_before_park, priority: project.priority, priority_locked: project.priority_locked,
        template: project.template,
        template_remark: project.remark && project.remark.template !== project.template ? project.remark : null, area: project.area, area_locked: project.area_locked,
      },
      health: line.health, position: positionOf(project.template, itemsOf(project), clock, 'en'), updated_at: project.updated_at, last_activity_at: line.last_activity_at, sessions: line.sessions,
      modules: modulesOf(project.template).map((id) => ({
        id, label: MODULES[id].label, question: MODULES[id].question,
        slots: MODULES[id].slots.map((slot) => {
          const items = itemsOf(project)(id, slot.id);
          const { shown, below } = foldLine(slot, items.filter((item) => item.state === 'active'));
          const count = (state: ItemState): number => items.filter((item) => item.state === state).length;
          return {
            id: slot.id, label: slotLabel(slot, project.template), cap: slot.cap, below_line: below.length, done: count('done'), superseded: count('superseded'), archived: count('archived'),
            shown: shown.map((item) => measurer(project, id)(labelled({
              id: item.id, seq: item.seq, content: item.content, locks: item.locks, settled: isSettled(slot, item.content), source_count: item.sources.length, sources: item.sources,
              created_by: item.created_by, created_at: item.created_at,
            }))),
          };
        }),
      })),
    };
  }

  function moduleItems(project: Project, module: ModuleId) {
    const measured = measurer(project, module);
    return MODULES[module].slots.map((slot) => {
      const items = itemsOf(project)(module, slot.id);
      const active = items.filter((item) => item.state === 'active');
      const strip = ({ id, seq, state, ended_at, content, sources, locks, created_by, created_at }: ModuleItem) =>
        measured(labelled({ id, seq, state, ended_at, content, sources, locks, created_by, created_at }));
      return {
        id: slot.id, label: slotLabel(slot, project.template), cap: slot.cap, active: active.map(strip), below_line: foldLine(slot, active).below.map((item) => item.id),
        done: items.filter((item) => item.state === 'done').map(strip), superseded: items.filter((item) => item.state === 'superseded').map(strip),
        archived: items.filter((item) => item.state === 'archived').map(strip),
        deleted: project.items.filter((item) => item.module === module && item.slot === slot.id && item.deleted_at !== null).map((item) => ({ ...strip(item), deleted_at: item.deleted_at! })),
      };
    });
  }

  const sessionList = (project: string | null) => sessions.filter((session) => session.project === project)
    .sort((a, b) => BUCKETS.indexOf(a.bucket) - BUCKETS.indexOf(b.bucket) || (a.since < b.since ? -1 : 1))
    .map((session, index) => ({
      address: 's:' + session.short, title: session.title, bucket: session.bucket, reason: session.reason, since: session.since,
      // Paseo no longer knows a session it has not seen for long: such a row cannot be opened.
      agent: session.bucket === 'done' && index % 2 === 1 ? null : { agentId: 'agent-' + session.short, serverId: PREVIEW_HOST },
    }));

  /** Projects by title, then module items, then what was said in chapters, as the server orders its hits. */
  function search(query: string, area: string | undefined) {
    const needle = query.trim().toLowerCase();
    const scoped = projects.filter((project) => area === undefined || project.area === area);
    // The prose of an item, as the server indexes it: no reference ids, status words or dates.
    const words = (content: Record<string, unknown>): string => Object.entries(content).filter(([key]) => !['depends_on', 'chosen', 'status'].includes(key))
      .flatMap(([, value]) => [value].flat()).filter((value) => typeof value === 'string' && !/^\d{4}-\d{2}-\d{2}/.test(value)).join(' ');
    const said = sessions.filter((session) => area === undefined || scoped.some((project) => project.id === session.project)).flatMap((session) =>
      chaptersOf(session).flatMap((chapter) => [chapter.asked, chapter.outcome]).filter((statement) => statement.text.toLowerCase().includes(needle)).map((statement) => ({
        kind: 'message' as const, address: statement.sources[0], session_title: session.title, project_id: session.project,
        project_title: session.project === null ? null : find(session.project)!.title, at: session.since, snippet: statement.text,
      })));
    const ledger = [
      ...scoped.filter((project) => project.title.toLowerCase().includes(needle)).map((project) => ({ kind: 'project' as const, project_id: project.id, title: project.title, snippet: project.title })),
      ...scoped.flatMap((project) => project.items.filter((item) => item.deleted_at === null && words(item.content).toLowerCase().includes(needle)).map((item) => ({
        kind: 'module_item' as const, project_id: project.id, project_title: project.title, module: item.module,
        list: listLabel(item.module, slotOf(item.module, item.slot)!, project.template), item_id: item.id, state: item.state, snippet: words(item.content),
      }))),
    ];
    return [...ledger.slice(0, SEARCH_LIMIT), ...said.slice(0, SEARCH_LIMIT)];
  }

  function record(address: string, offset: number) {
    const [, short, part] = /^s:([^\s#]+)#(.+)$/.exec(address) ?? [];
    const session = sessions.find((each) => each.short === short);
    if (session) return sessionRecord(session, address, part, offset);
    const [, kind, key] = /^(chunk|digest|event|question):(.+)$/.exec(address) ?? [];
    const quoted = sessions[0];
    if (kind === 'chunk' || kind === 'digest') return excerptRecord(quoted, kind, address, key);
    if (kind === 'event' && events.has(Number(key))) {
      const owner = find(events.get(Number(key))!.project)!;
      const change = owner.changes.find((each) => each.event_id === Number(key));
      return {
        kind: 'event' as const, address, text: change?.text ?? 'A change you made in the preview.', detail: change ? change.list : null, at: change?.at ?? clock.toISOString(), actor: change ? 'ai:curator' : 'user',
        status: null, project_id: owner.id, project_title: owner.title, session: null, evidence: owner.items[0].sources,
      };
    }
    if (kind === 'question' && key === 'q_1') {
      return {
        kind: 'question' as const, address, text: 'Should the relay keep edits for 30 days?', detail: 'Field crews are sometimes offline for three weeks.', at: ago(3 * 24 * 60), actor: 'ai:curator',
        status: 'answered', project_id: projects[0].id, project_title: projects[0].title, session: { short_id: quoted.short, title: quoted.title }, evidence: [`s:${quoted.short}#c2`],
      };
    }
    return null;
  }

  function briefing(area: string | undefined) {
    const scoped = projects.filter((project) => area === undefined || project.area === area).sort((a, b) => rank(a.priority) - rank(b.priority));
    const waitingSentence = (owner: string | null): { sentence: string; at: string } | undefined => {
      const waiting = sessions.filter((session) => session.project === owner && ['needs_input', 'failed', 'review'].includes(session.bucket)).sort((a, b) => (a.since < b.since ? -1 : 1));
      if (waiting.length === 0) return undefined;
      const name = owner === null ? null : find(owner)!.title;
      const longest = elapsed(clock.getTime() - Date.parse(waiting[0].since), 'en');
      const state = { needs_input: 'needs your input', failed: 'failed', review: 'finished unread', running: '', done: '' }[waiting[0].bucket];
      return {
        at: waiting[0].since,
        sentence: waiting.length === 1
          ? `The session "${waiting[0].title}"${name === null ? ', in no project,' : ` in ${name}`} ${state} and has waited ${longest}.`
          : `${name ?? 'Outside any project,'}${name === null ? '' : ' has'} ${waiting.length} sessions ${name === null ? 'are ' : ''}waiting for you; the longest has waited ${longest}.`,
      };
    };
    const items = [
      ...scoped.flatMap((project) => {
        const waiting = waitingSentence(project.id);
        return waiting ? [{ kind: 'needs_you' as const, project_id: project.id, ...waiting }] : [];
      }),
      ...(area === undefined ? [{ kind: 'needs_you' as const, project_id: null, ...waitingSentence(null)! }] : []),
      // What moved since the last visit; reading the briefing (`base.seen`) is that visit.
      ...(hasSeenBriefing ? [] : scoped.filter((project) => project.id === 'p_3').map((project) => ({
        kind: 'position_changed' as const, project_id: project.id, at: project.updated_at,
        sentence: `${project.title} went from "2 of 7 outcomes done, working on Tax rules ported" to "${lineOf(project).position}".`,
      }))),
      ...scoped.map(lineOf).filter((line) => line.tier === 'focus' && line.health === 'quiet').map((line) => ({
        kind: 'quiet' as const, project_id: line.project_id, at: line.last_activity_at,
        sentence: `${line.title} has been quiet for ${elapsed(clock.getTime() - Date.parse(line.last_activity_at), 'en')}.`,
      })),
    ];
    return { items: items.slice(0, BRIEFING_LIMIT), omitted: Math.max(0, items.length - BRIEFING_LIMIT), through_event_id: eventIds };
  }

  const notify = (notice: Notice): void => {
    for (const listener of listeners) listener(notice);
  };
  const refuse = (code: string, message: string): Refusal => ({ status: 'rejected', code, message });
  const applied = (eventId: number, id?: string) => ({ status: 'applied' as const, id, event_id: eventId, question_ids: [], warnings: [] });

  /** Applies `change` to the project as one event, which can be reverted and brought back. */
  function write(project: Project, change: (project: Project) => void): number {
    const before = structuredClone({ ...project, changes: [] });
    change(project);
    project.updated_at = clock.toISOString();
    const after = structuredClone({ ...project, changes: [] });
    const put = (state: typeof before) => (): void => void Object.assign(project, structuredClone(state), { changes: project.changes });
    events.set(++eventIds, { project: project.id, undo: put(before), redo: put(after) });
    notify({ home: true, projects: [project.id], sessions: [] });
    return eventIds;
  }

  function operate(op: string, args: Record<string, unknown>): ReturnType<typeof applied> | Refusal {
    if (op === 'revert_event') {
      const event = events.get(Number(args.event_id));
      if (!event) return refuse('not_found', `event ${String(args.event_id)} not found`);
      event.undo();
      events.set(++eventIds, { project: event.project, undo: event.redo, redo: event.undo });
      // Reverting a revert brings the original back; anything else is now undone by this event.
      const original = revertOf.get(Number(args.event_id));
      if (original === undefined) revertedBy.set(Number(args.event_id), eventIds);
      else revertedBy.delete(original);
      revertOf.set(eventIds, Number(args.event_id));
      notify({ home: true, projects: [event.project], sessions: [] });
      return applied(eventIds);
    }
    if (op === 'create_project') {
      const id = 'p_' + (projects.length + 1);
      projects.push({
        id, title: String(args.title), stage: 'idea', stage_before_park: null, priority: (args.priority ?? null) as Priority | null, priority_locked: false, template: null, remark: null,
        area: null, area_locked: false, updated_at: clock.toISOString(), items: [], changes: [],
      });
      addSessions(id, [{ title: `Start ${String(args.title)}`, bucket: 'running', reason: null, minutesAgo: 0 }]);
      events.set(++eventIds, { project: id, undo() {}, redo() {} });
      notify({ home: true, projects: [id], sessions: [] });
      return applied(eventIds, id);
    }
    const project = op === 'unlock_field' ? projects.find((each) => each.items.some((item) => item.id === args.id)) : find(String(args.project));
    if (!project) return refuse('not_found', `project ${String(args.project ?? args.id)} not found`);
    const item = project.items.find((each) => each.id === args.id);
    if (['edit_module_item', 'complete_module_item', 'supersede_module_item', 'delete_module_item', 'restore_module_item'].includes(op) && !item) return refuse('not_found', `item ${String(args.id)} not found in project ${project.id}`);
    const nowIso = clock.toISOString();
    const active = (module: unknown, slot: unknown): Item[] => project.items.filter((each) => each.module === module && each.slot === slot && each.state === 'active' && each.deleted_at === null);
    const changes: Record<string, (project: Project) => void> = {
      add_module_item: () => {
        const list = project.items.filter((each) => each.module === args.module && each.slot === args.slot);
        const added: Item = {
          id: 'mi_' + ++ids, seq: list.length + 1, module: args.module as ModuleId, slot: String(args.slot), content: args.content as Record<string, unknown>, sources: [], locks: [],
          state: args.archived ? 'archived' : 'active', ended_at: args.archived ? nowIso : null, deleted_at: null, created_by: 'user', created_at: nowIso,
        };
        const after = active(args.module, args.slot)[Number(args.rank ?? Infinity)];
        project.items.splice(after ? project.items.indexOf(after) : project.items.length, 0, added);
      },
      edit_module_item: () => {
        const content = (args.content ?? {}) as Record<string, unknown>;
        Object.assign(item!, { content: { ...item!.content, ...content }, locks: [...new Set([...item!.locks, ...Object.keys(content)])], sources: (args.sources as string[] | undefined) ?? item!.sources });
      },
      rank_module_items: () => {
        const top = (args.ids as string[]).map((id) => project.items.find((each) => each.id === id)!);
        const first = project.items.indexOf(active(args.module, args.slot)[0]);
        project.items = project.items.filter((each) => !top.includes(each));
        project.items.splice(first, 0, ...top);
      },
      complete_module_item: () => void Object.assign(item!, { state: 'done', ended_at: nowIso }),
      supersede_module_item: () => void Object.assign(item!, { state: 'superseded', ended_at: String(args.until ?? nowIso) }),
      delete_module_item: () => void (item!.deleted_at = nowIso),
      clear_module_overflow: () => {
        for (const slot of MODULES[args.module as ModuleId].slots.filter((each) => args.slot === undefined || each.id === args.slot)) {
          for (const below of foldLine(slot, active(args.module, slot.id)).below) below.deleted_at = nowIso;
        }
      },
      restore_module_item: () => void Object.assign(item!, item!.deleted_at === null ? { state: 'active', ended_at: null } : { deleted_at: null }),
      set_template: () => void (project.template = args.template as TemplateId),
      set_area: () => void Object.assign(project, { area: args.area as string | null, area_locked: true }),
      set_priority: () => void Object.assign(project, { priority: args.priority, priority_locked: true }),
      transition_stage: () => void Object.assign(project, { stage: args.stage, stage_before_park: args.stage === 'parked' ? project.stage : null }),
      unlock_field: () => void (item!.locks = item!.locks.filter((field) => field !== args.field)),
    };
    if (!changes[op]) return refuse('not_allowed', `the preview does not apply ${op}`);
    return applied(write(project, changes[op]));
  }

  const value = <Value>(read: Value): { value: Value } => ({ value: read });
  const handlers: Record<string, (input: never) => unknown> = {
    [baseHome.name]: ({ area }: { area?: string }) => value(home(area)),
    [baseProject.name]: ({ id }: { id: string }) => value(find(id) ? board(find(id)!) : null),
    [baseSessions.name]: ({ project }: { project?: string }) => value(sessionList(project ?? null)),
    [baseModule.name]: ({ project, module }: { project: string; module: ModuleId }) => value(find(project) ? moduleItems(find(project)!, module) : null),
    [baseSessionMap.name]: (input: { session: string } | { agentId: string; serverId: string }) => {
      const session = sessions.find((each) => ('session' in input ? 's:' + each.short === input.session : 'agent-' + each.short === input.agentId && input.serverId === PREVIEW_HOST));
      if (!session) return value(null);
      const map = sessionMapOf(session);
      const addr = `s:${session.short}`;
      return value({
        ...map,
        resources: map.chapters.length > 0 ? [
          {
            key: 'file:/workspace/docs/replay-spec.md',
            kind: 'artifact' as const,
            role: 'new' as const,
            title: 'replay-spec.md',
            subtitle: 'docs/replay-spec.md',
            path: '/workspace/docs/replay-spec.md',
            chapter: 1,
            turn: 4,
            address: `${addr}#4.1`,
            match_texts: ['replay-spec.md'],
            mentions: 2,
          },
          {
            key: 'file:/workspace/src/sync/replay.ts',
            kind: 'file' as const,
            role: 'edited' as const,
            title: 'replay.ts',
            subtitle: 'src/sync/replay.ts',
            path: '/workspace/src/sync/replay.ts',
            chapter: Math.min(2, map.chapters.length),
            turn: 12,
            address: `${addr}#12.2`,
            match_texts: ['replay.ts'],
            mentions: 4,
          },
          {
            key: 'url:https://github.com/tidewater/sync/pull/142',
            kind: 'pr' as const,
            role: 'pr' as const,
            title: 'tidewater/sync#142',
            subtitle: 'PR · tidewater/sync',
            url: 'https://github.com/tidewater/sync/pull/142',
            chapter: map.chapters.length,
            turn: map.turns,
            address: `${addr}#${map.turns}.1`,
            match_texts: ['tidewater/sync#142'],
            mentions: 1,
          },
        ] : [],
        projects: session.project === null ? [] : [{ id: session.project, title: find(session.project)!.title }],
        agent: sessionList(session.project).find((row) => row.address === 's:' + session.short)!.agent,
      });
    },
    [baseBriefing.name]: ({ area }: { area?: string }) => value(briefing(area)),
    [baseAreas.name]: () => value(areas),
    [baseRecord.name]: ({ address, offset }: { address: string; offset?: number }) => value(record(address, offset ?? 0)),
    [baseProjectChanges.name]: ({ project }: { project: string }) => value({
      since: ago(7 * 24 * 60), changes: find(project)!.changes.map(({ event_id, at, op, module, list, text }) => ({ event_id, at, op, module, list, text, reverted_by: revertedBy.get(event_id) ?? null })),
    }),
    [baseSearch.name]: ({ query, area }: { query: string; area?: string }) => value(search(query, area)),
    [baseMapQueue.name]: () => value({ ...mapQueue }),
    [boardSessionMaps.name]: (request: { action: 'backfill'; limit: number } | { action: 'retry' } | { action: 'set_mode'; mode: 'auto' | 'on_demand' | 'paused' } | { action: 'set_language'; language: 'auto' | 'zh' | 'en' } | { action: 'resume' } | { action: 'reweave'; session: string } | { action: 'regroup'; session: string } | { action: 'set_host_paused'; host: string; paused: boolean } | { action: 'purge_offline_host'; host: string }) => {
      if (request.action === 'backfill') {
        const changed = Math.min(request.limit, mapQueue.unmapped);
        Object.assign(mapQueue, { unmapped: mapQueue.unmapped - changed, due: mapQueue.due + changed });
        return { changed, ...mapQueue };
      }
      if (request.action === 'retry') {
        const changed = mapQueue.stopped;
        mapQueue.stopped = 0;
        return { changed, ...mapQueue };
      }
      if (request.action === 'reweave' || request.action === 'regroup') {
        notify({ home: false, projects: [], sessions: [request.session] });
        return { changed: 1, ...mapQueue };
      }
      if (request.action === 'set_language') {
        return { changed: 0, ...mapQueue, mapLanguage: request.language };
      }
      if (request.action === 'set_host_paused') {
        return { changed: 1, ...mapQueue, pausedHosts: request.paused ? [request.host] : [] };
      }
      if (request.action === 'purge_offline_host') {
        return { changed: 0, ...mapQueue };
      }
      return { changed: 0, ...mapQueue, weavingMode: request.action === 'set_mode' ? request.mode : 'auto' };
    },
    [baseOperate.name]: ({ op, args }: { op: string; args: Record<string, unknown> }) => operate(op, args),
    [baseAreasWrite.name]: ({ areas: wanted }: { areas: string[] }) => {
      const used = projects.find((project) => project.area !== null && !wanted.includes(project.area));
      if (used) return refuse('conflict', `${used.title} is still filed under ${used.area}`);
      areas = wanted;
      notify({ home: true, projects: [], sessions: [] });
      return { areas };
    },
    [baseSeen.name]: () => {
      hasSeenBriefing = true;
      notify({ home: true, projects: [], sessions: [] });
      return { ok: true };
    },
    [onboardingStatus.name]: () => ({
      install: 'existing',
      status: 'done',
      step: 'welcome',
      show: false,
      offer: false,
    }),
    [onboardingAct.name]: () => ({
      install: 'existing',
      status: 'done',
      step: 'welcome',
      show: false,
      offer: false,
    }),
  };

  return {
    // A real call crosses to the daemon, so an answer never arrives in the same tick.
    invoke: async (method, input) => {
      if (!handlers[method]) throw new Error(`${method} is not available in the preview`);
      return structuredClone(handlers[method](input as never));
    },
    subscribe(method, _input, observer) {
      // Only base.changes is emitted in the preview; other subscriptions stay silent.
      if (method !== 'base.changes') return () => {};
      listeners.add(observer.event);
      queueMicrotask(() => observer.event('ready'));
      return () => void listeners.delete(observer.event);
    },
    reads() {
      const cited = new Set(projects.flatMap((project) => project.items.flatMap((item) => item.sources)));
      for (const session of sessions) for (const chapter of chaptersOf(session)) for (const moment of chapter.key_moments) cited.add(moment.turn).add(moment.turn + '.2');
      return [
        [baseAreas, {}], [baseSessions, {}], [baseHome, { language: 'en' }], [baseBriefing, { language: 'en' }],
        ...areas.flatMap((area): Array<[PluginRpcContract, unknown]> => [[baseHome, { area, language: 'en' }], [baseBriefing, { area, language: 'en' }]]),
        ...projects.flatMap((project): Array<[PluginRpcContract, unknown]> => [
          [baseProject, { id: project.id, language: 'en' }], [baseSessions, { project: project.id }], [baseProjectChanges, { project: project.id }],
          ...modulesOf(project.template).map((module): [PluginRpcContract, unknown] => [baseModule, { project: project.id, module }]),
        ]),
        ...sessions.map((session): [PluginRpcContract, unknown] => [baseSessionMap, { session: 's:' + session.short }]),
        [baseSessionMap, { agentId: 'agent-' + sessions[0].short, serverId: PREVIEW_HOST }], [baseSessionMap, { agentId: 'agent-gone', serverId: PREVIEW_HOST }],
        [baseSessionMap, { session: 's:nosuchsession' }], [baseMapQueue, {}],
        ...[['relay'], ['备份', 'Personal'], ['first'], ['nothing like this']].map(([query, area]): [PluginRpcContract, unknown] => [baseSearch, { query, area }]),
        ...[...cited, 'chunk:12', 'chunk:12#L14-L16', 'digest:7', 'event:5001', 'question:q_1', 'question:q_none'].map((address): [PluginRpcContract, unknown] => [baseRecord, { address }]),
      ];
    },
  };
}

/** Parses every read's answer with its contract, so a fixture that drifted from the contract fails loudly, by name. */
export async function checkFixtures(fake: FakeBase): Promise<void> {
  for (const [contract, input] of fake.reads()) {
    const answer = contract.output.safeParse(await fake.invoke(contract.name, contract.input.parse(input)));
    if (!answer.success) throw new Error(`The fixtures no longer fit ${contract.name} for ${JSON.stringify(input)}: ${answer.error.message}`);
  }
}
