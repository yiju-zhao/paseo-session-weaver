import { defineRpc, defineSubscription } from '@getpaseo/plugin';
import { z } from 'zod';

import { MODEL_CHANGE_OPS, MODULE_IDS } from '../../src/domain/modules/definition.ts';
import { TEMPLATE_IDS } from '../../src/domain/modules/templates.ts';
import { OP_SCHEMAS } from '../../src/domain/ops.ts';
import { PRIORITIES, STAGES } from '../../src/shared/vocab.ts';

// The base as the plugin's screens read and write it. Reads answer `{ value }`, or `{ reason }` while the center is
// not running; none of them writes. Every address a read returns opens with `base.record`.

const text = z.string();
const optionalText = text.nullable();
const texts = z.array(text);
const id = text.min(1);
const count = z.int().nonnegative();
const empty = z.strictObject({});
const language = z.enum(['en', 'zh']);
const scope = z.strictObject({ area: id.optional(), language });
const priority = z.enum(PRIORITIES).nullable();
const template = z.enum(TEMPLATE_IDS);
const moduleId = z.enum(MODULE_IDS);
const health = z.enum(['needs_you', 'moving', 'quiet']);
const bucket = z.enum(['needs_input', 'failed', 'review', 'running', 'done']);
const sessionCounts = z.object({ needs_input: count, failed: count, review: count, running: count, done: count });
const content = z.record(text, z.unknown());
const itemState = z.enum(['active', 'done', 'superseded', 'archived']);
/** Every source address of an item with what to call it: "Session › Chapter · 6 Nov", "Session · Turn 12", "Excerpt · 6 Nov". */
const sourceLabels = z.record(text, text);
const agent = z.object({ agentId: text, serverId: text });
const refusal = z.object({ status: z.literal('rejected'), code: text, message: text });

function readContract<I extends z.ZodType, V extends z.ZodType>(name: string, input: I, value: V) {
  return defineRpc({ name, input, output: z.union([z.object({ reason: text }), z.object({ value })]) });
}

function read<I extends z.ZodType, V extends z.ZodType>(name: string, input: I, value: V) {
  return readContract('base.' + name, input, value);
}

const homeLine = z.object({
  project_id: id, title: text, tier: z.enum(['focus', 'later']), priority, stage: z.enum(STAGES), template: template.nullable(), area: optionalText,
  health, position: optionalText, sentence: optionalText, next_step: optionalText, sessions: sessionCounts, hosts: texts.optional(), updated_at: text, last_activity_at: text,
});
/**
 * The home page: one line per open project, Focus before Later; `area` limits it to one of the user's areas. `closed`
 * are the projects that ended, the latest first: how (`stage`) and when. `sources` says whether collection is healthy:
 * how many sources are configured, how many are not `ok`, and the worst state among them (`null` with none).
 */
export const baseHome = read('home', scope, z.object({
  lines: homeLine.array(),
  no_project: z.object({ health, sessions: sessionCounts, last_activity_at: optionalText, hosts: texts.optional() }).nullable(),
  closed: z.object({ project_id: id, title: text, template: template.nullable(), area: optionalText, stage: z.enum(['done', 'abandoned', 'merged']), ended_at: text, hosts: texts.optional() }).array(),
  sources: z.object({ total: count, not_ok: count, worst: z.enum(['never_reported', 'offline', 'daemon_down', 'ok']).nullable() }),
}));

/** Open projects linked to sessions observed in one Paseo workspace directory, in Home order. */
export const baseWorkspace = read('workspace', z.strictObject({ directory: text, serverId: text, language }), homeLine.array());

/**
 * Only on the runs of Experiments: how far the run is from the baseline in effect (the first of its list), in the
 * baseline's unit, by the rule of the Research position; 0 for the baseline itself. `null` without a baseline and for
 * a run of another metric or unit.
 */
const deltaFromBaseline = z.number().nullable().optional();
const boardItem = z.object({
  id, seq: z.int(), content, locks: texts, settled: z.boolean(), source_count: count, sources: texts, source_labels: sourceLabels, created_by: text, created_at: text,
  delta_from_baseline: deltaFromBaseline,
});
/**
 * One project's page: its modules in template order, each list with the items it shows and counts of the rest. A list
 * whose items carry a status (Path, Hypotheses) shows every `settled` item besides the `cap` open ones. A parked
 * project resumes at `stage_before_park`. Experiments' runs carry `delta_from_baseline`. `null`: no such project.
 */
