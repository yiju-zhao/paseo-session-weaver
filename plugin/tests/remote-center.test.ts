import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineRpc, defineSubscription } from '@getpaseo/plugin';
import type { PluginServerContext, PluginSubscriptionContext } from '@getpaseo/plugin/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { startCenter, type RunningCenter } from '../../src/server/center.ts';
import type { ServerConfig } from '../../src/server/config.ts';
import { ensureCenterTls } from '../../src/server/tls.ts';
import {
  clearRemoteCenter,
  createPluginRpcBridge,
  createRemoteCollectorClient,
  detectPrimaryUrl,
  encodePairingCode,
  enrollRemoteCollector,
  isLoopbackHostname,
  normalizeRemoteUrl,
  parsePairingCode,
  pingRemoteCenter,
  readRemoteCenter,
  readRemoteCenterState,
  remoteConfigPath,
  resolveRemoteInput,
  supportsReasonFallback,
  tokenLast4,
  writeRemoteCenter,
  type RemoteCenterSettings,
  type RemoteCollectorHandlers,
} from '../server/remote-center.ts';

function fakeServer() {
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

describe('remote-center config helpers', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('enforces https:// for non-loopback URLs, allows loopback http://, and rejects invalid or credential-bearing URLs', () => {
    expect(isLoopbackHostname('127.0.0.1')).toBe(true);
    expect(isLoopbackHostname('localhost')).toBe(true);
    expect(isLoopbackHostname('[::1]')).toBe(true);
    expect(isLoopbackHostname('100.64.0.1')).toBe(false);
    expect(isLoopbackHostname('mac-mini')).toBe(false);

    expect(normalizeRemoteUrl(' https://mac-mini:7718/// ')).toBe('https://mac-mini:7718');
    expect(normalizeRemoteUrl('https://center.example.com/base/')).toBe('https://center.example.com/base');
    expect(normalizeRemoteUrl('http://127.0.0.1:7718/')).toBe('http://127.0.0.1:7718');
    expect(normalizeRemoteUrl('http://localhost:7718')).toBe('http://localhost:7718');
    expect(normalizeRemoteUrl('http://[::1]:7718')).toBe('http://[::1]:7718');

    // Non-loopback plain HTTP must always be rejected.
    expect(() => normalizeRemoteUrl('http://mac-mini:7718')).toThrow(/https:\/\//);
    expect(() => normalizeRemoteUrl('http://100.64.0.1:7718')).toThrow(/https:\/\//);
    expect(() => normalizeRemoteUrl('http://192.168.1.50:7718')).toThrow(/https:\/\//);
    expect(() => normalizeRemoteUrl('')).toThrow(/Enter a remote center URL/);
    expect(() => normalizeRemoteUrl('ftp://mac-mini:7718')).toThrow(/https:\/\//);
    expect(() => normalizeRemoteUrl('https://user:pass@mac-mini:7718')).toThrow(/token field/);
  });

  it('persists remote-center.json with 0600 permissions (including certSha256), detects legacy plaintext HTTP, and clears cleanly', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sw-remote-'));
    dirs.push(dir);
    const configPath = join(dir, 'config.json');
    const fp = 'a1'.repeat(32);

    expect(readRemoteCenter(configPath)).toBeNull();
    expect(readRemoteCenterState(configPath)).toEqual({ status: 'none' });
    const saved = writeRemoteCenter(configPath, {
      url: 'https://100.64.0.1:7718/',
      token: '  secret-token-abcd  ',
      certSha256: `SHA256:${fp.toUpperCase()}`,
    });
    expect(saved).toEqual({ url: 'https://100.64.0.1:7718', token: 'secret-token-abcd', certSha256: fp });
    expect(readRemoteCenter(configPath)).toEqual(saved);
    expect(readRemoteCenterState(configPath)).toEqual({ status: 'valid', settings: saved });
    expect('token' in saved ? tokenLast4(saved.token) : null).toBe('abcd');
    expect(tokenLast4('abc')).toBeNull();

    if (process.platform !== 'win32') {
      expect(statSync(remoteConfigPath(configPath)).mode & 0o777).toBe(0o600);
    }

    // Legacy non-loopback plain HTTP file on disk must be flagged instead of silently booting local DB or making HTTP calls.
    writeFileSync(remoteConfigPath(configPath), JSON.stringify({ url: 'http://100.64.0.1:7718', token: 'legacy-tok' }), 'utf8');
    expect(readRemoteCenter(configPath)).toBeNull();
    const legacyState = readRemoteCenterState(configPath);
    expect(legacyState.status).toBe('insecure_legacy');
    if (legacyState.status === 'insecure_legacy') {
      expect(legacyState.url).toBe('http://100.64.0.1:7718');
      expect(legacyState.error).toMatch(/https:\/\//i);
    }

    // Writing a non-loopback plain HTTP config or pinning a fingerprint on plain HTTP must reject.
    expect(() => writeRemoteCenter(configPath, { url: 'http://100.64.0.1:7718', token: 'tok' })).toThrow(/https:\/\//);
    expect(() => writeRemoteCenter(configPath, { url: 'http://127.0.0.1:7718', token: 'tok', certSha256: fp })).toThrow(/https:\/\//);

    clearRemoteCenter(configPath);
    expect(readRemoteCenter(configPath)).toBeNull();
    expect(readRemoteCenterState(configPath)).toEqual({ status: 'none' });
  });

  it('encodes and parses one-click sw-pair:// codes (with TLS fingerprint) and detects primary URLs', () => {
    const fp = 'b2'.repeat(32);
    const code = encodePairingCode('https://100.111.225.68:7718/', 'secret-token-1234', fp);
    expect(code.startsWith('sw-pair://')).toBe(true);
    expect(parsePairingCode(`  ${code}  `)).toEqual({
      url: 'https://100.111.225.68:7718',
      token: 'secret-token-1234',
      certSha256: fp,
    });
    expect(resolveRemoteInput({ pairingCode: code })).toEqual({
      url: 'https://100.111.225.68:7718',
      token: 'secret-token-1234',
      certSha256: fp,
    });

    // Legacy plain-HTTP sw-pair:// payload targeting a remote IP must be rejected.
    const legacyHttpPair = 'sw-pair://' + Buffer.from(JSON.stringify({ u: 'http://100.111.225.68:7718', t: 'tok' }), 'utf8').toString('base64url');
    expect(() => parsePairingCode(legacyHttpPair)).toThrow(/https:\/\//);

    expect(() => parsePairingCode('https://100.111.225.68:7718')).toThrow(/sw-pair:\/\//);
    expect(() => parsePairingCode('sw-pair://not-json')).toThrow(/Invalid pairing code/);
    expect(detectPrimaryUrl(7718, '127.0.0.1')).toBe('http://127.0.0.1:7718');
    expect(detectPrimaryUrl(7718, '0.0.0.0')).toMatch(/^https:\/\/.+:7718$/);
  });

  it('reuses saved fallback token and TLS pin only when the target URL matches the saved center URL', () => {
    const savedFp = 'c3'.repeat(32);
    const newFp = 'd4'.repeat(32);
    const fallback = {
      fallbackUrl: 'https://100.64.0.10:7718',
      fallbackToken: 'saved-secret-token',
      fallbackCertSha256: savedFp,
    };

    // Omitting URL or supplying an equivalent normalized URL may reuse the saved token and cert pin.
    expect(resolveRemoteInput({ ...fallback })).toEqual({
      url: 'https://100.64.0.10:7718',
      token: 'saved-secret-token',
      certSha256: savedFp,
    });
    expect(resolveRemoteInput({ url: 'HTTPS://100.64.0.10:7718/', ...fallback })).toEqual({
      url: 'https://100.64.0.10:7718',
      token: 'saved-secret-token',
      certSha256: savedFp,
    });

    // Changing host, port, or path without a fresh token must refuse instead of leaking the saved token.
    for (const editedUrl of [
      'https://100.64.0.99:7718',
      'https://100.64.0.10:8888',
      'https://100.64.0.10:7718/other',
    ]) {
      expect(() => resolveRemoteInput({ url: editedUrl, ...fallback })).toThrow(/fresh bearer token/i);
      expect(() => resolveRemoteInput({ url: editedUrl, token: '   ', ...fallback })).toThrow(/fresh bearer token/i);
    }

    // Without a saved fallbackUrl, fallbackToken must never be attached to any supplied URL.
    expect(() => resolveRemoteInput({ url: 'https://100.64.0.99:7718', fallbackToken: 'saved-secret-token' })).toThrow(/Enter the user token/);

    // Providing a fresh token for a new URL must NOT inherit the old center's cert pin.
    expect(resolveRemoteInput({ url: 'https://100.64.0.99:7718/', token: 'fresh-token-9999', ...fallback })).toEqual({
      url: 'https://100.64.0.99:7718',
      token: 'fresh-token-9999',
    });
    const newCode = encodePairingCode('https://100.64.0.99:7718', 'paired-token-9999', newFp);
    expect(resolveRemoteInput({ pairingCode: newCode, ...fallback })).toEqual({
      url: 'https://100.64.0.99:7718',
      token: 'paired-token-9999',
      certSha256: newFp,
    });
  });
});

describe('remote-center HTTP & SSE bridge end-to-end', () => {
  const dirs: string[] = [];
  const centers: RunningCenter[] = [];

  afterEach(async () => {
    for (const center of centers.splice(0)) await center.stop();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  async function bootPrimaryCenter(
    primaryBridge: ReturnType<typeof createPluginRpcBridge>,
    token = 'primary-user-token-1234',
    collector?: RemoteCollectorHandlers,
  ) {
    const dir = mkdtempSync(join(tmpdir(), 'sw-primary-'));
    dirs.push(dir);
    const config: ServerConfig & { dbPath: string } = {
      port: 0,
      listen: '127.0.0.1',
      dbPath: ':memory:',
      userToken: token,
      mcpToken: 'primary-mcp-token',
      collectors: {},
    };
    const center = await startCenter({
      config,
      configDir: dir,
      webDir: join(dir, 'no-web'),
      log: () => {},
      mountExtra: (app, requireUser) => primaryBridge.mountHttp(app, requireUser, { serverId: 'srv_primary', version: '0.2.1' }, collector),
    });
    centers.push(center);
    return { center, url: `http://127.0.0.1:${center.port}`, token };
  }

  it('requires Bearer auth on /plugin-rpc/* and forwards RPCs, SSE events, and live mode switches', async () => {
    const sessionMapRpc = defineRpc({
      name: 'base.session-map',
      input: z.object({ agentId: z.string(), serverId: z.string() }),
      output: z.union([z.object({ value: z.object({ title: z.string() }) }), z.object({ reason: z.string() })]),
    });
    const writeRpc = defineRpc({
      name: 'board.write-test',
      input: z.object({ text: z.string() }),
      output: z.object({ saved: z.string() }),
    });
    const changesSub = defineSubscription({
      name: 'base.changes',
      input: z.object({}),
      event: z.union([z.literal('ready'), z.object({ kind: z.string() })]),
    });

    // Primary host (local mode)
    const primaryHost = fakeServer();
    const primaryBridge = createPluginRpcBridge(primaryHost.server, () => null);
    const primaryListeners = new Set<(event: 'ready' | { kind: string }) => Promise<void>>();

    primaryBridge.server.handle(sessionMapRpc, ({ agentId, serverId }) => ({
      value: { title: `primary:${serverId}:${agentId}` },
    }));
    primaryBridge.server.handle(writeRpc, ({ text }) => ({ saved: `primary:${text}` }));
    primaryBridge.server.handle(changesSub, (_input, ctx) => {
      const push = (event: 'ready' | { kind: string }) => ctx.push(event);
      primaryListeners.add(push);
      ctx.signal.addEventListener('abort', () => { primaryListeners.delete(push); }, { once: true });
    });

    const { url, token } = await bootPrimaryCenter(primaryBridge);

    // 1. Unauthenticated and wrong-token requests must be rejected with 401
    expect((await fetch(`${url}/plugin-rpc/ping`)).status).toBe(401);
    expect((await fetch(`${url}/plugin-rpc/invoke`, { method: 'POST', body: '{}' })).status).toBe(401);
    expect((await fetch(`${url}/plugin-rpc/events?method=base.changes`)).status).toBe(401);
    const badPing = await pingRemoteCenter({ url, token: 'wrong-token' });
    expect(badPing.ok).toBe(false);
    if (!badPing.ok) expect(badPing.error).toContain('401');

    // 2. Authenticated ping succeeds
    const goodPing = await pingRemoteCenter({ url, token });
    expect(goodPing).toEqual({ ok: true, serverId: 'srv_primary', version: '0.2.1' });

    // 3. Secondary host (starts in remote mode, later switches to local mode)
    let secondaryRemote: RemoteCenterSettings | null = { url, token };
    const secondaryHost = fakeServer();
    const secondaryBridge = createPluginRpcBridge(secondaryHost.server, () => secondaryRemote);
    const localListeners = new Set<(event: 'ready' | { kind: string }) => Promise<void>>();

    secondaryBridge.server.handle(sessionMapRpc, ({ agentId }) => ({
      value: { title: `local:${agentId}` },
    }));
    secondaryBridge.server.handle(writeRpc, ({ text }) => ({ saved: `local:${text}` }));
    secondaryBridge.server.handle(changesSub, (_input, ctx) => {
      const push = (event: 'ready' | { kind: string }) => ctx.push(event);
      localListeners.add(push);
      ctx.signal.addEventListener('abort', () => { localListeners.delete(push); }, { once: true });
    });

    // RPC calls forward to primary over HTTP
    const remoteMap = await secondaryHost.rpc.get('base.session-map')!({ agentId: 'ag_1', serverId: 'srv_gx10' }, {});
    expect(remoteMap).toEqual({ value: { title: 'primary:srv_gx10:ag_1' } });

    const remoteWrite = await secondaryHost.rpc.get('board.write-test')!({ text: 'hello' }, {});
    expect(remoteWrite).toEqual({ saved: 'primary:hello' });

    // SSE subscription forwards live events from primary
    const received: unknown[] = [];
    const subAbort = new AbortController();
    secondaryHost.sub.get('base.changes')!({}, {
      paseo: undefined as unknown as PluginSubscriptionContext['paseo'],
      signal: subAbort.signal,
      async push(event) { received.push(event); },
    });

    await waitFor(() => primaryListeners.size === 1);
    for (const send of primaryListeners) await send({ kind: 'session-map' });
    await waitFor(() => received.some(e => typeof e === 'object' && e !== null && (e as { kind?: string }).kind === 'session-map'));

    // Switching back to local mode rebinds subscription and routes RPCs locally
    secondaryRemote = null;
    secondaryBridge.notifyModeChanged();
    await waitFor(() => localListeners.size === 1 && received.includes('ready'));

    const localMap = await secondaryHost.rpc.get('base.session-map')!({ agentId: 'ag_1', serverId: 'srv_gx10' }, {});
    expect(localMap).toEqual({ value: { title: 'local:ag_1' } });

    for (const send of localListeners) await send({ kind: 'local-event' });
    await waitFor(() => received.some(e => typeof e === 'object' && e !== null && (e as { kind?: string }).kind === 'local-event'));

    subAbort.abort();
    await waitFor(() => localListeners.size === 0);
  });

  it('infers { reason } fallback dynamically from read RPC contracts and throws for write RPCs when unreachable', async () => {
    const readRpc = defineRpc({
      name: 'base.home',
      input: z.object({}),
      output: z.union([z.object({ value: z.string() }), z.object({ reason: z.string() })]),
    });
    const dynamicReadRpc = defineRpc({
      name: 'board.citation.labels',
      input: z.object({}),
      output: z.union([z.object({ value: z.record(z.string(), z.string()) }), z.object({ reason: z.string() })]),
    });
    const writeRpc = defineRpc({
      name: 'board.sync',
      input: z.object({}),
      output: z.object({ ok: z.boolean() }),
    });

    const host = fakeServer();
    const failingFetch = (async () => { throw new Error('ECONNREFUSED'); }) as unknown as typeof fetch;
    const bridge = createPluginRpcBridge(
      host.server,
      () => ({ url: 'http://127.0.0.1:1', token: 'tok' }),
      { fetcher: failingFetch },
    );
    bridge.server.handle(readRpc, () => ({ value: 'local' }));
    bridge.server.handle(dynamicReadRpc, () => ({ value: {} }));
    bridge.server.handle(writeRpc, () => ({ ok: true }));

    expect([...bridge.reasonFallbackRpcs].sort()).toEqual(['base.home', 'board.citation.labels']);
    expect(await host.rpc.get('base.home')!({}, {})).toEqual({
      reason: 'Remote center (http://127.0.0.1:1): ECONNREFUSED',
    });
    expect(await host.rpc.get('board.citation.labels')!({}, {})).toEqual({
      reason: 'Remote center (http://127.0.0.1:1): ECONNREFUSED',
    });
    await expect(host.rpc.get('board.sync')!({}, {})).rejects.toThrow(/ECONNREFUSED/);
  });

  it('respects an explicit reasonFallbackRpcs allowlist override when provided', async () => {
    const allowedRead = defineRpc({
      name: 'custom.allowed',
      input: z.object({}),
      output: z.union([z.object({ value: z.string() }), z.object({ reason: z.string() })]),
    });
    const unlistedRead = defineRpc({
      name: 'custom.unlisted',
      input: z.object({}),
      output: z.union([z.object({ value: z.string() }), z.object({ reason: z.string() })]),
    });

    const host = fakeServer();
    const failingFetch = (async () => { throw new Error('ECONNREFUSED'); }) as unknown as typeof fetch;
    const bridge = createPluginRpcBridge(
      host.server,
      () => ({ url: 'http://127.0.0.1:1', token: 'tok' }),
      { fetcher: failingFetch, reasonFallbackRpcs: new Set(['custom.allowed']) },
    );
    bridge.server.handle(allowedRead, () => ({ value: 'ok' }));
    bridge.server.handle(unlistedRead, () => ({ value: 'ok' }));

    expect(await host.rpc.get('custom.allowed')!({}, {})).toEqual({
      reason: 'Remote center (http://127.0.0.1:1): ECONNREFUSED',
    });
    await expect(host.rpc.get('custom.unlisted')!({}, {})).rejects.toThrow(/ECONNREFUSED/);
  });

  it('supportsReasonFallback accepts explicit non-empty reason unions and rejects catch-all schemas', async () => {
    const strictReasonUnion = z.union([z.object({ reason: z.string().min(1) }), z.object({ value: z.number() })]);
    const stringRecord = z.record(z.string(), z.string());
    const unknownSchema = z.unknown();
    const looseEmpty = z.looseObject({});
    const optionalReason = z.object({ reason: z.string().optional() });

    expect(supportsReasonFallback(strictReasonUnion)).toBe(true);
    expect(supportsReasonFallback(stringRecord)).toBe(false);
    expect(supportsReasonFallback(unknownSchema)).toBe(false);
    expect(supportsReasonFallback(looseEmpty)).toBe(false);
    expect(supportsReasonFallback(optionalReason)).toBe(false);

    const minReasonRpc = defineRpc({ name: 'test.min-reason', input: z.object({}), output: strictReasonUnion });
    const recordRpc = defineRpc({ name: 'test.record', input: z.object({}), output: stringRecord });
    const unknownRpc = defineRpc({ name: 'test.unknown', input: z.object({}), output: unknownSchema });
    const looseRpc = defineRpc({ name: 'test.loose', input: z.object({}), output: looseEmpty });

    const host = fakeServer();
    const failingFetch = (async () => { throw new Error('ECONNREFUSED'); }) as unknown as typeof fetch;
    const bridge = createPluginRpcBridge(
      host.server,
      () => ({ url: 'http://127.0.0.1:1', token: 'tok' }),
      { fetcher: failingFetch },
    );
    bridge.server.handle(minReasonRpc, () => ({ value: 42 }));
    bridge.server.handle(recordRpc, () => ({}));
    bridge.server.handle(unknownRpc, () => null);
    bridge.server.handle(looseRpc, () => ({}));

    expect([...bridge.reasonFallbackRpcs]).toEqual(['test.min-reason']);
    expect(await host.rpc.get('test.min-reason')!({}, {})).toEqual({
      reason: 'Remote center (http://127.0.0.1:1): ECONNREFUSED',
    });
    await expect(host.rpc.get('test.record')!({}, {})).rejects.toThrow(/ECONNREFUSED/);
    await expect(host.rpc.get('test.unknown')!({}, {})).rejects.toThrow(/ECONNREFUSED/);
    await expect(host.rpc.get('test.loose')!({}, {})).rejects.toThrow(/ECONNREFUSED/);
  });

  it('ignores pre-aborted subscription signals without leaking modeListeners or opening legs', () => {
    const changesSub = defineSubscription({
      name: 'base.changes',
      input: z.object({}),
      event: z.union([z.literal('ready'), z.object({ kind: z.string() })]),
    });

    let remote: RemoteCenterSettings | null = null;
    const fetcher = vi.fn();
    const subHandler = vi.fn();
    const push = vi.fn().mockResolvedValue(undefined);
    const host = fakeServer();
    const bridge = createPluginRpcBridge(
      host.server,
      () => remote,
      { fetcher: fetcher as unknown as typeof fetch },
    );
    bridge.server.handle(changesSub, subHandler);

    const aborted = new AbortController();
    aborted.abort();
    host.sub.get('base.changes')!({}, {
      paseo: undefined as unknown as PluginSubscriptionContext['paseo'],
      signal: aborted.signal,
      push,
    });

    bridge.notifyModeChanged();
    remote = { url: 'http://127.0.0.1:7718', token: 'tok' };
    bridge.notifyModeChanged();

    expect(subHandler).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
  });

  it('enrolls secondary hosts for auto-push or primary collection and forwards collector ops with Bearer auth', async () => {
    const primaryHost = fakeServer();
    const primaryBridge = createPluginRpcBridge(primaryHost.server, () => null);
    const collector: RemoteCollectorHandlers = {
      enroll({ serverId, label }) {
        if (serverId === 'srv_gx10') return { mode: 'collected_by_primary' };
        return { mode: 'push', sourceId: `paseo-${label}`, serverId, machine: label };
      },
      ingest(op, { payload }) {
        if (op === 'lease') return { lease_epoch: 1, expires_at: '2026-12-03T19:00:00.000Z', snapshot_rev: 0 };
        if (op === 'checkpoint') {
          const id = (payload as { agentId: string }).agentId;
          return { agent_id: id, session_key: null, checkpoint: null, state: null, last_batch_id: null };
        }
        return { released: true };
      },
    };
    const { url, token } = await bootPrimaryCenter(primaryBridge, 'primary-tok-9999', collector);

    expect((await fetch(`${url}/plugin-rpc/collector/enroll`, { method: 'POST', body: '{}' })).status).toBe(401);

    expect(await enrollRemoteCollector({ url, token }, { serverId: 'srv_gx10', label: 'gx10' }))
      .toEqual({ mode: 'collected_by_primary' });

    expect(await enrollRemoteCollector({ url, token }, { serverId: 'srv_mbp', label: 'mbp' }))
      .toEqual({ mode: 'push', sourceId: 'paseo-mbp', serverId: 'srv_mbp', machine: 'mbp' });

    const client = createRemoteCollectorClient({ url, token }, { serverId: 'srv_mbp', label: 'mbp' });
    expect(await client.lease({ source_id: 'paseo-mbp', instance_id: 'writer-mbp-01', server_id: 'srv_mbp', collector_version: '0.2.1' }))
      .toEqual({ lease_epoch: 1, expires_at: '2026-12-03T19:00:00.000Z', snapshot_rev: 0 });
    expect(await client.checkpoint('ag_mbp_1'))
      .toEqual({ agent_id: 'ag_mbp_1', session_key: null, checkpoint: null, state: null, last_batch_id: null });
    expect(await client.releaseLease({ source_id: 'paseo-mbp', instance_id: 'writer-mbp-01', lease_epoch: 1 }))
      .toEqual({ released: true });
  });

  it('serves HTTPS with a self-signed TLS cert, pins SHA-256 on RPC/SSE/collector, and blocks mismatches before sending headers', async () => {
    const pingRpc = defineRpc({
      name: 'base.echo',
      input: z.object({ msg: z.string() }),
      output: z.object({ echoed: z.string() }),
    });
    const changesSub = defineSubscription({
      name: 'base.changes',
      input: z.object({}),
      event: z.union([z.literal('ready'), z.object({ kind: z.string() })]),
    });

    const primaryHost = fakeServer();
    const primaryBridge = createPluginRpcBridge(primaryHost.server, () => null);
    const primaryListeners = new Set<(event: 'ready' | { kind: string }) => Promise<void>>();
    primaryBridge.server.handle(pingRpc, ({ msg }) => ({ echoed: `https:${msg}` }));
    primaryBridge.server.handle(changesSub, (_input, ctx) => {
      const push = (event: 'ready' | { kind: string }) => ctx.push(event);
      primaryListeners.add(push);
      ctx.signal.addEventListener('abort', () => { primaryListeners.delete(push); }, { once: true });
    });

    const collector: RemoteCollectorHandlers = {
      enroll({ serverId, label }) {
        return { mode: 'push', sourceId: `paseo-${label}`, serverId, machine: label };
      },
      ingest() {
        return { released: true };
      },
    };

    const dir = mkdtempSync(join(tmpdir(), 'sw-https-primary-'));
    dirs.push(dir);
    const tls = ensureCenterTls(dir);
    let requestsSeen = 0;

    const config: ServerConfig & { dbPath: string } = {
      port: 0,
      listen: '127.0.0.1',
      dbPath: ':memory:',
      userToken: 'https-primary-token-7777',
      mcpToken: 'https-primary-mcp-token',
      collectors: {},
    };
    const center = await startCenter({
      config,
      configDir: dir,
      webDir: join(dir, 'no-web'),
      log: () => {},
      tls,
      mountExtra: (app, requireUser) => {
        app.use('/plugin-rpc/*', async (_c, next) => {
          requestsSeen += 1;
          await next();
        });
        primaryBridge.mountHttp(app, requireUser, { serverId: 'srv_https', version: '0.2.13' }, collector);
      },
    });
    centers.push(center);

    expect(center.protocol).toBe('https');
    expect(center.tlsFingerprintSha256).toBe(tls.fingerprintSha256);

    const httpsUrl = `https://127.0.0.1:${center.port}`;
    const token = 'https-primary-token-7777';

    // 1. Wrong TLS fingerprint must abort inside the TLS handshake BEFORE any HTTP request or bearer token reaches the server.
    const wrongPin = tls.fingerprintSha256.startsWith('0') ? '1'.repeat(64) : '0'.repeat(64);
    const badPinPing = await pingRemoteCenter({ url: httpsUrl, token, certSha256: wrongPin });
    expect(badPinPing.ok).toBe(false);
    if (!badPinPing.ok) expect(badPinPing.error).toMatch(/fingerprint mismatch/i);
    expect(requestsSeen).toBe(0);

    // 2. Self-signed HTTPS without a fingerprint must fail standard TLS verification (never silently trust self-signed certs).
    const unpinnedPing = await pingRemoteCenter({ url: httpsUrl, token });
    expect(unpinnedPing.ok).toBe(false);
    expect(requestsSeen).toBe(0);

    // 3. Non-loopback plain HTTP must be rejected locally without making any outbound request.
    const fakeFetch = vi.fn();
    const httpReject = await pingRemoteCenter({ url: 'http://100.64.1.2:7718', token }, fakeFetch as unknown as typeof fetch);
    expect(httpReject.ok).toBe(false);
    if (!httpReject.ok) expect(httpReject.error).toMatch(/https:\/\//);
    expect(fakeFetch).not.toHaveBeenCalled();

    // 4. Matching pinned SHA-256 succeeds end-to-end across ping, RPC, SSE subscription, and collector push.
    const pinnedRemote: RemoteCenterSettings = { url: httpsUrl, token, certSha256: tls.fingerprintSha256 };
    expect(await pingRemoteCenter(pinnedRemote)).toEqual({ ok: true, serverId: 'srv_https', version: '0.2.13' });
    expect(requestsSeen).toBe(1);

    const secondaryHost = fakeServer();
    const secondaryBridge = createPluginRpcBridge(secondaryHost.server, () => pinnedRemote);
    secondaryBridge.server.handle(pingRpc, () => ({ echoed: 'local' }));
    secondaryBridge.server.handle(changesSub, () => {});

    expect(await secondaryHost.rpc.get('base.echo')!({ msg: 'pinned' }, {})).toEqual({ echoed: 'https:pinned' });

    const received: unknown[] = [];
    const subAbort = new AbortController();
    secondaryHost.sub.get('base.changes')!({}, {
      paseo: undefined as unknown as PluginSubscriptionContext['paseo'],
      signal: subAbort.signal,
      async push(event) { received.push(event); },
    });
    await waitFor(() => primaryListeners.size === 1);
    for (const send of primaryListeners) await send({ kind: 'https-sse' });
    await waitFor(() => received.some(e => typeof e === 'object' && e !== null && (e as { kind?: string }).kind === 'https-sse'));
    subAbort.abort();
    await waitFor(() => primaryListeners.size === 0);

    expect(await enrollRemoteCollector(pinnedRemote, { serverId: 'srv_laptop', label: 'laptop' }))
      .toEqual({ mode: 'push', sourceId: 'paseo-laptop', serverId: 'srv_laptop', machine: 'laptop' });
    const collectorClient = createRemoteCollectorClient(pinnedRemote, { serverId: 'srv_laptop', label: 'laptop' });
    expect(await collectorClient.releaseLease({ source_id: 'paseo-laptop', instance_id: 'w1', lease_epoch: 1 }))
      .toEqual({ released: true });
  });
});

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error('Timed out waiting for condition');
}
