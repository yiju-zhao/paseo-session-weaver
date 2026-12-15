import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { PaseoClient } from '@getpaseo/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { IngestError, type PaseoSource } from '../../src/server/ingest-repo.ts';
import { agent, event, MACHINE, PASEO_SOURCE, PaseoWriter, SERVER_ID, startCenter } from '../../tests/helpers/center.ts';
import {
  CollectorManager,
  type CollectorHostDirectory, type CollectorWorker,
} from '../server/collector-manager.ts';
import { HistoryImport } from '../server/collector/history-import.ts';
import type { CollectorDeps } from '../server/collector/loop.ts';
import { StateDir } from '../server/collector/state-store.ts';
import { executeIngestOp, inProcessClient, parseIngestPayload } from '../server/in-process.ts';
import type { RemoteCenterSettings, RemoteCollectorEnrollResponse } from '../server/remote-center.ts';
import { settings } from '../shared/settings.ts';
import { FakePaseo } from './helpers/fake-paseo.ts';

const SOURCE: PaseoSource = { sourceId: PASEO_SOURCE, machine: MACHINE, serverId: SERVER_ID };
const STUB_CLIENT = {} as PaseoClient;

describe('executeIngestOp and parseIngestPayload', () => {
  const centers: ReturnType<typeof startCenter>[] = [];

  afterEach(() => {
    for (const center of centers.splice(0)) center.close();
  });

  it('executes lease, snapshot, batch, checkpoint, and release ops and fires afterBatch only on batch', async () => {
    const center = startCenter();
    centers.push(center);
    const writer = new PaseoWriter(center, 'writer-unified-01');
    const afterBatch = vi.fn();

    const lease = executeIngestOp(
      center.db,
      SOURCE,
      {
        kind: 'lease',
        payload: {
          source_id: PASEO_SOURCE,
          instance_id: writer.instance,
          server_id: SERVER_ID,
          collector_version: '0.3.0',
        },
      },
      { now: center.now, afterBatch },
    );
    expect(lease.lease_epoch).toBe(1);
    expect(afterBatch).not.toHaveBeenCalled();

    writer.epoch = lease.lease_epoch;
    const snapshotBody = writer.snapshotBody([agent('ag_1')]);
    const snap = executeIngestOp(
      center.db,
      SOURCE,
      { kind: 'snapshot', payload: snapshotBody },
      { now: center.now, afterBatch },
    );
    expect(snap).toMatchObject({ ok: true, snapshot_rev: 1 });
    expect(afterBatch).not.toHaveBeenCalled();

    const cursor = { epoch: 'epoch-1', seq: 1 };
    const batchBody = writer.batchBody('ag_1', null, cursor, [event('msg:ag_1:1', 1)]);
    const ack = executeIngestOp(
      center.db,
      SOURCE,
      { kind: 'batch', payload: batchBody },
      { now: center.now, afterBatch },
    );
    expect(ack).toMatchObject({ agent_id: 'ag_1', accepted: 1, checkpoint: cursor });
    expect(afterBatch).toHaveBeenCalledOnce();

    const checkpoint = executeIngestOp(
      center.db,
      SOURCE,
      { kind: 'checkpoint', agentId: 'ag_1' },
      { now: center.now, afterBatch },
    );
    expect(checkpoint).toMatchObject({ agent_id: 'ag_1', checkpoint: cursor });
    expect(afterBatch).toHaveBeenCalledOnce();

    const release = executeIngestOp(
      center.db,
      SOURCE,
      {
        kind: 'release',
        payload: { source_id: PASEO_SOURCE, instance_id: writer.instance, lease_epoch: lease.lease_epoch },
      },
      { now: center.now, afterBatch },
    );
    expect(release).toEqual({ released: true });
    expect(afterBatch).toHaveBeenCalledOnce();
  });

  it('rejects source_id mismatches across all write operations with 409 identity_mismatch', () => {
    const center = startCenter();
    centers.push(center);
    const writer = new PaseoWriter(center, 'writer-mismatch-01');
    const wrongSource = 'paseo-other-source';

    const expectMismatch = (fn: () => unknown) => {
      try {
        fn();
        expect.unreachable('Expected IngestError to be thrown');
      } catch (err) {
        expect(err).toBeInstanceOf(IngestError);
        expect((err as IngestError).status).toBe(409);
        expect((err as IngestError).code).toBe('identity_mismatch');
      }
    };

    expectMismatch(() => executeIngestOp(center.db, SOURCE, {
      kind: 'lease',
      payload: { source_id: wrongSource, instance_id: writer.instance, server_id: SERVER_ID, collector_version: '0.3.0' },
    }));
    expectMismatch(() => executeIngestOp(center.db, SOURCE, {
      kind: 'release',
      payload: { source_id: wrongSource, instance_id: writer.instance, lease_epoch: 1 },
    }));
    expectMismatch(() => executeIngestOp(center.db, SOURCE, {
      kind: 'snapshot',
      payload: { ...writer.snapshotBody([]), source_id: wrongSource },
    }));
    expectMismatch(() => executeIngestOp(center.db, SOURCE, {
      kind: 'batch',
      payload: { ...writer.batchBody('ag_1', null, { epoch: 'e1', seq: 1 }, []), source_id: wrongSource },
    }));
  });

  it('rejects server_id mismatches on lease and snapshot with 409 identity_mismatch', () => {
    const center = startCenter();
    centers.push(center);
    const writer = new PaseoWriter(center, 'writer-srv-mismatch');

    expect(() => executeIngestOp(center.db, SOURCE, {
      kind: 'lease',
      payload: { source_id: PASEO_SOURCE, instance_id: writer.instance, server_id: 'srv_wrong', collector_version: '0.3.0' },
    })).toThrow(IngestError);

    const lease = executeIngestOp(center.db, SOURCE, {
      kind: 'lease',
      payload: { source_id: PASEO_SOURCE, instance_id: writer.instance, server_id: SERVER_ID, collector_version: '0.3.0' },
    }, { now: center.now });
    writer.epoch = lease.lease_epoch;

    try {
      executeIngestOp(center.db, SOURCE, {
        kind: 'snapshot',
        payload: {
          ...writer.snapshotBody([]),
          daemon: { status: 'connected', error: null, server_id: 'srv_wrong' },
        },
      }, { now: center.now });
      expect.unreachable('Expected daemon server_id mismatch to throw');
    } catch (err) {
      expect(err).toBeInstanceOf(IngestError);
      expect((err as IngestError).code).toBe('identity_mismatch');
    }
  });

  it('parses valid raw HTTP payloads and rejects malformed payloads', () => {
    expect(parseIngestPayload('checkpoint', { agentId: 'ag_99' })).toEqual({ kind: 'checkpoint', agentId: 'ag_99' });
    expect(() => parseIngestPayload('checkpoint', { agentId: '' })).toThrow();
    expect(() => parseIngestPayload('lease', { source_id: '' })).toThrow();
  });
});

