import { randomUUID } from 'node:crypto';

import type { PluginSubscriptionContext } from '@getpaseo/plugin/server';
import type { z } from 'zod';

import {
  BatchAck, CheckpointResponse, LeaseReleaseResponse, LeaseResponse, SnapshotV2Response, V2Error,
} from '../../src/shared/ingest-v2.ts';
import {
  remoteCenterPing, remoteCollectorEnroll, remoteCollectorIngest,
} from '../shared/settings.ts';
import { FatalError, RefusedError, RetryableError, type CenterClient } from './collector/client.ts';
import { localDaemonAuthOptions } from './config.ts';
import type {
  PaseoHostRemoteCenterSettings, RemoteCollectorEnrollResponse, RemoteCollectorOp, RemotePingResult,
} from './remote-center.ts';

const CONNECT_TIMEOUT_MS = 10_000;
const PING_TIMEOUT_MS = 8_000;
const INVOKE_TIMEOUT_MS = 20_000;
const COLLECTOR_TIMEOUT_MS = 30_000;
const SUB_RECONNECT_BASE_MS = 1_000;
const SUB_RECONNECT_MAX_MS = 10_000;

const KNOWN_PLUGIN_IDS = ['task-manager', 'paseo-task-manager', 'session-weaver'] as const;
const KNOWN_PLUGIN_NAMES = new Set(['session weaver', 'task-manager', 'paseo-task-manager']);

export type RoutedDaemonPluginItem = {
  id: string;
  name?: string;
  enabled: boolean;
  status: string;
};

export type RoutedDaemonSubscription = {
  readonly ready: Promise<unknown>;
  subscribe(observer: {
    snapshot(snapshot: unknown): void;
    update(message: { type: string; payload?: Record<string, unknown> }): void;
    error?(error: unknown): void;
  }): () => void;
  release(): Promise<void>;
};

export type RoutedDaemonClient = {
  connect(): Promise<void>;
  close(): Promise<void>;
  readonly isConnected?: boolean;
  getLastServerInfoMessage(): { serverId?: string | null } | null;
  listPlugins(): Promise<RoutedDaemonPluginItem[]>;
  invokePluginRpc(pluginId: string, method: string, input: unknown): Promise<unknown>;
  observePluginRpc(
    pluginId: string,
    method: string,
    input: unknown,
    options?: { signal?: AbortSignal },
  ): RoutedDaemonSubscription;
};

export type OpenRoutedDaemonClient = (
  serverId: string,
  options: { persistent: boolean },
) => Promise<RoutedDaemonClient>;

export type PaseoHostTransportOptions = {
  daemonUrl: string;
  daemonHome?: string;
  localServerId: string;
  openRoutedClient?: OpenRoutedDaemonClient;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
};

