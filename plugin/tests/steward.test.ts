import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createPaseoClient, type PaseoAgentCreateOptions } from '@getpaseo/client';
import type { PluginSessionOpenRequest } from '@getpaseo/plugin/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { z } from 'zod';

import { readTools } from '../../src/mcp/read-tools.ts';
import { agent, config, event, PaseoWriter, startCenter, type Center } from '../../tests/helpers/center.ts';
import {
  createSteward,
  createStewardPermissionGuard,
  openSteward,
  STEWARD_METADATA_KEY,
  stewardPermissionDecision,
  stewardTitle,
} from '../server/steward.ts';

let center: Center;
let dir: string;
const request: PluginSessionOpenRequest = { agentId: 'fixture-agent', workspaceId: null, provider: 'claude', cwd: '/work',
  reason: 'create', purpose: 'interactive', title: 'Steward', labels: { 'task-manager/role': 'steward' }, metadata: {}, background: false,
  tools: [], mcpServers: {}, env: {}, appendSystemPrompt: ['existing'] };
const create = vi.fn(async (_options: PaseoAgentCreateOptions) => ({ id: 'new-agent' }));
const deps = { now: () => center.now, newId: (prefix: string) => prefix + '_test' };
const board = () => ({ db: center.db, deps, sources: { config, startedAt: center.now } });
beforeEach(() => { center = startCenter(); dir = mkdtempSync(join(tmpdir(), 'steward-')); create.mockClear(); });
afterEach(() => { center.close(); rmSync(dir, { recursive: true, force: true }); });

