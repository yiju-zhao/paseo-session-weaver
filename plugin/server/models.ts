import { randomUUID } from 'node:crypto';

import type { PaseoClient } from '@getpaseo/client';
import type { RpcInput, RpcOutput } from '@getpaseo/plugin';
import type { PluginServerContext } from '@getpaseo/plugin/server';

import type { RunningCenter } from '../../src/server/center.ts';
import type { Settings } from '../../src/server/settings.ts';
import {
  canonicalProbeModel, formatPaseoModel, LLM_ROLES, MODEL_PROVIDERS, modelRef, normalizeEffortOptions, parsePaseoModel, resolveProbeModel,
  type CatalogModel, type ModelProvider,
} from '../../src/shared/model-settings.ts';
import { SDK_STRUCTURED_OUTPUT_RETRIES } from '../../src/understand/agent-sdk.ts';
import { directAccess } from '../../src/understand/api-runner.ts';
import { exposedToolName } from './analysis-agent.ts';
import type { PaseoToolsController } from './paseo-tools.ts';
import {
  modelCatalog, modelSettings, paseoToolsCliForVersion, paseoToolsConfig, workerCheck,
  type PaseoToolsState, type ProbeMode,
} from '../shared/models.ts';

const ROLE_LABEL = { digest: 'Session digest', curate: 'Project curator', restage: 'Stage review' } as const;
const PASEO_PROVIDER_READY_TIMEOUT_MS = 15_000;
/** Enough turns for one `read_probe` tool call plus the full StructuredOutput retry budget. */
const PROBE_MAX_TURNS = SDK_STRUCTURED_OUTPUT_RETRIES + 2;
const PROBE_TIMEOUT_MS = 120_000;

export type Probe = RpcOutput<typeof workerCheck>;
export type ProviderCatalog = RpcOutput<typeof modelCatalog>['providers'][number];
export type PaseoModelHost = Pick<PaseoClient, 'connect' | 'providers'>;

export type ModelHandlerAccess = {
  currentCenter: () => RunningCenter | undefined;
  isRemoteMode: () => boolean;
  isStopped: () => boolean;
  paseoTools?: PaseoToolsController;
};

/** Lists selectable Claude models from Paseo's Claude provider for Anthropic login / setup-token mode. */
export async function listPaseoClaudeModels(local: PaseoModelHost): Promise<CatalogModel[]> {
  await local.connect();
  const listed = await local.providers.listModels('claude');
  if (!listed.models || listed.models.length === 0) {
    throw new Error(listed.error ?? 'Paseo’s Claude provider is unavailable on this host. Configure Claude in Paseo, or enable an API key provider.');
  }
  return listed.models
    .filter((model) => model.isSelectable !== false)
    .map((model) => ({
      id: model.id,
      label: model.label,
      ...normalizeEffortOptions(model.thinkingOptions, model.defaultThinkingOptionId),
    }));
}

/** Lists selectable models across every ready Paseo provider configured on this host. */
export async function listPaseoModels(local: PaseoModelHost): Promise<CatalogModel[]> {
  await local.connect();
  const snapshot = await local.providers.waitForReady({ timeoutMs: PASEO_PROVIDER_READY_TIMEOUT_MS });
  const ready = snapshot.entries.filter((entry) => entry.enabled !== false && entry.status === 'ready');
  const seen = new Set<string>();
  const models: CatalogModel[] = [];
  for (const entry of ready) {
    let rawModels = entry.models;
    if (!rawModels || rawModels.length === 0) {
      try {
        const listed = await local.providers.listModels(entry.provider);
        rawModels = listed.models;
      } catch {
        // One broken provider listing must not block ready sibling providers.
        rawModels = [];
      }
    }
    const group = entry.label?.trim() || entry.provider;
    for (const model of rawModels ?? []) {
      if (model.isSelectable === false) continue;
      const id = formatPaseoModel(entry.provider, model.id);
      if (seen.has(id)) continue;
      seen.add(id);
      const modelLabel = model.label?.trim() || model.id;
      models.push({
        id,
        label: `${group} · ${modelLabel}`,
        group,
        ...normalizeEffortOptions(model.thinkingOptions, model.defaultThinkingOptionId),
      });
    }
  }
  if (models.length === 0) {
    throw new Error('No ready Paseo providers with selectable models were found on this host. Configure a provider in Paseo, or enable an API key provider.');
  }
  return models;
}