export const baseProject = read('project', z.strictObject({ id, language }), z.object({
  project: z.object({
    id, title: text, stage: z.enum(STAGES), stage_before_park: z.enum(STAGES).nullable(), priority, priority_locked: z.boolean(), template: template.nullable(),
    template_remark: z.object({ template, reason: text, at: text }).nullable(), area: optionalText, area_locked: z.boolean(),
  }),
  health, position: optionalText, updated_at: text, last_activity_at: text, sessions: sessionCounts, hosts: texts.optional(),
  modules: z.object({
    id: moduleId, label: text, question: text,
    slots: z.object({ id, label: text, cap: z.int(), shown: boardItem.array(), below_line: count, done: count, superseded: count, archived: count }).array(),
  }).array(),
}).nullable());

/**
 * The Sessions card: the sessions a project's counts add up, those that need the user first; without `project`, the
 * sessions of no project. When `include_recent` is true, appends recent ended sessions so their Maps can be opened too.
 */
export const baseSessions = read('sessions', z.strictObject({ project: id.optional(), include_recent: z.boolean().optional() }), z.object({
  address: text, title: text, bucket, reason: optionalText, since: text, host: optionalText.optional(), ended: z.boolean().optional(), agent: agent.nullable(),
}).array());

const moduleItem = z.object({
  id, seq: z.int(), state: itemState, ended_at: optionalText, content, sources: texts, source_labels: sourceLabels, locks: texts, created_by: text, created_at: text,
  delta_from_baseline: deltaFromBaseline,
});
/**
 * Everything stored in one module, list by list: active items in rank order (`below_line` holds the ids of those
 * below the line), then done, superseded, archived, and what the user deleted and may restore. Experiments' runs carry
 * `delta_from_baseline`, measured from the baseline in effect. `null`: no such project.
 */
export const baseModule = read('module', z.strictObject({ project: id, module: moduleId }), z.object({
  id, label: text, cap: z.int(), active: moduleItem.array(), below_line: texts, done: moduleItem.array(), superseded: moduleItem.array(), archived: moduleItem.array(),
  deleted: moduleItem.extend({ deleted_at: text }).array(),
}).array().nullable());

const sourced = z.object({ text, sources: texts });
const chapter = z.object({
  position: z.int(), tag: optionalText.optional(), title: text, asked: sourced, outcome: sourced,
  key_moments: z.object({ kind: z.enum(['decision', 'result', 'failure', 'pivot']), text, turn: text }).array(),
  first_turn: text, last_turn: text, started_at: optionalText, ended_at: optionalText, closed: z.boolean(),
});
const roadmapNode = z.object({
  key: text,
  chapter: z.int().nullable(),
  kind: z.enum(['user', 'output', 'tool', 'subagent', 'question']),
  status: z.enum(['ok', 'failed']).optional(),
  text,
  turn: z.int(),
  address: text,
  match_texts: texts,
});
const sessionResource = z.object({
  key: text,
  kind: z.enum(['artifact', 'file', 'pr', 'link']),
  role: z.enum(['new', 'edited', 'cited', 'pr', 'issue', 'release', 'commit', 'link']),
  title: text,
  subtitle: text,
  path: text.optional(),
  url: text.optional(),
  line_ref: text.optional(),
  chapter: z.int().nullable(),
  turn: z.int(),
  address: text,
  match_texts: texts,
  mentions: count,
});
const turnHeader = z.object({ turn: z.int(), title: text });
export const sessionMapWeavingState = z.enum([
  'ready',
  'weaving',
  'queued',
  'waiting_turn',
  'unloaded',
  'model_disabled',
  'paused',
  'cooling_down',
  'failed',
]);
export const sessionMapWeaving = z.object({
  state: sessionMapWeavingState,
  failures: count.optional(),
  ahead: count.optional(),
  paused_until: optionalText.optional(),
  reason: optionalText.optional(),
  last_error: optionalText.optional(),
});
/**
 * A session's map, by its address (`s:<short>`) or by the Paseo agent that runs it: the header and the chapters, each
 * statement with the turns it rests on; item-level roadmap nodes for jumping directly into Paseo's chat window; the
 * projects it is linked to; and the agent Paseo opens it in. `null`: no session has that address or agent.
 */
