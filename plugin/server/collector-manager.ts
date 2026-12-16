import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import type { PaseoClient } from '@getpaseo/client';
import type { RpcOutput } from '@getpaseo/plugin';

import type { PaseoSource } from '../../src/server/ingest-repo.ts';
import { importProgress, settings, type Preferences } from '../shared/settings.ts';
import type { CenterClient } from './collector/client.ts';
import { PaseoCollectorConfig } from './collector/config.ts';
import { HistoryImport } from './collector/history-import.ts';
import { PaseoCollector, type CollectorDeps } from './collector/loop.ts';
import { Outbox } from './collector/outbox.ts';
import { isLoaded, type PaseoSdk } from './collector/sdk.ts';
import { StateDir } from './collector/state-store.ts';
import { executeIngestOp, inProcessClient, parseIngestPayload } from './in-process.ts';
import {
  createRemoteCollectorClient, enrollRemoteCollector, remoteTargetLabel, remoteTargetUrl,
  type RemoteCenterSettings, type RemoteCollectorHandlers,
} from './remote-center.ts';
import type { PaseoHostTransport } from './paseo-host-transport.ts';
import { openSource, optionalFileCounter, type repositoryReads } from './route.ts';
import { selectSource } from './sources.ts';
import { RemoteWorkspaces, type UnknownFileCount } from './workspaces.ts';

export const RECONCILE_INTERVAL_MS = 10_000;

export type RemoteCollectionMode = 'push' | 'collected_by_primary' | 'pending';

export type LocalCenterTarget = {
  db: DatabaseSync;
  reservedSources: string[];
};

export type CollectorWorker = Pick<PaseoCollector, 'start' | 'stop' | 'historyInventoryReady'>;

export type OpenedSource = {
  sdk: PaseoSdk;
  repository?: ReturnType<typeof repositoryReads>;
};

export type CollectorHostDirectory = {
  self: { serverId: string; label?: string | null };
  hosts: ReadonlyArray<{ serverId: string | null; label?: string | null; enabled: boolean; status: string }>;
};

export type StartWorkerOptions = {
  mode: 'local' | 'remote-push';
  stateDir: string;
  stateServer: string;
  isActive: () => boolean;
  useRemoteWorkspaces: boolean;
  logLine: string;
};

export type CollectorManagerDeps = {
  daemonUrl: string;
  daemonHome?: string;
  daemonServerId: string;
  configPath: string;
  stateRoot: string;
  localClient: PaseoClient;
  getRemoteTarget: () => RemoteCenterSettings | null;
  checkRemote: (target: RemoteCenterSettings) => Promise<boolean>;
  getLocalCenter: () => Promise<LocalCenterTarget | null>;
  afterBatch: () => void;
  log: (line: string) => void;
  now?: () => Date;
  reconcileIntervalMs?: number;
  openSource?: (
    origin: PaseoClient,
    serverId: string,
    selected: () => boolean,
    readClosed: () => boolean,
    count: (cwd: string) => Promise<number | null>,
  ) => Promise<OpenedSource>;
  optionalFileCounter?: typeof optionalFileCounter;
  createCollector?: (config: PaseoCollectorConfig, deps: CollectorDeps) => CollectorWorker;
  paseoHost?: PaseoHostTransport;
  createRemoteClient?: typeof createRemoteCollectorClient;
  enrollRemoteCollector?: typeof enrollRemoteCollector;
  listHosts?: () => Promise<CollectorHostDirectory>;
};

export class CollectorManager {
  private readonly deps: CollectorManagerDeps;
  private readonly now: () => Date;
  private readonly reconcileIntervalMs: number;
  private readonly writers = new Map<string, string>();
  private readonly workers = new Map<string, CollectorWorker>();
  private readonly ledgers = new Map<string, HistoryImport>();
  private readonly unknownFiles = new Map<string, Map<string, UnknownFileCount>>();
  private prefs: Preferences = settings.schema.parse({});
  private registered: Set<string>;
  private unidentifiedHosts = 0;
  private collectionMode: RemoteCollectionMode = 'pending';
  private remotePushSource: PaseoSource | null = null;
  private remotePushTargetUrl = '';
  private stopped = false;
  private suspended = 0;
  private pending = false;
  private current: Promise<void> | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  // Incremented on mode/lifecycle resets so an in-flight startWorker rolls back instead of attaching to a closed center.
  private generation = 0;