export function manageModels(center: RunningCenter, { change }: RpcInput<typeof modelSettings>): RpcOutput<typeof modelSettings> {
  const { settings } = center;
  if (change?.kind === 'model') settings.setSelection(change.role, { provider: change.provider, model: change.model, ...(change.effort ? { effort: change.effort } : {}) });
  if (change?.kind === 'steward') settings.setStewardModel({ provider: change.provider, model: change.model, ...(change.effort ? { effort: change.effort } : {}) });
  if (change?.kind === 'provider') settings.setProvider(change.provider, { enabled: change.enabled, account: change.account, baseUrl: change.baseUrl });
  if (change?.kind === 'secret') {
    if (change.value === undefined) settings.removeSecret(change.slot);
    else settings.setSecret(change.slot, change.value);
  }
  if (change && change.kind !== 'steward') center.scheduler?.resetErrors?.();
  return { steward: settings.stewardModel(), providers: MODEL_PROVIDERS.map((id) => providerState(settings, id)), ...status(center) };
}

function providerState(settings: Settings, provider: ModelProvider): RpcOutput<typeof modelSettings>['providers'][number] {
  const config = settings.providers()[provider];
  const key = provider === 'paseo' ? null : provider;
  const stored = settings.storedSecrets();
  const account = provider === 'anthropic' ? config.account : undefined;
  // Paseo and the Claude Code login need nothing. Every other way in is checked for the secret it needs.
  const direct = key !== null && (provider !== 'anthropic' || account === 'api_key') ? directAccess(settings, key) : null;
  const missing = direct && 'problem' in direct ? direct.problem : account === 'oauth_token' ? settings.anthropicProblem() ?? undefined : undefined;
  return {
    provider, enabled: config.enabled, account, baseUrl: provider === 'custom' ? config.baseUrl : undefined,
    stored: { api_key: key === null ? undefined : stored[key], oauth_token: provider === 'anthropic' ? stored.claude_code : undefined },
    ready: missing === undefined, missing,
  };
}

function status(center: RunningCenter) {
  const selections = center.settings.selections();
  const usage = center.settings.callsLastWeek(selections);
  const { enabled, pause_reason, paused_until } = center.status();
  return {
    enabled, pause_reason, paused_until,
    roles: LLM_ROLES.map((role) => {
      const recent = usage.find((row) => row.role === role);
      return { role, label: ROLE_LABEL[role], ...selections[role], calls: recent?.calls ?? 0, failures: recent?.failures ?? 0 };
    }),
  };
}

/** The models of every provider that is on, and of Paseo, which the Steward always runs on. */
export async function listCatalog(center: RunningCenter, { refresh }: RpcInput<typeof modelCatalog>): Promise<RpcOutput<typeof modelCatalog>> {
  const on = center.settings.providers();
  const list = (id: ModelProvider) => id !== 'paseo' && !on[id].enabled
    ? Promise.resolve<ProviderCatalog>({ provider: id, status: 'off', models: [], message: 'Off' })
    : center.catalog.list(id, refresh);
  return { providers: await Promise.all(MODEL_PROVIDERS.map(list)) };
}

/** A model to test `provider` with: explicit model, else configured role/Steward model, else fast catalog fallback. */
export async function probeModel(center: RunningCenter, provider: ModelProvider, model?: string): Promise<CatalogModel | undefined> {
  const catalog = await center.catalog.list(provider);
  return resolveProbeModel({
    provider,
    model,
    models: catalog.models,
    selections: Object.values(center.settings.selections()),
    steward: center.settings.stewardModel(),
  });
}

