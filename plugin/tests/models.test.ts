import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { PluginServerContext } from '@getpaseo/plugin/server';
import { afterEach, expect, test, vi } from 'vitest';

import { startCenter, type CenterOptions, type RunningCenter } from '../../src/server/center.ts';
import { pickFastProbeModel, resolveProbeModel } from '../../src/shared/model-settings.ts';
import { SDK_STRUCTURED_OUTPUT_RETRIES } from '../../src/understand/agent-sdk.ts';
import { TICK_MS } from '../../src/understand/scheduler.ts';
import { ENDPOINTS } from '../../src/understand/api-runner.ts';
import type { LlmRunner } from '../../src/understand/llm.ts';
import { config } from '../../tests/helpers/center.ts';
import { modelCatalog, modelSettings, paseoToolsCliForVersion, paseoToolsConfig, workerCheck } from '../shared/models.ts';
import {
  listCatalog, listPaseoClaudeModels, listPaseoModels, manageModels, probeModel, registerModelHandlers, testProvider,
  type PaseoModelHost,
} from '../server/models.ts';
import { createPaseoToolsController, extractPaseoToolsState, type DaemonConfigClient, type DaemonConfigSnapshot } from '../server/paseo-tools.ts';

const centers: RunningCenter[] = [];
const dirs: string[] = [];
const log = vi.fn();
const answer = (kind: 'rate_limit' | 'other') => vi.fn(async () => ({ ok: false as const, kind, message: 'fixture', durationMs: 1 }));
const sdk = answer('rate_limit');
const paseo = answer('other');
const direct = answer('rate_limit');
const claude = [{ id: 'claude-opus-5-5', label: 'Opus 5.5' }, { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5' }];

async function open(options: Partial<CenterOptions> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'model-settings-'));
  dirs.push(dir);
  const file = join(dir, 'config-oauth');
  writeFileSync(file, 'fixture-config-secret');
  const center = await startCenter({ config: { ...config, port: 0, dbPath: ':memory:', understanding: { enabled: true, oauthTokenFile: file } },
    configDir: dir, webDir: dir, log, runner: sdk, paseoRunner: paseo, directRunner: direct, ...options });
  centers.push(center);
  return center;
}

afterEach(async () => {
  for (const center of centers.splice(0)) await center.stop();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.useRealTimers();
  vi.clearAllMocks();
});

/** Makes the scheduler run one curator job on the next tick. */
async function dueForCuration(center: RunningCenter) {
  const at = new Date(Date.now() - 3600_000).toISOString();
  center.db.prepare(`INSERT INTO digests(session_key,chunk_ids,json,ts_start,ts_end,backfill,trivial,skipped,curated,created_at)
    VALUES ('claude:fixture','[]','{}',?,?,0,0,0,0,?)`).run(at, at, at);
  await vi.advanceTimersByTimeAsync(TICK_MS);
}

test('The next curator run goes to the provider and model saved through the settings handler.', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const center = await open();
  manageModels(center, { change: { kind: 'provider', provider: 'openai', enabled: true } });
  manageModels(center, { change: { kind: 'secret', slot: 'openai', value: 'sk-synthetic-openai-key-abcd' } });
  manageModels(center, { change: { kind: 'model', role: 'curate', provider: 'openai', model: 'custom-curator' } });
  await dueForCuration(center);
  expect(direct).toHaveBeenCalledWith(expect.objectContaining({ role: 'curate', model: 'openai/custom-curator' }));
  const state = manageModels(center, {});
  expect(state.pause_reason).toContain('限流');
  expect(Date.parse(state.paused_until!)).toBeGreaterThan(Date.now());
});

test('A role on Paseo runs on the Paseo worker; the others stay on the account they had.', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const center = await open();
  manageModels(center, { change: { kind: 'provider', provider: 'paseo', enabled: true } });
  manageModels(center, { change: { kind: 'model', role: 'curate', provider: 'paseo', model: 'claude-sonnet-5-5' } });
  await dueForCuration(center);
  expect(paseo).toHaveBeenCalledWith(expect.objectContaining({ role: 'curate', model: 'claude-sonnet-5-5' }));
  expect(sdk).not.toHaveBeenCalled();
});

test('A key is stored in its own 0600 file and comes back only as its last four characters.', async () => {
  const center = await open();
  const secret = 'synthetic-openai-secret-abcd';
  manageModels(center, { change: { kind: 'provider', provider: 'openai', enabled: true } });
  const response = modelSettings.output.parse(manageModels(center, { change: { kind: 'secret', slot: 'openai', value: secret } }));
  const path = join(dirs[0]!, 'secrets', 'openai-api-key');
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(readFileSync(path, 'utf8').trim()).toBe(secret);
  expect(response.providers.find(provider => provider.provider === 'openai')).toMatchObject({ enabled: true, ready: true, stored: { api_key: 'abcd' } });
  expect(JSON.stringify([response, manageModels(center, {}), center.db.prepare('SELECT value FROM settings').all(), log.mock.calls])).not.toContain(secret);
  const removed = manageModels(center, { change: { kind: 'secret', slot: 'openai' } });
  expect(removed.providers.find(provider => provider.provider === 'openai')).toMatchObject({ ready: false, missing: 'No OpenAI key is saved.', stored: {} });
});

test('Each provider says what it needs before it can run.', async () => {
  const center = await open();
  const view = () => Object.fromEntries(manageModels(center, {}).providers.map(provider => [provider.provider, provider] as const));
  expect(view().anthropic).toMatchObject({ enabled: true, ready: true });
  expect(view().openai).toMatchObject({ enabled: false, ready: false, missing: 'No OpenAI key is saved.' });
  manageModels(center, { change: { kind: 'provider', provider: 'custom', enabled: true } });
  expect(view().custom).toMatchObject({ enabled: true, ready: false, missing: 'The custom endpoint has no base URL.' });
  manageModels(center, { change: { kind: 'provider', provider: 'anthropic', account: 'api_key' } });
  expect(view().anthropic).toMatchObject({ ready: false, missing: 'No Anthropic key is saved.' });
  // The setup-token way is ready through the config's token file, which this center has.
  manageModels(center, { change: { kind: 'provider', provider: 'anthropic', account: 'oauth_token' } });
  expect(view().anthropic).toMatchObject({ ready: true, account: 'oauth_token' });
});