export type PaseoHostTransport = {
  ping(target: PaseoHostRemoteCenterSettings, options?: { ephemeral?: boolean }): Promise<RemotePingResult>;
  invoke(target: PaseoHostRemoteCenterSettings, method: string, input: unknown, timeoutMs?: number): Promise<unknown>;
  subscribe(
    target: PaseoHostRemoteCenterSettings,
    method: string,
    input: unknown,
    context: Pick<PluginSubscriptionContext, 'push' | 'signal'>,
  ): Promise<void>;
  enrollCollector(
    target: PaseoHostRemoteCenterSettings,
    identity: { serverId: string; label: string },
  ): Promise<RemoteCollectorEnrollResponse>;
  createCollectorClient(
    target: PaseoHostRemoteCenterSettings,
    identity: { serverId: string; label: string },
  ): CenterClient;
  releaseActive(exceptServerId?: string): Promise<void>;
  close(): Promise<void>;
};

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms.`)), ms);
    timer.unref?.();
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (err) => { clearTimeout(timer); reject(err); },
    );
  });
}

function waitAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) { resolve(); return; }
    const onAbort = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    timer.unref?.();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function isKnownSessionWeaverPlugin(item: RoutedDaemonPluginItem): boolean {
  const id = item.id.trim().toLowerCase();
  if ((KNOWN_PLUGIN_IDS as readonly string[]).includes(id)) return true;
  const name = item.name?.trim().toLowerCase() ?? '';
  return KNOWN_PLUGIN_NAMES.has(name);
}

/** Picks candidate plugin IDs on a remote Paseo daemon, prioritizing explicit ID then running Session Weaver installs. */
export function rankPluginCandidates(
  plugins: readonly RoutedDaemonPluginItem[],
  preferredId?: string,
): { running: string[]; stoppedMatch?: RoutedDaemonPluginItem } {
  const seen = new Set<string>();
  const running: string[] = [];
  let stoppedMatch: RoutedDaemonPluginItem | undefined;

  const pushIfRunning = (item: RoutedDaemonPluginItem | undefined) => {
    if (!item || seen.has(item.id)) return;
    if (item.status === 'running') {
      seen.add(item.id);
      running.push(item.id);
    } else if (!stoppedMatch) {
      stoppedMatch = item;
    }
  };

  if (preferredId) {
    const exact = plugins.find((p) => p.id === preferredId);
    if (exact) {
      pushIfRunning(exact);
    }
  }
  for (const knownId of KNOWN_PLUGIN_IDS) {
    pushIfRunning(plugins.find((p) => p.id === knownId));
  }
  for (const item of plugins) {
    if (isKnownSessionWeaverPlugin(item)) pushIfRunning(item);
  }
  return { running, stoppedMatch };
}

async function loadRoutedDriver() {
  const [{ DaemonClient }, { createHostChannelTransport }] = await Promise.all([
    import('@getpaseo/client/internal/daemon-client'),
    import('@getpaseo/client/internal/hosts'),
  ]);
  return { DaemonClient, createHostChannelTransport };
}

/**
 * Manages Paseo host-routed DaemonClient connections so a Client Mode host can talk directly to a
 * paired Host Mode center over Paseo's native host channel (supporting Paseo Relay E2EE, SSH, or LAN)
 * without exposing an extra HTTPS port or managing bearer tokens / TLS certificates.
 */
export function createPaseoHostTransport(options: PaseoHostTransportOptions): PaseoHostTransport {
  const reconnectBaseMs = options.reconnectBaseMs ?? SUB_RECONNECT_BASE_MS;
  const reconnectMaxMs = options.reconnectMaxMs ?? SUB_RECONNECT_MAX_MS;

  let originPromise: Promise<import('@getpaseo/client/internal/daemon-client').DaemonClient> | null = null;
  let originClient: import('@getpaseo/client/internal/daemon-client').DaemonClient | null = null;
  let active: { serverId: string; client: RoutedDaemonClient; pluginId?: string } | null = null;
  let activeOpening: { serverId: string; promise: Promise<RoutedDaemonClient> } | null = null;
  let closed = false;

  async function ensureOrigin(): Promise<import('@getpaseo/client/internal/daemon-client').DaemonClient> {
    if (closed) throw new Error('Paseo host transport is closed.');
    if (originClient) {
      await originClient.connect();
      return originClient;
    }
    if (!originPromise) {
      originPromise = (async () => {
        const { DaemonClient } = await loadRoutedDriver();
        const client = new DaemonClient({
          url: options.daemonUrl,
          clientType: 'cli',
          clientId: 'paseo-task-manager-remote-' + randomUUID(),
          connectTimeoutMs: CONNECT_TIMEOUT_MS,
          reconnect: { enabled: true, baseDelayMs: 1_000, maxDelayMs: 10_000 },
          ...localDaemonAuthOptions(options.daemonHome),
        });
        try {
          await client.connect();
          const actualId = client.getLastServerInfoMessage()?.serverId;
          if (actualId && actualId !== options.localServerId) {
            throw new Error(`Local Paseo daemon serverId mismatch (expected ${options.localServerId}, got ${actualId}).`);
          }
          if (closed) {
            await client.close();
            throw new Error('Paseo host transport is closed.');
          }
          originClient = client;
          return client;
        } catch (err) {
          await client.close().catch(() => {});
          throw err;
        } finally {
          originPromise = null;
        }
      })();
    }
    return originPromise;
  }

  async function defaultOpenRoutedClient(
    serverId: string,
    opts: { persistent: boolean },
  ): Promise<RoutedDaemonClient> {
    const origin = await ensureOrigin();
    const { DaemonClient, createHostChannelTransport } = await loadRoutedDriver();
    const scopeId = 'paseo-task-manager-route-' + randomUUID();
    const remote = new DaemonClient({
      url: 'ws://routed-host/ws',
      clientId: scopeId,
      connectTimeoutMs: CONNECT_TIMEOUT_MS,
      reconnect: opts.persistent
        ? { enabled: true, baseDelayMs: 1_000, maxDelayMs: 10_000 }
        : { enabled: false },
      transportFactory: createHostChannelTransport(origin, serverId, scopeId, null),
    });
    try {
      await withTimeout(remote.connect(), CONNECT_TIMEOUT_MS, `Connecting to Paseo host ${serverId}`);
      const reportedId = remote.getLastServerInfoMessage()?.serverId;
      if (reportedId && reportedId !== serverId) {
        throw new Error(`Paired host identity mismatch (expected ${serverId}, got ${reportedId}).`);
      }
      return remote as unknown as RoutedDaemonClient;
    } catch (err) {
      await remote.close().catch(() => {});
      throw err;
    }
  }

  const openRoutedClient: OpenRoutedDaemonClient = options.openRoutedClient ?? defaultOpenRoutedClient;

  async function releaseActive(exceptServerId?: string): Promise<void> {
    if (active && (!exceptServerId || active.serverId !== exceptServerId)) {
      const prev = active;
      active = null;
      await prev.client.close().catch(() => {});
    }
  }

  async function getPersistentClient(serverId: string): Promise<RoutedDaemonClient> {
    if (closed) throw new Error('Paseo host transport is closed.');
    if (serverId === options.localServerId) {
      throw new Error('Cannot connect a host to itself in Client Mode.');
    }
    if (active && active.serverId === serverId) {
      try {
        await withTimeout(active.client.connect(), CONNECT_TIMEOUT_MS, `Reconnecting to Paseo host ${serverId}`);
        return active.client;
      } catch (err) {
        // If the cached client was disposed or unrecoverable, clear it so the next attempt opens fresh.
        if (err instanceof Error && /disposed/i.test(err.message)) {
          const dead = active;
          active = null;
          await dead.client.close().catch(() => {});
        } else {
          throw err;
        }
      }
    }
    if (activeOpening && activeOpening.serverId === serverId) {
      return activeOpening.promise;
    }
    await releaseActive(serverId);
    const promise = (async () => {
      const client = await openRoutedClient(serverId, { persistent: true });
      if (closed) {
        await client.close().catch(() => {});
        throw new Error('Paseo host transport is closed.');
      }
      active = { serverId, client };
      return client;
    })();
    activeOpening = { serverId, promise };
    try {
      return await promise;
    } finally {
      if (activeOpening?.promise === promise) activeOpening = null;
    }
  }

  async function probeClient(
    client: RoutedDaemonClient,
    target: PaseoHostRemoteCenterSettings,
  ): Promise<RemotePingResult> {
    const reportedId = client.getLastServerInfoMessage()?.serverId;
    if (reportedId && reportedId !== target.serverId) {
      return { ok: false, error: `Paired host identity mismatch (expected ${target.serverId}, got ${reportedId}).` };
    }

    let candidates: string[] = [];
    let stoppedMatch: RoutedDaemonPluginItem | undefined;
    try {
      const plugins = await withTimeout(client.listPlugins(), PING_TIMEOUT_MS, 'Listing remote Paseo plugins');
      const ranked = rankPluginCandidates(plugins, target.pluginId);
      candidates = ranked.running;
      stoppedMatch = ranked.stoppedMatch;
    } catch (err) {
      // Fall back to explicit or default plugin ID if listPlugins is unavailable on an older host.
      if (target.pluginId) {
        candidates = [target.pluginId];
      } else {
        candidates = [...KNOWN_PLUGIN_IDS];
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (/offline|closed|disposed|timed out/i.test(msg)) {
        return { ok: false, error: `Could not reach Paseo host ${target.label || target.serverId}: ${msg}` };
      }
    }

    if (candidates.length === 0) {
      if (stoppedMatch) {
        return {
          ok: false,
          error: `Session Weaver plugin (${stoppedMatch.id}) on ${target.label || target.serverId} is ${stoppedMatch.status}. Enable or start it on the Host Mode machine.`,
        };
      }
      return {
        ok: false,
        error: `Session Weaver plugin is not installed on ${target.label || target.serverId}. Install and run it in Host Mode first.`,
      };
    }

    let lastError = 'The paired Paseo host did not respond to Session Weaver remote.ping (upgrade it to a compatible version).';
    for (const pluginId of candidates) {
      try {
        const raw = await withTimeout(
          client.invokePluginRpc(pluginId, remoteCenterPing.name, {}),
          PING_TIMEOUT_MS,
          `Pinging Session Weaver on ${target.label || target.serverId}`,
        );
        const parsed = remoteCenterPing.output.safeParse(raw);
        if (!parsed.success) {
          lastError = `Plugin ${pluginId} on ${target.label || target.serverId} returned an incompatible ping response.`;
          continue;
        }
        if (!parsed.data.ok) {
          return { ok: false, error: parsed.data.error };
        }
        if (active && active.serverId === target.serverId) {
          active.pluginId = pluginId;
        }
        return {
          ok: true,
          serverId: parsed.data.serverId,
          version: parsed.data.version,
          pluginId,
        };
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
    }
    return { ok: false, error: lastError };
  }

  async function resolvePluginId(
    client: RoutedDaemonClient,
    target: PaseoHostRemoteCenterSettings,
  ): Promise<string> {
    if (target.pluginId) return target.pluginId;
    if (active && active.serverId === target.serverId && active.pluginId) {
      return active.pluginId;
    }
    const ping = await probeClient(client, target);
    if (!ping.ok) throw new Error(ping.error);
    return ping.pluginId ?? KNOWN_PLUGIN_IDS[0];
  }

  async function ping(
    target: PaseoHostRemoteCenterSettings,
    opts?: { ephemeral?: boolean },
  ): Promise<RemotePingResult> {
    if (target.serverId === options.localServerId) {
      return { ok: false, error: 'Cannot connect a host to itself in Client Mode.' };
    }
    const useEphemeral = Boolean(opts?.ephemeral) && active?.serverId !== target.serverId;
    let ephemeralClient: RoutedDaemonClient | undefined;
    try {
      const client = useEphemeral
        ? (ephemeralClient = await openRoutedClient(target.serverId, { persistent: false }))
        : await getPersistentClient(target.serverId);
      return await probeClient(client, target);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, error: `Could not reach Paseo host ${target.label || target.serverId}: ${msg}` };
    } finally {
      if (ephemeralClient) {
        await ephemeralClient.close().catch(() => {});
      }
    }
  }

  async function invoke(
    target: PaseoHostRemoteCenterSettings,
    method: string,
    input: unknown,
    timeoutMs = INVOKE_TIMEOUT_MS,
  ): Promise<unknown> {
    const client = await getPersistentClient(target.serverId);
    const pluginId = await resolvePluginId(client, target);
    return withTimeout(
      client.invokePluginRpc(pluginId, method, input),
      timeoutMs,
      `Remote Paseo host RPC ${method}`,
    );
  }

  async function subscribe(
    target: PaseoHostRemoteCenterSettings,
    method: string,
    input: unknown,
    context: Pick<PluginSubscriptionContext, 'push' | 'signal'>,
  ): Promise<void> {
    let attempt = 0;
    let hadConnection = false;

    while (!context.signal.aborted && !closed) {
      const leg = new AbortController();
      const onParentAbort = () => leg.abort();
      context.signal.addEventListener('abort', onParentAbort, { once: true });
      let unsub: (() => void) | undefined;
      let sub: RoutedDaemonSubscription | undefined;
      try {
        const client = await getPersistentClient(target.serverId);
        const pluginId = await resolvePluginId(client, target);
        if (context.signal.aborted || closed) return;

        await new Promise<void>((resolve, reject) => {
          let settled = false;
          const finish = (err?: unknown) => {
            if (settled) return;
            settled = true;
            if (err) reject(err);
            else resolve();
          };
          leg.signal.addEventListener('abort', () => finish(), { once: true });

          sub = client.observePluginRpc(pluginId, method, input, { signal: leg.signal });
          unsub = sub.subscribe({
            snapshot() {
              if (hadConnection && method === 'base.changes' && !context.signal.aborted) {
                void context.push('ready').catch(() => {});
              }
              hadConnection = true;
              attempt = 0;
            },
            update(message) {
              if (context.signal.aborted) return;
              if (message.type === 'plugin.rpc.event') {
                void context.push(message.payload?.event).catch(() => {});
              } else if (message.type === 'plugin.rpc.closed') {
                const reason = typeof message.payload?.error === 'string' ? message.payload.error : 'Remote plugin subscription closed';
                finish(new Error(reason));
              }
            },
            error(err) {
              finish(err);
            },
          });
          sub.ready.catch((err) => finish(err));
        });
      } catch {
        if (context.signal.aborted || closed) return;
      } finally {
        context.signal.removeEventListener('abort', onParentAbort);
        unsub?.();
        leg.abort();
        if (sub) {
          await sub.release().catch(() => {});
        }
      }
      if (context.signal.aborted || closed) return;
      const delayMs = Math.min(reconnectMaxMs, reconnectBaseMs * Math.pow(2, attempt++));
      await waitAbortable(delayMs, context.signal);
    }
  }

  async function enrollCollector(
    target: PaseoHostRemoteCenterSettings,
    identity: { serverId: string; label: string },
  ): Promise<RemoteCollectorEnrollResponse> {
    const raw = await invoke(target, remoteCollectorEnroll.name, identity, INVOKE_TIMEOUT_MS);
    const parsed = remoteCollectorEnroll.output.safeParse(raw);
    if (!parsed.success) {
      throw new Error('Remote Paseo host returned an invalid collector enroll response.');
    }
    return parsed.data;
  }

  function createCollectorClient(
    target: PaseoHostRemoteCenterSettings,
    identity: { serverId: string; label: string },
  ): CenterClient {
    async function call<T>(op: RemoteCollectorOp, schema: z.ZodType<T>, payload: unknown): Promise<T> {
      const what = `RPC ${remoteCollectorIngest.name}(${op})`;
      let raw: unknown;
      try {
        raw = await invoke(
          target,
          remoteCollectorIngest.name,
          { op, serverId: identity.serverId, label: identity.label, payload },
          COLLECTOR_TIMEOUT_MS,
        );
      } catch (err) {
        throw new RetryableError(`${what} failed: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
      }
      const envelope = remoteCollectorIngest.output.safeParse(raw);
      if (!envelope.success) {
        throw new FatalError(`${what} returned an unexpected envelope`);
      }
      if (!envelope.data.ok) {
        const { status, code, message, checkpoint } = envelope.data;
        if (status >= 500 || status === 408 || status === 429) {
          throw new RetryableError(`${what} -> HTTP ${status} ${message}`.trim());
        }
        if (status === 409) {
          const refusal = V2Error.safeParse({
            error: code,
            message,
            ...(checkpoint !== undefined ? { checkpoint } : {}),
          });
          if (refusal.success && refusal.data.error !== 'identity_mismatch') {
            throw new RefusedError(status, refusal.data);
          }
        }
        throw new FatalError(`${what} -> HTTP ${status} ${code}`.trim());
      }
      const parsed = schema.safeParse(envelope.data.result);
      if (!parsed.success) throw new FatalError(`${what} returned an unexpected body`);
      return parsed.data;
    }

    return {
      lease: (req) => call('lease', LeaseResponse, req),
      releaseLease: (writer) => call('release', LeaseReleaseResponse, writer),
      snapshot: (body) => call('snapshot', SnapshotV2Response, body),
      checkpoint: (agentId) => call('checkpoint', CheckpointResponse, { agentId }),
      batch: (body) => call('batch', BatchAck, body),
    };
  }

  async function close(): Promise<void> {
    closed = true;
    await releaseActive();
    if (originClient) {
      const origin = originClient;
      originClient = null;
      await origin.close().catch(() => {});
    }
  }

  return {
    ping,
    invoke,
    subscribe,
    enrollCollector,
    createCollectorClient,
    releaseActive,
    close,
  };
}
