import { chmodSync, existsSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import type { RpcInput, RpcOutput } from '@getpaseo/plugin';

import { defaultDeps, type DomainDeps } from '../../src/domain/types.ts';
import { startCenter, type RunningCenter } from '../../src/server/center.ts';
import type { AppOptions } from '../../src/server/http.ts';
import { ensureCenterTls } from '../../src/server/tls.ts';
import { ToolStorage } from '../../src/server/tool-storage.ts';
import type { CatalogModel } from '../../src/shared/model-settings.ts';
import type { LlmRunner } from '../../src/understand/llm.ts';
import { disabledActivity, type SchedulerActivity } from '../../src/understand/scheduler.ts';
import { hasPendingTurnHeaders } from '../../src/understand/turn-headers.ts';
import {
  centerStatus, remoteCenterConfig, settings, storageState,
} from '../shared/settings.ts';
import { writeFileAtomic } from './collector/state-store.ts';
import { DatabaseProblem, openPluginDatabase, pluginConfig } from './database.ts';
import {
  clearRemoteCenter, detectPrimaryUrl, encodePairingCode, isLoopbackHostname, isPaseoHostRemote, pingRemoteCenter,
  readRemoteCenterState, remoteTargetLabel, remoteTargetUrl, resolveRemoteInput, sameRemoteSettings, tokenLast4,
  writeRemoteCenter, type RemoteCenterSettings, type RemotePingResult, type RemoteTransportOptions,
} from './remote-center.ts';
import type { PaseoHostTransport } from './paseo-host-transport.ts';

const LISTEN_ALL = '0.0.0.0';
const LISTEN_LOOPBACK = '127.0.0.1';
const CONFIG_FILE_MODE = 0o600;

export type RuntimePaths = {
  daemonHome: string;
  configPath: string;
  stateRoot: string;
};

export type RemoteCollectionModeView = 'push' | 'collected_by_primary' | 'pending';

export type LocalCenterHandle = {
  db: DatabaseSync;
  reservedSources: string[];
};

export type CenterRuntimeDeps = {
  paths: RuntimePaths;
  daemonServerId?: string;
  webDir: string;
  log: (line: string) => void;
  upstream: AppOptions['upstream'];
  jumpDispatcher?: AppOptions['jumpDispatcher'];
  paseoHostSelection: () => { selected: string[]; total: number };
  paseoRunner: LlmRunner;
  claudeModels: () => Promise<CatalogModel[]>;
  paseoModels: () => Promise<CatalogModel[]>;
  mountExtra: NonNullable<AppOptions['mountExtra']>;
  getRemoteCollectionMode: () => RemoteCollectionModeView;
  onBeforeStopLocal: () => Promise<(() => void) | void>;
  onModeChanged: () => void;
  onRefreshCollectors: () => void;
  paseoHost?: PaseoHostTransport;
  startCenter?: typeof startCenter;
  openPluginDatabase?: typeof openPluginDatabase;
  loadPluginConfig?: typeof pluginConfig;
  pingRemoteCenter?: (remote: RemoteCenterSettings, transport?: typeof fetch | RemoteTransportOptions) => Promise<RemotePingResult>;
  now?: () => Date;
};

export class CenterRuntime {
  private readonly deps: CenterRuntimeDeps;
  private readonly now: () => Date;
  private readonly startedAt: Date;
  private readonly domainDeps: DomainDeps = defaultDeps();
  private readonly readyListeners = new Set<() => void>();
  private center: RunningCenter | undefined;
  private config: ReturnType<typeof pluginConfig> | undefined;
  private storage: ToolStorage | undefined;
  private toolLimit = settings.schema.parse({}).toolLimit;
  private settingsReady = false;
  private reason = '';
  private canStartFresh = false;
  private starting: Promise<void> | undefined;
  private stopped = false;
  private tearingDown = false;
  private remote: RemoteCenterSettings | null;
  private legacyInsecureRemote: { url: string; error: string } | null = null;
  private remoteEpoch = 0;
  private remoteConnected = false;
  private remoteServerId: string | null = null;
  private remoteError = '';
  // Serializes mode and network transitions so overlapping save/clear/set_network calls never interleave teardown and boot.
  private transitionTail: Promise<unknown> = Promise.resolve();

  constructor(deps: CenterRuntimeDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => new Date());
    this.startedAt = this.now();
    const disk = readRemoteCenterState(deps.paths.configPath);
    if (disk.status === 'valid') {
      this.remote = disk.settings;
    } else if (disk.status === 'insecure_legacy') {
      this.remote = null;
      this.legacyInsecureRemote = { url: disk.url, error: disk.error };
      this.remoteError = disk.error;
    } else {
      this.remote = null;
    }
  }

  get remoteCenter(): RemoteCenterSettings | null {
    return this.remote;
  }

  get isRemoteMode(): boolean {
    return this.remote !== null || this.legacyInsecureRemote !== null;
  }

  get isStopped(): boolean {
    return this.stopped;
  }

  currentCenter(): RunningCenter | undefined {
    return this.stopped || this.tearingDown || this.isRemoteMode ? undefined : this.center;
  }

  currentDb(): DatabaseSync | undefined {
    return this.currentCenter()?.db;
  }

  currentLocalCenter(): LocalCenterHandle | null {
    if (!this.center || !this.config || this.stopped || this.tearingDown || this.isRemoteMode) return null;
    return {
      db: this.center.db,
      reservedSources: Object.keys(this.config.paseoCollectors ?? {}),
    };
  }

  async waitForLocalCenter(): Promise<LocalCenterHandle | null> {
    if (this.stopped || this.tearingDown || this.isRemoteMode) return null;
    await this.starting;
    return this.currentLocalCenter();
  }

  /** Starts either remote health check (Client Mode) or local center boot (Host Mode). */
  start(): void {
    if (this.remote) {
      this.deps.log(`using remote Session Weaver center at ${remoteTargetLabel(this.remote)}`);
      void this.checkRemote(this.remote);
    } else if (this.legacyInsecureRemote) {
      this.deps.log(`blocked legacy plain-HTTP remote center at ${this.legacyInsecureRemote.url}; paste a fresh https:// sw-pair:// code`);
    } else {
      void this.boot();
    }
  }

  boot(fresh = false): Promise<void> | undefined {
    if (this.center || this.stopped || this.isRemoteMode || this.tearingDown) return;
    const loadConfig = this.deps.loadPluginConfig ?? pluginConfig;
    const startCenterImpl = this.deps.startCenter ?? startCenter;
    const openDatabaseImpl = this.deps.openPluginDatabase ?? openPluginDatabase;

    this.starting ??= (async () => {
      const loadedConfig = loadConfig(this.deps.paths);
      this.config = loadedConfig;
      const configDir = dirname(this.deps.paths.configPath);
      const listen = loadedConfig.listen ?? LISTEN_ALL;
      // Non-loopback listening always serves HTTPS using a persisted self-signed certificate so remote traffic is encrypted.
      const tls = !isLoopbackHostname(listen) ? ensureCenterTls(configDir, this.now()) : undefined;
      const running = await startCenterImpl({
        config: loadedConfig,
        configDir,
        webDir: this.deps.webDir,
        log: this.deps.log,
        upstream: this.deps.upstream,
        jumpDispatcher: this.deps.jumpDispatcher,
        plugin: { paseoHostSelection: this.deps.paseoHostSelection },
        paseoRunner: this.deps.paseoRunner,
        claudeModels: this.deps.claudeModels,
        paseoModels: this.deps.paseoModels,
        afterBatch: () => this.enforceToolLimit(),
        toolUsage: () => this.storage?.status(),
        openDatabase: (path) => openDatabaseImpl(this.deps.paths, path, fresh),
        mountExtra: this.deps.mountExtra,
        ...(tls ? { tls } : {}),
      });
      if (this.stopped || this.isRemoteMode || this.tearingDown) {
        await running.stop();
        return;
      }
      this.center = running;
      this.storage = new ToolStorage(running.db);
      this.reason = '';
      this.canStartFresh = false;
      for (const notify of this.readyListeners) notify();
      this.enforceToolLimit();
    })().catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      if (this.stopped || this.isRemoteMode) {
        console.error('Center boot cleanup failed', message);
        return;
      }
      this.reason = message;
      this.canStartFresh = err instanceof DatabaseProblem && err.canStartFresh;
      console.error('Center unavailable', this.reason);
    }).finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  setToolLimit(limit: number, ready: boolean): void {
    const prior = this.settingsReady ? this.toolLimit : undefined;
    this.settingsReady = ready;
    this.toolLimit = limit;
    if (prior !== this.toolLimit) {
      this.enforceToolLimit();
    }
  }

  enforceToolLimit(): void {
    if (this.settingsReady && !this.stopped && !this.tearingDown && !this.isRemoteMode) {
      void this.storage?.schedule(this.toolLimit).catch((err) => console.error('Tool detail cleanup failed', String(err)));
    }
  }

  private isCurrentRemote(target: RemoteCenterSettings): boolean {
    return sameRemoteSettings(this.remote, target);
  }

  private pingTarget(target: RemoteCenterSettings, ephemeral = false): Promise<RemotePingResult> {
    if (this.deps.pingRemoteCenter) {
      return this.deps.pingRemoteCenter(target, { paseoHost: this.deps.paseoHost, ephemeral });
    }
    return pingRemoteCenter(target, { paseoHost: this.deps.paseoHost, ephemeral });
  }

  async checkRemote(target: RemoteCenterSettings | null = this.remote): Promise<boolean> {
    if (!target) {
      if (!this.remote) {
        this.remoteConnected = false;
        this.remoteServerId = null;
        this.remoteError = '';
      }
      return false;
    }
    const epoch = this.remoteEpoch;
    const result = await this.pingTarget(target, false);
    if (this.stopped || this.remoteEpoch !== epoch || !this.isCurrentRemote(target)) {
      return false;
    }
    if (result.ok) {
      this.remoteConnected = true;
      this.remoteServerId = result.serverId;
      this.remoteError = '';
      return true;
    } else {
      this.remoteConnected = false;
      this.remoteServerId = null;
      this.remoteError = result.error;
      return false;
    }
  }

  async status({ action }: RpcInput<typeof centerStatus>): Promise<RpcOutput<typeof centerStatus>> {
    if (this.remote) {
      if (action === 'retry') await this.checkRemote(this.remote);
      if (this.remote) {
        const remote = this.remote;
        const hostRemote = isPaseoHostRemote(remote) ? remote : null;
        return {
          configPath: this.deps.paths.configPath,
          running: this.remoteConnected,
          reason: this.remoteConnected ? '' : (this.remoteError || `Connecting to ${remoteTargetLabel(remote)}…`),
          canStartFresh: false,
          mode: 'remote',
          remoteTransport: hostRemote ? 'paseo-host' : 'https',
          remoteUrl: remoteTargetUrl(remote),
          remoteHostLabel: hostRemote ? (hostRemote.label ?? null) : null,
          remoteConnected: this.remoteConnected,
          remoteServerId: this.remoteServerId ?? (hostRemote ? hostRemote.serverId : null),
        };
      }
    }
    if (this.legacyInsecureRemote) {
      return {
        configPath: this.deps.paths.configPath,
        running: false,
        reason: this.legacyInsecureRemote.error,
        canStartFresh: false,
        mode: 'remote',
        remoteTransport: 'https',
        remoteUrl: this.legacyInsecureRemote.url,
        remoteHostLabel: null,
        remoteConnected: false,
        remoteServerId: null,
      };
    }
    if (action === 'retry' || (action === 'fresh' && this.canStartFresh)) {
      await this.boot(action === 'fresh');
    }
    return {
      configPath: this.deps.paths.configPath,
      running: Boolean(this.currentCenter()),
      reason: this.reason,
      canStartFresh: this.canStartFresh,
      mode: 'local',
      remoteUrl: '',
      remoteHostLabel: null,
      remoteConnected: false,
      remoteServerId: null,
    };
  }

  async storageUsage({ previewLimit }: RpcInput<typeof storageState>): Promise<RpcOutput<typeof storageState>> {
    if (this.isRemoteMode || this.stopped || this.tearingDown || !this.storage || !this.settingsReady) return null;
    const preview = previewLimit === undefined ? undefined : await this.storage.preview(previewLimit);
    return { ...this.storage.status(), preview };
  }

  async configureRemote(input: RpcInput<typeof remoteCenterConfig>): Promise<RpcOutput<typeof remoteCenterConfig>> {
    const { action, transport, hostServerId, hostLabel, pluginId, pairingCode, url, token, certSha256, allowNetwork } = input;
    switch (action) {
      case 'get':
        if (this.remote) await this.checkRemote(this.remote);
        else if (!this.legacyInsecureRemote) await this.starting;
        return this.remoteSnapshot('none');
      case 'reveal_local_token':
        if (!this.isRemoteMode) await this.starting;
        return this.remoteSnapshot('token');
      case 'reveal_pairing':
        if (!this.isRemoteMode) await this.starting;
        return this.remoteSnapshot('pairing');
      case 'test': {
        const candidate = resolveRemoteInput({
          transport,
          hostServerId,
          hostLabel,
          pluginId,
          localServerId: this.deps.daemonServerId,
          pairingCode,
          url,
          token,
          certSha256,
          fallbackRemote: this.remote,
        });
        const epoch = this.remoteEpoch;
        const isCurrent = this.isCurrentRemote(candidate);
        const res = await this.pingTarget(candidate, !isCurrent);
        if (!this.stopped && this.remoteEpoch === epoch && this.isCurrentRemote(candidate)) {
          this.remoteConnected = res.ok;
          this.remoteServerId = res.ok ? res.serverId : null;
          this.remoteError = res.ok ? '' : res.error;
        }
        return {
          ...this.remoteSnapshot('none'),
          remoteConnected: res.ok,
          remoteServerId: res.ok ? res.serverId : null,
          remoteError: res.ok ? '' : res.error,
        };
      }
      case 'set_network':
        return this.serializeTransition(() => this.applyNetworkListen(Boolean(allowNetwork)));
      case 'save':
        return this.serializeTransition(() => this.switchToRemote({
          transport, hostServerId, hostLabel, pluginId, pairingCode, url, token, certSha256,
        }));
      case 'clear':
        return this.serializeTransition(() => this.switchToLocal());
    }
  }

  reads() {
    return {
      center: async () => {
        await this.starting;
        if (this.center && this.config && !this.stopped && !this.tearingDown && !this.isRemoteMode) {
          return {
            db: this.center.db,
            feed: this.center.feed,
            sources: this.overviewSources(this.config),
          };
        }
        return { reason: this.legacyInsecureRemote?.error || this.reason || 'The center is not ready yet.' };
      },
      now: this.now,
      whenReady: (listen: () => void) => {
        this.readyListeners.add(listen);
        return () => {
          this.readyListeners.delete(listen);
        };
      },
    };
  }

  async writeContext() {
    await this.starting;
    if (!this.center || !this.config || this.stopped || this.tearingDown || this.isRemoteMode) {
      throw new Error(this.legacyInsecureRemote?.error || this.reason || 'The center is not ready yet.');
    }
    return {
      ...this.center,
      deps: this.domainDeps,
      sources: {
        config: { ...this.config, paseoHostSelection: this.deps.paseoHostSelection },
        startedAt: this.startedAt,
      },
    };
  }

  async stewardReadContext() {
    await this.starting;
    if (!this.center || !this.config || this.stopped || this.tearingDown || this.isRemoteMode) {
      throw new Error(
        this.legacyInsecureRemote?.error
        || this.reason
        || (this.isRemoteMode ? 'Ask Steward runs on the primary center host.' : 'The center is not ready yet.'),
      );
    }
    return {
      db: this.center.db,
      deps: this.domainDeps,
      sources: this.overviewSources(this.config),
    };
  }

  async requireRunningCenter(remoteMessage: string): Promise<RunningCenter> {
    if (this.isRemoteMode) {
      throw new Error(remoteMessage);
    }
    await this.starting;
    if (this.isRemoteMode) {
      throw new Error(remoteMessage);
    }
    if (!this.center || this.stopped || this.tearingDown) {
      throw new Error(this.reason || 'The center is not ready yet.');
    }
    return this.center;
  }

  onSessionMapViewed(sessionKey: string): void {
    if (!this.center?.scheduler) return;
    this.center.scheduler.prioritizeSessionMap?.(sessionKey);
    if (hasPendingTurnHeaders(this.center.db, sessionKey, this.now())) {
      this.center.scheduler.prioritizeTurnHeaders?.(sessionKey);
    }
  }

  schedulerActivity(): SchedulerActivity {
    return this.center?.scheduler?.activity?.() ?? disabledActivity();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await this.transitionTail;
    await this.deps.paseoHost?.releaseActive().catch(() => {});
    await this.stopLocalCenterOnly();
  }

  private overviewSources(config: ReturnType<typeof pluginConfig>) {
    return {
      config: { ...config, paseoHostSelection: this.deps.paseoHostSelection },
      startedAt: this.startedAt,
      upstream: this.deps.upstream,
      toolUsage: () => this.storage?.status(),
    };
  }

  private remoteSnapshot(reveal: 'none' | 'token' | 'pairing'): RpcOutput<typeof remoteCenterConfig> {
    const localPort = this.center?.port ?? this.config?.port ?? null;
    const localListen = this.config ? (this.config.listen ?? LISTEN_ALL) : null;
    const localCertFingerprint = !this.isRemoteMode ? (this.center?.tlsFingerprintSha256 ?? null) : null;
    const suggestedLocalUrl = !this.isRemoteMode && localPort ? detectPrimaryUrl(localPort, localListen) : null;
    const pairingCode = reveal === 'pairing' && suggestedLocalUrl && this.config?.userToken
      ? encodePairingCode(suggestedLocalUrl, this.config.userToken, localCertFingerprint ?? undefined)
      : undefined;
    const remote = this.remote;
    const isHost = remote ? isPaseoHostRemote(remote) : false;
    const httpsRemote = remote && !isPaseoHostRemote(remote) ? remote : null;
    return {
      mode: this.isRemoteMode ? 'remote' : 'local',
      ...(remote ? { remoteTransport: isHost ? ('paseo-host' as const) : ('https' as const) } : {}),
      remoteUrl: remote ? remoteTargetUrl(remote) : (this.legacyInsecureRemote?.url ?? ''),
      remoteHostLabel: remote && isPaseoHostRemote(remote) ? (remote.label ?? null) : null,
      remotePluginId: remote && isPaseoHostRemote(remote) ? (remote.pluginId ?? null) : null,
      hasRemoteToken: Boolean(httpsRemote?.token),
      remoteTokenLast4: tokenLast4(httpsRemote?.token),
      remoteCertPinned: Boolean(httpsRemote?.certSha256),
      remoteConnected: remote ? this.remoteConnected : false,
      remoteServerId: remote ? (this.remoteServerId ?? (isPaseoHostRemote(remote) ? remote.serverId : null)) : null,
      remoteError: remote ? this.remoteError : (this.legacyInsecureRemote?.error ?? ''),
      remoteCollectionMode: remote ? this.deps.getRemoteCollectionMode() : undefined,
      localListen,
      localPort,
      localTokenLast4: tokenLast4(this.config?.userToken),
      localCertFingerprint,
      suggestedLocalUrl,
      ...(reveal === 'token' ? { localToken: this.config?.userToken ?? null } : {}),
      ...(reveal === 'pairing' ? { pairingCode: pairingCode ?? null } : {}),
    };
  }

  private serializeTransition<T>(work: () => Promise<T>): Promise<T> {
    const next = this.transitionTail.then(work);
    this.transitionTail = next.catch(() => undefined);
    return next;
  }

  private async stopLocalCenterOnly(): Promise<void> {
    await this.starting;
    const storage = this.storage;
    this.storage = undefined;
    await storage?.stop();
    if (this.center) {
      const active = this.center;
      this.center = undefined;
      await active.stop();
    }
  }

  private async stopLocalServices(): Promise<(() => void) | undefined> {
    this.tearingDown = true;
    let release: (() => void) | undefined;
    try {
      release = (await this.deps.onBeforeStopLocal()) ?? undefined;
      await this.stopLocalCenterOnly();
      return release;
    } catch (err) {
      release?.();
      throw err;
    } finally {
      this.tearingDown = false;
    }
  }

  private async applyNetworkListen(allowNetwork: boolean): Promise<RpcOutput<typeof remoteCenterConfig>> {
    if (this.isRemoteMode) {
      throw new Error('Switch back to local center before changing network listening.');
    }
    await this.starting;
    const loadConfig = this.deps.loadPluginConfig ?? pluginConfig;
    if (!existsSync(this.deps.paths.configPath)) {
      loadConfig(this.deps.paths);
    }
    const raw = JSON.parse(readFileSync(this.deps.paths.configPath, 'utf8')) as Record<string, unknown>;
    raw.listen = allowNetwork ? LISTEN_ALL : LISTEN_LOOPBACK;
    writeFileAtomic(this.deps.paths.configPath, JSON.stringify(raw, null, 2) + '\n');
    try {
      chmodSync(this.deps.paths.configPath, CONFIG_FILE_MODE);
    } catch {
      // Ignore on filesystems without POSIX permission bits.
    }
    const release = await this.stopLocalServices();
    try {
      await this.boot();
    } finally {
      release?.();
    }
    this.deps.onRefreshCollectors();
    this.deps.onModeChanged();
    return this.remoteSnapshot('none');
  }

  private async switchToRemote(input: {
    transport?: 'https' | 'paseo-host';
    hostServerId?: string;
    hostLabel?: string;
    pluginId?: string;
    pairingCode?: string;
    url?: string;
    token?: string;
    certSha256?: string;
  }): Promise<RpcOutput<typeof remoteCenterConfig>> {
    const candidate = resolveRemoteInput({
      transport: input.transport,
      hostServerId: input.hostServerId,
      hostLabel: input.hostLabel,
      pluginId: input.pluginId,
      localServerId: this.deps.daemonServerId,
      pairingCode: input.pairingCode,
      url: input.url,
      token: input.token,
      certSha256: input.certSha256,
      fallbackRemote: this.remote,
    });
    const res = await this.pingTarget(candidate, false);
    if (!res.ok) {
      this.remoteError = res.error;
      throw new Error(res.error);
    }
    const resolvedCandidate: RemoteCenterSettings = isPaseoHostRemote(candidate) && res.pluginId
      ? { ...candidate, pluginId: res.pluginId }
      : candidate;
    const saved = writeRemoteCenter(this.deps.paths.configPath, resolvedCandidate);
    await this.deps.paseoHost?.releaseActive(isPaseoHostRemote(saved) ? saved.serverId : undefined).catch(() => {});
    this.remoteEpoch += 1;
    this.remote = saved;
    this.legacyInsecureRemote = null;
    this.remoteConnected = true;
    this.remoteServerId = res.serverId;
    this.remoteError = '';
    const release = await this.stopLocalServices();
    try {
      this.deps.log(`switched to remote Session Weaver center at ${remoteTargetLabel(saved)}`);
      this.deps.onModeChanged();
    } finally {
      release?.();
    }
    this.deps.onRefreshCollectors();
    return this.remoteSnapshot('none');
  }

  private async switchToLocal(): Promise<RpcOutput<typeof remoteCenterConfig>> {
    clearRemoteCenter(this.deps.paths.configPath);
    await this.deps.paseoHost?.releaseActive().catch(() => {});
    this.remoteEpoch += 1;
    this.remote = null;
    this.legacyInsecureRemote = null;
    this.remoteConnected = false;
    this.remoteServerId = null;
    this.remoteError = '';
    const release = await this.stopLocalServices();
    try {
      await this.boot();
    } finally {
      release?.();
    }
    this.deps.onRefreshCollectors();
    this.deps.log('switched back to local Session Weaver center');
    this.deps.onModeChanged();
    return this.remoteSnapshot('none');
  }
}