test('Reading settings reports each role’s provider and model, seven-day call and failure counts scoped to the active model, and the analysis status.', async () => {
  const center = await open();
  const add = center.db.prepare('INSERT INTO llm_runs(role,model,ok,ts) VALUES(?,?,?,?)');
  const nowIso = new Date().toISOString();
  add.run('digest', null, 1, nowIso);
  add.run('digest', 'anthropic/claude-haiku-5-5', 0, nowIso);
  // Historical failures from a retired/different model should not pollute counts after switching models.
  add.run('digest', 'paseo/opencode/deepseek-flash', 1, nowIso);
  add.run('digest', 'paseo/opencode/deepseek-flash', 1, nowIso);
  add.run('restage', 'anthropic/claude-sonnet-5-5', 0, new Date(Date.now() - 8 * 86400_000).toISOString());
  const state = modelSettings.output.parse(manageModels(center, {}));
  expect(state.roles).toMatchObject([
    { role: 'digest', provider: 'anthropic', model: 'claude-haiku-5-5', calls: 2, failures: 1 },
    { role: 'curate', provider: 'anthropic', model: 'claude-sonnet-5-5', calls: 0, failures: 0 },
    { role: 'restage', provider: 'anthropic', model: 'claude-sonnet-5-5', calls: 0, failures: 0 },
  ]);
  expect(state).toMatchObject({ paused_until: null, steward: { provider: 'claude', model: 'claude-opus-5-5' } });

  manageModels(center, { change: { kind: 'provider', provider: 'paseo', enabled: true } });
  const switched = modelSettings.output.parse(
    manageModels(center, { change: { kind: 'model', role: 'digest', provider: 'paseo', model: 'opencode/deepseek-flash' } }),
  );
  // Switched digest role reflects only its own runs (+ legacy null-model rows), not Anthropic Haiku's failure.
  expect(switched.roles.find((r) => r.role === 'digest')).toMatchObject({
    provider: 'paseo',
    model: 'opencode/deepseek-flash',
    calls: 3,
    failures: 0,
  });
});

test('The catalog lists the models of every provider that is on, always those of Paseo, and says off for the rest.', async () => {
  const urls: string[] = [];
  const fetchImpl = vi.fn(async (input: URL | RequestInfo) => {
    urls.push(String(input));
    return new Response(JSON.stringify({ data: [{ id: 'gpt-5.5' }, { id: 'text-embedding-3-large' }] }), { status: 200 });
  });
  const center = await open({ fetchImpl, claudeModels: async () => claude });
  const before = modelCatalog.output.parse(await listCatalog(center, {}));
  expect(before.providers.find(provider => provider.provider === 'paseo')).toMatchObject({ status: 'ready', models: claude });
  expect(before.providers.find(provider => provider.provider === 'anthropic')).toMatchObject({ status: 'ready', models: claude });
  expect(before.providers.find(provider => provider.provider === 'openai')).toEqual({ provider: 'openai', status: 'off', models: [], message: 'Off' });
  expect(urls).toHaveLength(0);
  manageModels(center, { change: { kind: 'provider', provider: 'openai', enabled: true } });
  manageModels(center, { change: { kind: 'secret', slot: 'openai', value: 'sk-synthetic-openai-key-abcd' } });
  const after = await listCatalog(center, {});
  expect(after.providers.find(provider => provider.provider === 'openai')).toMatchObject({ status: 'ready', models: [{ id: 'gpt-5.5' }] });
  expect(urls).toEqual([ENDPOINTS.openai + '/models']);
});

test('A provider is tested with the model a role uses on it, else the first one it offers.', async () => {
  const paseoMulti = [
    { id: 'claude/claude-opus-5-5', label: 'Claude · Opus 5.5', group: 'Claude' },
    { id: 'codex/gpt-6.2-sol', label: 'Codex · GPT-6.2-Sol', group: 'Codex' },
  ];
  const center = await open({ claudeModels: async () => claude, paseoModels: async () => paseoMulti });
  expect(await probeModel(center, 'anthropic')).toEqual({ id: 'claude-haiku-5-5', label: 'claude-haiku-5-5' });
  expect(await probeModel(center, 'paseo')).toEqual(paseoMulti[0]);
  // Legacy bare Claude model IDs still resolve against prefixed Paseo catalog entries.
  expect(await probeModel(center, 'paseo', 'claude-opus-5-5')).toEqual({ id: 'claude-opus-5-5', label: 'Claude · Opus 5.5', group: 'Claude' });
  expect(await probeModel(center, 'paseo', 'codex/gpt-6.2-sol')).toEqual(paseoMulti[1]);
  expect(await probeModel(center, 'gemini')).toBeUndefined();
});