export const baseSessionMap = read('session-map', z.union([z.strictObject({ session: id }), z.strictObject({ agentId: id, serverId: id })]), z.object({
  session: text, title: text, bucket, bucket_reason: optionalText, bucket_since: optionalText,
  header: z.object({ goal: sourced, state: sourced, next: sourced.nullable() }).nullable(),
  chapters: chapter.array(), as_of_turn: z.int(), turns: z.int(), turns_behind: z.int(),
  nodes: roadmapNode.array().default([]),
  resources: sessionResource.array().default([]),
  active_goal: optionalText.default(null),
  turn_headers: turnHeader.array().default([]),
  projects: z.object({ id, title: text }).array(), agent: agent.nullable(),
  weaving: sessionMapWeaving.optional(),
}).nullable());

/**
 * What the model changed in a project's modules since `since` (a week before now), newest first, one entry per event.
 * `text` is the item as the change left it, `list` the card and list it is in ("Now / Next · Next"). `reverted_by` is
 * the event that undid it and is itself not undone: reverting that one brings the change back.
 */
export const baseProjectChanges = read('project-changes', z.strictObject({ project: id }), z.object({
  since: text,
  changes: z.object({ event_id: z.int(), at: text, op: z.enum(MODEL_CHANGE_OPS), module: moduleId, list: text, text, reverted_by: z.int().nullable() }).array(),
}));

/**
 * The home page's search: projects whose title or brief matches, then module items, then messages and digests, each
 * with what opens it (`project_id`, or the evidence `address`). `area` limits all of them to its projects.
 */
export const baseSearch = read('search', z.strictObject({ query: text.trim().min(1), area: id.optional() }), z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('project'), project_id: id, title: text, snippet: text }),
  z.object({ kind: z.literal('module_item'), project_id: id, project_title: text, module: moduleId, list: text, item_id: id, state: itemState, snippet: text }),
  z.object({
    kind: z.enum(['message', 'digest']), address: text, session_title: optionalText, project_id: optionalText, project_title: optionalText, at: optionalText, snippet: text,
  }),
]).array());

/**
 * Where the session maps stand: how many wait to be brought up to date, how many of those stopped after their
 * failures (`board.session-maps` retries them), and how many sessions have no map yet for its backfill to queue.
 * When the center scheduler is wired in, `progress` adds overall coverage and what higher-priority work runs ahead.
 */
export const mapQueueWorkKind = z.enum(['map', 'digest', 'curate', 'module', 'turn_headers', 'review', 'restage']);
export const weavingMode = z.enum(['auto', 'on_demand', 'paused']);
export const mapLanguage = z.enum(['auto', 'zh', 'en']);
export const mapQueueHostProgress = z.object({
  host: text,
  mapped: count,
  due: count,
  stopped: count,
  unmapped: count,
  total: count,
  lastMappedAt: optionalText,
  online: z.boolean().optional(),
  paused: z.boolean().optional(),
});
export const mapQueueProgress = z.object({
  mapped: count,
  total: count,
  dueLive: count,
  dueBackfill: count,
  enabled: z.boolean(),
  weavingMode: weavingMode.optional(),
  mapLanguage: mapLanguage.optional(),
  activeKind: mapQueueWorkKind.nullable(),
  activeLabel: optionalText,
  activeHost: optionalText.optional(),
  aheadReviews: count,
  aheadCurates: count,
  aheadRealtimeDigests: count,
  aheadModules: count,
  aheadBackfillDigests: count,
  pausedUntil: optionalText,
  pauseReason: optionalText,
  lastError: optionalText,
  lastMappedAt: optionalText,
  byHost: z.array(mapQueueHostProgress).optional(),
});
export const baseMapQueue = read('map-queue', empty, z.object({
  due: count,
  stopped: count,
  unmapped: count,
  progress: mapQueueProgress.optional(),
}));

/** The few things most worth knowing now. `through_event_id` is what `base.seen` takes once the user has read them. */
export const baseBriefing = read('briefing', scope, z.object({
  items: z.object({ kind: z.enum(['needs_you', 'position_changed', 'quiet']), project_id: optionalText, sentence: text, at: text }).array(),
  omitted: count, through_event_id: z.int(),
}));

export const baseAreas = read('areas', empty, texts);

