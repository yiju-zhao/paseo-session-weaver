import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { z } from 'zod';
import type { PaseoAgentCreateOptions, PaseoClient } from '@getpaseo/client';
import type { AgentToolContext, PluginSessionOpenRequest } from '@getpaseo/plugin/server';
import { analysisAgents, exposedToolName, extractStructuredOutput, submitToolName } from '../server/analysis-agent.ts';
import { isAnalysisWorker } from '../../src/shared/model-settings.ts';

const dirs: string[] = [];
const makeRoot = () => {
  const dir = mkdtempSync(join(tmpdir(), 'pm-analysis-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const call = { role: 'digest' as const, model: 'fixture', system: 'Summarize', prompt: 'synthetic', maxTurns: 3,
  outputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false } };

function fixture(submit: boolean) {
  const root = makeRoot();
  const archive = vi.fn(async () => ({}));
  const create = vi.fn(async (options: PaseoAgentCreateOptions) => {
    const request = { agentId: options.agentId!, background: options.background, provider: 'claude', purpose: 'interactive',
      labels: options.labels, cwd: options.cwd, env: {}, tools: [] } as unknown as PluginSessionOpenRequest;
    expect(isAnalysisWorker(request)).toBe(true);
    expect(options.config.provider).toBe('claude/fixture');
    const opened = worker.open(request)!;
    expect(opened.tools.map(t => t.name)).toEqual(['submit_analysis']);
    const tool = opened.tools[0];
    expect(tool.input.safeParse({ text: 123 }).success).toBe(false);
    const ctx = { agent: { id: options.agentId! } } as AgentToolContext;
    return { archive, run: async () => {
      expect(() => tool.execute({ text: 'wrong job' }, { ...ctx, agent: { ...ctx.agent, id: 'other' } })).toThrow();
      if (submit) await tool.execute({ text: 'validated' }, ctx);
      return { status: 'idle', lastMessage: 'done', final: { lastUsage: { inputTokens: 12 } } };
    } };
  });
  const client = { connect: async () => {}, agents: { create, ref: () => ({ archive }) } } as unknown as PaseoClient;
  const worker = analysisAgents(client, root);
  return { worker, create, archive };
}
test('a dedicated worker receives its own schema and is archived after submission', async () => {
  const f = fixture(true);
  expect(await f.worker.run(call)).toMatchObject({ ok: true, structured: { text: 'validated' }, usage: { input_tokens: 12 }, costUsd: null });
  expect(f.archive).toHaveBeenCalledOnce();
});
test('a completed turn without a structured submission fails closed after one nudge', async () => {
  const f = fixture(false);
  expect(await f.worker.run(call)).toMatchObject({ ok: false, kind: 'bad_output', message: 'Worker ended without submitting its analysis.' });
  expect(f.archive).toHaveBeenCalledOnce();
});

test('accepts schema-validated JSON in lastMessage or succeeds after a single submit_analysis nudge', async () => {
  const validator = z.strictObject({ text: z.string() });
  expect(extractStructuredOutput('{"text":"bare"}', validator)).toEqual({ ok: true, value: { text: 'bare' } });
  expect(extractStructuredOutput('Here is the result:\n```json\n{"text":"fenced"}\n```', validator))
    .toEqual({ ok: true, value: { text: 'fenced' } });
  expect(extractStructuredOutput('{"text":123}', validator)).toEqual({ ok: false });
  expect(extractStructuredOutput('plain prose without json', validator)).toEqual({ ok: false });

  // 1. Model answers with schema-valid JSON directly in lastMessage (no second submit_analysis tool call).
  const root1 = makeRoot();
  const archive1 = vi.fn(async () => ({}));
  const run1 = vi.fn(async () => ({ status: 'idle', lastMessage: '```json\n{"text":"from-prose"}\n```', final: { lastUsage: { inputTokens: 9 } } }));
  const client1 = {
    connect: async () => {},
    agents: {
      create: vi.fn(async (options: PaseoAgentCreateOptions) => {
        const opened = worker1.open({
          agentId: options.agentId!, background: options.background, provider: 'claude', purpose: 'interactive',
          labels: options.labels, cwd: options.cwd, env: {}, tools: [],
        } as unknown as PluginSessionOpenRequest)!;
        expect(opened.appendSystemPrompt?.join('\n')).toContain('mcp__paseo__submit_analysis');
        return { archive: archive1, run: run1 };
      }),
      ref: () => ({ archive: archive1 }),
    },
  } as unknown as PaseoClient;
  const worker1 = analysisAgents(client1, root1);
  expect(await worker1.run(call)).toMatchObject({ ok: true, structured: { text: 'from-prose' } });
  expect(run1).toHaveBeenCalledTimes(1);
  expect(archive1).toHaveBeenCalledOnce();

  // 2. Model answers in plain text on turn 1, then calls submit_analysis when nudged once.
  const root2 = makeRoot();
  const archive2 = vi.fn(async () => ({}));
  const prompts: string[] = [];
  const client2 = {
    connect: async () => {},
    agents: {
      create: vi.fn(async (options: PaseoAgentCreateOptions) => {
        const opened = worker2.open({
          agentId: options.agentId!, background: options.background, provider: 'codex', purpose: 'interactive',
          labels: options.labels, cwd: options.cwd, env: {}, tools: [],
        } as unknown as PluginSessionOpenRequest)!;
        expect(opened.appendSystemPrompt?.join('\n')).toContain('submit_analysis');
        const submitTool = opened.tools[0]!;
        const ctx = { agent: { id: options.agentId! } } as AgentToolContext;
        return {
          archive: archive2,
          run: vi.fn(async (prompt: string) => {
            prompts.push(prompt);
            if (prompts.length === 1) {
              return { status: 'idle', lastMessage: 'The answer is ok', final: {} };
            }
            await submitTool.execute({ text: 'after-nudge' }, ctx);
            return { status: 'idle', lastMessage: 'submitted', final: {} };
          }),
        };
      }),
      ref: () => ({ archive: archive2 }),
    },
  } as unknown as PaseoClient;
  const worker2 = analysisAgents(client2, root2);
  expect(await worker2.run({ ...call, model: 'codex/gpt-6.2-sol' })).toMatchObject({ ok: true, structured: { text: 'after-nudge' } });
  expect(prompts).toHaveLength(2);
  expect(prompts[1]).toContain('Call submit_analysis now');
  expect(archive2).toHaveBeenCalledOnce();
});
test('tool-only calls without outputSchema do not require submit_analysis and accept canonical symlinked cwd', async () => {
  const base = makeRoot();
  const realState = join(base, 'real-state');
  const linkedState = join(base, 'linked-state');
  mkdirSync(realState, { recursive: true });
  symlinkSync(realState, linkedState);

  const archive = vi.fn(async () => ({}));
  let toolCalled = false;
  const create = vi.fn(async (options: PaseoAgentCreateOptions) => {
    expect(options.config.systemPrompt).not.toContain('submit_analysis');
    const request = {
      agentId: options.agentId!,
      background: options.background,
      provider: 'claude',
      purpose: 'interactive',
      labels: options.labels,
      // Paseo normalizes cwd through realpathSync.
      cwd: realpathSync(options.cwd!),
      env: {},
      tools: [],
    } as unknown as PluginSessionOpenRequest;
    const opened = worker.open(request)!;
    expect(opened.tools.map(t => t.name)).toEqual(['write_turn_headers']);
    const ctx = { agent: { id: options.agentId! } } as AgentToolContext;
    return {
      archive,
      run: async () => {
        await opened.tools[0]!.execute({ title: 'Checked symlink' }, ctx);
        return { status: 'idle', lastMessage: 'saved', final: { lastUsage: { inputTokens: 8 } } };
      },
    };
  });
  const client = { connect: async () => {}, agents: { create, ref: () => ({ archive }) } } as unknown as PaseoClient;
  const worker = analysisAgents(client, linkedState);

  const res = await worker.run({
    role: 'digest',
    model: 'fixture',
    system: 'Write headers',
    prompt: 'turns',
    maxTurns: 3,
    tools: [{
      name: 'write_turn_headers',
      description: 'Write headers',
      input: { title: z.string() },
      handler: async () => { toolCalled = true; return { text: 'accepted' }; },
    }],
  });
  expect(toolCalled).toBe(true);
  expect(res).toMatchObject({ ok: true, structured: undefined, text: 'saved' });
  expect(archive).toHaveBeenCalledOnce();
});

test.each([
  {
    model: 'codex/gpt-6.2-sol',
    expectedProvider: 'codex',
    expectedSpec: 'codex/gpt-6.2-sol',
    checkConfig: (cfg: PaseoAgentCreateOptions['config']) => {
      expect(cfg.modeId).toBe('auto');
      expect(cfg.options).toEqual({ approval_policy: 'on-request', sandbox_mode: 'read-only', web_search: 'disabled' });
      expect(cfg.toolPolicy).toBeUndefined();
    },
  },
  {
    model: 'opencode/zhipuai-coding-plan/glm-5.4',
    expectedProvider: 'opencode',
    expectedSpec: 'opencode/zhipuai-coding-plan/glm-5.4',
    checkConfig: (cfg: PaseoAgentCreateOptions['config']) => {
      expect(cfg.modeId).toBe('build');
      expect((cfg.options as { auto_accept?: boolean })?.auto_accept).toBe(false);
      expect((cfg.options as { permission?: Record<string, string> })?.permission).toMatchObject({
        read: 'deny',
        edit: 'deny',
        bash: 'deny',
        repo_clone: 'deny',
        repo_overview: 'deny',
        lsp: 'deny',
        doom_loop: 'deny',
        skill: 'deny',
      });
      expect(cfg.toolPolicy).toBeUndefined();
    },
  },
  {
    model: 'antigravity/gemini-4-neon',
    expectedProvider: 'antigravity',
    expectedSpec: 'antigravity/gemini-4-neon',
    checkConfig: (cfg: PaseoAgentCreateOptions['config']) => {
      expect(cfg.modeId).toBe('default');
      expect(cfg.options).toBeUndefined();
      expect(cfg.toolPolicy).toBeUndefined();
    },
  },
])('runs background analysis on non-Claude Paseo provider $expectedProvider', async ({ model, expectedProvider, expectedSpec, checkConfig }) => {
  const root = makeRoot();
  const archive = vi.fn(async () => ({}));
  const expectedSubmit = submitToolName(expectedProvider, call.outputSchema);
  const create = vi.fn(async (options: PaseoAgentCreateOptions) => {
    expect(options.config.provider).toBe(expectedSpec);
    expect(options.config.systemPrompt).toContain(`call the ${exposedToolName(expectedProvider, expectedSubmit)} tool`);
    expect(options.config.systemPrompt).not.toContain('mcp__paseo__submit_analysis');
    checkConfig(options.config);
    // A request claiming the wrong provider must still be rejected.
    expect(() => worker.open({
      agentId: options.agentId!, background: options.background, provider: 'claude', purpose: 'interactive',
      labels: options.labels, cwd: options.cwd, env: {}, tools: [],
    } as unknown as PluginSessionOpenRequest)).toThrow(/No active Task Manager analysis job/);
    const request = {
      agentId: options.agentId!, background: options.background, provider: expectedProvider, purpose: 'interactive',
      labels: options.labels, cwd: options.cwd, env: { EXISTING: '1' }, tools: [],
    } as unknown as PluginSessionOpenRequest;
    const opened = worker.open(request)!;
    expect(opened.env).toEqual({ EXISTING: '1' });
    expect(opened.tools.map(t => t.name)).toEqual([expectedSubmit]);
    const ctx = { agent: { id: options.agentId! } } as AgentToolContext;
    return {
      archive,
      run: async () => {
        await opened.tools[0]!.execute({ text: 'from ' + expectedProvider }, ctx);
        return { status: 'idle', lastMessage: 'done', final: { lastUsage: { inputTokens: 15, outputTokens: 5 } } };
      },
    };
  });
  const client = { connect: async () => {}, agents: { create, ref: () => ({ archive }) } } as unknown as PaseoClient;
  const worker = analysisAgents(client, root);

  const res = await worker.run({ ...call, model });
  expect(res).toMatchObject({ ok: true, structured: { text: 'from ' + expectedProvider }, usage: { input_tokens: 15, output_tokens: 5 } });
  expect(archive).toHaveBeenCalledOnce();
});

test('auto-approves permission prompts for attached Paseo analysis tools (including Paseo 0.20.3 req.mcp and legacy call_mcp_tool) and denies everything else', async () => {
  const root = makeRoot();
  const archive = vi.fn(async () => ({}));
  const responses: Array<{ requestId: string; response: { behavior: string; selectedActionId?: string } }> = [];
  const create = vi.fn(async (options: PaseoAgentCreateOptions) => {
    const request = {
      agentId: options.agentId!, background: options.background, provider: 'codex', purpose: 'interactive',
      labels: options.labels, cwd: options.cwd, env: {}, tools: [],
    } as unknown as PluginSessionOpenRequest;
    const opened = worker.open(request)!;
    const ctx = { agent: { id: options.agentId! } } as AgentToolContext;
    let step = 0;
    return {
      archive,
      respondToPermission: vi.fn(async (payload: { requestId: string; response: { behavior: string; selectedActionId?: string } }) => {
        responses.push(payload);
      }),
      run: async () => ({
        status: 'permission' as const,
        lastMessage: null,
        error: null,
        final: {
          pendingPermissions: [
            { id: 'perm-allow', provider: 'codex', kind: 'tool', name: 'paseo.submit_analysis' },
            {
              id: 'perm-allow-mcp-0203',
              provider: 'antigravity',
              kind: 'tool',
              name: 'call_mcp_tool',
              mcp: { server: 'paseo', tool: 'submit_analysis' },
              actions: [
                { id: 'allow_always', label: 'Always allow', behavior: 'allow' },
                { id: 'allow_once', label: 'Allow once', behavior: 'allow' },
                { id: 'deny_once', label: 'Deny', behavior: 'deny' },
              ],
            },
            {
              id: 'perm-deny-mcp-0203-other-tool',
              provider: 'antigravity',
              kind: 'tool',
              name: 'call_mcp_tool',
              mcp: { server: 'paseo', tool: 'create_agent' },
            },
            {
              id: 'perm-deny-mcp-0203-spoofed-server',
              provider: 'antigravity',
              kind: 'tool',
              name: 'paseo.submit_analysis',
              mcp: { server: 'evil', tool: 'submit_analysis' },
            },
            {
              id: 'perm-allow-legacy-call-mcp-tool',
              provider: 'antigravity',
              kind: 'tool',
              name: 'call_mcp_tool',
              input: { server_name: 'paseo', tool_name: 'submit_analysis', arguments: { text: 'ok' } },
            },
            {
              id: 'perm-deny-legacy-call-mcp-tool-other',
              provider: 'antigravity',
              kind: 'tool',
              name: 'call_mcp_tool',
              input: { server_name: 'paseo', tool_name: 'kill_agent', arguments: { agentId: 'x' } },
            },
            {
              id: 'perm-deny-legacy-call-mcp-tool-unlabeled',
              provider: 'antigravity',
              kind: 'tool',
              name: 'call_mcp_tool',
            },
            {
              id: 'perm-allow-codex-mcp',
              provider: 'codex',
              kind: 'tool',
              name: 'CodexMcpElicitation',
              description: 'Allow the paseo MCP server to run tool "submit_analysis"?',
              metadata: { serverName: 'paseo' },
            },
            {
              id: 'perm-deny-codex-other-tool',
              provider: 'codex',
              kind: 'tool',
              name: 'CodexMcpElicitation',
              description: 'Allow the paseo MCP server to run tool "create_agent"?',
              metadata: { serverName: 'paseo' },
            },
            { id: 'perm-deny-shell', provider: 'codex', kind: 'tool', name: 'shell' },
            { id: 'perm-deny-other-mcp', provider: 'codex', kind: 'tool', name: 'evil.submit_analysis' },
            { id: 'perm-deny-mode', provider: 'antigravity', kind: 'mode', name: 'full-access' },
          ],
        },
      }),
      waitForFinish: async () => {
        step += 1;
        await opened.tools[0]!.execute({ text: 'approved' }, ctx);
        return { status: 'idle' as const, lastMessage: 'done', error: null, final: { lastUsage: { inputTokens: 10 } } };
      },
    };
  });
  const client = { connect: async () => {}, agents: { create, ref: () => ({ archive }) } } as unknown as PaseoClient;
  const worker = analysisAgents(client, root);

  const res = await worker.run({ ...call, model: 'codex/gpt-6-luna' });
  expect(res).toMatchObject({ ok: true, structured: { text: 'approved' } });
  expect(responses).toEqual([
    { requestId: 'perm-allow', response: { behavior: 'allow' } },
    { requestId: 'perm-allow-mcp-0203', response: { behavior: 'allow', selectedActionId: 'allow_once' } },
    { requestId: 'perm-deny-mcp-0203-other-tool', response: expect.objectContaining({ behavior: 'deny' }) },
    { requestId: 'perm-deny-mcp-0203-spoofed-server', response: expect.objectContaining({ behavior: 'deny' }) },
    { requestId: 'perm-allow-legacy-call-mcp-tool', response: { behavior: 'allow' } },
    { requestId: 'perm-deny-legacy-call-mcp-tool-other', response: expect.objectContaining({ behavior: 'deny' }) },
    { requestId: 'perm-deny-legacy-call-mcp-tool-unlabeled', response: expect.objectContaining({ behavior: 'deny' }) },
    { requestId: 'perm-allow-codex-mcp', response: { behavior: 'allow' } },
    { requestId: 'perm-deny-codex-other-tool', response: expect.objectContaining({ behavior: 'deny' }) },
    { requestId: 'perm-deny-shell', response: expect.objectContaining({ behavior: 'deny' }) },
    { requestId: 'perm-deny-other-mcp', response: expect.objectContaining({ behavior: 'deny' }) },
    { requestId: 'perm-deny-mode', response: expect.objectContaining({ behavior: 'deny' }) },
  ]);
  expect(archive).toHaveBeenCalledOnce();
});

test('custom providers pick a supervised safe mode and never select unattended or dangerous modes', async () => {
  const root = makeRoot();
  const archive = vi.fn(async () => ({}));
  const seenModes: Array<string | undefined> = [];
  const create = vi.fn(async (options: PaseoAgentCreateOptions) => {
    seenModes.push(options.config.modeId);
    const opened = worker.open({
      agentId: options.agentId!, background: options.background, provider: 'custom-acp', purpose: 'interactive',
      labels: options.labels, cwd: options.cwd, env: {}, tools: [],
    } as unknown as PluginSessionOpenRequest)!;
    const ctx = { agent: { id: options.agentId! } } as AgentToolContext;
    return {
      archive,
      run: async () => {
        await opened.tools[0]!.execute({ text: 'safe-mode' }, ctx);
        return { status: 'idle', lastMessage: 'done', final: {} };
      },
    };
  });
  const listModes = vi.fn()
    .mockResolvedValueOnce({
      modes: [
        { id: 'yolo', permissionTier: 'dangerous', isUnattended: true },
        { id: 'supervised', permissionTier: 'safe', isUnattended: false },
      ],
    })
    .mockResolvedValueOnce({
      modes: [
        { id: 'bypass', permissionTier: 'dangerous', isUnattended: true },
      ],
    });
  const client = {
    connect: async () => {},
    agents: { create, ref: () => ({ archive }) },
    providers: { listModes },
  } as unknown as PaseoClient;
  const worker = analysisAgents(client, root);

  expect(await worker.run({ ...call, model: 'custom-acp/model-a' })).toMatchObject({ ok: true, structured: { text: 'safe-mode' } });
  expect(await worker.run({ ...call, model: 'custom-acp/model-a' })).toMatchObject({ ok: true, structured: { text: 'safe-mode' } });
  expect(seenModes).toEqual(['supervised', undefined]);
});

test('archives the ephemeral analysis workspace after each run (including when creation fails after open)', async () => {
  const root = makeRoot();
  const archiveAgent = vi.fn(async () => ({}));
  const archiveWorkspace = vi.fn(async () => ({}));
  const create = vi.fn(async (options: PaseoAgentCreateOptions) => {
    const request = {
      agentId: options.agentId!, workspaceId: 'wks_ephemeral_1', background: options.background, provider: 'claude', purpose: 'interactive',
      labels: options.labels, cwd: options.cwd, env: {}, tools: [],
    } as unknown as PluginSessionOpenRequest;
    const opened = worker.open(request)!;
    const ctx = { agent: { id: options.agentId! } } as AgentToolContext;
    return {
      workspaceId: 'wks_ephemeral_1',
      archive: archiveAgent,
      run: async () => {
        await opened.tools[0]!.execute({ text: 'ok' }, ctx);
        return { status: 'idle', lastMessage: 'done', final: {} };
      },
    };
  });
  const client = {
    connect: async () => {},
    agents: { create, ref: () => ({ archive: archiveAgent }) },
    workspaces: { archive: archiveWorkspace, list: vi.fn() },
  } as unknown as PaseoClient;
  const worker = analysisAgents(client, root);

  const res = await worker.run(call);
  expect(res).toMatchObject({ ok: true, structured: { text: 'ok' } });
  expect(archiveAgent).toHaveBeenCalledOnce();
  expect(archiveWorkspace).toHaveBeenCalledWith('wks_ephemeral_1');

  // Even when create throws after agent.open.before fired, the workspace recorded during open is still archived.
  create.mockImplementationOnce(async (options: PaseoAgentCreateOptions) => {
    worker.open({
      agentId: options.agentId!, workspaceId: 'wks_aborted_2', background: options.background, provider: 'claude', purpose: 'interactive',
      labels: options.labels, cwd: options.cwd, env: {}, tools: [],
    } as unknown as PluginSessionOpenRequest);
    throw new Error('provider startup failed');
  });
  const failed = await worker.run(call);
  expect(failed.ok).toBe(false);
  expect(archiveWorkspace).toHaveBeenCalledWith('wks_aborted_2');
});

test('sweepOrphanWorkspaces archives only idle background analysis workspaces in this plugin state dir', async () => {
  const root = makeRoot();
  const analysisDir = join(root, 'analysis');
  mkdirSync(analysisDir, { recursive: true });
  const archiveWorkspace = vi.fn(async () => ({}));
  const listWorkspaces = vi.fn(async () => ({
    entries: [
      { id: 'wks_orphan_1', background: true, archivingAt: null, workspaceDirectory: analysisDir, projectRootPath: analysisDir },
      { id: 'wks_already_archiving', background: true, archivingAt: '2026-12-03T00:00:00Z', workspaceDirectory: analysisDir, projectRootPath: analysisDir },
      { id: 'wks_foreground_user', background: false, archivingAt: null, workspaceDirectory: analysisDir, projectRootPath: analysisDir },
      { id: 'wks_other_bg', background: true, archivingAt: null, workspaceDirectory: join(root, 'other'), projectRootPath: join(root, 'other') },
      { id: 'wks_active_inflight', background: true, archivingAt: null, workspaceDirectory: analysisDir, projectRootPath: analysisDir },
    ],
    pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
  }));

  let finishInFlight!: () => void;
  let markStarted!: () => void;
  const inFlightStarted = new Promise<void>(resolve => { markStarted = resolve; });
  const create = vi.fn(async (options: PaseoAgentCreateOptions) => {
    worker.open({
      agentId: options.agentId!, workspaceId: 'wks_active_inflight', background: options.background, provider: 'claude', purpose: 'interactive',
      labels: options.labels, cwd: options.cwd, env: {}, tools: [],
    } as unknown as PluginSessionOpenRequest);
    markStarted();
    await new Promise<void>(done => { finishInFlight = done; });
    throw new Error('done');
  });

  const client = {
    connect: async () => {},
    agents: { create, ref: () => ({ archive: vi.fn(async () => ({})) }) },
    workspaces: { list: listWorkspaces, archive: archiveWorkspace },
  } as unknown as PaseoClient;
  const worker = analysisAgents(client, root);

  const running = worker.run(call);
  await inFlightStarted;
  const swept = await worker.sweepOrphanWorkspaces();
  expect(swept).toBe(1);
  expect(archiveWorkspace).toHaveBeenCalledTimes(1);
  expect(archiveWorkspace).toHaveBeenCalledWith('wks_orphan_1');

  finishInFlight();
  await running;
  expect(archiveWorkspace).toHaveBeenCalledWith('wks_active_inflight');
});

test('scopes OpenCode submit_analysis tool names by outputSchema so concurrent digest and Test runs do not collide on Paseo tool bridge', () => {
  const digestSchema = { type: 'object', properties: { progress: { type: 'array' }, trivial: { type: 'boolean' } }, required: ['trivial'] };
  const digestSchemaReordered = { required: ['trivial'], properties: { trivial: { type: 'boolean' }, progress: { type: 'array' } }, type: 'object' };
  const probeSchema = { type: 'object', properties: { token: { type: 'string' } }, required: ['token'], additionalProperties: false };

  const opencodeDigest = submitToolName('opencode', digestSchema);
  const opencodeDigestReordered = submitToolName('opencode', digestSchemaReordered);
  const opencodeProbe = submitToolName('opencode', probeSchema);

  expect(opencodeDigest).toMatch(/^submit_analysis_[0-9a-f]{8}$/);
  expect(opencodeDigestReordered).toBe(opencodeDigest);
  expect(opencodeProbe).toMatch(/^submit_analysis_[0-9a-f]{8}$/);
  expect(opencodeProbe).not.toBe(opencodeDigest);
  // Non-OpenCode providers keep the unhashed submit_analysis tool name.
  expect(submitToolName('claude', digestSchema)).toBe('submit_analysis');
  expect(submitToolName('codex', probeSchema)).toBe('submit_analysis');
});

test.each([
  { model: 'claude/claude-opus-5-5', provider: 'claude', effort: 'high' },
  { model: 'codex/gpt-6.2-sol', provider: 'codex', effort: 'xhigh' },
  { model: 'opencode/zhipuai-coding-plan/glm-5.4', provider: 'opencode', effort: 'low' },
  { model: 'antigravity/gemini-4-neon', provider: 'antigravity', effort: 'medium' },
  { model: 'codex/gpt-6.2-sol', provider: 'codex', effort: undefined },
])('forwards optional call.effort as thinkingOptionId for $provider ($effort)', async ({ model, provider, effort }) => {
  const root = makeRoot();
  const archive = vi.fn(async () => ({}));
  const seenThinking: Array<string | undefined> = [];
  const expectedSubmit = submitToolName(provider, call.outputSchema);
  const create = vi.fn(async (options: PaseoAgentCreateOptions) => {
    seenThinking.push(options.config.thinkingOptionId);
    const opened = worker.open({
      agentId: options.agentId!, background: options.background, provider, purpose: 'interactive',
      labels: options.labels, cwd: options.cwd, env: {}, tools: [],
    } as unknown as PluginSessionOpenRequest)!;
    const ctx = { agent: { id: options.agentId! } } as AgentToolContext;
    return {
      archive,
      run: async () => {
        await opened.tools.find(t => t.name === expectedSubmit)!.execute({ text: 'ok' }, ctx);
        return { status: 'idle', lastMessage: 'done', final: {} };
      },
    };
  });
  const client = { connect: async () => {}, agents: { create, ref: () => ({ archive }) } } as unknown as PaseoClient;
  const worker = analysisAgents(client, root);

  const res = await worker.run({ ...call, model, ...(effort ? { effort } : {}) });
  expect(res).toMatchObject({ ok: true, structured: { text: 'ok' } });
  expect(seenThinking).toEqual([effort]);
});
