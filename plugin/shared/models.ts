import { defineRpc } from '@getpaseo/plugin';
import { z } from 'zod';

import { ANTHROPIC_ACCOUNTS, LLM_ROLES, MODEL_PROVIDERS, SECRET_SLOTS } from '../../src/shared/model-settings.ts';

const provider = z.enum(MODEL_PROVIDERS);
const paseoProvider = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
const effort = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
const slot = z.enum(SECRET_SLOTS);
const role = z.enum(LLM_ROLES);
const selection = z.object({ provider, model: z.string().min(1), effort: effort.optional() });
const steward = z.object({ provider: paseoProvider, model: z.string().min(1), effort: effort.optional() });
const change = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('model'), role }).extend(selection.shape),
  steward.extend({ kind: z.literal('steward') }),
  z.object({ kind: z.literal('provider'), provider, enabled: z.boolean().optional(), account: z.enum(ANTHROPIC_ACCOUNTS).optional(),
    baseUrl: z.string().optional() }),
  // Without `value` the stored secret is removed.
  z.object({ kind: z.literal('secret'), slot, value: z.string().optional() }),
]);

/** One provider's models. A provider that is off, not set up, or refusing says so instead of listing. */
const effortOption = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string().optional(),
  isDefault: z.boolean().optional(),
});
const catalogModel = z.object({
  id: z.string(),
  label: z.string(),
  group: z.string().optional(),
  effortOptions: z.array(effortOption).optional(),
  defaultEffort: z.string().optional(),
});
const catalog = z.object({ provider }).and(z.discriminatedUnion('status', [
  z.object({ status: z.literal('ready'), models: z.array(catalogModel), at: z.string() }),
  z.object({ status: z.enum(['off', 'unconfigured', 'error']), models: z.array(catalogModel).length(0), message: z.string() }),
]));

export const modelSettings = defineRpc({
  name: 'models.settings',
  input: z.object({ change: change.optional() }),
  output: z.object({
    steward,
    roles: z.array(z.object({ ...selection.shape, role, label: z.string(), calls: z.number().int(), failures: z.number().int() })),
    providers: z.array(z.object({
      provider, enabled: z.boolean(),
      account: z.enum(ANTHROPIC_ACCOUNTS).optional(),
      baseUrl: z.string().optional(),
      /** The last four characters of each stored secret. */
      stored: z.object({ api_key: z.string().optional(), oauth_token: z.string().optional() }),
      /** Whether a call to this provider can start now; `missing` says why not. */
      ready: z.boolean(), missing: z.string().optional(),
    })),
    enabled: z.boolean(), pause_reason: z.string().nullable(), paused_until: z.string().nullable(),
  }),
});

/** Lists the models of every provider that is on, plus Paseo's for the Steward. */
export const modelCatalog = defineRpc({ name: 'models.catalog', input: z.object({ refresh: z.boolean().optional() }), output: z.object({ providers: z.array(catalog) }) });

export const askSteward = defineRpc({
  name: 'steward.create',
  input: z.strictObject({
    question: z.string().optional(),
    projectId: z.string().min(1).optional(),
    projectTitle: z.string().min(1).optional(),
    requestKey: z.string().min(1).max(128).optional(),
  }),
  output: z.object({ serverId: z.string(), agentId: z.string() }),
});

/** Runs a synthetic tool call through one provider, the way analysis or Steward would. `model` defaults to a model the provider offers. */
export const probeMode = z.enum(['analysis', 'steward']);
export type ProbeMode = z.infer<typeof probeMode>;
export const probeHint = z.enum(['paseo_tools_disabled', 'paseo_mcp_disabled']);
export type ProbeHint = z.infer<typeof probeHint>;
export const workerCheck = defineRpc({
  name: 'models.worker-check',
  input: z.object({ provider, model: z.string().min(1).optional(), effort: effort.optional(), mode: probeMode.optional(), start: z.boolean().optional() }),
  output: z.object({
    status: z.enum(['ready', 'running', 'passed', 'failed']),
    message: z.string(),
    hint: probeHint.optional(),
    cliCommand: z.string().optional(),
  }),
});

/** Paseo daemon agent-tools injection state on the local Host Mode daemon. */
export const paseoToolsStatus = z.enum(['enabled', 'disabled', 'mcp_disabled', 'unavailable']);
export type PaseoToolsStatus = z.infer<typeof paseoToolsStatus>;
export const paseoToolsConfigKey = z.enum(['daemon.tools.enabled', 'daemon.mcp.injectIntoAgents']);
export type PaseoToolsConfigKey = z.infer<typeof paseoToolsConfigKey>;

export const paseoToolsState = z.object({
  status: paseoToolsStatus,
  daemonVersion: z.string().nullable(),
  configKey: paseoToolsConfigKey,
  cliCommand: z.string(),
  message: z.string().optional(),
});
export type PaseoToolsState = z.infer<typeof paseoToolsState>;

export const paseoToolsConfig = defineRpc({
  name: 'models.paseo-tools',
  input: z.object({ action: z.enum(['get', 'enable']).default('get') }),
  output: paseoToolsState,
});

/**
 * Returns the canonical Paseo CLI config key and enable command for a daemon version.
 * Paseo >= 0.19.0 introduced `daemon.tools.enabled` (keeping `daemon.mcp.injectIntoAgents` as a compatibility alias);
 * Paseo 0.17.x–0.18.2 only accept `daemon.mcp.injectIntoAgents`.
 */
export function paseoToolsCliForVersion(daemonVersion: string | null | undefined): {
  configKey: PaseoToolsConfigKey;
  cliCommand: string;
} {
  const match = daemonVersion?.trim().match(/^v?(\d+)\.(\d+)/);
  if (match) {
    const major = Number(match[1]);
    const minor = Number(match[2]);
    if (major === 0 && minor < 19) {
      return {
        configKey: 'daemon.mcp.injectIntoAgents',
        cliCommand: 'paseo daemon config set daemon.mcp.injectIntoAgents true',
      };
    }
  }
  return {
    configKey: 'daemon.tools.enabled',
    cliCommand: 'paseo daemon config set daemon.tools.enabled true',
  };
}