const session = z.object({ short_id: text, title: text }).nullable();
// Older digests store progress and tasks as strings. Newer records attach turn numbers.
const digestPoints = z.array(z.union([text, z.object({ text, turns: z.array(z.int().positive()).optional(), quote_ref: text.optional() })])).optional().catch(undefined);
/**
 * What an evidence address points at: a turn (`s:<short>#12`), one item of a turn (`#12.3`, paged by `offset`), a
 * chapter (`#c3`: the chapter and the outline of its turns), `chunk:`, `digest:`, `event:` or `question:`. `null` when
 * nothing is there; an address of no such kind is an error. Refused text is marked as the board's readers mark it,
 * never hidden or rewritten here. A turn names the turns before and after it (`previous`, `next`: `null` at either
 * end of the session); an item says what kind of item it is (`item_kind`: user, assistant, tool, ...).
 */
export const baseRecord = read('record', z.strictObject({ address: id, offset: z.int().nonnegative().optional() }), z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('turn'), address: text, session, ts_start: optionalText, ts_end: optionalText, refusal_note: optionalText,
    items: z.object({
      address: text, kind: text, text, refused: z.boolean(), detail: text.optional(), cleared: z.boolean().optional(),
      tool: z.object({ name: text, input: text, status: text, exit_code: z.number().nullable() }).nullable(),
    }).array(),
    previous: optionalText, next: optionalText,
  }),
  z.object({
    kind: z.literal('item'), address: text, item_kind: text, text, total: z.int(), next_offset: z.int().nullable(), refused: z.boolean(), missing: z.boolean(),
  }),
  z.object({
    kind: z.literal('chapter'), address: text, session: text, session_title: text, chapter, earlier: count,
    turns: z.object({
      address: text, n: z.int(), ts_start: optionalText, ts_end: optionalText, user: text, assistant: text, refused: z.boolean(),
      user_refused: z.boolean(), assistant_refused: z.boolean(), in_progress: z.boolean(), tool_calls: z.int(), tool_failures: z.int(),
    }).array(),
  }),
  z.object({
    kind: z.enum(['chunk', 'digest']), address: text, session, ts_start: optionalText, ts_end: optionalText, cited_lines: optionalText,
    digest: z.object({
      topics: z.object({ label: text, summary: text }).array().optional(),
      decisions: digestPoints, progress: digestPoints, todos_added: digestPoints, todos_done: digestPoints, blockers: digestPoints,
    }).nullable(),
    chunks: z.object({ id: z.int(), kind: text, text, truncated: z.boolean() }).array(),
  }),
  z.object({
    kind: z.enum(['event', 'question']), address: text, text, detail: optionalText, at: text, actor: text, status: optionalText,
    project_id: optionalText, project_title: optionalText, session, evidence: texts,
  }),
]).nullable());

const operation = z.discriminatedUnion('status', [
  z.object({ status: z.literal('applied'), id: id.optional(), event_id: z.int().nullable(), question_ids: texts, warnings: texts, project_review_queued: z.boolean().optional() }),
  z.object({ status: z.literal('proposed'), question_ids: texts }),
  refusal,
]);
const MODULE_OPS = [
  'add_module_item', 'edit_module_item', 'rank_module_items', 'complete_module_item', 'supersede_module_item', 'delete_module_item',
  'clear_module_overflow', 'restore_module_item', 'set_template', 'set_area', 'set_priority',
] as const;
/**
 * The user's own changes to modules and to a project's area, template, priority and stage, and a new project (a title
 * and a priority; the model picks the template). `unlock_field` only for a module item's field; `revert_event` only
 * for an event that changed nothing but module items, those settings, a project's stage (with the sessions a merge
 * carried along) or its creation (anyone's event, and a revert can be reverted), refused with `not_allowed` otherwise.
 */
export const baseOperate = defineRpc({
  name: 'base.operate',
  input: z.discriminatedUnion('op', [
    z.strictObject({ op: z.literal('unlock_field'), args: z.strictObject({ table: z.literal('module_items'), id, field: id }) }),
    z.strictObject({ op: z.literal('create_project'), args: OP_SCHEMAS.create_project.pick({ title: true, priority: true }) }),
    z.strictObject({ op: z.literal('transition_stage'), args: OP_SCHEMAS.transition_stage }),
    z.strictObject({ op: z.literal('revert_event'), args: OP_SCHEMAS.revert_event }),
    ...MODULE_OPS.map((op) => z.strictObject({ op: z.literal(op), args: OP_SCHEMAS[op] })),
  ]),
  output: operation,
});
/** Replaces the user's list of areas; refused while a project is still filed under one that would go. */
export const baseAreasWrite = defineRpc({ name: 'base.areas.write', input: z.strictObject({ areas: texts }), output: z.union([z.object({ areas: texts }), refusal]) });
/** Marks the briefing read through `through` (its `through_event_id`), so the next one starts after it. */
export const baseSeen = defineRpc({ name: 'base.seen', input: z.strictObject({ through: z.int().nonnegative() }), output: z.object({ ok: z.literal(true) }) });