describe('CollectorManager worker lifecycle, rollback, and reconciliation', () => {
  const dirs: string[] = [];
  const centers: ReturnType<typeof startCenter>[] = [];
  const managers: CollectorManager[] = [];

  afterEach(async () => {
    for (const manager of managers.splice(0)) await manager.stop();
    for (const center of centers.splice(0)) center.close();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function makeDir() {
    const dir = mkdtempSync(join(tmpdir(), 'collector-mgr-'));
    dirs.push(dir);
    return dir;
  }

  function fakeWorkerFactory(hooks?: {
    onStart?: (deps: CollectorDeps) => Promise<void> | void;
    onStop?: (deps: CollectorDeps) => Promise<void> | void;
  }) {
    const created: Array<{ serverId: string; stateDir: string; writerId: string; hasWorkspaceById: boolean; stopped: boolean }> = [];
    const createCollector = (cfg: { sourceId: string; stateDir: string; paseo: { serverId: string } }, deps: CollectorDeps): CollectorWorker => {
      const record = {
        serverId: cfg.paseo.serverId,
        stateDir: cfg.stateDir,
        writerId: deps.state.identity.instanceId,
        hasWorkspaceById: Boolean(deps.workspaceById),
        stopped: false,
      };
      created.push(record);
      return {
        historyInventoryReady: true,
        async start() {
          await hooks?.onStart?.(deps);
        },
        async stop() {
          record.stopped = true;
          try {
            await hooks?.onStop?.(deps);
          } finally {
            await deps.sdk.close();
            deps.state.release();
          }
        },
      };
    };
    return { created, createCollector };
  }

  it('starts local and remote-push workers through unified startWorker and tears down cleanly on stop', async () => {
    const dir = makeDir();
    const center = startCenter();
    centers.push(center);
    const { created, createCollector } = fakeWorkerFactory();
    const sdks: FakePaseo[] = [];

    const manager = new CollectorManager({
      daemonUrl: 'ws://127.0.0.1:6767/ws',
      daemonServerId: SERVER_ID,
      configPath: join(dir, 'config.json'),
      stateRoot: join(dir, 'state'),
      localClient: STUB_CLIENT,
      getRemoteTarget: () => null,
      checkRemote: async () => false,
      getLocalCenter: async () => ({ db: center.db, reservedSources: [] }),
      afterBatch: () => {},
      log: () => {},
      openSource: async () => {
        const sdk = new FakePaseo();
        sdks.push(sdk);
        return { sdk };
      },
      optionalFileCounter: () => async () => 0,
      createCollector,
    });
    managers.push(manager);

    const localStateDir = join(dir, 'state', SOURCE.sourceId);
    const startedLocal = await manager.startWorker(SOURCE, inProcessClient(center.db, SOURCE), {
      mode: 'local',
      stateDir: localStateDir,
      stateServer: join(dir, 'config.json'),
      isActive: () => true,
      useRemoteWorkspaces: false,
      logLine: 'local started',
    });
    expect(startedLocal).toBe(true);
    expect(manager.activeWorkerIds()).toEqual([SERVER_ID]);
    expect(created[0]?.writerId.startsWith('paseo-')).toBe(true);
    expect(created[0]?.writerId.startsWith('paseo-push-')).toBe(false);

    const remoteSource: PaseoSource = { sourceId: 'paseo-laptop', machine: 'laptop', serverId: 'srv_laptop' };
    const pushStateDir = join(dir, 'state', 'remote-push', remoteSource.sourceId);
    const startedPush = await manager.startWorker(remoteSource, inProcessClient(center.db, remoteSource), {
      mode: 'remote-push',
      stateDir: pushStateDir,
      stateServer: 'http://primary:7718',
      isActive: () => true,
      useRemoteWorkspaces: false,
      logLine: 'push started',
    });
    expect(startedPush).toBe(true);
    expect(manager.activeWorkerIds().sort()).toEqual([SERVER_ID, 'srv_laptop'].sort());
    expect(created[1]?.writerId.startsWith('paseo-push-')).toBe(true);
    const pushIdentity = JSON.parse(readFileSync(join(pushStateDir, 'identity.json'), 'utf8')) as { server: string; instanceId: string };
    expect(pushIdentity.server).toBe('http://primary:7718');
    expect(pushIdentity.instanceId).toBe(created[1]?.writerId);

    await manager.stop();
    expect(manager.activeWorkerIds()).toEqual([]);
    expect(created.every((entry) => entry.stopped)).toBe(true);

    // StateDir locks must be released so a replacement worker can open them immediately.
    const reopenedLocal = StateDir.open(localStateDir, { sourceId: SOURCE.sourceId, serverId: SERVER_ID, server: join(dir, 'config.json') });
    reopenedLocal.release();
    const reopenedPush = StateDir.open(pushStateDir, { sourceId: remoteSource.sourceId, serverId: remoteSource.serverId, server: 'http://primary:7718' });
    reopenedPush.release();
  });

  it('rolls back worker, SDK, ledger, and StateDir lock cleanly when worker.start() throws', async () => {
    const dir = makeDir();
    const center = startCenter();
    centers.push(center);
    const sdk = new FakePaseo();
    const sdkClose = vi.spyOn(sdk, 'close');
    const { created, createCollector } = fakeWorkerFactory({
      onStart: async () => {
        throw new Error('boom during start');
      },
    });

    const manager = new CollectorManager({
      daemonUrl: 'ws://127.0.0.1:6767/ws',
      daemonServerId: SERVER_ID,
      configPath: join(dir, 'config.json'),
      stateRoot: join(dir, 'state'),
      localClient: STUB_CLIENT,
      getRemoteTarget: () => null,
      checkRemote: async () => false,
      getLocalCenter: async () => ({ db: center.db, reservedSources: [] }),
      afterBatch: () => {},
      log: () => {},
      openSource: async () => ({ sdk }),
      optionalFileCounter: () => async () => 0,
      createCollector,
    });
    managers.push(manager);

    const stateDir = join(dir, 'state', SOURCE.sourceId);
    await expect(manager.startWorker(SOURCE, inProcessClient(center.db, SOURCE), {
      mode: 'local',
      stateDir,
      stateServer: join(dir, 'config.json'),
      isActive: () => true,
      useRemoteWorkspaces: false,
      logLine: 'should not log',
    })).rejects.toThrow('boom during start');

    expect(manager.activeWorkerIds()).toEqual([]);
    expect(created[0]?.stopped).toBe(true);
    expect(sdkClose).toHaveBeenCalledOnce();
    const reopened = StateDir.open(stateDir, { sourceId: SOURCE.sourceId, serverId: SERVER_ID, server: join(dir, 'config.json') });
    reopened.release();
  });

  it('reconciles local host additions, offline transitions, deselections, and remote-push enrollment', async () => {
    const dir = makeDir();
    const center = startCenter();
    centers.push(center);
    const { created, createCollector } = fakeWorkerFactory();
    let remoteTarget: RemoteCenterSettings | null = null;
    let directory: CollectorHostDirectory = {
      self: { serverId: SERVER_ID, label: 'Primary' },
      hosts: [
        { serverId: 'srv_gpu', label: 'GPU', enabled: true, status: 'online' },
        { serverId: 'srv_offline', label: 'OfflineBox', enabled: true, status: 'offline' },
      ],
    };
    let enrollResponse: RemoteCollectorEnrollResponse = {
      mode: 'push',
      sourceId: 'paseo-primary',
      serverId: SERVER_ID,
      machine: 'Primary',
    };

    const manager = new CollectorManager({
      daemonUrl: 'ws://127.0.0.1:6767/ws',
      daemonServerId: SERVER_ID,
      configPath: join(dir, 'config.json'),
      stateRoot: join(dir, 'state'),
      localClient: STUB_CLIENT,
      getRemoteTarget: () => remoteTarget,
      checkRemote: async () => Boolean(remoteTarget),
      getLocalCenter: async () => ({ db: center.db, reservedSources: [] }),
      afterBatch: () => {},
      log: () => {},
      openSource: async () => ({
        sdk: new FakePaseo(),
        repository: { workspace: async () => null, changedFileCount: async () => 0 },
      }),
      optionalFileCounter: () => async () => 0,
      createCollector,
      listHosts: async () => directory,
      enrollRemoteCollector: async () => enrollResponse,
      createRemoteClient: () => inProcessClient(center.db, SOURCE),
    });
    managers.push(manager);

    // 1. Select local + online remote + offline remote
    manager.applyPreferences(settings.schema.parse({ selectedHosts: [SERVER_ID, 'srv_gpu', 'srv_offline'] }));
    await manager.reconcile();
    expect(manager.activeWorkerIds().sort()).toEqual([SERVER_ID, 'srv_gpu'].sort());
    expect(created.find((c) => c.serverId === 'srv_gpu')?.hasWorkspaceById).toBe(true);
    expect(created.find((c) => c.serverId === SERVER_ID)?.hasWorkspaceById).toBe(false);
    // Offline selected host is registered in ingest_sources even without a live worker.
    const registeredRows = center.db.prepare('SELECT server_id FROM ingest_sources ORDER BY server_id').all() as Array<{ server_id: string }>;
    expect(registeredRows.map((r) => r.server_id)).toContain('srv_offline');

    // 2. Host goes offline -> its worker stops
    directory = {
      ...directory,
      hosts: [
        { serverId: 'srv_gpu', label: 'GPU', enabled: true, status: 'offline' },
        { serverId: 'srv_offline', label: 'OfflineBox', enabled: true, status: 'offline' },
      ],
    };
    await manager.reconcile();
    expect(manager.activeWorkerIds()).toEqual([SERVER_ID]);

    // 3. Switch to remote center mode -> enrolls push worker for self
    await manager.stopAllWorkers();
    remoteTarget = { url: 'http://primary.local:7718', token: 'tok-1234' };
    await manager.reconcile();
    expect(manager.remoteCollectionMode).toBe('push');
    expect(manager.activeWorkerIds()).toEqual([SERVER_ID]);

    // 4. Primary starts collecting this host directly -> stops push worker
    enrollResponse = { mode: 'collected_by_primary' };
    await manager.reconcile();
    expect(manager.remoteCollectionMode).toBe('collected_by_primary');
    expect(manager.activeWorkerIds()).toEqual([]);
  });

  it('cancels an in-flight startWorker cleanly if stopAllWorkers runs mid-start', async () => {
    const dir = makeDir();
    const center = startCenter();
    centers.push(center);
    const gate = Promise.withResolvers<void>();
    const startedOpening = Promise.withResolvers<void>();
    const sdk = new FakePaseo();
    const sdkClose = vi.spyOn(sdk, 'close');

    const manager = new CollectorManager({
      daemonUrl: 'ws://127.0.0.1:6767/ws',
      daemonServerId: SERVER_ID,
      configPath: join(dir, 'config.json'),
      stateRoot: join(dir, 'state'),
      localClient: STUB_CLIENT,
      getRemoteTarget: () => null,
      checkRemote: async () => false,
      getLocalCenter: async () => ({ db: center.db, reservedSources: [] }),
      afterBatch: () => {},
      log: () => {},
      openSource: async () => {
        startedOpening.resolve();
        await gate.promise;
        return { sdk };
      },
      optionalFileCounter: () => async () => 0,
      createCollector: fakeWorkerFactory().createCollector,
    });
    managers.push(manager);

    const startPromise = manager.startWorker(SOURCE, inProcessClient(center.db, SOURCE), {
      mode: 'local',
      stateDir: join(dir, 'state', SOURCE.sourceId),
      stateServer: join(dir, 'config.json'),
      isActive: () => true,
      useRemoteWorkspaces: false,
      logLine: 'should cancel',
    });
    await startedOpening.promise;
    await manager.stopAllWorkers();
    gate.resolve();

    expect(await startPromise).toBe(false);
    expect(manager.activeWorkerIds()).toEqual([]);
    expect(sdkClose).toHaveBeenCalledOnce();
  });

  it('closes the SDK and leaks nothing if StateDir.open fails before collector construction', async () => {
    const dir = makeDir();
    const center = startCenter();
    centers.push(center);
    const sdk = new FakePaseo();
    const sdkClose = vi.spyOn(sdk, 'close');
    const stateDir = join(dir, 'state', SOURCE.sourceId);

    // Pre-seed identity.json for a different sourceId so StateDir.open throws before createCollector runs.
    const conflicting = StateDir.open(stateDir, {
      sourceId: 'paseo-other',
      serverId: 'srv_other',
      server: join(dir, 'config.json'),
    });
    conflicting.release();

    const manager = new CollectorManager({
      daemonUrl: 'ws://127.0.0.1:6767/ws',
      daemonServerId: SERVER_ID,
      configPath: join(dir, 'config.json'),
      stateRoot: join(dir, 'state'),
      localClient: STUB_CLIENT,
      getRemoteTarget: () => null,
      checkRemote: async () => false,
      getLocalCenter: async () => ({ db: center.db, reservedSources: [] }),
      afterBatch: () => {},
      log: () => {},
      openSource: async () => ({ sdk }),
      optionalFileCounter: () => async () => 0,
      createCollector: fakeWorkerFactory().createCollector,
    });
    managers.push(manager);

    await expect(manager.startWorker(SOURCE, inProcessClient(center.db, SOURCE), {
      mode: 'local',
      stateDir,
      stateServer: join(dir, 'config.json'),
      isActive: () => true,
      useRemoteWorkspaces: false,
      logLine: 'should fail',
    })).rejects.toThrow(/belongs to source/);

    expect(manager.activeWorkerIds()).toEqual([]);
    expect(sdkClose).toHaveBeenCalledOnce();
  });

  it('serves remote collector enroll and ingest handlers through executeIngestOp', async () => {
    const dir = makeDir();
    const center = startCenter();
    centers.push(center);
    const afterBatch = vi.fn();

    const manager = new CollectorManager({
      daemonUrl: 'ws://127.0.0.1:6767/ws',
      daemonServerId: SERVER_ID,
      configPath: join(dir, 'config.json'),
      stateRoot: join(dir, 'state'),
      localClient: STUB_CLIENT,
      getRemoteTarget: () => null,
      checkRemote: async () => false,
      getLocalCenter: async () => ({ db: center.db, reservedSources: [] }),
      afterBatch,
      log: () => {},
      openSource: async () => ({ sdk: new FakePaseo() }),
      optionalFileCounter: () => async () => 0,
      createCollector: fakeWorkerFactory().createCollector,
      listHosts: async () => ({ self: { serverId: SERVER_ID, label: 'Primary' }, hosts: [] }),
    });
    managers.push(manager);

    let activeCenter: { db: typeof center.db; reservedSources: string[] } | null = null;
    const handlers = manager.createRemoteCollectorHandlers(() => activeCenter);

    expect(() => handlers.enroll({ serverId: 'srv_laptop', label: 'Laptop' })).toThrow(/not ready/);
    expect(() => handlers.ingest('checkpoint', { serverId: 'srv_laptop', label: 'Laptop', payload: { agentId: 'a1' } })).toThrow(/not ready/);

    activeCenter = { db: center.db, reservedSources: [] };
    const enrolled = handlers.enroll({ serverId: 'srv_laptop', label: 'Laptop' });
    expect(enrolled).toEqual({ mode: 'push', sourceId: 'paseo-laptop', serverId: 'srv_laptop', machine: 'Laptop' });

    // Local host already selected by primary -> collected_by_primary
    manager.applyPreferences(settings.schema.parse({ selectedHosts: [SERVER_ID] }));
    expect(handlers.enroll({ serverId: SERVER_ID, label: 'Primary' })).toEqual({ mode: 'collected_by_primary' });

    const lease = handlers.ingest('lease', {
      serverId: 'srv_laptop',
      label: 'Laptop',
      payload: {
        source_id: 'paseo-laptop',
        instance_id: 'writer-laptop-01',
        server_id: 'srv_laptop',
        collector_version: '0.3.0',
      },
    }) as { lease_epoch: number };
    expect(lease.lease_epoch).toBe(1);

    const writer = new PaseoWriter(center, 'writer-laptop-01');
    writer.epoch = lease.lease_epoch;
    handlers.ingest('snapshot', {
      serverId: 'srv_laptop',
      label: 'Laptop',
      payload: {
        ...writer.snapshotBody([agent('ag_laptop_1')]),
        source_id: 'paseo-laptop',
        daemon: { status: 'connected', error: null, server_id: 'srv_laptop' },
      },
    });
    handlers.ingest('batch', {
      serverId: 'srv_laptop',
      label: 'Laptop',
      payload: {
        ...writer.batchBody('ag_laptop_1', null, { epoch: 'ep-1', seq: 1 }, [event('msg:laptop:1', 1)]),
        source_id: 'paseo-laptop',
      },
    });
    expect(afterBatch).toHaveBeenCalledOnce();
    await manager.stop();
  });

  it('fences refresh/reconcile while suspended or stopping and reconciles cleanly once resumed', async () => {
    const dir = makeDir();
    const center = startCenter();
    centers.push(center);
    let stopGate: PromiseWithResolvers<void> | undefined;
    let stopEntered: PromiseWithResolvers<void> | undefined;
    const { createCollector } = fakeWorkerFactory({
      onStop: async () => {
        if (stopEntered) {
          stopEntered.resolve();
          await stopGate?.promise;
        }
      },
    });
    const getLocalCenter = vi.fn(async () => ({ db: center.db, reservedSources: [] }));
    const openSource = vi.fn(async () => ({ sdk: new FakePaseo() }));
    let remoteTarget: RemoteCenterSettings | null = null;
    const checkRemote = vi.fn(async () => Boolean(remoteTarget));

    const manager = new CollectorManager({
      daemonUrl: 'ws://127.0.0.1:6767/ws',
      daemonServerId: SERVER_ID,
      configPath: join(dir, 'config.json'),
      stateRoot: join(dir, 'state'),
      localClient: STUB_CLIENT,
      getRemoteTarget: () => remoteTarget,
      checkRemote,
      getLocalCenter,
      afterBatch: () => {},
      log: () => {},
      openSource,
      optionalFileCounter: () => async () => 0,
      createCollector,
      listHosts: async () => ({ self: { serverId: SERVER_ID, label: 'Primary' }, hosts: [] }),
      enrollRemoteCollector: async () => ({
        mode: 'push',
        sourceId: 'paseo-primary',
        serverId: SERVER_ID,
        machine: 'Primary',
      }),
      createRemoteClient: () => inProcessClient(center.db, SOURCE),
    });
    managers.push(manager);

    manager.applyPreferences(settings.schema.parse({ selectedHosts: [SERVER_ID] }));
    await manager.reconcile();
    expect(manager.activeWorkerIds()).toEqual([SERVER_ID]);

    // 1. stopAllWorkers({ suspend: true }) fences all refresh/reconcile calls until resume().
    await manager.stopAllWorkers({ suspend: true });
    expect(manager.isSuspended).toBe(true);
    expect(manager.activeWorkerIds()).toEqual([]);
    getLocalCenter.mockClear();
    openSource.mockClear();

    manager.refresh();
    await manager.reconcile();
    expect(getLocalCenter).not.toHaveBeenCalled();
    expect(openSource).not.toHaveBeenCalled();
    expect(manager.activeWorkerIds()).toEqual([]);

    manager.resume();
    expect(manager.isSuspended).toBe(false);
    await vi.waitFor(() => expect(manager.activeWorkerIds()).toEqual([SERVER_ID]));
    expect(openSource).toHaveBeenCalledOnce();

    // 2. A concurrent refresh() during an in-flight stopAllWorkers() cannot start a worker or get clobbered.
    stopEntered = Promise.withResolvers<void>();
    stopGate = Promise.withResolvers<void>();
    const stopPromise = manager.stopAllWorkers();
    await stopEntered.promise;

    remoteTarget = { url: 'http://primary.local:7718', token: 'tok-9999' };
    checkRemote.mockClear();
    manager.refresh();
    await Promise.resolve();
    expect(checkRemote).not.toHaveBeenCalled();
    expect(manager.remoteCollectionMode).toBe('pending');

    stopEntered = undefined;
    stopGate.resolve();
    await stopPromise;

    await vi.waitFor(() => expect(manager.remoteCollectionMode).toBe('push'));
    expect(manager.activeWorkerIds()).toEqual([SERVER_ID]);
  });

  it('deduplicates duplicate selectedHosts entries so only one worker opens StateDir', async () => {
    const dir = makeDir();
    const center = startCenter();
    centers.push(center);
    const { created, createCollector } = fakeWorkerFactory();
    const openSource = vi.fn(async () => ({ sdk: new FakePaseo() }));

    const manager = new CollectorManager({
      daemonUrl: 'ws://127.0.0.1:6767/ws',
      daemonServerId: SERVER_ID,
      configPath: join(dir, 'config.json'),
      stateRoot: join(dir, 'state'),
      localClient: STUB_CLIENT,
      getRemoteTarget: () => null,
      checkRemote: async () => false,
      getLocalCenter: async () => ({ db: center.db, reservedSources: [] }),
      afterBatch: () => {},
      log: () => {},
      openSource,
      optionalFileCounter: () => async () => 0,
      createCollector,
      listHosts: async () => ({ self: { serverId: SERVER_ID, label: 'Primary' }, hosts: [] }),
    });
    managers.push(manager);

    manager.applyPreferences(settings.schema.parse({ selectedHosts: [SERVER_ID, SERVER_ID, SERVER_ID] }));
    await manager.reconcile();

    expect(openSource).toHaveBeenCalledOnce();
    expect(created).toHaveLength(1);
    expect(manager.activeWorkerIds()).toEqual([SERVER_ID]);
    expect(manager.importProgress(center.db).sources).toHaveLength(1);
  });

  it('releases StateDir lock and closes ledger even when sdk.close() or worker.stop() throws during rollback', async () => {
    const dir = makeDir();
    const center = startCenter();
    centers.push(center);
    const ledgerCloseSpy = vi.spyOn(HistoryImport.prototype, 'close');
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      // Case A: createCollector throws after StateDir.open + HistoryImport succeed, AND sdk.close() throws.
      const sdkA = new FakePaseo();
      const sdkAClose = vi.spyOn(sdkA, 'close').mockRejectedValueOnce(new Error('sdk close boom'));
      const managerA = new CollectorManager({
        daemonUrl: 'ws://127.0.0.1:6767/ws',
        daemonServerId: SERVER_ID,
        configPath: join(dir, 'config.json'),
        stateRoot: join(dir, 'state'),
        localClient: STUB_CLIENT,
        getRemoteTarget: () => null,
        checkRemote: async () => false,
        getLocalCenter: async () => ({ db: center.db, reservedSources: [] }),
        afterBatch: () => {},
        log: () => {},
        openSource: async () => ({ sdk: sdkA }),
        optionalFileCounter: () => async () => 0,
        createCollector: () => {
          throw new Error('collector ctor boom');
        },
      });
      managers.push(managerA);

      const stateDirA = join(dir, 'state', SOURCE.sourceId);
      await expect(managerA.startWorker(SOURCE, inProcessClient(center.db, SOURCE), {
        mode: 'local',
        stateDir: stateDirA,
        stateServer: join(dir, 'config.json'),
        isActive: () => true,
        useRemoteWorkspaces: false,
        logLine: 'unused',
      })).rejects.toThrow('collector ctor boom');

      expect(sdkAClose).toHaveBeenCalledOnce();
      expect(ledgerCloseSpy).toHaveBeenCalledTimes(1);
      // OS lock MUST be released so StateDir.open succeeds immediately.
      const reopenedA = StateDir.open(stateDirA, { sourceId: SOURCE.sourceId, serverId: SERVER_ID, server: join(dir, 'config.json') });
      reopenedA.release();

      // Case B: worker.start() throws AND worker.stop() throws before closing SDK or releasing StateDir.
      const sdkB = new FakePaseo();
      const sdkBClose = vi.spyOn(sdkB, 'close');
      const managerB = new CollectorManager({
        daemonUrl: 'ws://127.0.0.1:6767/ws',
        daemonServerId: SERVER_ID,
        configPath: join(dir, 'config.json'),
        stateRoot: join(dir, 'state'),
        localClient: STUB_CLIENT,
        getRemoteTarget: () => null,
        checkRemote: async () => false,
        getLocalCenter: async () => ({ db: center.db, reservedSources: [] }),
        afterBatch: () => {},
        log: () => {},
        openSource: async () => ({ sdk: sdkB }),
        optionalFileCounter: () => async () => 0,
        createCollector: () => ({
          historyInventoryReady: false,
          async start() { throw new Error('worker start boom'); },
          async stop() { throw new Error('worker stop boom'); },
        }),
      });
      managers.push(managerB);

      const stateDirB = join(dir, 'state', 'second-source');
      const sourceB: PaseoSource = { sourceId: 'paseo-second', machine: 'second', serverId: 'srv_second' };
      await expect(managerB.startWorker(sourceB, inProcessClient(center.db, sourceB), {
        mode: 'local',
        stateDir: stateDirB,
        stateServer: join(dir, 'config.json'),
        isActive: () => true,
        useRemoteWorkspaces: false,
        logLine: 'unused',
      })).rejects.toThrow('worker start boom');

      expect(sdkBClose).toHaveBeenCalledOnce();
      expect(ledgerCloseSpy).toHaveBeenCalledTimes(2);
      const reopenedB = StateDir.open(stateDirB, { sourceId: sourceB.sourceId, serverId: sourceB.serverId, server: join(dir, 'config.json') });
      reopenedB.release();
    } finally {
      ledgerCloseSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it('reports local daemon history importProgress in Client Mode remote-push even when selectedHosts is empty', async () => {
    const dir = makeDir();
    const center = startCenter();
    centers.push(center);
    const { createCollector } = fakeWorkerFactory();
    const laptopSource: PaseoSource = { sourceId: 'paseo-laptop', serverId: 'srv_laptop', machine: 'Laptop' };
    const manager = new CollectorManager({
      daemonUrl: 'ws://127.0.0.1:6767/ws',
      daemonServerId: 'srv_laptop',
      configPath: join(dir, 'config.json'),
      stateRoot: join(dir, 'state'),
      localClient: STUB_CLIENT,
      getRemoteTarget: () => ({ url: 'http://mac-mini:7718', token: 'tok-remote-12345678' }),
      checkRemote: async () => true,
      getLocalCenter: async () => null,
      afterBatch: () => {},
      log: () => {},
      openSource: async () => ({ sdk: new FakePaseo() }),
      optionalFileCounter: () => async () => 0,
      createCollector,
      enrollRemoteCollector: async () => ({ mode: 'push', ...laptopSource }),
      createRemoteClient: () => inProcessClient(center.db, laptopSource),
      listHosts: async () => ({ self: { serverId: 'srv_laptop', label: 'Laptop' }, hosts: [] }),
    });
    managers.push(manager);

    manager.applyPreferences(settings.schema.parse({ selectedHosts: [], readClosed: true }));
    await manager.reconcile();
    expect(manager.remoteCollectionMode).toBe('push');
    expect(manager.importProgress(undefined).sources).toEqual([
      { serverId: 'srv_laptop', total: 0, completed: 0, ready: true },
    ]);
    await manager.stop();
  });

  it('enrolls and pushes local sessions through PaseoHostTransport when Client Mode uses a paired Paseo host', async () => {
    const dir = makeDir();
    const center = startCenter();
    centers.push(center);
    const { createCollector } = fakeWorkerFactory();
    const laptopSource: PaseoSource = { sourceId: 'paseo-laptop', serverId: 'srv_laptop', machine: 'Laptop' };
    const enrollCollector = vi.fn(async () => ({ mode: 'push' as const, ...laptopSource }));
    const createCollectorClient = vi.fn(() => inProcessClient(center.db, laptopSource));

    const manager = new CollectorManager({
      daemonUrl: 'ws://127.0.0.1:6767/ws',
      daemonServerId: 'srv_laptop',
      configPath: join(dir, 'config.json'),
      stateRoot: join(dir, 'state'),
      localClient: STUB_CLIENT,
      paseoHost: {
        ping: vi.fn(),
        invoke: vi.fn(),
        subscribe: vi.fn(),
        enrollCollector,
        createCollectorClient,
        releaseActive: vi.fn(async () => {}),
        close: vi.fn(async () => {}),
      },
      getRemoteTarget: () => ({ transport: 'paseo-host', serverId: 'srv_relay_primary', label: 'Relay Primary', pluginId: 'task-manager' }),
      checkRemote: async () => true,
      getLocalCenter: async () => null,
      afterBatch: () => {},
      log: () => {},
      openSource: async () => ({ sdk: new FakePaseo() }),
      optionalFileCounter: () => async () => 0,
      createCollector,
      listHosts: async () => ({ self: { serverId: 'srv_laptop', label: 'Laptop' }, hosts: [] }),
    });
    managers.push(manager);

    await manager.reconcile();
    expect(manager.remoteCollectionMode).toBe('push');
    expect(enrollCollector).toHaveBeenCalledWith(
      { transport: 'paseo-host', serverId: 'srv_relay_primary', label: 'Relay Primary', pluginId: 'task-manager' },
      { serverId: 'srv_laptop', label: 'Laptop' },
    );
    expect(createCollectorClient).toHaveBeenCalledWith(
      { transport: 'paseo-host', serverId: 'srv_relay_primary', label: 'Relay Primary', pluginId: 'task-manager' },
      { serverId: 'srv_laptop', label: 'Laptop' },
    );
    expect(manager.activeWorkerIds()).toEqual(['srv_laptop']);
    await manager.stop();
  });
});