async function diagnosePaseoMissingTool(
  baseMessage: string,
  paseoModelId: string,
  readPaseoTools?: () => Promise<PaseoToolsState>,
): Promise<Probe> {
  if (!readPaseoTools) return { status: 'failed', message: baseMessage };
  let state: PaseoToolsState | null = null;
  try {
    state = await readPaseoTools();
  } catch {
    state = null;
  }
  if (state?.status === 'disabled') {
    return {
      status: 'failed',
      hint: 'paseo_tools_disabled',
      cliCommand: state.cliCommand,
      message: `${baseMessage} Paseo tools are currently off on this host — enable “Paseo tools” in Paseo Host Settings or run \`${state.cliCommand}\`.`,
    };
  }
  if (state?.status === 'mcp_disabled') {
    return {
      status: 'failed',
      hint: 'paseo_mcp_disabled',
      cliCommand: state.cliCommand,
      message: `${baseMessage} Paseo MCP is disabled on this host (daemon.mcp.enabled is false). Enable it in ~/.paseo/config.json and restart Paseo.`,
    };
  }
  if (!state || state.status === 'unavailable') {
    return {
      status: 'failed',
      message: `${baseMessage} No tool callback was received — verify “Enable Paseo tools” is on in Paseo Host Settings (CLI: \`paseo daemon config set daemon.tools.enabled true\` on Paseo >= 0.19, or \`paseo daemon config set daemon.mcp.injectIntoAgents true\` on 0.17–0.18).`,
    };
  }
  if (parsePaseoModel(paseoModelId).provider === 'opencode') {
    return {
      status: 'failed',
      message: `${baseMessage} Paseo tools are enabled on this host, but OpenCode did not call the probe tool — confirm OpenCode >= 2.0.10 and that this model supports tool calling.`,
    };
  }
  return { status: 'failed', message: baseMessage };
}

/** Runs the synthetic tool call every provider gets as its test, matching either structured analysis or Steward's tool+reply flow. */
export async function testProvider(
  center: RunningCenter,
  provider: ModelProvider,
  model?: string,
  mode: ProbeMode = 'analysis',
  readPaseoTools?: () => Promise<PaseoToolsState>,
  effort?: string,
): Promise<Probe> {
  const catalog = await center.catalog.list(provider);
  const selections = Object.values(center.settings.selections());
  const steward = center.settings.stewardModel();
  const chosen = resolveProbeModel({
    provider,
    model,
    models: catalog.models,
    selections,
    steward,
  });
  if (!chosen) {
    if (catalog.status === 'error' || catalog.status === 'unconfigured') {
      const message = provider === 'custom' && catalog.status === 'error'
        ? `${catalog.message} Enter a model ID to test directly.`
        : catalog.message;
      return { status: 'failed', message };
    }
    return { status: 'failed', message: 'No model to test with. Load the provider’s models first.' };
  }
  const trimmedEffort = effort?.trim() || undefined;
  let effectiveEffort = trimmedEffort;
  if (!effectiveEffort && !model?.trim()) {
    const roleMatch = selections.find((sel) => sel.provider === provider);
    if (roleMatch) effectiveEffort = roleMatch.effort;
    else if (provider === 'paseo' && canonicalProbeModel('paseo', chosen.id) === formatPaseoModel(steward.provider, steward.model)) {
      effectiveEffort = steward.effort;
    }
  }
  const token = randomUUID();
  // Paseo runs the probe through one of its own providers, which may expose the tool under another name.
  const probeTool = provider === 'paseo' ? exposedToolName(parsePaseoModel(chosen.id).provider, 'read_probe') : 'read_probe';
  let toolCalled = false;
  if (mode === 'steward') {
    // Ask Steward calls board tools and replies in prose (never `submit_analysis`), so verify tool execution + token echo directly.
    const result = await center.run({
      role: 'digest',
      model: modelRef({ provider, model: chosen.id }),
      ...(effectiveEffort ? { effort: effectiveEffort } : {}),
      maxTurns: PROBE_MAX_TURNS,
      timeoutMs: PROBE_TIMEOUT_MS,
      system: `This is a synthetic Steward connection test. Call ${probeTool} to get the verification token, then reply with that exact token.`,
      prompt: `Call ${probeTool} to get the verification token, then include that exact token in your reply.`,
      tools: [{
        name: 'read_probe',
        description: 'Read the synthetic test token.',
        input: {},
        handler: async () => {
          toolCalled = true;
          return { text: token };
        },
      }],
    });
    if (!result.ok) {
      if (provider === 'paseo' && !toolCalled) {
        return diagnosePaseoMissingTool(result.message, chosen.id, readPaseoTools);
      }
      return { status: 'failed', message: result.message };
    }
    if (!toolCalled) {
      const base = `${chosen.label} replied without calling its tool.`;
      if (provider === 'paseo') {
        return diagnosePaseoMissingTool(base, chosen.id, readPaseoTools);
      }
      return { status: 'failed', message: base };
    }
    if (!result.text.includes(token)) {
      return { status: 'failed', message: `${chosen.label} called its tool but did not return the test token.` };
    }
    return { status: 'passed', message: `${chosen.label} connected, called its tool and replied cleanly.` };
  }

  const result = await center.run({
    role: 'digest',
    model: modelRef({ provider, model: chosen.id }),
    ...(effectiveEffort ? { effort: effectiveEffort } : {}),
    maxTurns: PROBE_MAX_TURNS,
    timeoutMs: PROBE_TIMEOUT_MS,
    system: `This is a synthetic connection test. Read the token using ${probeTool}, then return it as structured output.`,
    prompt: `Call ${probeTool} to get the token, then return { "token": "<the token>" } as the result.`,
    tools: [{
      name: 'read_probe',
      description: 'Read the synthetic test token.',
      input: {},
      handler: async () => {
        toolCalled = true;
        return { text: token };
      },
    }],
    outputSchema: { type: 'object', properties: { token: { type: 'string' } }, required: ['token'], additionalProperties: false },
  });
  const passed = result.ok && (result.structured as { token?: string } | null)?.token === token;
  if (passed) {
    return { status: 'passed', message: `${chosen.label} connected, called its tool and returned a validated result.` };
  }
  const baseMessage = result.ok ? `${chosen.label} returned an incorrect test result.` : result.message;
  if (provider === 'paseo' && !toolCalled) {
    return diagnosePaseoMissingTool(baseMessage, chosen.id, readPaseoTools);
  }
  return { status: 'failed', message: baseMessage };
}