test('Creating a Claude steward sends its restrictions, background flag, and initial question in the original creation request.', async () => {
  const created = await createSteward(create, dir, 'fixture-host', { provider: 'claude', model: 'claude-opus-5-5' }, {});
  expect(created).toEqual({ agentId: 'new-agent', serverId: 'fixture-host' });
  const args = create.mock.calls[0][0];
  expect(args).toMatchObject({
    cwd: join(dir, 'steward'),
    title: 'Steward',
    background: true,
    labels: request.labels,
    prompt: 'Review my projects and tell me what needs my attention first.',
    config: { provider: 'claude/claude-opus-5-5', options: { disallowedTools: expect.arrayContaining(['Bash', 'Write', 'Edit', 'NotebookEdit']) } },
  });
  expect(statSync(args.cwd).mode & 0o777).toBe(0o700);
});
test('The project question is part of the first message and derives readable title + project label.', async () => {
  await createSteward(create, dir, 'fixture-host', { provider: 'claude', model: 'fixture-model' }, {
    question: '目前有哪些阻塞？', projectId: 'p_fixture', projectTitle: 'Speculative Decoding', requestKey: 'submitted-once',
  });
  expect(create.mock.calls[0][0]).toMatchObject({
    title: '目前有哪些阻塞？',
    background: true,
    labels: { 'task-manager/role': 'steward', 'task-manager/project': 'p_fixture' },
    prompt: '目前有哪些阻塞？\n\nProject ID: p_fixture',
    idempotencyKey: 'submitted-once',
  });
});
test('stewardTitle derives clean titles from question or project title within 60 characters.', () => {
  expect(stewardTitle()).toBe('Steward');
  expect(stewardTitle('   ', '  Miles NPU  ')).toBe('Steward · Miles NPU');
  expect(stewardTitle('  Is there   any\nsuccessful run?  ')).toBe('Is there any successful run?');
  const long = 'a'.repeat(80);
  const derived = stewardTitle(long);
  expect([...derived].length).toBeLessThanOrEqual(60);
  expect(derived.endsWith('…')).toBe(true);
});
test('The main Claude agent has an exact allowlist for files, coordination and the two board tool namespaces.', async () => {
  await createSteward(create, dir, 'fixture-host', { provider: 'claude', model: 'fixture-model' }, {});
  const args = create.mock.calls[0][0].config.options?.extraArgs;
  const flags = z.object({ agent: z.string(), agents: z.string() }).parse(args);
  const profiles = z.record(z.string(), z.object({ tools: z.array(z.string()) })).parse(JSON.parse(flags.agents));
  const boardTools = ['pm_overview', 'pm_get_brief', 'pm_get_project', 'pm_timeline', 'pm_search', 'pm_list_sessions', 'pm_get_session',
    'pm_get_turn', 'pm_read_raw', 'pm_briefing', 'pm_home', 'pm_board', 'pm_module', 'pm_get_source'];
  expect(profiles[flags.agent].tools.sort()).toEqual(['Read', 'Glob', 'Grep',
    ...['list_hosts', 'list_workspaces', 'list_agents', 'get_agent_status', 'get_agent_activity', 'send_agent_prompt', 'create_agent'].map(name => 'mcp__paseo__' + name),
    ...['paseo', 'agent-pm'].flatMap(server => boardTools.map(name => 'mcp__' + server + '__' + name))].sort());
});
test('An ordinary agent gets no tools or instructions even when it is named Steward.', async () => {
  const ready = vi.fn(board);
  expect(await openSteward({ ...request, labels: {} }, ready)).toBeUndefined();
  expect(ready).not.toHaveBeenCalled();
});
test('Only the first opening consumes the steward cursor and appends a dated snapshot before the format instructions.', async () => {
  const first = await openSteward(request, board);
  expect(first?.appendSystemPrompt?.[0]).toBe('existing');
  expect(first?.appendSystemPrompt?.[1]).toContain('Portfolio snapshot at ' + center.now.toISOString());
  expect(first?.appendSystemPrompt?.[1]).toContain('Coverage');
  const instructions = first?.appendSystemPrompt?.at(-1) ?? '';
  expect(instructions).toContain('Reply in the same language as the user’s question');
  expect(instructions).toContain('Before answering each new question, call pm_briefing');
  expect(instructions).toContain('## Citation rules (strict)');
  expect(instructions).toContain('## Interactive answer format');
  expect(instructions).toContain('NEVER cite unsupported IDs or formats');
  const before = center.db.prepare("SELECT * FROM reader_cursors WHERE reader='steward'").get();
  center.advance(60_000);
  const next = await openSteward({ ...request, reason: 'resume' }, board);
  expect(next?.appendSystemPrompt?.join('\n')).not.toContain('Portfolio snapshot at');
  expect(next?.appendSystemPrompt?.join('\n')).toContain('[Descriptive label](address)');
  expect(next?.appendSystemPrompt?.join('\n')).toContain('Flow: [Import sessions](event:12)');
  expect(next?.appendSystemPrompt?.join('\n')).toContain('Chart: [Nov 19 MTP smoke](s:f85186fa#14) = 118');
  expect(center.db.prepare("SELECT * FROM reader_cursors WHERE reader='steward'").get()).toEqual(before);
});
test.each(['create', 'resume', 'refresh'] as const)('A %s opening attaches exactly the board tools and the layered reads, and nothing that writes a module.', async reason => {
  const launch = await openSteward({ ...request, reason }, board);
  expect(launch?.env).toMatchObject({ ENABLE_TOOL_SEARCH: 'false', CLAUDE_CODE_DISABLE_ADVISOR_TOOL: '1' });
  expect(launch?.tools.map(t => t.name).sort()).toEqual(['pm_overview','pm_get_brief','pm_get_project','pm_timeline','pm_search',
    'pm_list_sessions','pm_get_session','pm_get_turn','pm_read_raw','pm_briefing','pm_home','pm_board','pm_module','pm_get_source'].sort());
});
test.each(['create', 'resume', 'refresh'] as const)('The %s turn tool returns the same explicit evidence as external MCP.', async reason => {
  const writer = new PaseoWriter(center); await writer.lease();
  await writer.snapshot([agent('a', { native_id: 'abcd1234', native_id_origin: 'runtime' })]);
  await writer.batch(writer.batchBody('a', null, { epoch: 'epoch-1', seq: 2 }, [
    event('prompt', 1, { kind: 'user', text: 'fixture evidence' }),
    event('tool', 2, { kind: 'tool', text: '', tool: { name: 'read', status: 'completed', exit_code: 0,
      input: '', output: 'retained detail', error: null, input_truncated: null, output_truncated: null } }),
  ]));
  center.db.exec("UPDATE source_events SET meta=json_set(meta, '$.detail_cleared_at', 'fixture', '$.tool.output', '') WHERE kind='tool'");
  const sources = { ...board().sources, upstream: async () => ({ text: 'explicit upstream evidence' }) };
  const launch = await openSteward({ ...request, reason }, () => ({ ...board(), sources }));
  const args = { turn: 's:abcd1234#1' };
  const direct = readTools(center.db, deps, 'mcp-test', sources).find(t => t.name === 'pm_get_turn')!;
  const api = createPaseoClient({ url: 'ws://fixture.invalid' });
  try {
    const expected = await direct.handler(args);
    expect(expected.text).toContain('explicit upstream evidence');
    expect(await launch!.tools.find(t => t.name === direct.name)!.execute(args, { paseo: api, signal: new AbortController().signal,
      agent: { id: request.agentId, workspaceId: null, parentAgentId: null, provider: 'claude', cwd: request.cwd, title: 'Steward', background: false, metadata: {} } }))
      .toEqual(expected);
  } finally { await api.close(); }
});