test('The steward accepts any valid Paseo provider and rejects malformed provider IDs.', async () => {
  const center = await open();
  manageModels(center, { change: { kind: 'steward', provider: 'claude', model: 'claude-sonnet-5-5' } });
  expect(manageModels(center, {}).steward).toEqual({ provider: 'claude', model: 'claude-sonnet-5-5' });
  manageModels(center, { change: { kind: 'steward', provider: 'codex', model: 'gpt-6.2-astra' } });
  expect(manageModels(center, {}).steward).toEqual({ provider: 'codex', model: 'gpt-6.2-astra' });
  manageModels(center, { change: { kind: 'steward', provider: 'opencode', model: 'zhipuai-coding-plan/glm-5.4' } });
  expect(manageModels(center, {}).steward).toEqual({ provider: 'opencode', model: 'zhipuai-coding-plan/glm-5.4' });
  manageModels(center, { change: { kind: 'steward', provider: 'opencode', model: '火山AI网关/volcengine/deepseek-v4.1-flash' } });
  expect(manageModels(center, {}).steward).toEqual({ provider: 'opencode', model: '火山AI网关/volcengine/deepseek-v4.1-flash' });
  manageModels(center, { change: { kind: 'steward', provider: 'antigravity', model: 'gemini-4-neon' } });
  expect(manageModels(center, {}).steward).toEqual({ provider: 'antigravity', model: 'gemini-4-neon' });
  expect(modelSettings.input.safeParse({ change: { kind: 'steward', provider: 'bad/provider', model: 'example' } }).success).toBe(false);
  expect(modelSettings.input.safeParse({ change: { kind: 'model', role: 'digest', provider: 'elsewhere', model: 'x' } }).success).toBe(false);
});

test('registerModelHandlers refuses remote-mode mutations, runs workerCheck lifecycle, and clears stale probes on edits or center changes.', async () => {
  let probeGate: PromiseWithResolvers<void> | undefined;
  let shouldPass = true;
  const probeRunner = vi.fn<LlmRunner>(async (req) => {
    if (probeGate) await probeGate.promise;
    if (!shouldPass) return { ok: false, kind: 'other', message: 'Invalid API key', durationMs: 1 };
    const { text } = await req.tools![0]!.handler({});
    return {
      ok: true,
      text: JSON.stringify({ token: text }),
      structured: { token: text },
      usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0 },
      costUsd: null,
      durationMs: 1,
    };
  });
  const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ data: [{ id: 'gpt-5.5' }] }), { status: 200 }));
  const center = await open({ fetchImpl, claudeModels: async () => claude, runner: probeRunner, directRunner: probeRunner });

  const handlers = new Map<string, (input: unknown) => unknown>();
  const fakeServer: Pick<PluginServerContext, 'handle'> = {
    handle(contract: { name: string }, handler: (input: unknown, context: never) => unknown) {
      handlers.set(contract.name, (input) => handler(input, undefined as never));
    },
  };

  let activeCenter: RunningCenter | undefined = center;
  let remoteMode = false;
  let stopped = false;
  registerModelHandlers(fakeServer, {
    currentCenter: () => activeCenter,
    isRemoteMode: () => remoteMode,
    isStopped: () => stopped,
  });

  const callSettings = (input: unknown) => handlers.get(modelSettings.name)!(modelSettings.input.parse(input));
  const callCatalog = (input: unknown) => handlers.get(modelCatalog.name)!(modelCatalog.input.parse(input));
  const callCheck = (input: unknown) => workerCheck.output.parse(handlers.get(workerCheck.name)!(workerCheck.input.parse(input)));

  // 1. Remote mode refuses modelSettings / modelCatalog and workerCheck start.
  remoteMode = true;
  expect(() => callSettings({})).toThrow(/primary center host/);
  expect(() => callCatalog({})).toThrow(/primary center host/);
  expect(() => callCheck({ provider: 'openai', start: true })).toThrow(/Center unavailable/);
  remoteMode = false;

  // 2. Enable OpenAI and run passing workerCheck probe lifecycle.
  callSettings({ change: { kind: 'provider', provider: 'openai', enabled: true } });
  callSettings({ change: { kind: 'secret', slot: 'openai', value: 'sk-good-key-1234' } });
  expect(callCheck({ provider: 'openai' })).toMatchObject({ status: 'ready' });
  expect(callCheck({ provider: 'openai', start: true })).toMatchObject({ status: 'running' });
  await vi.waitFor(() => expect(callCheck({ provider: 'openai' })).toMatchObject({ status: 'passed' }));

  // 3. Failing probe is cleared when saving a secret, provider, or model edit.
  shouldPass = false;
  expect(callCheck({ provider: 'openai', start: true })).toMatchObject({ status: 'running' });
  await vi.waitFor(() => expect(callCheck({ provider: 'openai' })).toEqual({ status: 'failed', message: 'Invalid API key' }));

  callSettings({ change: { kind: 'secret', slot: 'openai', value: 'sk-rotated-5678' } });
  expect(callCheck({ provider: 'openai' })).toMatchObject({ status: 'ready' });

  // Saving claude_code secret clears the 'anthropic' probe entry.
  expect(callCheck({ provider: 'anthropic', start: true })).toMatchObject({ status: 'running' });
  await vi.waitFor(() => expect(callCheck({ provider: 'anthropic' })).toEqual({ status: 'failed', message: 'Invalid API key' }));
  callSettings({ change: { kind: 'secret', slot: 'claude_code', value: 'setup-tok-9999' } });
  expect(callCheck({ provider: 'anthropic' })).toMatchObject({ status: 'ready' });

  // 4. An in-flight failing probe cannot overwrite state after a provider edit clears it.
  probeGate = Promise.withResolvers<void>();
  expect(callCheck({ provider: 'openai', start: true })).toMatchObject({ status: 'running' });
  callSettings({ change: { kind: 'provider', provider: 'openai', enabled: true } });
  expect(callCheck({ provider: 'openai' })).toMatchObject({ status: 'ready' });
  probeGate.resolve();
  probeGate = undefined;
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(callCheck({ provider: 'openai' })).toMatchObject({ status: 'ready' });

  // 5. Losing/changing the active center clears cached probes.
  shouldPass = true;
  expect(callCheck({ provider: 'openai', start: true })).toMatchObject({ status: 'running' });
  await vi.waitFor(() => expect(callCheck({ provider: 'openai' })).toMatchObject({ status: 'passed' }));
  activeCenter = undefined;
  expect(callCheck({ provider: 'openai' })).toMatchObject({ status: 'ready' });
  expect(() => callSettings({})).toThrow(/not ready yet/);
  stopped = true;
  expect(() => callCheck({ provider: 'openai', start: true })).toThrow(/Center unavailable/);
});

