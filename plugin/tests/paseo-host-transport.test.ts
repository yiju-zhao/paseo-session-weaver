import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { defineRpc, defineSubscription } from '@getpaseo/plugin';
import type { PluginServerContext, PluginSubscriptionContext } from '@getpaseo/plugin/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { FatalError, RefusedError, RetryableError } from '../server/collector/client.ts';
import { localDaemonAuthOptions, readLocalDaemonCredential } from '../server/config.ts';
import {
  createPaseoHostTransport,
  rankPluginCandidates,
  type RoutedDaemonClient,
  type RoutedDaemonPluginItem,
  type RoutedDaemonSubscription,
} from '../server/paseo-host-transport.ts';
import {
  createPluginRpcBridge,
  readRemoteCenter,
  readRemoteCenterState,
  remoteConfigPath,
  resolveRemoteInput,
  writeRemoteCenter,
  type RemoteCenterSettings,
} from '../server/remote-center.ts';
import { remoteCenterPing, remoteCollectorEnroll, remoteCollectorIngest } from '../shared/settings.ts';

function fakePluginServer() {
  const rpc = new Map<string, (input: unknown, context: unknown) => unknown>();
  const sub = new Map<string, (input: unknown, context: PluginSubscriptionContext) => void | Promise<void>>();
  const server: Pick<PluginServerContext, 'handle'> = {
    handle(contract: { name: string; event?: unknown }, handler: (input: unknown, context: never) => unknown) {
      if ('event' in contract) {
        sub.set(contract.name, handler as (input: unknown, context: PluginSubscriptionContext) => void | Promise<void>);
      } else {
        rpc.set(contract.name, handler as (input: unknown, context: unknown) => unknown);
      }
    },
  };
  return { server, rpc, sub };
}

type Observer = Parameters<RoutedDaemonSubscription['subscribe']>[0];

function makeFakeRoutedClient(opts: {
  serverId: string;
  plugins?: RoutedDaemonPluginItem[];
  onInvoke?: (pluginId: string, method: string, input: unknown) => Promise<unknown> | unknown;
  onObserve?: (pluginId: string, method: string, input: unknown, observer: Observer, signal?: AbortSignal) => void;
}) {
  const observers: Observer[] = [];
  const invokeCalls: Array<{ pluginId: string; method: string; input: unknown }> = [];
  let closed = false;
  const closeSpy = vi.fn(async () => { closed = true; });
  const connectSpy = vi.fn(async () => {
    if (closed) throw new Error('Daemon client is disposed');
  });

  const client: RoutedDaemonClient = {
    connect: connectSpy,
    close: closeSpy,
    get isConnected() { return !closed; },
    getLastServerInfoMessage: () => ({ serverId: opts.serverId }),
    listPlugins: vi.fn(async () => opts.plugins ?? [
      { id: 'paseo-task-manager', name: 'Session Weaver', enabled: true, status: 'running' },
    ]),
    invokePluginRpc: vi.fn(async (pluginId, method, input) => {
      invokeCalls.push({ pluginId, method, input });
      if (opts.onInvoke) return opts.onInvoke(pluginId, method, input);
      if (method === remoteCenterPing.name) {
        return { ok: true, serverId: opts.serverId, version: '0.3.0' };
      }
      return { ok: true };
    }),
    observePluginRpc: vi.fn((pluginId, method, input, subOpts) => {
      let currentObserver: Observer | undefined;
      let resolveReady!: (v: unknown) => void;
      const ready = new Promise<unknown>((resolve) => { resolveReady = resolve; });
      const release = vi.fn(async () => {});
      return {
        ready,
        subscribe(observer: Observer) {
          currentObserver = observer;
          observers.push(observer);
          queueMicrotask(() => {
            if (subOpts?.signal?.aborted) return;
            observer.snapshot({ subscriptionId: 'sub_1' });
            resolveReady({ subscriptionId: 'sub_1' });
            opts.onObserve?.(pluginId, method, input, observer, subOpts?.signal);
          });
          return () => {
            if (currentObserver === observer) currentObserver = undefined;
          };
        },
        release,
      };
    }),
  };

  return { client, observers, invokeCalls, closeSpy, connectSpy };
}