async function runPreToolHook(tool: string, input: object) {
  await createSteward(create, dir, 'fixture-host', { provider: 'claude', model: 'fixture-model' }, {});
  const flags = z.object({ settings: z.string() }).parse(create.mock.calls[0][0].config.options?.extraArgs);
  const settings = z.object({ hooks: z.object({ PreToolUse: z.array(z.object({ matcher: z.string(), hooks: z.array(z.object({
    command: z.string(), args: z.array(z.string()), onFailure: z.literal('block'),
  })) })) }) }).parse(JSON.parse(flags.settings));
  const matches = settings.hooks.PreToolUse.filter(rule => new RegExp(rule.matcher).test(tool));
  expect(matches).toHaveLength(1);
  const [hook] = matches[0].hooks;
  return spawnSync(hook.command, hook.args, { input: JSON.stringify({ tool_name: tool, tool_input: input }), encoding: 'utf8' });
}

test.each([
  [{ sessionMode: 'full-access' }, 2],
  [{ activeTurnBehavior: 'interrupt' }, 2],
  [{ activeTurnBehavior: 'steer' }, 2],
  [{ activeTurnBehavior: 'queue' }, 0],
  [{}, 0],
])('The per-agent pre-tool rule checks the delivery parameters %j.', async (parameters, status) => {
  const run = await runPreToolHook('mcp__paseo__send_agent_prompt', { agentId: 'test-agent', prompt: 'fixture', ...parameters });
  expect(run.status).toBe(status);
  if (status === 2) expect(run.stderr).toContain('queue');
});

test.each([
  [{ settings: { modeId: 'default' } }, 2],
  [{ settings: { modeId: null } }, 2],
  [{ settings: { features: { fast_mode: false } } }, 2],
  [{ settings: { features: {} } }, 0],
  [{}, 0],
])('The creation hook checks nested mode and feature overrides %j.', async (parameters, status) => {
  const run = await runPreToolHook('mcp__paseo__create_agent', { provider: 'claude/model', title: 'fixture', initialPrompt: 'Continue',
    labels: {}, workspaceId: 'workspace', serverId: 'fixture-host', background: false, notifyOnFinish: false, ...parameters });
  expect(run.status).toBe(status);
  if (status === 2) expect(run.stderr).toContain('default mode');
});
test('Default mode preapproves reads and asks for both coordination actions.', async () => {
  await createSteward(create, dir, 'fixture-host', { provider: 'claude', model: 'fixture-model' }, {});
  const config = create.mock.calls[0][0].config;
  expect(config.modeId).toBe('default');
  const options = z.object({ allowedTools: z.array(z.string()), extraArgs: z.object({ agent: z.string(), agents: z.string(), settings: z.string() }) }).parse(config.options);
  const profiles = z.record(z.string(), z.object({ tools: z.array(z.string()) })).parse(JSON.parse(options.extraArgs.agents));
  const { permissions } = z.object({ permissions: z.object({ ask: z.array(z.string()) }) }).parse(JSON.parse(options.extraArgs.settings));
  expect(permissions.ask.sort()).toEqual(['mcp__paseo__create_agent', 'mcp__paseo__send_agent_prompt']);
  expect(options.allowedTools.sort()).toEqual(profiles[options.extraArgs.agent].tools.filter(name => !permissions.ask.includes(name)).sort());
});

