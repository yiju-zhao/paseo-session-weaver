import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { startCenter, type CenterOptions, type RunningCenter } from '../../src/server/center.ts';
import { config as fixtureConfig } from '../../tests/helpers/center.ts';
import { CenterRuntime } from '../server/center-runtime.ts';
import { DatabaseProblem, openPluginDatabase } from '../server/database.ts';
import {
  encodePairingCode, isPaseoHostRemote, parsePairingCode, readRemoteCenter, remoteConfigPath, remoteTargetUrl,
  type RemoteCenterSettings, type RemotePingResult,
} from '../server/remote-center.ts';

describe('CenterRuntime lifecycle and Host/Client mode transitions', () => {
  const dirs: string[] = [];
  const runtimes: CenterRuntime[] = [];

  afterEach(async () => {
    for (const runtime of runtimes.splice(0)) await runtime.stop();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function createFixture(overrides?: {
    pingResult?: (url: string, token: string) => RemotePingResult | Promise<RemotePingResult>;
    openDatabase?: typeof openPluginDatabase;
    remoteCollectionMode?: () => 'push' | 'collected_by_primary' | 'pending';
    startCenter?: (opts: CenterOptions) => Promise<RunningCenter>;
    onBeforeStopLocal?: () => Promise<(() => void) | void>;
  }) {
    const dir = mkdtempSync(join(tmpdir(), 'center-runtime-'));
    dirs.push(dir);
    const daemonHome = join(dir, 'daemon');
    const configDir = join(dir, 'config');
    const stateRoot = join(dir, 'state');
    const dataDir = join(dir, 'data');
    mkdirSync(daemonHome, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    mkdirSync(stateRoot, { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    const configPath = join(configDir, 'config.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        ...fixtureConfig,
        listen: '127.0.0.1',
        collectors: {},
        dbPath: join(dataDir, 'center.db'),
        understanding: { enabled: false },
      }, null, 2) + '\n',
    );

    const onBeforeStopLocal = vi.fn(async () => overrides?.onBeforeStopLocal?.());
    const onModeChanged = vi.fn();
    const onRefreshCollectors = vi.fn();
    const startCalls: Array<{ listen: string | undefined; hasTls: boolean; fresh?: boolean }> = [];
    const pingCalls: Array<{ url: string; token: string; certSha256?: string; transport?: 'https' | 'paseo-host'; serverId?: string }> = [];

    const runtime = new CenterRuntime({
      paths: { daemonHome, configPath, stateRoot },
      webDir: dir,
      log: () => {},
      upstream: undefined,
      paseoHostSelection: () => ({ selected: [], total: 1 }),
      paseoRunner: async () => ({ ok: false, kind: 'other', message: 'unused', durationMs: 0 }),
      claudeModels: async () => [],
      paseoModels: async () => [],
      mountExtra: () => {},
      getRemoteCollectionMode: overrides?.remoteCollectionMode ?? (() => 'pending'),
      onBeforeStopLocal,
      onModeChanged,
      onRefreshCollectors,
      startCenter: async (opts: CenterOptions): Promise<RunningCenter> => {
        startCalls.push({ listen: opts.config.listen, hasTls: Boolean(opts.tls) });
        if (overrides?.startCenter) return overrides.startCenter(opts);
        return startCenter({ ...opts, config: { ...opts.config, port: 0 } });
      },
      openPluginDatabase: overrides?.openDatabase ?? openPluginDatabase,
      pingRemoteCenter: async (remote) => {
        if (isPaseoHostRemote(remote)) {
          pingCalls.push({ url: remoteTargetUrl(remote), token: '', transport: 'paseo-host', serverId: remote.serverId });
          if (overrides?.pingResult) return overrides.pingResult(remoteTargetUrl(remote), '');
          return { ok: true, serverId: remote.serverId, version: '0.3.0', pluginId: remote.pluginId ?? 'task-manager' };
        }
        pingCalls.push({ url: remote.url, token: remote.token, ...(remote.certSha256 ? { certSha256: remote.certSha256 } : {}) });
        if (overrides?.pingResult) return overrides.pingResult(remote.url, remote.token);
        return { ok: true, serverId: 'srv_primary_remote', version: '0.2.2' };
      },
    });
    runtimes.push(runtime);

    return {
      dir,
      configPath,
      runtime,
      onBeforeStopLocal,
      onModeChanged,
      onRefreshCollectors,
      startCalls,
      pingCalls,
    };
  }

  it('boots locally, notifies ready listeners, and switches cleanly between Client Mode (save) and Host Mode (clear)', async () => {
    let collectionMode: 'push' | 'collected_by_primary' | 'pending' = 'push';
    const fx = createFixture({ remoteCollectionMode: () => collectionMode });
    const readySpy = vi.fn();
    fx.runtime.reads().whenReady(readySpy);

    await fx.runtime.boot();
    expect(readySpy).toHaveBeenCalledOnce();
    expect(fx.runtime.isRemoteMode).toBe(false);
    expect(fx.runtime.currentCenter()).toBeDefined();

    const localStatus = await fx.runtime.status({});
    expect(localStatus).toMatchObject({ running: true, mode: 'local', canStartFresh: false, reason: '' });

    // Switch to Client Mode via pairing code (with pinned TLS fingerprint)
    const fp = 'a1'.repeat(32);
    const pairingCode = encodePairingCode('https://100.64.1.2:7718', 'remote-secret-9999', fp);
    const saved = await fx.runtime.configureRemote({ action: 'save', pairingCode });
    expect(saved).toMatchObject({
      mode: 'remote',
      remoteUrl: 'https://100.64.1.2:7718',
      hasRemoteToken: true,
      remoteTokenLast4: '9999',
      remoteCertPinned: true,
      remoteConnected: true,
      remoteServerId: 'srv_primary_remote',
      remoteCollectionMode: 'push',
    });
    expect(fx.runtime.isRemoteMode).toBe(true);
    expect(fx.runtime.currentCenter()).toBeUndefined();
    expect(readRemoteCenter(fx.configPath)).toEqual({ url: 'https://100.64.1.2:7718', token: 'remote-secret-9999', certSha256: fp });
    expect(fx.onBeforeStopLocal).toHaveBeenCalledTimes(1);
    expect(fx.onModeChanged).toHaveBeenCalledTimes(1);
    expect(fx.onRefreshCollectors).toHaveBeenCalledTimes(1);

    const remoteStatus = await fx.runtime.status({});
    expect(remoteStatus).toMatchObject({
      mode: 'remote',
      running: true,
      remoteUrl: 'https://100.64.1.2:7718',
      remoteConnected: true,
      remoteServerId: 'srv_primary_remote',
    });

    // Switch back to local Host Mode via clear
    collectionMode = 'pending';
    const cleared = await fx.runtime.configureRemote({ action: 'clear' });
    expect(cleared).toMatchObject({
      mode: 'local',
      remoteUrl: '',
      hasRemoteToken: false,
      remoteConnected: false,
      remoteServerId: null,
    });
    expect(fx.runtime.isRemoteMode).toBe(false);
    expect(fx.runtime.currentCenter()).toBeDefined();
    expect(readRemoteCenter(fx.configPath)).toBeNull();
    expect(fx.onBeforeStopLocal).toHaveBeenCalledTimes(2);
    expect(fx.onModeChanged).toHaveBeenCalledTimes(2);
    expect(fx.onRefreshCollectors).toHaveBeenCalledTimes(2);
    expect(fx.startCalls).toHaveLength(2);
  });

  it('validates remote connectivity via test without mutating persisted state or stopping the local center', async () => {
    const fx = createFixture({
      pingResult: (_url, token) =>
        token === 'good-token'
          ? { ok: true, serverId: 'srv_peer', version: '0.2.2' }
          : { ok: false, error: 'Authentication failed (HTTP 401).' },
    });
    await fx.runtime.boot();
    const originalCenter = fx.runtime.currentCenter();
    expect(originalCenter).toBeDefined();

    const okTest = await fx.runtime.configureRemote({
      action: 'test',
      url: 'https://100.64.0.10:7718/',
      token: 'good-token',
    });
    expect(okTest).toMatchObject({
      mode: 'local',
      remoteConnected: true,
      remoteServerId: 'srv_peer',
      remoteError: '',
    });

    const badTest = await fx.runtime.configureRemote({
      action: 'test',
      url: 'https://100.64.0.10:7718/',
      token: 'wrong-token',
    });
    expect(badTest).toMatchObject({
      mode: 'local',
      remoteConnected: false,
      remoteServerId: null,
      remoteError: 'Authentication failed (HTTP 401).',
    });

    // Persisted config, active mode, and running local center must all remain untouched.
    expect(readRemoteCenter(fx.configPath)).toBeNull();
    expect(fx.runtime.isRemoteMode).toBe(false);
    expect(fx.runtime.currentCenter()).toBe(originalCenter);
    expect(fx.onBeforeStopLocal).not.toHaveBeenCalled();
    expect(fx.onModeChanged).not.toHaveBeenCalled();
  });

  it('preserves local Host Mode when save fails remote ping verification', async () => {
    const fx = createFixture({
      pingResult: () => ({ ok: false, error: 'Could not reach https://100.64.0.99:7718: ECONNREFUSED' }),
    });
    await fx.runtime.boot();
    const originalCenter = fx.runtime.currentCenter();
    expect(originalCenter).toBeDefined();

    await expect(
      fx.runtime.configureRemote({ action: 'save', url: 'https://100.64.0.99:7718', token: 'tok-abcd' }),
    ).rejects.toThrow(/ECONNREFUSED/);

    expect(fx.runtime.isRemoteMode).toBe(false);
    expect(fx.runtime.currentCenter()).toBe(originalCenter);
    expect(readRemoteCenter(fx.configPath)).toBeNull();
    expect(fx.onBeforeStopLocal).not.toHaveBeenCalled();
  });

  it('never sends the saved bearer token to a different remote URL on test or save', async () => {
    const pingCalls: Array<{ url: string; token: string }> = [];
    const fx = createFixture({
      pingResult: (url, token) => {
        pingCalls.push({ url, token });
        return { ok: true, serverId: 'srv_target', version: '0.2.6' };
      },
    });
    await fx.runtime.boot();
    await fx.runtime.configureRemote({
      action: 'save',
      url: 'https://100.64.0.10:7718',
      token: 'saved-old-token',
    });
    pingCalls.length = 0;

    // Editing the URL while leaving the token blank must fail before any network ping.
    await expect(
      fx.runtime.configureRemote({ action: 'test', url: 'https://100.64.0.99:7718' }),
    ).rejects.toThrow(/fresh bearer token/i);
    await expect(
      fx.runtime.configureRemote({ action: 'save', url: 'https://100.64.0.99:7718', token: '' }),
    ).rejects.toThrow(/fresh bearer token/i);
    expect(pingCalls).toEqual([]);
    expect(readRemoteCenter(fx.configPath)).toEqual({ url: 'https://100.64.0.10:7718', token: 'saved-old-token' });

    // Re-testing the exact same normalized URL may reuse the saved token.
    const sameUrlTest = await fx.runtime.configureRemote({ action: 'test', url: 'https://100.64.0.10:7718/' });
    expect(sameUrlTest.remoteConnected).toBe(true);
    expect(pingCalls).toEqual([{ url: 'https://100.64.0.10:7718', token: 'saved-old-token' }]);

    // Testing a new URL with a fresh token uses only the new token.
    const newUrlTest = await fx.runtime.configureRemote({
      action: 'test',
      url: 'https://100.64.0.99:7718',
      token: 'fresh-new-token',
    });
    expect(newUrlTest.remoteConnected).toBe(true);
    expect(pingCalls.at(-1)).toEqual({ url: 'https://100.64.0.99:7718', token: 'fresh-new-token' });
  });

  it('updates listen mode in config.json via set_network, enables HTTPS + TLS pin on 0.0.0.0, and blocks set_network in remote mode', async () => {
    const fx = createFixture();
    await fx.runtime.boot();
    expect(fx.startCalls).toEqual([{ listen: '127.0.0.1', hasTls: false }]);
    expect(fx.runtime.currentCenter()?.protocol).toBe('http');

    const opened = await fx.runtime.configureRemote({ action: 'set_network', allowNetwork: true });
    expect(opened.localListen).toBe('0.0.0.0');
    expect(opened.localCertFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(opened.suggestedLocalUrl).toMatch(/^https:\/\//);
    expect(fx.runtime.currentCenter()?.protocol).toBe('https');
    const savedConfig = JSON.parse(readFileSync(fx.configPath, 'utf8')) as { listen: string };
    expect(savedConfig.listen).toBe('0.0.0.0');
    expect(fx.startCalls).toEqual([
      { listen: '127.0.0.1', hasTls: false },
      { listen: '0.0.0.0', hasTls: true },
    ]);
    expect(fx.onBeforeStopLocal).toHaveBeenCalledTimes(1);
    expect(fx.onRefreshCollectors).toHaveBeenCalledTimes(1);
    expect(fx.onModeChanged).toHaveBeenCalledTimes(1);

    // Reveal token and pairing code only on explicit reveal actions; pairing code embeds https:// + certSha256.
    const hidden = await fx.runtime.configureRemote({ action: 'get' });
    expect(hidden.localToken).toBeUndefined();
    expect(hidden.pairingCode).toBeUndefined();

    const revealedToken = await fx.runtime.configureRemote({ action: 'reveal_local_token' });
    expect(revealedToken.localToken).toBe(fixtureConfig.userToken);

    const revealedPairing = await fx.runtime.configureRemote({ action: 'reveal_pairing' });
    expect(revealedPairing.pairingCode?.startsWith('sw-pair://')).toBe(true);
    const parsedPairing = parsePairingCode(revealedPairing.pairingCode!);
    expect(parsedPairing.url).toMatch(/^https:\/\//);
    expect(parsedPairing.token).toBe(fixtureConfig.userToken);
    expect(parsedPairing.certSha256).toBe(opened.localCertFingerprint);

    // Switch to remote mode -> set_network must reject
    await fx.runtime.configureRemote({ action: 'save', url: 'https://100.64.2.2:7718', token: 'tok-5555' });
    await expect(fx.runtime.configureRemote({ action: 'set_network', allowNetwork: false })).rejects.toThrow(/Switch back to local center/);
  });

  it('surfaces DatabaseProblem canStartFresh and recovers on fresh boot action', async () => {
    let attempts = 0;
    const fx = createFixture({
      openDatabase: (paths, path, fresh) => {
        attempts += 1;
        if (!fresh) {
          throw new DatabaseProblem('Database missing: original DB moved.', true);
        }
        return openPluginDatabase(paths, path, fresh);
      },
    });

    await fx.runtime.boot();
    expect(attempts).toBe(1);
    expect(await fx.runtime.status({})).toMatchObject({
      running: false,
      canStartFresh: true,
      reason: 'Database missing: original DB moved.',
    });
    expect(await fx.runtime.reads().center()).toEqual({ reason: 'Database missing: original DB moved.' });

    const recovered = await fx.runtime.status({ action: 'fresh' });
    expect(attempts).toBe(2);
    expect(recovered).toMatchObject({ running: true, canStartFresh: false, reason: '' });
    expect(existsSync(join(fx.dir, 'data', 'center.db'))).toBe(true);
  });

  it('serializes overlapping save and clear transitions and returns storageUsage only in local mode', async () => {
    const fx = createFixture();
    await fx.runtime.boot();
    expect(await fx.runtime.storageUsage({})).toBeNull();

    fx.runtime.setToolLimit(1024 * 1024, true);
    expect(await fx.runtime.storageUsage({})).toMatchObject({ used: 0 });

    // Launch save and clear back-to-back without awaiting save first: clear runs strictly after save completes.
    const savePromise = fx.runtime.configureRemote({ action: 'save', url: 'https://100.64.5.5:7718', token: 'tok-7777' });
    const clearPromise = fx.runtime.configureRemote({ action: 'clear' });
    const [saved, cleared] = await Promise.all([savePromise, clearPromise]);

    expect(saved.mode).toBe('remote');
    expect(cleared.mode).toBe('local');
    expect(fx.runtime.isRemoteMode).toBe(false);
    expect(fx.runtime.currentCenter()).toBeDefined();
    expect(readRemoteCenter(fx.configPath)).toBeNull();
    expect(await fx.runtime.storageUsage({})).toMatchObject({ used: 0 });

    await fx.runtime.configureRemote({ action: 'save', url: 'https://100.64.5.5:7718', token: 'tok-7777' });
    expect(await fx.runtime.storageUsage({})).toBeNull();
  });

  it('ignores stale checkRemote pings after switching targets or clearing to local mode, and requires matching token on test', async () => {
    const slowA = Promise.withResolvers<RemotePingResult>();
    const slowB = Promise.withResolvers<RemotePingResult>();
    let holdA = false;
    let holdB = false;

    const fx = createFixture({
      pingResult: async (url, token) => {
        if (url === 'https://100.64.1.1:7718' && token === 'tok-aaaa') {
          if (holdA) return slowA.promise;
          return { ok: true, serverId: 'srv_A', version: '0.2.2' };
        }
        if (url === 'https://100.64.2.2:7718' && token === 'tok-bbbb') {
          if (holdB) return slowB.promise;
          return { ok: true, serverId: 'srv_B', version: '0.2.2' };
        }
        return { ok: false, error: 'Authentication failed (HTTP 401).' };
      },
    });

    await fx.runtime.configureRemote({ action: 'save', url: 'https://100.64.1.1:7718', token: 'tok-aaaa' });
    expect(await fx.runtime.status({})).toMatchObject({
      mode: 'remote',
      running: true,
      remoteConnected: true,
      remoteServerId: 'srv_A',
    });

    // 1. Slow checkRemote on Target A races with saving Target B
    holdA = true;
    const staleCheckA = fx.runtime.checkRemote();
    await fx.runtime.configureRemote({ action: 'save', url: 'https://100.64.2.2:7718', token: 'tok-bbbb' });
    slowA.resolve({ ok: false, error: 'Target A timed out' });
    expect(await staleCheckA).toBe(false);
    expect(await fx.runtime.status({})).toMatchObject({
      mode: 'remote',
      running: true,
      remoteUrl: 'https://100.64.2.2:7718',
      remoteConnected: true,
      remoteServerId: 'srv_B',
      reason: '',
    });

    // 2. Testing Target B's URL with a different (wrong) token must not clobber live Target B connection state
    const wrongTokenTest = await fx.runtime.configureRemote({
      action: 'test',
      url: 'https://100.64.2.2:7718',
      token: 'tok-wrong',
    });
    expect(wrongTokenTest).toMatchObject({
      mode: 'remote',
      remoteConnected: false,
      remoteServerId: null,
      remoteError: 'Authentication failed (HTTP 401).',
    });
    expect(await fx.runtime.status({})).toMatchObject({
      mode: 'remote',
      running: true,
      remoteUrl: 'https://100.64.2.2:7718',
      remoteConnected: true,
      remoteServerId: 'srv_B',
      reason: '',
    });

    // 3. Slow checkRemote on Target B races with clear (switching back to local mode)
    holdB = true;
    const staleCheckB = fx.runtime.checkRemote();
    await fx.runtime.configureRemote({ action: 'clear' });
    slowB.resolve({ ok: true, serverId: 'srv_stale_B', version: '0.2.2' });
    expect(await staleCheckB).toBe(false);
    expect(fx.runtime.isRemoteMode).toBe(false);
    expect(await fx.runtime.status({})).toMatchObject({
      mode: 'local',
      running: true,
      remoteConnected: false,
      remoteServerId: null,
    });
    expect(await fx.runtime.configureRemote({ action: 'get' })).toMatchObject({
      mode: 'local',
      remoteConnected: false,
      remoteServerId: null,
      remoteError: '',
    });
  });

  it('parks legacy plain-HTTP remote-center.json offline without booting a local DB or sending tokens over HTTP', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'center-runtime-legacy-'));
    dirs.push(dir);
    const daemonHome = join(dir, 'daemon');
    const configDir = join(dir, 'config');
    const stateRoot = join(dir, 'state');
    const dataDir = join(dir, 'data');
    mkdirSync(daemonHome, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    mkdirSync(stateRoot, { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    const configPath = join(configDir, 'config.json');
    writeFileSync(configPath, JSON.stringify({ ...fixtureConfig, listen: '127.0.0.1', collectors: {}, dbPath: join(dataDir, 'center.db'), understanding: { enabled: false } }) + '\n');
    writeFileSync(remoteConfigPath(configPath), JSON.stringify({ url: 'http://100.64.1.2:7718', token: 'legacy-secret' }) + '\n');

    const startCenterSpy = vi.fn(async (opts: CenterOptions) => startCenter({ ...opts, config: { ...opts.config, port: 0 } }));
    const pingSpy = vi.fn(async () => ({ ok: true as const, serverId: 'srv_https', version: '0.2.13' }));

    const runtime = new CenterRuntime({
      paths: { daemonHome, configPath, stateRoot },
      webDir: dir,
      log: () => {},
      upstream: undefined,
      paseoHostSelection: () => ({ selected: [], total: 1 }),
      paseoRunner: async () => ({ ok: false, kind: 'other', message: 'unused', durationMs: 0 }),
      claudeModels: async () => [],
      paseoModels: async () => [],
      mountExtra: () => {},
      getRemoteCollectionMode: () => 'pending',
      onBeforeStopLocal: async () => undefined,
      onModeChanged: () => {},
      onRefreshCollectors: () => {},
      startCenter: startCenterSpy,
      pingRemoteCenter: pingSpy,
    });
    runtimes.push(runtime);

    runtime.start();
    expect(runtime.isRemoteMode).toBe(true);
    expect(runtime.remoteCenter).toBeNull();
    expect(startCenterSpy).not.toHaveBeenCalled();
    expect(pingSpy).not.toHaveBeenCalled();

    const status = await runtime.status({});
    expect(status).toMatchObject({
      mode: 'remote',
      running: false,
      remoteUrl: 'http://100.64.1.2:7718',
      remoteConnected: false,
    });
    expect(status.reason).toMatch(/https:\/\//i);

    const snapshot = await runtime.configureRemote({ action: 'get' });
    expect(snapshot).toMatchObject({
      mode: 'remote',
      remoteUrl: 'http://100.64.1.2:7718',
      remoteConnected: false,
    });
    expect(snapshot.remoteError).toMatch(/https:\/\//i);
    expect(startCenterSpy).not.toHaveBeenCalled();
    expect(pingSpy).not.toHaveBeenCalled();

    // Upgrading via a fresh HTTPS pairing code recovers cleanly.
    const fp = 'e5'.repeat(32);
    const upgraded = await runtime.configureRemote({
      action: 'save',
      pairingCode: encodePairingCode('https://100.64.1.2:7718', 'fresh-https-token', fp),
    });
    expect(upgraded).toMatchObject({
      mode: 'remote',
      remoteUrl: 'https://100.64.1.2:7718',
      remoteCertPinned: true,
      remoteConnected: true,
      remoteError: '',
    });
    expect(pingSpy).toHaveBeenCalledTimes(1);
    expect(startCenterSpy).not.toHaveBeenCalled();
  });

  it('stops a concurrently booted local center without leaking when switchToRemote wins the race', async () => {
    const bootEntered = Promise.withResolvers<void>();
    const releaseBoot = Promise.withResolvers<void>();
    const beforeStopEntered = Promise.withResolvers<void>();
    const timeline: string[] = [];
    let stopSpy: ReturnType<typeof vi.spyOn> | undefined;

    const fx = createFixture({
      startCenter: async (opts) => {
        bootEntered.resolve();
        await releaseBoot.promise;
        const running = await startCenter({ ...opts, config: { ...opts.config, port: 0 } });
        const origStop = running.stop.bind(running);
        stopSpy = vi.spyOn(running, 'stop').mockImplementation(async () => {
          timeline.push('center.stop');
          await origStop();
        });
        return running;
      },
      onBeforeStopLocal: async () => {
        timeline.push('beforeStop');
        beforeStopEntered.resolve();
        return () => {
          timeline.push('release');
        };
      },
    });
    fx.onModeChanged.mockImplementation(() => { timeline.push('modeChanged'); });
    fx.onRefreshCollectors.mockImplementation(() => { timeline.push('refreshCollectors'); });

    const readySpy = vi.fn();
    fx.runtime.reads().whenReady(readySpy);

    const bootPromise = fx.runtime.boot();
    await bootEntered.promise;

    const savePromise = fx.runtime.configureRemote({
      action: 'save',
      url: 'https://100.64.9.9:7718',
      token: 'tok-9999',
    });
    await beforeStopEntered.promise;

    // During teardown, local center handles must immediately appear unavailable.
    expect(fx.runtime.currentLocalCenter()).toBeNull();
    expect(await fx.runtime.waitForLocalCenter()).toBeNull();

    releaseBoot.resolve();
    const [, saved] = await Promise.all([bootPromise, savePromise]);

    expect(saved).toMatchObject({
      mode: 'remote',
      remoteUrl: 'https://100.64.9.9:7718',
      remoteConnected: true,
    });
    expect(stopSpy).toHaveBeenCalledOnce();
    expect(readySpy).not.toHaveBeenCalled();
    expect(fx.runtime.isRemoteMode).toBe(true);
    expect(fx.runtime.currentCenter()).toBeUndefined();
    expect(timeline).toEqual(['beforeStop', 'center.stop', 'modeChanged', 'release', 'refreshCollectors']);
  });

  it('switches to paseo-host Client Mode, persists discovered pluginId, and releases the route on switch back to Host Mode', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'center-runtime-paseo-host-'));
    dirs.push(dir);
    const daemonHome = join(dir, 'daemon');
    const configDir = join(dir, 'config');
    const stateRoot = join(dir, 'state');
    const dataDir = join(dir, 'data');
    mkdirSync(daemonHome, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    mkdirSync(stateRoot, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    const configPath = join(configDir, 'config.json');
    writeFileSync(configPath, JSON.stringify({
      ...fixtureConfig,
      listen: '127.0.0.1',
      collectors: {},
      dbPath: join(dataDir, 'center.db'),
      understanding: { enabled: false },
    }, null, 2) + '\n');

    const releaseActive = vi.fn(async () => {});
    const pingSpy = vi.fn(async (target: RemoteCenterSettings, opts?: { ephemeral?: boolean }) => ({
      ok: true as const,
      serverId: isPaseoHostRemote(target) ? target.serverId : 'srv_https',
      version: '0.3.0',
      pluginId: 'paseo-task-manager',
      ...(opts ? {} : {}),
    }));

    const runtime = new CenterRuntime({
      paths: { daemonHome, configPath, stateRoot },
      daemonServerId: 'srv_laptop',
      webDir: dir,
      log: () => {},
      upstream: undefined,
      paseoHostSelection: () => ({ selected: [], total: 1 }),
      paseoRunner: async () => ({ ok: false, kind: 'other', message: 'unused', durationMs: 0 }),
      claudeModels: async () => [],
      paseoModels: async () => [],
      mountExtra: () => {},
      getRemoteCollectionMode: () => 'push',
      onBeforeStopLocal: async () => {},
      onModeChanged: () => {},
      onRefreshCollectors: () => {},
      paseoHost: {
        ping: pingSpy,
        invoke: vi.fn(),
        subscribe: vi.fn(),
        enrollCollector: vi.fn(),
        createCollectorClient: vi.fn(),
        releaseActive,
        close: vi.fn(async () => {}),
      },
      startCenter: async (opts) => startCenter({ ...opts, config: { ...opts.config, port: 0 } }),
    });
    runtimes.push(runtime);
    await runtime.boot();

    // Reject self-connect.
    await expect(runtime.configureRemote({
      action: 'save',
      transport: 'paseo-host',
      hostServerId: 'srv_laptop',
    })).rejects.toThrow(/itself/);

    // Save paired Paseo host target; discovered pluginId is persisted.
    const saved = await runtime.configureRemote({
      action: 'save',
      transport: 'paseo-host',
      hostServerId: 'srv_relay_primary',
      hostLabel: 'Relay Primary',
    });
    expect(saved).toMatchObject({
      mode: 'remote',
      remoteTransport: 'paseo-host',
      remoteUrl: 'paseo://srv_relay_primary',
      remoteHostLabel: 'Relay Primary',
      remotePluginId: 'paseo-task-manager',
      hasRemoteToken: false,
      remoteConnected: true,
      remoteServerId: 'srv_relay_primary',
    });
    expect(readRemoteCenter(configPath)).toEqual({
      transport: 'paseo-host',
      serverId: 'srv_relay_primary',
      label: 'Relay Primary',
      pluginId: 'paseo-task-manager',
    });
    expect(await runtime.status({})).toMatchObject({
      mode: 'remote',
      remoteTransport: 'paseo-host',
      remoteHostLabel: 'Relay Primary',
      remoteServerId: 'srv_relay_primary',
      running: true,
    });

    // Draft test against another host uses ephemeral ping.
    await runtime.configureRemote({
      action: 'test',
      transport: 'paseo-host',
      hostServerId: 'srv_other',
    });
    expect(pingSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ transport: 'paseo-host', serverId: 'srv_other' }),
      { ephemeral: true },
    );

    // Switch back to local releases active routed client.
    await runtime.configureRemote({ action: 'clear' });
    expect(releaseActive).toHaveBeenCalledWith();
    expect(runtime.isRemoteMode).toBe(false);
  });
});