describe('paseo-host remote config persistence & resolution', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('persists and reads paseo-host configs with 0600 permissions and rejects self-connect', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sw-paseo-host-'));
    dirs.push(dir);
    const configPath = join(dir, 'config.json');

    const saved = writeRemoteCenter(configPath, {
      transport: 'paseo-host',
      serverId: '  srv_relay_host  ',
      label: '  Mac Mini  ',
      pluginId: '  paseo-task-manager  ',
    });
    expect(saved).toEqual({
      transport: 'paseo-host',
      serverId: 'srv_relay_host',
      label: 'Mac Mini',
      pluginId: 'paseo-task-manager',
    });
    expect(readRemoteCenter(configPath)).toEqual(saved);
    expect(readRemoteCenterState(configPath)).toEqual({ status: 'valid', settings: saved });
    if (process.platform !== 'win32') {
      expect(statSync(remoteConfigPath(configPath)).mode & 0o777).toBe(0o600);
    }

    expect(() => resolveRemoteInput({
      transport: 'paseo-host',
      hostServerId: 'srv_self',
      localServerId: 'srv_self',
    })).toThrow(/itself/);

    expect(resolveRemoteInput({
      fallbackRemote: saved,
    })).toEqual(saved);
  });

  it('reads valid 43-char Paseo local-credential tokens and ignores missing or malformed files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sw-local-cred-'));
    dirs.push(dir);
    expect(readLocalDaemonCredential(dir)).toBeUndefined();

    writeFileSync(join(dir, 'local-credential'), 'too-short\n', 'utf8');
    expect(readLocalDaemonCredential(dir)).toBeUndefined();

    const validToken = 'A'.repeat(43);
    writeFileSync(join(dir, 'local-credential'), `  ${validToken}\n`, 'utf8');
    expect(readLocalDaemonCredential(dir)).toBe(validToken);

    const auth = localDaemonAuthOptions(dir);
    expect(auth.localCredential?.()).toBe(validToken);
  });
});

describe('rankPluginCandidates', () => {
  it('ranks preferred ID first, then known running Session Weaver IDs/names, and surfaces stopped matches', () => {
    expect(rankPluginCandidates([
      { id: 'other-plugin', name: 'Other', enabled: true, status: 'running' },
      { id: 'custom-sw', name: 'Session Weaver', enabled: true, status: 'running' },
      { id: 'task-manager', name: 'Session Weaver', enabled: true, status: 'running' },
    ], 'custom-sw')).toEqual({
      running: ['custom-sw', 'task-manager'],
      stoppedMatch: undefined,
    });

    expect(rankPluginCandidates([
      { id: 'task-manager', name: 'Session Weaver', enabled: false, status: 'disabled' },
    ])).toEqual({
      running: [],
      stoppedMatch: { id: 'task-manager', name: 'Session Weaver', enabled: false, status: 'disabled' },
    });
  });
});