const overviewSummary = z.object({
  healthySources: z.number(),
  undigested: z.number(),
  refusals: z.number(),
  last_event_id: z.number(),
  sources: z.object({ id: text, state: text, last_sync: optionalText }).array(),
  pending: z.looseObject({ text, since: optionalText, ref: text, reminder_key: optionalText }).array(),
  running: z.object({ address: text, title: text.optional(), machine: text, projects: texts, turn: z.number().nullable(), age_ms: z.number().nullable(), user: text }).array(),
  changes: z.object({ project_title: text, project_id: text, stages: z.number(), decisions: z.number(), completed_todos: z.number(), new_blockers: z.number(), cleared_blockers: z.number() }).array(),
});
/** Sync health, collection machines, and coverage summary. Keeps its `board.overview` wire name for v0.2.x Client Mode compatibility. */
export const boardOverview = readContract('board.overview', z.object({ markRead: z.boolean().optional() }), z.object({
  overview: overviewSummary,
  contentGaps: z.number(),
  incomplete: z.number(),
  targets: z.record(text, z.object({ address: optionalText, project: optionalText, projectTitle: optionalText.optional(), agent: agent.nullable() })),
  at: text,
  machines: z.object({
    id: text,
    machine: text,
    state: text,
    last_sync: optionalText,
    serverId: optionalText.optional(),
    mode: z.enum(['direct', 'client_push']).optional(),
  }).array(),
  excluded: z.number(),
  usage: z.object({ used: z.number(), limit: z.number(), oldest: optionalText, blocked: z.boolean() }).nullable(),
}));
/** Human-readable titles for Steward citation references. Keeps its `board.citation.labels` wire name for v0.2.x compatibility. */
export const boardCitationLabels = readContract('board.citation.labels', z.object({ refs: z.array(text).max(80) }), z.record(text, text));
/** Requests an immediate collection/analysis sync. Keeps its `board.sync` wire name for v0.2.x compatibility. */
export const boardSync = defineRpc({ name: 'board.sync', input: empty, output: z.union([z.object({ accepted: z.literal(true) }), refusal]) });
/**
 * Maintenance and controls for session maps (backfill, retry, weaving mode, map language, resume, reweave,
 * per-device weaving pause/resume, and offline/legacy device data purge).
 * Keeps its `board.session-maps` wire name for v0.2.x Client Mode compatibility.
 */
export const boardSessionMaps = defineRpc({
  name: 'board.session-maps',
  input: z.discriminatedUnion('action', [
    z.strictObject({ action: z.literal('backfill'), limit: z.int().min(1).max(500) }),
    z.strictObject({ action: z.literal('retry') }),
    z.strictObject({ action: z.literal('set_mode'), mode: weavingMode }),
    z.strictObject({ action: z.literal('set_language'), language: mapLanguage }),
    z.strictObject({ action: z.literal('resume') }),
    z.strictObject({ action: z.literal('reweave'), session: id }),
    z.strictObject({ action: z.literal('regroup'), session: id }),
    z.strictObject({ action: z.literal('set_host_paused'), host: text.trim().min(1), paused: z.boolean() }),
    z.strictObject({ action: z.literal('purge_offline_host'), host: text.trim().min(1) }),
  ]),
  output: z.object({
    changed: z.int(),
    due: z.int(),
    stopped: z.int(),
    unmapped: z.int(),
    weavingMode: weavingMode.optional(),
    mapLanguage: mapLanguage.optional(),
    pausedHosts: texts.optional(),
  }),
});

/**
 * What to read again. `ready`: everything (the center just became available). Otherwise `home` covers `base.home`,
 * `base.briefing`, `base.areas` and `base.search`; `projects` are ids for `base.project`, `base.module`,
 * `base.sessions` and `base.project-changes`; `sessions` are addresses for `base.session-map`, and any of them may
 * have moved `base.map-queue`.
 */
export const baseChanges = defineSubscription({
  name: 'base.changes',
  input: empty,
  event: z.union([z.literal('ready'), z.object({ home: z.boolean(), projects: texts, sessions: texts })]),
});