test('probeModel and resolveProbeModel pick configured role, Steward on Paseo, fast chat fallbacks, and allow custom explicit models without /models', async () => {
  const paseoMulti = [
    { id: 'claude/claude-opus-5-5', label: 'Claude · Opus 5.5', group: 'Claude' },
    { id: 'claude/claude-haiku-5-5', label: 'Claude · Haiku 5.5', group: 'Claude' },
    { id: 'codex/gpt-5.4', label: 'Codex · GPT-5.4', group: 'Codex' },
    { id: 'codex/gpt-5.4-mini', label: 'Codex · GPT-5.4-Mini', group: 'Codex' },
  ];

  // Fast default selection across every provider when no role uses it yet.
  expect(pickFastProbeModel('openai', [{ id: 'o3', label: 'o3' }, { id: 'gpt-4o-mini', label: 'gpt-4o-mini' }])?.id).toBe('gpt-4o-mini');
  expect(pickFastProbeModel('gemini', [{ id: 'gemini-2.5-pro', label: 'Pro' }, { id: 'gemini-2.5-flash', label: 'Flash' }])?.id).toBe('gemini-2.5-flash');
  expect(pickFastProbeModel('anthropic', [{ id: 'claude-opus-4-5', label: 'Opus' }, { id: 'claude-haiku-4-5', label: 'Haiku' }])?.id).toBe('claude-haiku-4-5');
  expect(pickFastProbeModel('openrouter', [{ id: 'misc/slow-model', label: 'Slow' }, { id: 'openai/gpt-4o-mini', label: 'Mini' }])?.id).toBe('openai/gpt-4o-mini');
  expect(pickFastProbeModel('custom', [{ id: 'text-embedding-3', label: 'Embed' }, { id: 'glm-5.4', label: 'GLM 5.4' }])?.id).toBe('glm-5.4');

  // Paseo Steward fallback when Steward matches a ready Paseo model, and fast fallback when Steward is unavailable on host.
  expect(resolveProbeModel({
    provider: 'paseo',
    models: paseoMulti,
    selections: [{ provider: 'openai', model: 'gpt-4o-mini' }],
    steward: { provider: 'codex', model: 'gpt-5.4' },
  })).toEqual(paseoMulti[2]);
  expect(resolveProbeModel({
    provider: 'paseo',
    models: paseoMulti.slice(2), // Codex-only host; default Claude steward is not in catalog
    selections: [{ provider: 'openai', model: 'gpt-4o-mini' }],
    steward: { provider: 'claude', model: 'claude-opus-5-5' },
  })).toEqual(paseoMulti[3]);

  // Center integration: Steward model is used on Paseo when no analysis role uses Paseo, and explicit custom model bypasses failing /models.
  const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ error: { message: 'models endpoint unsupported' } }), { status: 404 }));
  const probeRunner = vi.fn<LlmRunner>(async (req) => {
    const { text } = await req.tools![0]!.handler({});
    return {
      ok: true,
      text: JSON.stringify({ token: text }),
      structured: { token: text },
      usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0 },
      costUsd: null,
      durationMs: 1,
    };
  });
  const center = await open({ fetchImpl, claudeModels: async () => claude, paseoModels: async () => paseoMulti, directRunner: probeRunner });
  manageModels(center, { change: { kind: 'steward', provider: 'codex', model: 'gpt-5.4' } });
  expect(await probeModel(center, 'paseo')).toEqual(paseoMulti[2]);

  manageModels(center, { change: { kind: 'provider', provider: 'custom', enabled: true, baseUrl: 'https://api.example.com/v1' } });
  manageModels(center, { change: { kind: 'secret', slot: 'custom', value: 'sk-custom-key-1234' } });

  // Without explicit model, failing /models surfaces the real endpoint error and tells the user they can supply a model ID.
  const noModelResult = await testProvider(center, 'custom');
  expect(noModelResult).toEqual({
    status: 'failed',
    message: 'Could not list models: models endpoint unsupported Enter a model ID to test directly.',
  });

  // With explicit model, custom endpoint succeeds directly without needing /models and uses full structured output turn budget.
  const explicitResult = await testProvider(center, 'custom', 'glm-5.4');
  expect(explicitResult).toEqual({
    status: 'passed',
    message: 'glm-5.4 connected, called its tool and returned a validated result.',
  });
  expect(probeRunner).toHaveBeenCalledWith(expect.objectContaining({
    model: 'custom/glm-5.4',
    maxTurns: SDK_STRUCTURED_OUTPUT_RETRIES + 2,
  }));
});