describe('createPaseoHostTransport', () => {
  it('discovers custom pluginId via ping, handles ephemeral draft tests without disturbing active routes, and blocks self-connect', async () => {
    const primary = makeFakeRoutedClient({
      serverId: 'srv_relay_1',
      plugins: [{ id: 'paseo-task-manager', name: 'Session Weaver', enabled: true, status: 'running' }],
    });
    const candidate = makeFakeRoutedClient({
      serverId: 'srv_relay_2',
      plugins: [{ id: 'task-manager', name: 'Session Weaver', enabled: true, status: 'running' }],
    });
    const opened: Array<{ serverId: string; persistent: boolean }> = [];

    const transport = createPaseoHostTransport({
      daemonUrl: 'ws://127.0.0.1:6767/ws',
      localServerId: 'srv_laptop',
      openRoutedClient: async (serverId, opts) => {
        opened.push({ serverId, persistent: opts.persistent });
        if (serverId === 'srv_relay_1') return primary.client;
        if (serverId === 'srv_relay_2') return candidate.client;
        throw new Error(`unknown host ${serverId}`);
      },
    });

    // Self-connection is always blocked.
    expect(await transport.ping({ transport: 'paseo-host', serverId: 'srv_laptop' })).toEqual({
      ok: false,
      error: 'Cannot connect a host to itself in Client Mode.',
    });

    // Persistent ping discovers and caches `paseo-task-manager`.
    const res1 = await transport.ping({ transport: 'paseo-host', serverId: 'srv_relay_1', label: 'Relay Box' });
    expect(res1).toEqual({
      ok: true,
      serverId: 'srv_relay_1',
      version: '0.3.0',
      pluginId: 'paseo-task-manager',
    });
    expect(opened).toEqual([{ serverId: 'srv_relay_1', persistent: true }]);

    // Ephemeral draft test against a different host opens a non-persistent client and closes it right away.
    const res2 = await transport.ping({ transport: 'paseo-host', serverId: 'srv_relay_2' }, { ephemeral: true });
    expect(res2).toEqual({
      ok: true,
      serverId: 'srv_relay_2',
      version: '0.3.0',
      pluginId: 'task-manager',
    });
    expect(opened).toEqual([
      { serverId: 'srv_relay_1', persistent: true },
      { serverId: 'srv_relay_2', persistent: false },
    ]);
    expect(candidate.closeSpy).toHaveBeenCalledOnce();
    expect(primary.closeSpy).not.toHaveBeenCalled();

    // Subsequent RPC invoke reuses the cached persistent client & discovered pluginId.
    await transport.invoke({ transport: 'paseo-host', serverId: 'srv_relay_1' }, 'base.home', { language: 'en' });
    expect(primary.invokeCalls.at(-1)).toEqual({
      pluginId: 'paseo-task-manager',
      method: 'base.home',
      input: { language: 'en' },
    });

    await transport.close();
    expect(primary.closeSpy).toHaveBeenCalledOnce();
  });

  it('surfaces clear ping errors when plugin is missing, disabled, or target is in Client Mode', async () => {
    const missing = makeFakeRoutedClient({ serverId: 'srv_a', plugins: [] });
    const stopped = makeFakeRoutedClient({
      serverId: 'srv_b',
      plugins: [{ id: 'task-manager', name: 'Session Weaver', enabled: false, status: 'disabled' }],
    });
    const clientMode = makeFakeRoutedClient({
      serverId: 'srv_c',
      plugins: [{ id: 'task-manager', name: 'Session Weaver', enabled: true, status: 'running' }],
      onInvoke: (_id, method) => {
        if (method === remoteCenterPing.name) {
          return { ok: false, error: 'Target Paseo host is in Client Mode, not Host Mode.' };
        }
        return null;
      },
    });
    const map = new Map<string, RoutedDaemonClient>([
      ['srv_a', missing.client],
      ['srv_b', stopped.client],
      ['srv_c', clientMode.client],
    ]);

    const transport = createPaseoHostTransport({
      daemonUrl: 'ws://127.0.0.1:6767/ws',
      localServerId: 'srv_self',
      openRoutedClient: async (id) => map.get(id)!,
    });

    const r1 = await transport.ping({ transport: 'paseo-host', serverId: 'srv_a', label: 'Box A' }, { ephemeral: true });
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.error).toMatch(/not installed/);

    const r2 = await transport.ping({ transport: 'paseo-host', serverId: 'srv_b', label: 'Box B' }, { ephemeral: true });
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.error).toMatch(/disabled/);

    const r3 = await transport.ping({ transport: 'paseo-host', serverId: 'srv_c', label: 'Box C' }, { ephemeral: true });
    expect(r3).toEqual({ ok: false, error: 'Target Paseo host is in Client Mode, not Host Mode.' });

    await transport.close();
  });

  it('forwards plugin RPCs and subscriptions through createPluginRpcBridge and emits ready on reconnect', async () => {
    const pushed: unknown[] = [];
    let activeObserver: Observer | undefined;
    const remoteHost = makeFakeRoutedClient({
      serverId: 'srv_relay',
      plugins: [{ id: 'task-manager', name: 'Session Weaver', enabled: true, status: 'running' }],
      onInvoke: (_id, method, input) => {
        if (method === 'demo.echo') return { value: `remote:${(input as { text: string }).text}` };
        if (method === remoteCenterPing.name) return { ok: true, serverId: 'srv_relay', version: '0.3.0' };
        throw new Error(`unexpected ${method}`);
      },
      onObserve: (_id, _method, _input, observer) => {
        activeObserver = observer;
        observer.update({ type: 'plugin.rpc.event', payload: { subscriptionId: 'sub_1', event: { home: true, projects: [], sessions: [] } } });
      },
    });

    const transport = createPaseoHostTransport({
      daemonUrl: 'ws://127.0.0.1:6767/ws',
      localServerId: 'srv_laptop',
      reconnectBaseMs: 10,
      reconnectMaxMs: 20,
      openRoutedClient: async () => remoteHost.client,
    });

    const echoRpc = defineRpc({
      name: 'demo.echo',
      input: z.object({ text: z.string() }),
      output: z.union([z.object({ value: z.string() }), z.object({ reason: z.string() })]),
    });
    const changesSub = defineSubscription({
      name: 'base.changes',
      input: z.object({}),
      event: z.union([z.literal('ready'), z.object({ home: z.boolean(), projects: z.array(z.string()), sessions: z.array(z.string()) })]),
    });

    let remote: RemoteCenterSettings | null = {
      transport: 'paseo-host',
      serverId: 'srv_relay',
      label: 'Relay Server',
      pluginId: 'task-manager',
    };
    const host = fakePluginServer();
    const bridge = createPluginRpcBridge(host.server, () => remote, { paseoHost: transport });
    bridge.server.handle(echoRpc, ({ text }) => ({ value: `local:${text}` }));
    bridge.server.handle(changesSub, () => {});

    // RPC forwards over Paseo host transport.
    expect(await host.rpc.get('demo.echo')!({ text: 'hi' }, {})).toEqual({ value: 'remote:hi' });

    // Subscription receives plugin.rpc.event and emits 'ready' when snapshot fires on reconnect.
    const abort = new AbortController();
    host.sub.get('base.changes')!({}, {
      paseo: undefined as never,
      signal: abort.signal,
      async push(event) { pushed.push(event); },
    });
    await vi.waitFor(() => {
      expect(pushed).toEqual([{ home: true, projects: [], sessions: [] }]);
    });

    // Simulate reconnect snapshot on the subscription -> pushes 'ready'.
    activeObserver!.snapshot({ subscriptionId: 'sub_2' });
    await vi.waitFor(() => {
      expect(pushed).toEqual([{ home: true, projects: [], sessions: [] }, 'ready']);
    });

    // Switching back to local routes RPC locally.
    remote = null;
    bridge.notifyModeChanged();
    expect(await host.rpc.get('demo.echo')!({ text: 'hi' }, {})).toEqual({ value: 'local:hi' });

    abort.abort();
    await transport.close();
  });

  it('enrolls and pushes collector ops over Paseo host RPCs with proper RefusedError / RetryableError / FatalError mapping', async () => {
    const modeRef: { mode: 'ok' | 'conflict' | 'busy' | 'bad' | 'throw' } = { mode: 'ok' };
    const remoteHost = makeFakeRoutedClient({
      serverId: 'srv_relay',
      plugins: [{ id: 'task-manager', name: 'Session Weaver', enabled: true, status: 'running' }],
      onInvoke: (_id, method, input) => {
        if (method === remoteCollectorEnroll.name) {
          return { mode: 'push', sourceId: 'paseo-laptop', serverId: 'srv_laptop', machine: 'Laptop' };
        }
        if (method === remoteCollectorIngest.name) {
          const req = input as { op: string };
          if (modeRef.mode === 'throw') throw new Error('Host offline');
          if (modeRef.mode === 'conflict') {
            return {
              ok: false,
              status: 409,
              code: 'stale_lease',
              message: 'lease superseded',
            };
          }
          if (modeRef.mode === 'busy') {
            return { ok: false, status: 503, code: 'unavailable', message: 'busy' };
          }
          if (modeRef.mode === 'bad') {
            return { ok: false, status: 400, code: 'bad_request', message: 'invalid payload' };
          }
          if (req.op === 'checkpoint') {
            return {
              ok: true,
              result: {
                agent_id: 'a_1',
                session_key: null,
                checkpoint: null,
                state: null,
                last_batch_id: null,
              },
            };
          }
          if (req.op === 'lease') {
            return { ok: true, result: { lease_id: 'l_1', expires_at: '2026-12-15T12:00:00Z' } };
          }
        }
        return { ok: true, serverId: 'srv_relay', version: '0.3.0' };
      },
    });

    const transport = createPaseoHostTransport({
      daemonUrl: 'ws://127.0.0.1:6767/ws',
      localServerId: 'srv_laptop',
      openRoutedClient: async () => remoteHost.client,
    });
    const target = { transport: 'paseo-host' as const, serverId: 'srv_relay', pluginId: 'task-manager' };

    const enrolled = await transport.enrollCollector(target, { serverId: 'srv_laptop', label: 'Laptop' });
    expect(enrolled).toEqual({ mode: 'push', sourceId: 'paseo-laptop', serverId: 'srv_laptop', machine: 'Laptop' });

    const client = transport.createCollectorClient(target, { serverId: 'srv_laptop', label: 'Laptop' });
    expect(await client.checkpoint('a_1')).toEqual({
      agent_id: 'a_1',
      session_key: null,
      checkpoint: null,
      state: null,
      last_batch_id: null,
    });

    modeRef.mode = 'conflict';
    await expect(client.checkpoint('a_1')).rejects.toBeInstanceOf(RefusedError);

    modeRef.mode = 'busy';
    await expect(client.checkpoint('a_1')).rejects.toBeInstanceOf(RetryableError);

    modeRef.mode = 'throw';
    await expect(client.checkpoint('a_1')).rejects.toBeInstanceOf(RetryableError);

    modeRef.mode = 'bad';
    await expect(client.checkpoint('a_1')).rejects.toBeInstanceOf(FatalError);

    await transport.close();
  });
});