  constructor(deps: CollectorManagerDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => new Date());
    this.reconcileIntervalMs = deps.reconcileIntervalMs ?? RECONCILE_INTERVAL_MS;
    this.registered = new Set([deps.daemonServerId]);
  }

  get preferences(): Preferences {
    return this.prefs;
  }

  get remoteCollectionMode(): RemoteCollectionMode {
    return this.collectionMode;
  }

  get isSuspended(): boolean {
    return this.suspended > 0;
  }

  activeWorkerIds(): string[] {
    return [...this.workers.keys()];
  }

  /** Temporarily fences reconciliation so teardown/restarts cannot start workers against a closing center. */
  suspend(): () => void {
    this.suspended += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.resume();
    };
  }

  /** Releases one suspension barrier and flushes any refresh queued while suspended. */
  resume(): void {
    if (this.suspended === 0) return;
    this.suspended -= 1;
    if (this.suspended === 0 && this.pending && !this.stopped) {
      this.refresh();
    }
  }

  isSelected(serverId: string): boolean {
    return !this.stopped && this.registered.has(serverId) && this.prefs.selectedHosts.includes(serverId);
  }

  hostSelection(): { selected: string[]; total: number } {
    return {
      selected: [...this.registered].filter((id) => this.isSelected(id)),
      total: this.registered.size + this.unidentifiedHosts,
    };
  }

  applyPreferences(next: Preferences): void {
    this.prefs = next;
    this.refresh();
  }

  startPolling(): void {
    if (this.stopped || this.timer !== undefined) return;
    this.timer = setInterval(() => this.refresh(), this.reconcileIntervalMs);
  }

  /** Schedules a single-flight reconcile pass without blocking the caller. */
  refresh(): void {
    void this.reconcile();
  }

  /** Runs a serialized reconcile pass, coalescing cleanly with any in-flight refresh(). */
  reconcile(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.pending = true;
    if (this.suspended > 0) return this.current ?? Promise.resolve();
    if (!this.current) {
      this.current = (async () => {
        while (!this.stopped && this.suspended === 0 && this.pending) {
          this.pending = false;
          try {
            await this.runReconcile();
          } catch (err) {
            console.error('collector directory', String(err));
          }
        }
      })().finally(() => {
        this.current = undefined;
        if (this.pending && !this.stopped && this.suspended === 0) this.refresh();
      });
    }
    return this.current;
  }

  private isAborted(expectedGeneration: number): boolean {
    return this.stopped || this.suspended > 0 || this.generation !== expectedGeneration;
  }

  private async rollbackWorkerStart(
    worker: CollectorWorker | undefined,
    opened: OpenedSource | undefined,
    state: StateDir | undefined,
    ledger: HistoryImport | undefined,
  ): Promise<void> {
    let workerStopped = false;
    if (worker) {
      try {
        await worker.stop();
        workerStopped = true;
      } catch (stopErr) {
        console.error('collector rollback stop failed', String(stopErr));
      }
    }
    if (!workerStopped) {
      try {
        await opened?.sdk.close();
      } catch (closeErr) {
        console.error('collector rollback sdk close failed', String(closeErr));
      }
    }
    try {
      state?.release();
    } catch (releaseErr) {
      console.error('collector rollback state release failed', String(releaseErr));
    }
    try {
      ledger?.close();
    } catch (ledgerErr) {
      console.error('collector rollback ledger close failed', String(ledgerErr));
    }
  }

  /** Unified worker lifecycle for both local in-process collection and remote-push collection. */
  async startWorker(
    source: PaseoSource,
    client: CenterClient,
    opts: StartWorkerOptions,
    expectedGeneration = this.generation,
  ): Promise<boolean> {
    if (this.isAborted(expectedGeneration)) return false;
    const { serverId, sourceId } = source;
    const writerKey = `${opts.mode}:${serverId}`;
    let writerId = this.writers.get(writerKey);
    if (!writerId) {
      writerId = (opts.mode === 'remote-push' ? 'paseo-push-' : 'paseo-') + randomUUID();
      this.writers.set(writerKey, writerId);
    }

    const fileCounter = (this.deps.optionalFileCounter ?? optionalFileCounter)(
      this.deps.daemonUrl,
      this.deps.daemonServerId,
      serverId,
      undefined,
      this.deps.daemonHome,
    );
    const opened = await (this.deps.openSource ?? openSource)(
      this.deps.localClient,
      serverId,
      opts.isActive,
      () => this.prefs.readClosed,
      fileCounter,
    );
    if (this.isAborted(expectedGeneration)) {
      await this.rollbackWorkerStart(undefined, opened, undefined, undefined);
      return false;
    }

    let state: StateDir | undefined;
    let ledger: HistoryImport | undefined;
    let worker: CollectorWorker | undefined;
    try {
      const collectorConfig = PaseoCollectorConfig.parse({
        ...source,
        paseo: { url: this.deps.daemonUrl, serverId },
        stateDir: opts.stateDir,
        readArchivedTracked: true,
        includeArchivedHistory: true,
      });
      state = StateDir.open(
        collectorConfig.stateDir,
        { sourceId, serverId, server: opts.stateServer },
        writerId,
      );
      ledger = new HistoryImport(join(collectorConfig.stateDir, 'history.sqlite'));
      const remoteWorkspaces = opts.useRemoteWorkspaces && opened.repository
        ? new RemoteWorkspaces(opened.repository, collectorConfig.stateDir)
        : null;
      const createCollector = this.deps.createCollector ?? ((cfg, collectorDeps) => new PaseoCollector(cfg, collectorDeps));
      worker = createCollector(collectorConfig, {
        state,
        sdk: opened.sdk,
        client,
        outbox: new Outbox(collectorConfig.stateDir),
        now: this.now,
        log: this.deps.log,
        history: { ledger, enabled: () => opts.isActive() && this.prefs.readClosed },
        readContent: (agent) => opts.isActive() && (this.prefs.readClosed || isLoaded(agent)),
        workspaceById: remoteWorkspaces ? (id, now) => remoteWorkspaces.read(id, now) : undefined,
      });
      await worker.start();
      if (this.isAborted(expectedGeneration)) {
        await this.rollbackWorkerStart(worker, opened, state, ledger);
        return false;
      }
      this.workers.set(serverId, worker);
      this.ledgers.set(serverId, ledger);
      if (remoteWorkspaces) {
        this.unknownFiles.set(serverId, remoteWorkspaces.unknownCounts);
      }
      this.deps.log(opts.logLine);
      return true;
    } catch (err) {
      await this.rollbackWorkerStart(worker, opened, state, ledger);
      throw err;
    }
  }

  async stopWorker(serverId: string): Promise<void> {
    const worker = this.workers.get(serverId);
    if (!worker) return;
    this.workers.delete(serverId);
    try {
      await worker.stop();
    } finally {
      const ledger = this.ledgers.get(serverId);
      this.ledgers.delete(serverId);
      this.unknownFiles.delete(serverId);
      try {
        ledger?.close();
      } catch (err) {
        console.error('collector ledger close failed', String(err));
      }
    }
  }

  /** Stops all active workers and drains any in-flight reconcile before mode/listener transitions. */
  async stopAllWorkers(options?: { suspend?: boolean }): Promise<void> {
    const keepSuspended = Boolean(options?.suspend);
    this.suspended += 1;
    this.generation += 1;
    this.pending = false;
    let succeeded = false;
    try {
      await this.current;
      const results = await Promise.allSettled([...this.workers.keys()].map((id) => this.stopWorker(id)));
      this.collectionMode = 'pending';
      this.remotePushSource = null;
      this.remotePushTargetUrl = '';
      const failure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
      if (failure) throw failure.reason;
      succeeded = true;
    } finally {
      if (!keepSuspended || !succeeded) {
        this.resume();
      }
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    await this.stopAllWorkers();
  }

  private async runReconcile(): Promise<void> {
    const gen = this.generation;
    const remoteTarget = this.deps.getRemoteTarget();
    if (remoteTarget) {
      await this.reconcileRemote(remoteTarget, gen);
    } else {
      await this.reconcileLocal(gen);
    }
  }

  createRemoteCollectorHandlers(getLocalCenter: () => LocalCenterTarget | null): RemoteCollectorHandlers {
    return {
      enroll: ({ serverId, label }) => {
        const local = getLocalCenter();
        if (!local || this.stopped) {
          throw new Error('Primary center is not ready yet.');
        }
        if (this.isSelected(serverId) || this.workers.has(serverId)) {
          return { mode: 'collected_by_primary' };
        }
        const source = selectSource(local.db, serverId, label || serverId, local.reservedSources);
        return { mode: 'push', ...source };
      },
      ingest: (op, { serverId, label, payload }) => {
        const local = getLocalCenter();
        if (!local || this.stopped) {
          throw new Error('Primary center is not ready yet.');
        }
        const source = selectSource(local.db, serverId, label || serverId, local.reservedSources);
        return executeIngestOp(local.db, source, parseIngestPayload(op, payload), {
          now: this.now(),
          afterBatch: this.deps.afterBatch,
        });
      },
    };
  }

  importProgress(db: DatabaseSync | undefined): RpcOutput<typeof importProgress> {
    const lastSync = (db?.prepare("SELECT server_id, last_snapshot_at FROM ingest_sources WHERE kind='paseo' AND server_id IS NOT NULL").all() ?? [])
      .map((row) => ({ serverId: String(row.server_id), at: row.last_snapshot_at ? String(row.last_snapshot_at) : null }));
    const trackedIds = new Set<string>(this.prefs.selectedHosts.filter((id) => this.isSelected(id)));
    // In Client Mode (`remote-push`), the local daemon pushes its own sessions even when `selectedHosts` is empty.
    if (this.remoteCollectionMode === 'push' && (this.workers.has(this.deps.daemonServerId) || this.ledgers.has(this.deps.daemonServerId))) {
      trackedIds.add(this.deps.daemonServerId);
    }
    const sources = [...trackedIds]
      .map((serverId) => {
        const counts = this.ledgers.get(serverId)?.counts() ?? this.savedCounts(db, serverId);
        return {
          serverId,
          ...counts,
          ready: this.workers.get(serverId)?.historyInventoryReady ?? false,
        };
      });
    const unknownFileCounts = [...this.unknownFiles].flatMap(([serverId, entries]) =>
      [...entries].map(([workspaceId, fields]) => ({ serverId, workspaceId, ...fields })),
    );
    return { lastSync, sources, unknownFileCounts };
  }

  private isRemotePushActive(): boolean {
    return !this.stopped && Boolean(this.deps.getRemoteTarget()) && this.collectionMode === 'push';
  }

  private async listHostDirectory(): Promise<CollectorHostDirectory> {
    if (this.deps.listHosts) {
      return this.deps.listHosts();
    }
    await this.deps.localClient.connect();
    return this.deps.localClient.hosts.list();
  }

  private async reconcileRemote(target: RemoteCenterSettings, gen: number): Promise<void> {
    for (const id of [...this.workers.keys()]) {
      if (id !== this.deps.daemonServerId) {
        await this.stopWorker(id);
      }
    }
    if (this.isAborted(gen)) return;
    const connected = await this.deps.checkRemote(target);
    if (!connected || this.isAborted(gen)) return;

    let label = hostname() || this.deps.daemonServerId;
    try {
      const hosts = await this.listHostDirectory();
      if (hosts.self.label) label = hosts.self.label;
    } catch {
      // Fall back to OS hostname when the local daemon directory is temporarily unreachable.
    }
    if (this.isAborted(gen)) return;

    const enroll = this.deps.enrollRemoteCollector ?? enrollRemoteCollector;
    const createRemoteClient = this.deps.createRemoteClient ?? createRemoteCollectorClient;
    const transportOpts = this.deps.paseoHost ? { paseoHost: this.deps.paseoHost } : undefined;
    const targetKey = remoteTargetUrl(target);
    const targetDisplay = remoteTargetLabel(target);
    try {
      const enrolled = await enroll(target, { serverId: this.deps.daemonServerId, label }, transportOpts);
      if (this.isAborted(gen)) return;
      if (enrolled.mode === 'collected_by_primary') {
        this.collectionMode = 'collected_by_primary';
        this.remotePushSource = null;
        this.remotePushTargetUrl = '';
        await this.stopWorker(this.deps.daemonServerId);
      } else {
        this.collectionMode = 'push';
        const sameSource = this.remotePushSource?.sourceId === enrolled.sourceId && this.remotePushTargetUrl === targetKey;
        if (this.workers.has(this.deps.daemonServerId) && !sameSource) {
          await this.stopWorker(this.deps.daemonServerId);
        }
        if (!this.workers.has(this.deps.daemonServerId) && !this.isAborted(gen)) {
          const source: PaseoSource = {
            sourceId: enrolled.sourceId,
            serverId: enrolled.serverId,
            machine: enrolled.machine,
          };
          const started = await this.startWorker(
            source,
            createRemoteClient(target, { serverId: source.serverId, label }, transportOpts),
            {
              mode: 'remote-push',
              stateDir: join(this.deps.stateRoot, 'remote-push', source.sourceId),
              stateServer: targetKey,
              isActive: () => this.isRemotePushActive(),
              useRemoteWorkspaces: false,
              logLine: `auto-pushing ${source.sourceId} sessions to remote center ${targetDisplay}`,
            },
            gen,
          );
          if (started) {
            this.remotePushSource = source;
            this.remotePushTargetUrl = targetKey;
          }
        }
      }
    } catch (err) {
      console.error('remote collector enroll', String(err));
    }
  }

  private async reconcileLocal(gen: number): Promise<void> {
    const localCenter = await this.deps.getLocalCenter();
    if (!localCenter || this.isAborted(gen)) return;
    // Apply deselections even if daemon host directory lookup subsequently fails.
    for (const id of [...this.workers.keys()]) {
      if (!this.isSelected(id)) {
        await this.stopWorker(id);
        localCenter.db.prepare("UPDATE ingest_sources SET daemon_status = 'disconnected' WHERE kind = 'paseo' AND server_id = ?").run(id);
      }
    }
    if (this.isAborted(gen)) return;

    const hosts = await this.listHostDirectory();
    if (this.isAborted(gen)) return;
    if (hosts.self.serverId !== this.deps.daemonServerId) {
      throw new Error('local daemon serverId mismatch');
    }
    this.registered = new Set([
      hosts.self.serverId,
      ...hosts.hosts.flatMap((host) => (host.serverId ? [host.serverId] : [])),
    ]);
    this.unidentifiedHosts = hosts.hosts.filter((host) => host.serverId === null).length;
    const online = new Set([
      hosts.self.serverId,
      ...hosts.hosts.flatMap((host) => (host.enabled && host.status === 'online' && host.serverId ? [host.serverId] : [])),
    ]);

    const selectedIds = [...new Set(this.prefs.selectedHosts)];
    await Promise.all(selectedIds.map(async (id) => {
      if (this.workers.has(id) && !online.has(id)) {
        await this.stopWorker(id);
        localCenter.db.prepare("UPDATE ingest_sources SET daemon_status = 'disconnected' WHERE kind = 'paseo' AND server_id = ?").run(id);
      }
      if (this.workers.has(id) || !this.isSelected(id) || this.isAborted(gen)) return;
      const host = [hosts.self, ...hosts.hosts].find((entry) => entry.serverId === id);
      if (!host) return;
      // Register selected offline sources in ingest_sources so coverage and overview reflect them accurately.
      const source = selectSource(localCenter.db, id, host.label || id, localCenter.reservedSources);
      if (!online.has(id) || this.isAborted(gen)) return;
      try {
        await this.startWorker(
          source,
          inProcessClient(localCenter.db, source, this.now, this.deps.afterBatch),
          {
            mode: 'local',
            stateDir: join(this.deps.stateRoot, source.sourceId),
            stateServer: this.deps.configPath,
            isActive: () => this.isSelected(id),
            useRemoteWorkspaces: id !== this.deps.daemonServerId,
            logLine: 'collecting ' + source.sourceId + ' via ' + this.deps.daemonServerId,
          },
          gen,
        );
      } catch (err) {
        console.error(source.sourceId, String(err));
      }
    }));
  }

  private savedCounts(db: DatabaseSync | undefined, serverId: string): { total: number; completed: number } {
    const row = db?.prepare('SELECT source_id FROM ingest_sources WHERE server_id = ?').get(serverId);
    if (!row) return { total: 0, completed: 0 };
    return HistoryImport.savedCounts(join(this.deps.stateRoot, String(row.source_id), 'history.sqlite'));
  }
}