test('registerModelHandlers isolates probes per (provider, model), normalizes legacy Paseo Claude IDs, and fences provider-wide edits', async () => {
  const gates = new Map<string, PromiseWithResolvers<void>>();
  const paseoRunner = vi.fn<LlmRunner>(async (req) => {
    const gate = gates.get(req.model);
    if (gate) await gate.promise;
    if (req.model.startsWith('codex/')) {
      return { ok: false, kind: 'auth', message: 'Codex session expired', durationMs: 1 };
    }
    const { text } = await req.tools![0]!.handler({});
    return {
      ok: true,
      text: JSON.stringify({ token: text }),
      structured: { token: text },
      usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0 },
      costUsd: null,
      durationMs: 1,
    };
  });
  const paseoMulti = [
    { id: 'claude/claude-opus-5-5', label: 'Claude · Opus 5.5', group: 'Claude' },
    { id: 'codex/gpt-5.4', label: 'Codex · GPT-5.4', group: 'Codex' },
  ];
  const center = await open({ claudeModels: async () => claude, paseoModels: async () => paseoMulti, paseoRunner });

  const handlers = new Map<string, (input: unknown) => unknown>();
  const fakeServer: Pick<PluginServerContext, 'handle'> = {
    handle(contract: { name: string }, handler: (input: unknown, context: never) => unknown) {
      handlers.set(contract.name, (input) => handler(input, undefined as never));
    },
  };
  registerModelHandlers(fakeServer, {
    currentCenter: () => center,
    isRemoteMode: () => false,
    isStopped: () => false,
  });

  const callSettings = (input: unknown) => handlers.get(modelSettings.name)!(modelSettings.input.parse(input));
  const callCheck = (input: unknown) => workerCheck.output.parse(handlers.get(workerCheck.name)!(workerCheck.input.parse(input)));

  // Concurrent tests on two different Paseo sub-providers do not collide.
  expect(callCheck({ provider: 'paseo', model: 'claude/claude-opus-5-5', start: true })).toMatchObject({ status: 'running' });
  expect(callCheck({ provider: 'paseo', model: 'codex/gpt-5.4', start: true })).toMatchObject({ status: 'running' });
  await vi.waitFor(() => {
    expect(callCheck({ provider: 'paseo', model: 'claude/claude-opus-5-5' })).toMatchObject({ status: 'passed' });
    expect(callCheck({ provider: 'paseo', model: 'codex/gpt-5.4' })).toEqual({ status: 'failed', message: 'Codex session expired' });
  });

  // Legacy bare Claude ID maps to the exact same cached Paseo probe key.
  expect(callCheck({ provider: 'paseo', model: 'claude-opus-5-5' })).toMatchObject({ status: 'passed' });

  // Changing Steward clears default Paseo probe while keeping explicit sub-provider probe results intact.
  expect(callCheck({ provider: 'paseo', start: true })).toMatchObject({ status: 'running' });
  await vi.waitFor(() => expect(callCheck({ provider: 'paseo' })).toMatchObject({ status: 'passed' }));
  callSettings({ change: { kind: 'steward', provider: 'codex', model: 'gpt-5.4' } });
  expect(callCheck({ provider: 'paseo' })).toMatchObject({ status: 'ready' });
  expect(callCheck({ provider: 'paseo', model: 'claude/claude-opus-5-5' })).toMatchObject({ status: 'passed' });

  // A provider-level edit clears ALL per-model probes for that provider and fences in-flight runs.
  const gate = Promise.withResolvers<void>();
  gates.set('codex/gpt-5.4', gate);
  expect(callCheck({ provider: 'paseo', model: 'codex/gpt-5.4', start: true })).toMatchObject({ status: 'running' });
  callSettings({ change: { kind: 'provider', provider: 'paseo', enabled: true } });
  expect(callCheck({ provider: 'paseo', model: 'claude/claude-opus-5-5' })).toMatchObject({ status: 'ready' });
  expect(callCheck({ provider: 'paseo', model: 'codex/gpt-5.4' })).toMatchObject({ status: 'ready' });
  gate.resolve();
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(callCheck({ provider: 'paseo', model: 'codex/gpt-5.4' })).toMatchObject({ status: 'ready' });
});

test('steward mode runs a tool-only probe without requiring submit_analysis and isolates its cache from analysis mode', async () => {
  let behavior: 'reply-with-token' | 'skip-tool' | 'wrong-text' = 'reply-with-token';
  const seenSchemas: Array<unknown> = [];
  const paseoRunner = vi.fn<LlmRunner>(async (req) => {
    seenSchemas.push(req.outputSchema);
    if (req.outputSchema) {
      // Simulate a model that refuses submit_analysis when outputSchema is requested.
      return { ok: false, kind: 'bad_output', message: 'Worker ended without submitting its analysis.', durationMs: 1 };
    }
    const token = behavior === 'skip-tool' ? 'guessed-token' : (await req.tools![0]!.handler({})).text;
    return {
      ok: true,
      text: behavior === 'wrong-text' ? 'Connected!' : `Verification token: ${token}`,
      structured: undefined,
      usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0 },
      costUsd: null,
      durationMs: 1,
    };
  });
  const paseoMulti = [{ id: 'claude/claude-opus-5-5', label: 'Claude · Opus 5.5', group: 'Claude' }];
  const center = await open({ claudeModels: async () => claude, paseoModels: async () => paseoMulti, paseoRunner });

  const passed = await testProvider(center, 'paseo', 'claude/claude-opus-5-5', 'steward');
  expect(passed).toEqual({ status: 'passed', message: 'Claude · Opus 5.5 connected, called its tool and replied cleanly.' });
  expect(seenSchemas).toEqual([undefined]);

  behavior = 'skip-tool';
  expect(await testProvider(center, 'paseo', 'claude/claude-opus-5-5', 'steward')).toEqual({
    status: 'failed',
    message: 'Claude · Opus 5.5 replied without calling its tool.',
  });

  behavior = 'wrong-text';
  expect(await testProvider(center, 'paseo', 'claude/claude-opus-5-5', 'steward')).toEqual({
    status: 'failed',
    message: 'Claude · Opus 5.5 called its tool but did not return the test token.',
  });

  // Same model tested via workerCheck in steward vs analysis mode keeps isolated statuses.
  behavior = 'reply-with-token';
  const handlers = new Map<string, (input: unknown) => unknown>();
  const fakeServer: Pick<PluginServerContext, 'handle'> = {
    handle(contract: { name: string }, handler: (input: unknown, context: never) => unknown) {
      handlers.set(contract.name, (input) => handler(input, undefined as never));
    },
  };
  registerModelHandlers(fakeServer, {
    currentCenter: () => center,
    isRemoteMode: () => false,
    isStopped: () => false,
  });
  const callCheck = (input: unknown) => workerCheck.output.parse(handlers.get(workerCheck.name)!(workerCheck.input.parse(input)));
  expect(callCheck({ provider: 'paseo', model: 'claude/claude-opus-5-5', mode: 'steward', start: true })).toMatchObject({ status: 'running' });
  expect(callCheck({ provider: 'paseo', model: 'claude/claude-opus-5-5', mode: 'analysis', start: true })).toMatchObject({ status: 'running' });
  await vi.waitFor(() => {
    expect(callCheck({ provider: 'paseo', model: 'claude/claude-opus-5-5', mode: 'steward' })).toMatchObject({ status: 'passed' });
    expect(callCheck({ provider: 'paseo', model: 'claude/claude-opus-5-5', mode: 'analysis' })).toMatchObject({ status: 'failed' });
  });
});