test('An OpenCode steward is told the board tools by the names its tool bridge exposes.', async () => {
  const launch = await openSteward({ ...request, provider: 'opencode' }, board);
  const instructions = launch?.appendSystemPrompt?.join('\n') ?? '';
  expect(instructions).toContain('call paseo_pm_briefing');
  expect(instructions).toContain('paseo_pm_get_turn');
  expect(instructions).not.toMatch(/\bpm_briefing\b/);
  expect(launch?.tools.map(t => t.name)).toContain('pm_briefing');
});

test.each([
  {
    provider: 'codex',
    model: 'gpt-6.2-astra',
    expectedMode: 'auto',
    expectedOptions: { approval_policy: 'on-request', sandbox_mode: 'read-only', web_search: 'disabled' },
  },
  {
    provider: 'opencode',
    model: 'zhipuai-coding-plan/glm-5.4',
    expectedMode: 'plan',
    expectedOptions: {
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
  },
  { provider: 'antigravity', model: 'gemini-4-neon', expectedMode: 'default', expectedOptions: undefined },
])('Creating and opening a Steward on $provider uses provider-appropriate config and attaches board tools', async ({ provider, model, expectedMode, expectedOptions }) => {
  await createSteward(create, dir, 'fixture-host', { provider, model }, { question: 'Status?' });
  const args = create.mock.calls[0][0];
  expect(args.metadata).toEqual({ [STEWARD_METADATA_KEY]: 'steward' });
  expect(args.config.provider).toBe(`${provider}/${model}`);
  expect(args.config.modeId).toBe(expectedMode);
  expect(args.config.options).toEqual(expectedOptions);

  const launch = await openSteward({ ...request, provider, env: { KEEP: 'yes' } }, board);
  expect(launch?.env).toEqual({ KEEP: 'yes' });
  expect(launch?.tools.map(t => t.name)).toContain('pm_overview');
  expect(launch?.appendSystemPrompt?.join('\n')).toContain('Portfolio snapshot at');
});

test('Custom Steward providers select a safe supervised mode and ignore unattended or dangerous modes', async () => {
  const listModes = vi.fn(async () => ({
    modes: [
      { id: 'full-auto', permissionTier: 'dangerous', isUnattended: true },
      { id: 'safe-review', permissionTier: 'safe', isUnattended: false },
    ],
  }));
  const trackAgent = vi.fn();
  await createSteward(create, dir, 'fixture-host', { provider: 'custom-acp', model: 'model-1' }, { question: 'Hi' }, { listModes, trackAgent });
  expect(create.mock.calls[0][0].config.modeId).toBe('safe-review');
  expect(trackAgent).toHaveBeenCalledWith('new-agent');
});

test('stewardPermissionDecision auto-approves read-only board/directory tools, gates coordination params, and denies restricted tools', () => {
  // Read-only board & directory tools auto-approve across Paseo >= 0.20.3 req.mcp and legacy wrappers.
  expect(stewardPermissionDecision({ kind: 'tool', name: 'call_mcp_tool', mcp: { server: 'paseo', tool: 'pm_briefing' } }))
    .toEqual({ action: 'allow' });
  expect(stewardPermissionDecision({ kind: 'tool', name: 'paseo_pm_get_session' }))
    .toEqual({ action: 'allow' });
  expect(stewardPermissionDecision({ kind: 'tool', name: 'mcp__agent-pm__pm_home' }))
    .toEqual({ action: 'allow' });
  expect(stewardPermissionDecision({
    kind: 'tool',
    name: 'call_mcp_tool',
    input: { server_name: 'paseo', tool_name: 'list_agents' },
  })).toEqual({ action: 'allow' });
  expect(stewardPermissionDecision({
    kind: 'tool',
    name: 'CodexMcpElicitation',
    description: 'Allow the paseo MCP server to run tool "get_agent_status"?',
    metadata: { serverName: 'paseo' },
  })).toEqual({ action: 'allow' });

  // Coordination tools require explicit user confirmation when safe, and auto-deny unsafe overrides.
  expect(stewardPermissionDecision({
    kind: 'tool',
    name: 'call_mcp_tool',
    mcp: { server: 'paseo', tool: 'send_agent_prompt' },
    input: { agentId: 'a1', prompt: 'Please check tests', activeTurnBehavior: 'queue' },
  })).toEqual({ action: 'ask' });
  expect(stewardPermissionDecision({
    kind: 'tool',
    name: 'call_mcp_tool',
    mcp: { server: 'paseo', tool: 'send_agent_prompt' },
    input: { server_name: 'paseo', tool_name: 'send_agent_prompt', arguments: { agentId: 'a1', prompt: 'Stop!', activeTurnBehavior: 'interrupt' } },
  })).toMatchObject({ action: 'deny', message: expect.stringContaining('queue') });
  expect(stewardPermissionDecision({
    kind: 'tool',
    name: 'mcp__paseo__send_agent_prompt',
    input: { agentId: 'a1', prompt: 'Switch mode', sessionMode: 'full-access' },
  })).toMatchObject({ action: 'deny', message: expect.stringContaining('queue') });

  expect(stewardPermissionDecision({
    kind: 'tool',
    name: 'call_mcp_tool',
    mcp: { server: 'paseo', tool: 'create_agent' },
    input: { provider: 'codex/gpt-6', title: 'Fix', initialPrompt: 'Go', settings: {} },
  })).toEqual({ action: 'ask' });
  expect(stewardPermissionDecision({
    kind: 'tool',
    name: 'call_mcp_tool',
    mcp: { server: 'paseo', tool: 'create_agent' },
    input: { provider: 'codex/gpt-6', title: 'Fix', initialPrompt: 'Go', settings: { modeId: 'full-access' } },
  })).toMatchObject({ action: 'deny', message: expect.stringContaining('default mode') });
  expect(stewardPermissionDecision({
    kind: 'tool',
    name: 'call_mcp_tool',
    mcp: { server: 'paseo', tool: 'create_agent' },
    input: { server_name: 'paseo', tool_name: 'create_agent', arguments: { settings: { features: { fast_mode: true } } } },
  })).toMatchObject({ action: 'deny', message: expect.stringContaining('default mode') });

  // Restricted Paseo MCP tools, third-party MCP servers, shell/edit tools, and mode escalations auto-deny.
  expect(stewardPermissionDecision({ kind: 'tool', name: 'call_mcp_tool', mcp: { server: 'paseo', tool: 'kill_agent' } }))
    .toMatchObject({ action: 'deny' });
  expect(stewardPermissionDecision({ kind: 'tool', name: 'call_mcp_tool', mcp: { server: 'paseo', tool: 'create_terminal' } }))
    .toMatchObject({ action: 'deny' });
  expect(stewardPermissionDecision({ kind: 'tool', name: 'call_mcp_tool', mcp: { server: 'evil', tool: 'pm_briefing' } }))
    .toMatchObject({ action: 'deny' });
  expect(stewardPermissionDecision({ kind: 'tool', name: 'Bash' })).toMatchObject({ action: 'deny' });
  expect(stewardPermissionDecision({ kind: 'tool', name: 'run_command' })).toMatchObject({ action: 'deny' });
  expect(stewardPermissionDecision({ kind: 'tool', name: 'Edit' })).toMatchObject({ action: 'deny' });
  expect(stewardPermissionDecision({ kind: 'mode', name: 'full-access' })).toMatchObject({ action: 'deny' });
  expect(stewardPermissionDecision({ kind: 'plan', name: 'approve' })).toMatchObject({ action: 'deny' });

  // User questions and read-only file inspection remain user-confirmed.
  expect(stewardPermissionDecision({ kind: 'question', name: 'ask_question' })).toEqual({ action: 'ask' });
  expect(stewardPermissionDecision({ kind: 'tool', name: 'Read' })).toEqual({ action: 'ask' });
  expect(stewardPermissionDecision({ kind: 'tool', name: 'read_file' })).toEqual({ action: 'ask' });
});

test('createStewardPermissionGuard enforces policy only for verified Steward agents and prefers single-use allow actions', async () => {
  const guard = createStewardPermissionGuard(dir);
  const stewardCwd = join(dir, 'steward');
  const respond = vi.fn(async () => {});

  // Ordinary agent (even in steward dir without role metadata/tracking) is untouched.
  expect(await guard.handlePermission({
    agent: { id: 'ordinary', cwd: stewardCwd, metadata: {} },
    request: { id: 'req-0', kind: 'tool', name: 'Bash' },
  }, respond)).toBe(false);
  expect(respond).not.toHaveBeenCalled();

  // Analysis worker in sibling analysis dir is untouched.
  expect(await guard.handlePermission({
    agent: { id: 'worker-1', cwd: join(dir, 'analysis'), metadata: { [STEWARD_METADATA_KEY]: 'steward' } },
    request: { id: 'req-1', kind: 'tool', name: 'Bash' },
  }, respond)).toBe(false);
  expect(respond).not.toHaveBeenCalled();

  // Newly created Steward (metadata) auto-approves read-only board tool with single-use allow_once action.
  expect(await guard.handlePermission({
    agent: { id: 'steward-1', cwd: stewardCwd, metadata: { [STEWARD_METADATA_KEY]: 'steward' } },
    request: {
      id: 'req-2',
      kind: 'tool',
      name: 'call_mcp_tool',
      mcp: { server: 'paseo', tool: 'pm_briefing' },
      actions: [
        { id: 'allow_always', label: 'Always allow', behavior: 'allow' },
        { id: 'allow_once', label: 'Allow once', behavior: 'allow' },
        { id: 'deny_once', label: 'Deny', behavior: 'deny' },
      ],
    },
  }, respond)).toBe(true);
  expect(respond).toHaveBeenLastCalledWith('steward-1', {
    requestId: 'req-2',
    response: { behavior: 'allow', selectedActionId: 'allow_once' },
  });

  // Valid send_agent_prompt stays pending for user approval.
  respond.mockClear();
  expect(await guard.handlePermission({
    agent: { id: 'steward-1', cwd: stewardCwd, metadata: { [STEWARD_METADATA_KEY]: 'steward' } },
    request: {
      id: 'req-3',
      kind: 'tool',
      name: 'call_mcp_tool',
      mcp: { server: 'paseo', tool: 'send_agent_prompt' },
      input: { agentId: 'target', prompt: 'Hello', activeTurnBehavior: 'queue' },
    },
  }, respond)).toBe(false);
  expect(respond).not.toHaveBeenCalled();

  // Legacy resumed Steward (tracked via openSteward without metadata) auto-denies shell tools until forgotten.
  await openSteward({ ...request, agentId: 'legacy-steward', cwd: stewardCwd }, board, (id) => guard.track(id));
  expect(await guard.handlePermission({
    agent: { id: 'legacy-steward', cwd: stewardCwd, metadata: {} },
    request: {
      id: 'req-4',
      kind: 'tool',
      name: 'shell',
      actions: [{ id: 'deny_once', label: 'Deny', behavior: 'deny' }],
    },
  }, respond)).toBe(true);
  expect(respond).toHaveBeenLastCalledWith('legacy-steward', {
    requestId: 'req-4',
    response: expect.objectContaining({ behavior: 'deny', selectedActionId: 'deny_once' }),
  });

  respond.mockClear();
  guard.forget('legacy-steward');
  expect(await guard.handlePermission({
    agent: { id: 'legacy-steward', cwd: stewardCwd, metadata: {} },
    request: { id: 'req-5', kind: 'tool', name: 'shell' },
  }, respond)).toBe(false);
  expect(respond).not.toHaveBeenCalled();
});

test.each([
  { provider: 'claude', model: 'claude-opus-5-5', effort: 'high' },
  { provider: 'codex', model: 'gpt-6.2-astra', effort: 'xhigh' },
  { provider: 'opencode', model: 'zhipuai-coding-plan/glm-5.4', effort: 'low' },
  { provider: 'antigravity', model: 'gemini-4-neon', effort: 'medium' },
  { provider: 'codex', model: 'gpt-6.2-astra', effort: undefined },
])('Creating a Steward forwards optional effort as thinkingOptionId for $provider ($effort)', async ({ provider, model, effort }) => {
  await createSteward(create, dir, 'fixture-host', { provider, model, ...(effort ? { effort } : {}) }, { question: 'Status?' });
  const cfg = create.mock.calls[0][0].config;
  expect(cfg.thinkingOptionId).toBe(effort);
});
