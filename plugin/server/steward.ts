import { realpathSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import type { PaseoAgentConfig, PaseoAgentCreateOptions, PaseoAgentPermissionResponse } from '@getpaseo/client';
import { defineAgentTool, type PluginHookAgent, type PluginSessionOpenRequest } from '@getpaseo/plugin/server';
import { z } from 'zod';

import type { DomainDeps } from '../../src/domain/types.ts';
import type { OverviewSources } from '../../src/mcp/context-tools.ts';
import { readTools } from '../../src/mcp/read-tools.ts';
import {
  ANALYSIS_ROLE_LABEL, formatPaseoModel, STEWARD_PROJECT_LABEL, type StewardModel,
} from '../../src/shared/model-settings.ts';
import { exposedToolName } from './analysis-agent.ts';
import {
  extractPermissionInput,
  pickAllowActionId,
  pickDenyActionId,
  pickSafeModeId,
  resolvePermissionTool,
  type PermissionRequestLike,
  type ProviderModeLike,
} from './permission-policy.ts';

const STEWARD_TITLE_MAX = 60;
export const STEWARD_METADATA_KEY = 'task-manager.role';

const role = [
  'You are the project steward inside Session Weaver. Reply in the same language as the user’s question (match Chinese with Chinese, English with English, etc.), and coordinate agents when the user asks you to. The initial portfolio snapshot is dated.',
  '',
  '## How to verify facts',
  '- Before answering each new question, call pm_briefing, then drill down one layer at a time only as far as needed: pm_home or pm_board, pm_module, the session map from pm_get_session, then turns with pm_get_turn. Open chunk, digest, and event addresses with pm_get_source. Verify details at their sources.',
  '- For conversation evidence, cite the specific turn or message returned by pm_get_session or pm_get_turn. When a claim has no recorded source, say so and omit the citation.',
  '- Use Paseo tools to list, message, or create agents. Tell the user what you intend to send before sending it. Do not execute shell commands or edit files.',
  '',
  '## Citation rules (strict)',
  '- Cite every factual point inline with `[Descriptive label](address)`.',
  '- Put a human-readable title or short description in `[...]` (for example `[Nov 19 MTP smoke run](s:f85186fa#14)`). Put technical IDs only in the destination, never as labels like `Session f85186fa`, `digest 240`, or `chunk 790`.',
  '- Allowed destination addresses ONLY (copy verbatim from board tools):',
  '  - Project: `p_<id>`',
  '  - Session / chapter / turn / item: `s:<short>`, `s:<short>#c<n>`, `s:<short>#<n>`, `s:<short>#<n>.<n>`',
  '  - Evidence & ledger records: `digest:<n>`, `chunk:<n>`, `chunk:<n>#L<start>-L<end>`, `event:<n>`, `question:q_<id>`',
  '- NEVER cite unsupported IDs or formats: bare session IDs without `s:`, retired work-item IDs (`t_`, `m_`, `b_`, `d_`), module item IDs (`mi_`), module paths (`p_<id>/<module>`), or turn ranges (`s:abc#14-16` — cite each turn separately instead).',
  '',
  '## Interactive answer format',
  '- Lead with the direct conclusion, what changed, what is blocked, or what the user can decide.',
  '- For multi-part answers, organize into 2–5 short plain-text `##` or `###` headings (no links inside headings) so Session Weaver renders them as interactive tabs.',
  '- Whenever comparing 2 or more runs, sessions, experiments, or workstreams, prefer a concise 3–4 column Markdown table with a dedicated `Source` column containing only `[Descriptive label](address)` links so each source renders as a clickable pill:',
  '  | Run | Host & date | Result | Source |',
  '  | --- | --- | --- | --- |',
  '  | MTP rollout smoke | a3-2 · Nov 19 | Succeeded (~118 tok/s) | [Nov 19 MTP smoke](s:f85186fa#14) |',
  '- When comparing recorded nonnegative numeric metrics with the same unit, state the unit in a heading and put a standalone line (no bold or backticks around links):',
  '  Chart: [Nov 19 MTP smoke](s:f85186fa#14) = 118 | [Nov 20 untrained MTP](s:e9118dfd#8) = 39',
  '- When sources establish a real ordered workflow or dependency, put a standalone line (each step backed by its own real source; do not infer dependencies from an unordered list):',
  '  Flow: [Import sessions](event:12) → [Review changes](s:abc12345#4.2)',
].join('\n');
const label = ANALYSIS_ROLE_LABEL;
const boardTools = new Set(['pm_overview', 'pm_get_brief', 'pm_get_project', 'pm_timeline', 'pm_search', 'pm_list_sessions',
  'pm_get_session', 'pm_get_turn', 'pm_read_raw', 'pm_briefing', 'pm_home', 'pm_board', 'pm_module', 'pm_get_source']);
const directoryTools = new Set(['list_hosts', 'list_workspaces', 'list_agents', 'get_agent_status', 'get_agent_activity']);
const readOnlyBuiltins = new Set(['read', 'glob', 'grep', 'list', 'read_file', 'view_file', 'list_dir', 'find_by_name', 'grep_search']);

const DELIVERY_REFUSAL = 'Steward can only queue messages. Omit sessionMode and use queued delivery.';
const CREATION_REFUSAL = 'Steward can only create agents in default mode. Omit settings.modeId and settings.features overrides.';
const RESTRICTED_MCP_REFUSAL = 'Steward may only call read-only board tools, directory lookups, and confirmed send_agent_prompt/create_agent actions.';
const RESTRICTED_BUILTIN_REFUSAL = 'Steward cannot execute commands, edit files, or run restricted tools.';

function canonicalDir(dir: string): string {
  try { return realpathSync(dir); }
  catch { return resolve(dir); }
}

function validateStewardDelivery(input: Record<string, unknown> | undefined): string | null {
  if (!input) return null;
  if (Object.hasOwn(input, 'sessionMode') || (Object.hasOwn(input, 'activeTurnBehavior') && input.activeTurnBehavior !== 'queue')) {
    return DELIVERY_REFUSAL;
  }
  return null;
}

function validateStewardCreation(input: Record<string, unknown> | undefined): string | null {
  if (!input) return null;
  const settings = input.settings && typeof input.settings === 'object' && !Array.isArray(input.settings)
    ? (input.settings as Record<string, unknown>)
    : undefined;
  if (!settings) return null;
  const features = settings.features && typeof settings.features === 'object' && !Array.isArray(settings.features)
    ? (settings.features as Record<string, unknown>)
    : undefined;
  if (Object.hasOwn(settings, 'modeId') || (features !== undefined && Object.keys(features).length > 0)) {
    return CREATION_REFUSAL;
  }
  return null;
}

export type StewardPermissionDecision =
  | { action: 'allow' }
  | { action: 'deny'; message: string }
  | { action: 'ask' };

/**
 * Decides how Session Weaver should handle a pending Paseo permission request raised by an Ask Steward session:
 * - Auto-approves the read-only `pm_*` board tools and Paseo directory read tools so non-Claude Stewards do not
 *   interrupt Q&A with repeated permission cards.
 * - Validates `send_agent_prompt` and `create_agent` arguments: blocks unsafe overrides immediately, and leaves
 *   valid coordination requests pending (`ask`) for explicit user confirmation.
 * - Auto-denies shell execution, file edits, mode switches, unrelated Paseo MCP tools, and third-party MCP servers.
 */
export function stewardPermissionDecision(request: PermissionRequestLike): StewardPermissionDecision {
  if (request.kind === 'question') return { action: 'ask' };
  if (request.kind === 'mode' || request.kind === 'plan') {
    return { action: 'deny', message: 'Steward cannot switch permission modes or execution plans.' };
  }
  if (request.kind !== 'tool') return { action: 'ask' };

  const resolved = resolvePermissionTool(request);
  if (resolved.kind === 'mcp') {
    if (resolved.tool === null) return { action: 'deny', message: RESTRICTED_MCP_REFUSAL };
    if ((resolved.server === 'paseo' || resolved.server === 'agent-pm') && boardTools.has(resolved.tool)) {
      return { action: 'allow' };
    }
    if (resolved.server === 'paseo' && directoryTools.has(resolved.tool)) {
      return { action: 'allow' };
    }
    if (resolved.server === 'paseo' && resolved.tool === 'send_agent_prompt') {
      const refusal = validateStewardDelivery(extractPermissionInput(request));
      return refusal ? { action: 'deny', message: refusal } : { action: 'ask' };
    }
    if (resolved.server === 'paseo' && resolved.tool === 'create_agent') {
      const refusal = validateStewardCreation(extractPermissionInput(request));
      return refusal ? { action: 'deny', message: refusal } : { action: 'ask' };
    }
    return { action: 'deny', message: RESTRICTED_MCP_REFUSAL };
  }

  if (resolved.kind === 'builtin') {
    if (boardTools.has(resolved.name) || directoryTools.has(resolved.name)) {
      return { action: 'allow' };
    }
    if (resolved.name === 'send_agent_prompt') {
      const refusal = validateStewardDelivery(extractPermissionInput(request));
      return refusal ? { action: 'deny', message: refusal } : { action: 'ask' };
    }
    if (resolved.name === 'create_agent') {
      const refusal = validateStewardCreation(extractPermissionInput(request));
      return refusal ? { action: 'deny', message: refusal } : { action: 'ask' };
    }
    if (readOnlyBuiltins.has(resolved.name.toLowerCase())) {
      return { action: 'ask' };
    }
    return { action: 'deny', message: RESTRICTED_BUILTIN_REFUSAL };
  }

  return { action: 'deny', message: RESTRICTED_MCP_REFUSAL };
}

export type StewardPermissionGuard = {
  track(agentId: string): void;
  forget(agentId: string): void;
  isStewardAgent(agent: Pick<PluginHookAgent, 'id' | 'cwd' | 'metadata'>): boolean;
  handlePermission(
    payload: {
      agent: Pick<PluginHookAgent, 'id' | 'cwd' | 'metadata'>;
      request: PermissionRequestLike & { id: string };
    },
    respond: (agentId: string, options: { requestId: string; response: PaseoAgentPermissionResponse }) => Promise<void>,
  ): Promise<boolean>;
};

/** Tracks Steward sessions in `<stateRoot>/steward` and enforces `stewardPermissionDecision` on `agent.permission.before`. */
export function createStewardPermissionGuard(stateRoot: string): StewardPermissionGuard {
  const stewardDir = join(stateRoot, 'steward');
  const knownIds = new Set<string>();

  const isStewardAgent = (agent: Pick<PluginHookAgent, 'id' | 'cwd' | 'metadata'>): boolean => {
    if (canonicalDir(agent.cwd) !== canonicalDir(stewardDir)) return false;
    return agent.metadata?.[STEWARD_METADATA_KEY] === 'steward' || knownIds.has(agent.id);
  };

  return {
    track(agentId: string) {
      knownIds.add(agentId);
    },
    forget(agentId: string) {
      knownIds.delete(agentId);
    },
    isStewardAgent,
    async handlePermission({ agent, request }, respond) {
      if (!isStewardAgent(agent)) return false;
      const decision = stewardPermissionDecision(request);
      if (decision.action === 'ask') return false;
      if (decision.action === 'allow') {
        const allowAction = pickAllowActionId(request.actions);
        await respond(agent.id, {
          requestId: request.id,
          response: { behavior: 'allow', ...(allowAction ? { selectedActionId: allowAction } : {}) },
        });
        return true;
      }
      const denyAction = pickDenyActionId(request.actions);
      await respond(agent.id, {
        requestId: request.id,
        response: {
          behavior: 'deny',
          ...(denyAction ? { selectedActionId: denyAction } : {}),
          message: decision.message,
        },
      });
      return true;
    },
  };
}

/** Derives a concise single-line title for a Steward conversation from the user's question or project context. */
export function stewardTitle(question?: string, projectTitle?: string): string {
  const collapsed = (question ?? '').replace(/\s+/g, ' ').trim();
  const base = collapsed || (projectTitle?.trim() ? `Steward · ${projectTitle.trim()}` : 'Steward');
  const chars = Array.from(base);
  return chars.length <= STEWARD_TITLE_MAX ? base : chars.slice(0, STEWARD_TITLE_MAX - 1).join('').trimEnd() + '…';
}

/**
 * OpenCode's Paseo tool bridge exposes every attached tool as `paseo_<name>`, so the role has to name the board tools
 * the way this provider shows them. Claude reaches them through its own MCP namespaces and keeps the bare names.
 */
function roleFor(provider: string): string {
  if (provider !== 'opencode') return role;
  const names = [...boardTools].sort((a, b) => b.length - a.length).join('|');
  return role.replace(new RegExp(`\\b(${names})\\b`, 'g'), match => exposedToolName(provider, match));
}

function stewardConfig(model: StewardModel, safeModeId?: string): PaseoAgentConfig {
  const providerSpec = formatPaseoModel(model.provider, model.model);
  const thinking = model.effort ? { thinkingOptionId: model.effort } : {};
  if (model.provider === 'claude') {
    const directory = [...directoryTools];
    // Claude's main-agent profile restricts MCP tools as well as built-ins. allowedTools alone only preapproves calls.
    const allowedTools = ['Read', 'Glob', 'Grep', ...directory.map(name => 'mcp__paseo__' + name),
      ...['paseo', 'agent-pm'].flatMap(server => [...boardTools].map(name => 'mcp__' + server + '__' + name))];
    const profile = 'task-manager-steward';
    // Exec-form hook: the message is JSON on stdin, never part of a shell command.
    const checkDelivery = `
      const { tool_input: message } = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
      if (Object.hasOwn(message, 'sessionMode') || (Object.hasOwn(message, 'activeTurnBehavior') && message.activeTurnBehavior !== 'queue')) {
        process.stderr.write(${JSON.stringify(DELIVERY_REFUSAL)});
        process.exitCode = 2;
      }
    `;
    const checkCreation = `
      const { tool_input: { settings = {} } } = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
      if (Object.hasOwn(settings, 'modeId') || Object.keys(settings.features ?? {}).length > 0) {
        process.stderr.write(${JSON.stringify(CREATION_REFUSAL)});
        process.exitCode = 2;
      }
    `;
    const checks = { mcp__paseo__send_agent_prompt: checkDelivery, mcp__paseo__create_agent: checkCreation };
    const ask = Object.keys(checks);
    const hooks = { PreToolUse: Object.entries(checks).map(([name, check]) => ({ matcher: '^' + name + '$',
      hooks: [{ type: 'command', command: process.execPath, args: ['-e', check], onFailure: 'block' }] })) };
    return {
      provider: providerSpec,
      modeId: 'default',
      ...thinking,
      options: {
        allowedTools,
        disallowedTools: ['Bash', 'PowerShell', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Agent', 'Task', 'REPL'],
        extraArgs: { agent: profile, settings: JSON.stringify({ disableAllHooks: false, permissions: { ask }, hooks }), agents: JSON.stringify({ [profile]: { description: 'Project steward', prompt: '', tools: [...allowedTools, ...ask] } }) },
      },
    };
  }
  if (model.provider === 'codex') {
    return {
      provider: providerSpec,
      modeId: 'auto',
      ...thinking,
      options: { approval_policy: 'on-request', sandbox_mode: 'read-only', web_search: 'disabled' },
    };
  }
  if (model.provider === 'opencode') {
    return {
      provider: providerSpec,
      modeId: 'plan',
      ...thinking,
      options: {
        auto_accept: false,
        permission: {
          edit: 'deny',
          bash: 'deny',
          task: 'deny',
          webfetch: 'deny',
          websearch: 'deny',
          codesearch: 'deny',
          external_directory: 'deny',
          repo_clone: 'deny',
          todowrite: 'deny',
          skill: 'deny',
        },
      },
    };
  }
  if (model.provider === 'antigravity') {
    return {
      provider: providerSpec,
      modeId: 'default',
      ...thinking,
    };
  }
  return { provider: providerSpec, ...(safeModeId ? { modeId: safeModeId } : {}), ...thinking };
}

export type CreateStewardOptions = {
  listModes?: (provider: string) => Promise<{ modes?: ReadonlyArray<ProviderModeLike> }>;
  trackAgent?: (agentId: string) => void;
};

export async function createSteward(
  create: (options: PaseoAgentCreateOptions) => Promise<{ id: string }>,
  stateRoot: string,
  serverId: string,
  model: StewardModel,
  input: { question?: string; projectId?: string; projectTitle?: string; requestKey?: string },
  options: CreateStewardOptions = {},
): Promise<{ serverId: string; agentId: string }> {
  const cwd = join(stateRoot, 'steward');
  await mkdir(cwd, { recursive: true, mode: 0o700 });
  const question = input.question?.trim() || (input.projectId
    ? 'Summarize this project and recommend the next step.' : 'Review my projects and tell me what needs my attention first.');
  const labels: Record<string, string> = { [label]: 'steward' };
  if (input.projectId) labels[STEWARD_PROJECT_LABEL] = input.projectId;
  let safeModeId: string | undefined;
  if (!['claude', 'codex', 'opencode', 'antigravity'].includes(model.provider) && options.listModes) {
    try {
      const listed = await options.listModes(model.provider);
      safeModeId = pickSafeModeId(listed?.modes);
    } catch { /* fall back to provider default mode */ }
  }
  const agent = await create({
    cwd,
    background: true,
    idempotencyKey: input.requestKey,
    title: stewardTitle(input.question, input.projectTitle),
    labels,
    metadata: { [STEWARD_METADATA_KEY]: 'steward' },
    config: stewardConfig(model, safeModeId),
    prompt: input.projectId ? question + '\n\nProject ID: ' + input.projectId : question,
  });
  options.trackAgent?.(agent.id);
  return { serverId, agentId: agent.id };
}

type BoardContext = { db: DatabaseSync; deps: DomainDeps; sources: OverviewSources };
export async function openSteward(
  request: PluginSessionOpenRequest,
  ready: () => BoardContext | Promise<BoardContext>,
  onOpened?: (agentId: string) => void,
): Promise<PluginSessionOpenRequest | undefined> {
  if (request.labels[label] !== 'steward' || request.purpose !== 'interactive') return;
  onOpened?.(request.agentId);
  const { db, deps, sources } = await ready();
  const definitions = readTools(db, deps, 'steward', sources, 'en').filter(t => boardTools.has(t.name));
  const instructions = [...(request.appendSystemPrompt ?? [])];
  if (request.reason === 'create') {
    const at = deps.now().toISOString();
    const overview = await definitions.find(t => t.name === 'pm_overview')!.handler({});
    instructions.push('Portfolio snapshot at ' + at + '\n' + overview.text);
  }
  instructions.push(roleFor(request.provider));
  const env = request.provider === 'claude'
    ? { ...request.env, ENABLE_TOOL_SEARCH: 'false', CLAUDE_CODE_DISABLE_ADVISOR_TOOL: '1' }
    : request.env;
  return { ...request, env,
    appendSystemPrompt: instructions,
    tools: [...request.tools, ...definitions.map(t => defineAgentTool({ name: t.name, description: t.description,
      input: z.strictObject(t.input), execute: args => t.handler(args) }))] };
}