test('paseoToolsCliForVersion picks daemon.tools.enabled for Paseo >= 0.19 and daemon.mcp.injectIntoAgents for 0.17–0.18', () => {
  expect(paseoToolsCliForVersion('0.17.3')).toEqual({
    configKey: 'daemon.mcp.injectIntoAgents',
    cliCommand: 'paseo daemon config set daemon.mcp.injectIntoAgents true',
  });
  expect(paseoToolsCliForVersion('0.18.2')).toEqual({
    configKey: 'daemon.mcp.injectIntoAgents',
    cliCommand: 'paseo daemon config set daemon.mcp.injectIntoAgents true',
  });
  expect(paseoToolsCliForVersion('0.19.0')).toEqual({
    configKey: 'daemon.tools.enabled',
    cliCommand: 'paseo daemon config set daemon.tools.enabled true',
  });
  expect(paseoToolsCliForVersion('0.20.3')).toEqual({
    configKey: 'daemon.tools.enabled',
    cliCommand: 'paseo daemon config set daemon.tools.enabled true',
  });
  expect(paseoToolsCliForVersion('1.0.0')).toEqual({
    configKey: 'daemon.tools.enabled',
    cliCommand: 'paseo daemon config set daemon.tools.enabled true',
  });
  expect(paseoToolsCliForVersion(null)).toEqual({
    configKey: 'daemon.tools.enabled',
    cliCommand: 'paseo daemon config set daemon.tools.enabled true',
  });
});

test('createPaseoToolsController inspects and enables Paseo tools across 0.18 and 0.20 schemas and handles errors gracefully', async () => {
  let daemonVersion = '0.20.3';
  let snapshot: DaemonConfigSnapshot = { mcp: { enabled: true, injectIntoAgents: false }, tools: { enabled: false } };
  const patches: Array<{ mcp?: { injectIntoAgents?: boolean } }> = [];
  const close = vi.fn(async () => {});
  const makeClient = (): DaemonConfigClient => ({
    connect: async () => {},
    close,
    getLastServerInfoMessage: () => ({ version: daemonVersion }),
    getDaemonConfig: async () => ({ config: snapshot }),
    patchDaemonConfig: async (patch) => {
      patches.push(patch);
      const nextVal = patch.mcp?.injectIntoAgents ?? false;
      snapshot = {
        mcp: { ...snapshot.mcp, injectIntoAgents: nextVal },
        ...(snapshot.tools ? { tools: { enabled: nextVal } } : {}),
      };
      return { config: snapshot };
    },
  });

  const controller = createPaseoToolsController(async () => makeClient());
  expect(await controller.read()).toEqual({
    status: 'disabled',
    daemonVersion: '0.20.3',
    configKey: 'daemon.tools.enabled',
    cliCommand: 'paseo daemon config set daemon.tools.enabled true',
  });

  expect(await controller.enable()).toEqual({
    status: 'enabled',
    daemonVersion: '0.20.3',
    configKey: 'daemon.tools.enabled',
    cliCommand: 'paseo daemon config set daemon.tools.enabled true',
  });
  expect(patches).toEqual([{ mcp: { injectIntoAgents: true } }]);

  // Idempotent when already enabled.
  expect(await controller.enable()).toMatchObject({ status: 'enabled' });
  expect(patches).toHaveLength(1);

  // Legacy 0.18 daemon without `tools` field.
  daemonVersion = '0.18.2';
  snapshot = { mcp: { enabled: true, injectIntoAgents: false } };
  expect(extractPaseoToolsState(snapshot, daemonVersion)).toEqual({
    status: 'disabled',
    daemonVersion: '0.18.2',
    configKey: 'daemon.mcp.injectIntoAgents',
    cliCommand: 'paseo daemon config set daemon.mcp.injectIntoAgents true',
  });

  // Static daemon.mcp.enabled = false must not call patchDaemonConfig.
  snapshot = { mcp: { enabled: false, injectIntoAgents: false }, tools: { enabled: false } };
  expect(await controller.enable()).toMatchObject({ status: 'mcp_disabled' });
  expect(patches).toHaveLength(1);

  // Connection error degrades cleanly to unavailable.
  const failing = createPaseoToolsController(async () => { throw new Error('Password required'); });
  expect(await failing.read()).toMatchObject({
    status: 'unavailable',
    daemonVersion: null,
    configKey: 'daemon.tools.enabled',
    message: 'Password required',
  });
  expect(close).toHaveBeenCalled();
});