function probeKey(provider: ModelProvider, model?: string, mode: ProbeMode = 'analysis', effort?: string): string {
  return `${provider}\0${mode}\0${canonicalProbeModel(provider, model)}\0${effort?.trim() ?? ''}`;
}

function affectedProbeInvalidation(
  change: RpcInput<typeof modelSettings>['change'],
): { provider: ModelProvider; scope: 'all' | 'default' } | null {
  if (!change) return null;
  if (change.kind === 'steward') return { provider: 'paseo', scope: 'default' };
  if (change.kind === 'model') return { provider: change.provider, scope: 'default' };
  if (change.kind === 'secret') return { provider: change.slot === 'claude_code' ? 'anthropic' : change.slot, scope: 'all' };
  return { provider: change.provider, scope: 'all' };
}

/** Registers model settings, catalog discovery, and synthetic worker probe RPCs on the plugin host server. */
export function registerModelHandlers(server: Pick<PluginServerContext, 'handle'>, access: ModelHandlerAccess): void {
  const probes = new Map<string, Probe>();
  const probeEpochs = new Map<string, number>();
  const providerEpochs = new Map<ModelProvider, number>();
  let lastCenter: RunningCenter | undefined;
  let nextEpoch = 0;
  const idleProbe: Probe = {
    status: 'ready',
    message: 'The test calls one model, uses a tool and checks the structured result.',
  };

  const syncCenter = (): RunningCenter | undefined => {
    const center = access.isStopped() || access.isRemoteMode() ? undefined : access.currentCenter();
    if (center !== lastCenter) {
      probes.clear();
      probeEpochs.clear();
      providerEpochs.clear();
      nextEpoch += 1;
      lastCenter = center;
    }
    return center;
  };

  const clearProbes = (provider: ModelProvider, scope: 'all' | 'default'): void => {
    if (scope === 'default') {
      for (const mode of ['analysis', 'steward'] as const) {
        const defaultPrefix = `${provider}\0${mode}\0\0`;
        for (const key of [...probes.keys()]) {
          if (key.startsWith(defaultPrefix)) probes.delete(key);
        }
        for (const key of [...probeEpochs.keys()]) {
          if (key.startsWith(defaultPrefix)) probeEpochs.set(key, ++nextEpoch);
        }
        const baseKey = probeKey(provider, undefined, mode);
        probeEpochs.set(baseKey, ++nextEpoch);
      }
      return;
    }
    const prefix = `${provider}\0`;
    for (const key of [...probes.keys()]) {
      if (key.startsWith(prefix)) probes.delete(key);
    }
    for (const key of [...probeEpochs.keys()]) {
      if (key.startsWith(prefix)) probeEpochs.delete(key);
    }
    providerEpochs.set(provider, ++nextEpoch);
  };

  server.handle(workerCheck, ({ provider, model, effort, mode, start }) => {
    const center = syncCenter();
    const effectiveMode: ProbeMode = mode ?? 'analysis';
    const trimmedEffort = effort?.trim() || undefined;
    const key = probeKey(provider, model, effectiveMode, trimmedEffort);
    if (start && probes.get(key)?.status !== 'running') {
      if (!center || access.isStopped()) throw new Error('Center unavailable.');
      const epoch = ++nextEpoch;
      const providerEpoch = providerEpochs.get(provider) ?? 0;
      probeEpochs.set(key, epoch);
      const canonical = canonicalProbeModel(provider, model);
      const targetLabel = canonical && trimmedEffort ? `${canonical} (${trimmedEffort})` : canonical;
      probes.set(key, { status: 'running', message: targetLabel ? `Testing ${targetLabel}…` : 'Starting the test…' });
      const commit = (probe: Probe) => {
        if (
          probeEpochs.get(key) !== epoch
          || (providerEpochs.get(provider) ?? 0) !== providerEpoch
          || lastCenter !== center
          || access.isStopped()
          || access.isRemoteMode()
        ) {
          return;
        }
        probes.set(key, probe);
      };
      // A failure to run at all is a failed test; the UI polls the outcome from `probes`.
      const readPaseoTools = access.paseoTools ? () => access.paseoTools!.read() : undefined;
      testProvider(center, provider, model, effectiveMode, readPaseoTools, trimmedEffort).then(
        commit,
        () => commit({ status: 'failed', message: 'The test could not run.' }),
      );
    }
    return probes.get(key) ?? idleProbe;
  });

  server.handle(paseoToolsConfig, async ({ action }): Promise<PaseoToolsState> => {
    if (access.isRemoteMode()) {
      return {
        status: 'unavailable',
        daemonVersion: null,
        ...paseoToolsCliForVersion(null),
        message: 'Paseo tools are configured on the primary Host Mode machine.',
      };
    }
    if (!access.paseoTools) {
      return {
        status: 'unavailable',
        daemonVersion: null,
        ...paseoToolsCliForVersion(null),
        message: 'Paseo daemon config access is unavailable.',
      };
    }
    if (action === 'enable') {
      const next = await access.paseoTools.enable();
      if (next.status === 'enabled') clearProbes('paseo', 'all');
      return next;
    }
    return access.paseoTools.read();
  });

  server.handle(modelSettings, (input) => {
    const center = syncCenter();
    if (access.isRemoteMode()) throw new Error('Models are managed on the primary center host.');
    if (!center) throw new Error('The center is not ready yet.');
    const result = manageModels(center, input);
    const affected = affectedProbeInvalidation(input.change);
    if (affected) clearProbes(affected.provider, affected.scope);
    return result;
  });

  server.handle(modelCatalog, (input) => {
    const center = syncCenter();
    if (access.isRemoteMode()) throw new Error('Models are managed on the primary center host.');
    if (!center) throw new Error('The center is not ready yet.');
    return listCatalog(center, input);
  });
}
