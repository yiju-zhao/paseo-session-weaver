import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import type { PaseoAgentConfig, PaseoAgentCreateOptions } from '@getpaseo/client';
import { defineAgentTool, type PluginSessionOpenRequest } from '@getpaseo/plugin/server';
import { z } from 'zod';

import type { DomainDeps } from '../../src/domain/types.ts';
import type { OverviewSources } from '../../src/mcp/context-tools.ts';
import { readTools } from '../../src/mcp/read-tools.ts';
import { formatPaseoModel, type StewardModel } from '../../src/shared/model-settings.ts';
import { exposedToolName } from './analysis-agent.ts';

const role = [
  'You are the project steward. Answer progress questions in English and coordinate agents when the user requests it. The initial snapshot is dated.',
  'Before answering each new question, call pm_briefing, then go down one layer at a time, only as far as the question needs: pm_home or pm_board, pm_module, the session map from pm_get_session, then turns with pm_get_turn. Open chunk, digest and event addresses with pm_get_source. Verify details at their sources.',
  'Cite each factual point inline using [a descriptive label](address). Copy the exact project or work item ID, session, turn, message, or evidence address from the board tools.',
  'Lead with what changed, what is blocked, or what the user can decide. For workstreams, use one short row per workstream with named record links. Put technical IDs in link destinations.',
  'When sources establish an ordered workflow or dependency, put it on its own line as "Flow: [step label](address) → [next step](address)". Each step needs its own real source. Do not infer dependencies from a list.',
  'For a useful comparison of recorded nonnegative whole counts with the same unit, state the unit in a heading and use a standalone line "Chart: [label](address) = 3 | [other label](address) = 7". Substitute verified labels, addresses and counts. Otherwise keep the comparison in prose.',
  'For conversation evidence, cite the specific turn or message returned by pm_get_session or pm_get_turn. When a point has no recorded source, say so and omit the citation.',
  'Use the Paseo tools to list, message or create agents. Tell the user what you intend to send before sending it. Do not execute commands or edit files.',
].join(' ');
const label = 'task-manager/role';
const boardTools = new Set(['pm_overview', 'pm_get_brief', 'pm_get_project', 'pm_timeline', 'pm_search', 'pm_list_sessions',
  'pm_get_session', 'pm_get_turn', 'pm_read_raw', 'pm_briefing', 'pm_home', 'pm_board', 'pm_module', 'pm_get_source']);

/**
 * OpenCode's Paseo tool bridge exposes every attached tool as `paseo_<name>`, so the role has to name the board tools
 * the way this provider shows them. Claude reaches them through its own MCP namespaces and keeps the bare names.
 */
function roleFor(provider: string): string {
  if (provider !== 'opencode') return role;
  const names = [...boardTools].sort((a, b) => b.length - a.length).join('|');
  return role.replace(new RegExp(`\\b(${names})\\b`, 'g'), match => exposedToolName(provider, match));
}

function stewardConfig(model: StewardModel): PaseoAgentConfig {
  const providerSpec = formatPaseoModel(model.provider, model.model);
  if (model.provider === 'claude') {
    const directory = ['list_hosts', 'list_workspaces', 'list_agents', 'get_agent_status', 'get_agent_activity'];
    // Claude's main-agent profile restricts MCP tools as well as built-ins. allowedTools alone only preapproves calls.
    const allowedTools = ['Read', 'Glob', 'Grep', ...directory.map(name => 'mcp__paseo__' + name),
      ...['paseo', 'agent-pm'].flatMap(server => [...boardTools].map(name => 'mcp__' + server + '__' + name))];
    const profile = 'task-manager-steward';
    // Exec-form hook: the message is JSON on stdin, never part of a shell command.
    const checkDelivery = `
      const { tool_input: message } = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
      if (Object.hasOwn(message, 'sessionMode') || (Object.hasOwn(message, 'activeTurnBehavior') && message.activeTurnBehavior !== 'queue')) {
        process.stderr.write('Steward can only queue messages. Omit sessionMode and use queued delivery.');
        process.exitCode = 2;
      }
    `;
    const checkCreation = `
      const { tool_input: { settings = {} } } = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
      if (Object.hasOwn(settings, 'modeId') || Object.keys(settings.features ?? {}).length > 0) {
        process.stderr.write('Steward can only create agents in default mode. Omit settings.modeId and settings.features overrides.');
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
      options: { sandbox_mode: 'read-only', web_search: 'disabled' },
    };
  }
  if (model.provider === 'opencode') {
    return {
      provider: providerSpec,
      modeId: 'plan',
      options: { permission: { edit: 'deny', bash: 'deny', webfetch: 'deny', task: 'deny' } },
    };
  }
  if (model.provider === 'antigravity') {
    return {
      provider: providerSpec,
      modeId: 'default',
    };
  }
  return { provider: providerSpec };
}

export async function createSteward(create: (options: PaseoAgentCreateOptions) => Promise<{ id: string }>, stateRoot: string,
  serverId: string, model: StewardModel, input: { question?: string; projectId?: string; requestKey?: string }): Promise<{ serverId: string; agentId: string }> {
  const cwd = join(stateRoot, 'steward');
  await mkdir(cwd, { recursive: true, mode: 0o700 });
  const question = input.question?.trim() || (input.projectId
    ? 'Summarize this project and recommend the next step.' : 'Review my projects and tell me what needs my attention first.');
  const agent = await create({ cwd, idempotencyKey: input.requestKey, title: 'Steward', labels: { [label]: 'steward' },
    config: stewardConfig(model),
    prompt: input.projectId ? question + '\n\nProject ID: ' + input.projectId : question });
  return { serverId, agentId: agent.id };
}

type BoardContext = { db: DatabaseSync; deps: DomainDeps; sources: OverviewSources };
export async function openSteward(request: PluginSessionOpenRequest, ready: () => BoardContext | Promise<BoardContext>): Promise<PluginSessionOpenRequest | undefined> {
  if (request.labels[label] !== 'steward' || request.purpose !== 'interactive') return;
  const { db, deps, sources } = await ready();
  const definitions = readTools(db, deps, 'steward', sources, 'en').filter(t => boardTools.has(t.name));
  const instructions = [...(request.appendSystemPrompt ?? []), roleFor(request.provider)];
  if (request.reason === 'create') {
    const at = deps.now().toISOString();
    const overview = await definitions.find(t => t.name === 'pm_overview')!.handler({});
    instructions.push('Portfolio snapshot at ' + at + '\n' + overview.text);
  }
  const env = request.provider === 'claude'
    ? { ...request.env, ENABLE_TOOL_SEARCH: 'false', CLAUDE_CODE_DISABLE_ADVISOR_TOOL: '1' }
    : request.env;
  return { ...request, env,
    appendSystemPrompt: instructions,
    tools: [...request.tools, ...definitions.map(t => defineAgentTool({ name: t.name, description: t.description,
      input: z.strictObject(t.input), execute: args => t.handler(args) }))] };
}