test('testProvider diagnoses disabled Paseo tools when a Paseo probe fails without a tool callback, and models.paseo-tools clears stale probes', async () => {
  const paseoMulti = [
    { id: 'opencode/glm-5', label: 'OpenCode · GLM-5', group: 'OpenCode' },
    { id: 'claude/claude-opus-5-5', label: 'Claude · Opus 5.5', group: 'Claude' },
  ];
  const paseoRunner = vi.fn<LlmRunner>(async () => ({
    ok: false,
    kind: 'bad_output',
    message: 'Worker ended without submitting its analysis.',
    durationMs: 1,
  }));
  const center = await open({ claudeModels: async () => claude, paseoModels: async () => paseoMulti, paseoRunner });

  const disabledV20 = await testProvider(center, 'paseo', 'opencode/glm-5', 'analysis', async () => ({
    status: 'disabled',
    daemonVersion: '0.20.3',
    configKey: 'daemon.tools.enabled',
    cliCommand: 'paseo daemon config set daemon.tools.enabled true',
  }));
  expect(disabledV20).toMatchObject({
    status: 'failed',
    hint: 'paseo_tools_disabled',
    cliCommand: 'paseo daemon config set daemon.tools.enabled true',
  });
  expect(disabledV20.message).toContain('daemon.tools.enabled true');

  const disabledV18 = await testProvider(center, 'paseo', 'claude/claude-opus-5-5', 'steward', async () => ({
    status: 'disabled',
    daemonVersion: '0.18.2',
    configKey: 'daemon.mcp.injectIntoAgents',
    cliCommand: 'paseo daemon config set daemon.mcp.injectIntoAgents true',
  }));
  expect(disabledV18).toMatchObject({
    status: 'failed',
    hint: 'paseo_tools_disabled',
    cliCommand: 'paseo daemon config set daemon.mcp.injectIntoAgents true',
  });
  expect(disabledV18.message).toContain('daemon.mcp.injectIntoAgents true');

  const mcpDisabled = await testProvider(center, 'paseo', 'opencode/glm-5', 'analysis', async () => ({
    status: 'mcp_disabled',
    daemonVersion: '0.20.3',
    configKey: 'daemon.tools.enabled',
    cliCommand: 'paseo daemon config set daemon.mcp.enabled true',
  }));
  expect(mcpDisabled).toMatchObject({ status: 'failed', hint: 'paseo_mcp_disabled' });

  const openCodeEnabled = await testProvider(center, 'paseo', 'opencode/glm-5', 'analysis', async () => ({
    status: 'enabled',
    daemonVersion: '0.20.3',
    configKey: 'daemon.tools.enabled',
    cliCommand: 'paseo daemon config set daemon.tools.enabled true',
  }));
  expect(openCodeEnabled.hint).toBeUndefined();
  expect(openCodeEnabled.message).toContain('OpenCode >= 2.0.10');

  // Registering handlers exposes models.paseo-tools and resets cached Paseo probes upon enable.
  let enabled = false;
  let remoteMode = false;
  const handlers = new Map<string, (input: unknown) => unknown>();
  const fakeServer: Pick<PluginServerContext, 'handle'> = {
    handle(contract: { name: string }, handler: (input: unknown, context: never) => unknown) {
      handlers.set(contract.name, (input) => handler(input, undefined as never));
    },
  };
  registerModelHandlers(fakeServer, {
    currentCenter: () => center,
    isRemoteMode: () => remoteMode,
    isStopped: () => false,
    paseoTools: {
      read: async () => ({
        status: enabled ? 'enabled' : 'disabled',
        daemonVersion: '0.20.3',
        configKey: 'daemon.tools.enabled',
        cliCommand: 'paseo daemon config set daemon.tools.enabled true',
      }),
      enable: async () => {
        enabled = true;
        return {
          status: 'enabled',
          daemonVersion: '0.20.3',
          configKey: 'daemon.tools.enabled',
          cliCommand: 'paseo daemon config set daemon.tools.enabled true',
        };
      },
    },
  });
  const callCheck = (input: unknown) => workerCheck.output.parse(handlers.get(workerCheck.name)!(workerCheck.input.parse(input)));
  const callTools = async (input: unknown) => paseoToolsConfig.output.parse(await handlers.get(paseoToolsConfig.name)!(paseoToolsConfig.input.parse(input)));

  expect(await callTools({})).toMatchObject({ status: 'disabled' });
  callCheck({ provider: 'paseo', model: 'opencode/glm-5', start: true });
  await vi.waitFor(() => {
    expect(callCheck({ provider: 'paseo', model: 'opencode/glm-5' })).toMatchObject({ status: 'failed', hint: 'paseo_tools_disabled' });
  });
  expect(await callTools({ action: 'enable' })).toMatchObject({ status: 'enabled' });
  expect(callCheck({ provider: 'paseo', model: 'opencode/glm-5' })).toMatchObject({ status: 'ready' });

  remoteMode = true;
  expect(await callTools({ action: 'enable' })).toMatchObject({ status: 'unavailable' });
});

