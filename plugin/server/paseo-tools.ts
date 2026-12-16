import { randomUUID } from 'node:crypto';

import { paseoToolsCliForVersion, type PaseoToolsState } from '../shared/models.ts';
import { localDaemonAuthOptions } from './config.ts';

const DAEMON_CONFIG_TIMEOUT_MS = 4_000;

export type DaemonConfigSnapshot = {
  mcp?: { enabled?: boolean; injectIntoAgents?: boolean };
  tools?: { enabled?: boolean };
};

export interface DaemonConfigClient {
  connect(): Promise<void>;
  close(): Promise<void>;
  getLastServerInfoMessage(): { version?: string } | null;
  getDaemonConfig(): Promise<{ config: DaemonConfigSnapshot }>;
  patchDaemonConfig(config: { mcp?: { injectIntoAgents?: boolean } }): Promise<{ config: DaemonConfigSnapshot }>;
}

export type PaseoToolsController = {
  read(): Promise<PaseoToolsState>;
  enable(): Promise<PaseoToolsState>;
};

export function extractPaseoToolsState(
  config: DaemonConfigSnapshot | undefined,
  daemonVersion: string | null,
): PaseoToolsState {
  const { configKey, cliCommand } = paseoToolsCliForVersion(daemonVersion);
  const mcpEnabled = config?.mcp?.enabled !== false;
  // Paseo >= 0.19.0 exposes `tools.enabled` and mirrors `mcp.injectIntoAgents`; 0.17–0.18 only exposes `mcp.injectIntoAgents`.
  const toolsEnabled = config?.tools?.enabled ?? config?.mcp?.injectIntoAgents ?? false;
  if (!mcpEnabled) {
    return {
      status: 'mcp_disabled',
      daemonVersion,
      configKey,
      cliCommand: 'paseo daemon config set daemon.mcp.enabled true',
      message: 'Paseo MCP is disabled on this host (daemon.mcp.enabled is false). Enable it in ~/.paseo/config.json and restart Paseo.',
    };
  }
  return {
    status: toolsEnabled ? 'enabled' : 'disabled',
    daemonVersion,
    configKey,
    cliCommand,
  };
}

function unavailableState(error: unknown, daemonVersion: string | null = null): PaseoToolsState {
  const { configKey, cliCommand } = paseoToolsCliForVersion(daemonVersion);
  const detail = error instanceof Error ? error.message : String(error);
  return {
    status: 'unavailable',
    daemonVersion,
    configKey,
    cliCommand,
    message: detail || 'Could not inspect Paseo daemon tool settings.',
  };
}

async function openLocalDaemonConfigClient(daemonUrl: string, daemonHome?: string): Promise<DaemonConfigClient> {
  // Lazy import is required by build.mjs optionalCheckout so bundles still load if internal SDK exports change.
  const { DaemonClient } = await import('@getpaseo/client/internal/daemon-client');
  return new DaemonClient({
    url: daemonUrl,
    clientId: 'paseo-task-manager-config-' + randomUUID(),
    clientType: 'cli',
    connectTimeoutMs: DAEMON_CONFIG_TIMEOUT_MS,
    reconnect: { enabled: false },
    ...localDaemonAuthOptions(daemonHome),
  }) as unknown as DaemonConfigClient;
}

/**
 * Inspects and optionally enables Paseo's host-level agent tools toggle through the local daemon protocol.
 * Uses `patchDaemonConfig({ mcp: { injectIntoAgents: true } })`, which is accepted live without daemon restart
 * on Paseo 0.17–0.18 and mirrored into `daemon.tools.enabled` on Paseo >= 0.19.0.
 */
export function createPaseoToolsController(
  connectClient: () => Promise<DaemonConfigClient>,
): PaseoToolsController {
  async function withClient<T>(work: (client: DaemonConfigClient) => Promise<T>): Promise<T> {
    const client = await connectClient();
    try {
      await client.connect();
      return await work(client);
    } finally {
      await client.close().catch(() => undefined);
    }
  }

  return {
    async read(): Promise<PaseoToolsState> {
      try {
        return await withClient(async (client) => {
          const version = client.getLastServerInfoMessage()?.version ?? null;
          const res = await client.getDaemonConfig();
          return extractPaseoToolsState(res.config, version);
        });
      } catch (error) {
        return unavailableState(error);
      }
    },

    async enable(): Promise<PaseoToolsState> {
      try {
        return await withClient(async (client) => {
          const version = client.getLastServerInfoMessage()?.version ?? null;
          const current = extractPaseoToolsState((await client.getDaemonConfig()).config, version);
          if (current.status === 'enabled' || current.status === 'mcp_disabled') {
            return current;
          }
          const updated = await client.patchDaemonConfig({ mcp: { injectIntoAgents: true } });
          return extractPaseoToolsState(updated.config, version);
        });
      } catch (error) {
        return unavailableState(error);
      }
    },
  };
}

export function createLocalPaseoToolsController(daemonUrl: string, daemonHome?: string): PaseoToolsController {
  return createPaseoToolsController(() => openLocalDaemonConfigClient(daemonUrl, daemonHome));
}