test('listPaseoClaudeModels and listPaseoModels surface provider-returned thinkingOptions and omit absent/empty ones', async () => {
  const host: PaseoModelHost = {
    connect: vi.fn(async () => {}),
    providers: {
      listModels: vi.fn(async (provider: string) => {
        if (provider === 'claude') {
          return {
            models: [
              {
                id: 'claude-opus-5-5',
                label: 'Opus 5.5',
                thinkingOptions: [
                  { id: 'low', label: 'Low' },
                  { id: 'medium', label: 'Medium', isDefault: true },
                  { id: 'high', label: 'High' },
                ],
                defaultThinkingOptionId: 'medium',
              },
              { id: 'claude-haiku-4-5', label: 'Haiku 4.5' },
            ],
          };
        }
        return { models: [] };
      }),
      waitForReady: vi.fn(async () => ({
        entries: [
          {
            provider: 'claude',
            label: 'Claude',
            enabled: true,
            status: 'ready',
            models: [
              {
                id: 'claude-opus-5-5',
                label: 'Opus 5.5',
                thinkingOptions: [
                  { id: 'low', label: 'Low' },
                  { id: 'medium', label: 'Medium', isDefault: true },
                  { id: 'max', label: 'Max' },
                ],
                defaultThinkingOptionId: 'medium',
              },
            ],
          },
          {
            provider: 'opencode',
            label: 'OpenCode',
            enabled: true,
            status: 'ready',
            models: [
              {
                id: 'zhipuai-coding-plan/glm-5.4',
                label: 'GLM-5.4',
                thinkingOptions: [
                  { id: 'default', label: 'Default', isDefault: true },
                  { id: 'low', label: 'low' },
                  { id: 'high', label: 'high' },
                ],
                defaultThinkingOptionId: 'default',
              },
              {
                id: 'opencode/big-pickle',
                label: 'Big Pickle',
                thinkingOptions: null,
                defaultThinkingOptionId: null,
              },
            ],
          },
        ],
      })),
    } as unknown as PaseoModelHost['providers'],
  };

  const claudeList = await listPaseoClaudeModels(host);
  expect(claudeList).toEqual([
    {
      id: 'claude-opus-5-5',
      label: 'Opus 5.5',
      effortOptions: [
        { id: 'low', label: 'Low' },
        { id: 'medium', label: 'Medium', isDefault: true },
        { id: 'high', label: 'High' },
      ],
      defaultEffort: 'medium',
    },
    { id: 'claude-haiku-4-5', label: 'Haiku 4.5' },
  ]);

  const paseoList = await listPaseoModels(host);
  expect(paseoList).toEqual([
    {
      id: 'claude/claude-opus-5-5',
      label: 'Claude · Opus 5.5',
      group: 'Claude',
      effortOptions: [
        { id: 'low', label: 'Low' },
        { id: 'medium', label: 'Medium', isDefault: true },
        { id: 'max', label: 'Max' },
      ],
      defaultEffort: 'medium',
    },
    {
      id: 'opencode/zhipuai-coding-plan/glm-5.4',
      label: 'OpenCode · GLM-5.4',
      group: 'OpenCode',
      effortOptions: [
        { id: 'low', label: 'low' },
        { id: 'high', label: 'high' },
      ],
    },
    {
      id: 'opencode/opencode/big-pickle',
      label: 'OpenCode · Big Pickle',
      group: 'OpenCode',
    },
  ]);
});

test('manageModels persists role/steward effort, forwards it to scheduled runs, and workerCheck isolates probes by effort', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const seenCalls: Array<{ model: string; effort?: string }> = [];
  const paseoProbeRunner = vi.fn<LlmRunner>(async (req) => {
    seenCalls.push({ model: req.model, effort: req.effort });
    if (req.effort === 'bad_tier') {
      return { ok: false, kind: 'other', message: 'Unsupported effort tier', durationMs: 1 };
    }
    if (!req.tools?.[0]) return { ok: false, kind: 'other', message: 'fixture', durationMs: 1 };
    const { text } = await req.tools[0].handler({});
    return {
      ok: true,
      text: JSON.stringify({ token: text }),
      structured: { token: text },
      usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0 },
      costUsd: null,
      durationMs: 1,
    };
  });
  const paseoMulti = [{ id: 'codex/gpt-6.2-sol', label: 'Codex · GPT-6.2-Sol', group: 'Codex' }];
  const center = await open({ claudeModels: async () => claude, paseoModels: async () => paseoMulti, paseoRunner: paseoProbeRunner });

  manageModels(center, { change: { kind: 'provider', provider: 'paseo', enabled: true } });
  const saved = modelSettings.output.parse(
    manageModels(center, { change: { kind: 'model', role: 'curate', provider: 'paseo', model: 'codex/gpt-6.2-sol', effort: 'high' } }),
  );
  expect(saved.roles.find((r) => r.role === 'curate')).toMatchObject({ provider: 'paseo', model: 'codex/gpt-6.2-sol', effort: 'high' });

  const stewardSaved = modelSettings.output.parse(
    manageModels(center, { change: { kind: 'steward', provider: 'codex', model: 'gpt-6.2-sol', effort: 'xhigh' } }),
  );
  expect(stewardSaved.steward).toEqual({ provider: 'codex', model: 'gpt-6.2-sol', effort: 'xhigh' });

  await dueForCuration(center);
  expect(seenCalls).toContainEqual({ model: 'codex/gpt-6.2-sol', effort: 'high' });

  // Probe isolation per (model, effort) and forwarding effort to center.run.
  const handlers = new Map<string, (input: unknown) => unknown>();
  const fakeServer: Pick<PluginServerContext, 'handle'> = {
    handle(contract: { name: string }, handler: (input: unknown, context: never) => unknown) {
      handlers.set(contract.name, (input) => handler(input, undefined as never));
    },
  };
  registerModelHandlers(fakeServer, {
    currentCenter: () => center,
    isRemoteMode: () => false,
    isStopped: () => false,
  });
  const callCheck = (input: unknown) => workerCheck.output.parse(handlers.get(workerCheck.name)!(workerCheck.input.parse(input)));

  expect(callCheck({ provider: 'paseo', model: 'codex/gpt-6.2-sol', effort: 'low', start: true })).toMatchObject({ status: 'running' });
  expect(callCheck({ provider: 'paseo', model: 'codex/gpt-6.2-sol', effort: 'bad_tier', start: true })).toMatchObject({ status: 'running' });
  await vi.waitFor(() => {
    expect(callCheck({ provider: 'paseo', model: 'codex/gpt-6.2-sol', effort: 'low' })).toMatchObject({ status: 'passed' });
    expect(callCheck({ provider: 'paseo', model: 'codex/gpt-6.2-sol', effort: 'bad_tier' })).toMatchObject({ status: 'failed' });
    expect(callCheck({ provider: 'paseo', model: 'codex/gpt-6.2-sol' })).toMatchObject({ status: 'ready' });
  });
  expect(seenCalls).toContainEqual({ model: 'codex/gpt-6.2-sol', effort: 'low' });
  expect(seenCalls).toContainEqual({ model: 'codex/gpt-6.2-sol', effort: 'bad_tier' });
});
