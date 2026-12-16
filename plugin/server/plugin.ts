import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { createPaseoClient } from '@getpaseo/client';
import type { PluginServerContext } from '@getpaseo/plugin/server';

import { IngestError } from '../../src/server/ingest-repo.ts';
import pkg from '../package.json' with { type: 'json' };
import { askSteward } from '../shared/models.ts';
import { classifyInstall, onboardingAct, onboardingStatus } from '../shared/onboarding.ts';
import { latestRelease } from '../shared/releases.ts';
import {
  catalogOverview, centerStatus, contextSkills, importProgress, remoteCenterConfig, remoteCenterPing,
  remoteCollectorEnroll, remoteCollectorIngest, settings, storageState,
} from '../shared/settings.ts';
import { analysisAgents } from './analysis-agent.ts';
import { registerBase } from './base.ts';
import { CenterRuntime } from './center-runtime.ts';
import { CollectorManager } from './collector-manager.ts';
import { agentReads } from './collector/sdk.ts';
import { localDaemonAuthOptions, pluginPaths } from './config.ts';
import { createContextJumpBridge, createContextLifecycleHandlers } from './context-hooks.ts';
import { listPaseoClaudeModels, listPaseoModels, registerModelHandlers } from './models.ts';
import { OnboardingStore } from './onboarding.ts';
import { createLocalPaseoToolsController } from './paseo-tools.ts';
import { createPaseoHostTransport } from './paseo-host-transport.ts';
import { readLatestRelease } from './releases.ts';
import { createPluginRpcBridge } from './remote-center.ts';
import { findPluginInstallDir, setPluginInstallDir } from './runtime-paths.ts';
import { getBundledSkillsStatus, installBundledSkills } from './skills-installer.ts';
import { createSteward, createStewardPermissionGuard, openSteward } from './steward.ts';
import { upstreamReader } from './upstream.ts';

declare const CHECKOUT_WEB_DIR: string | undefined;

const DAEMON_CONNECT_TIMEOUT_MS = 5_000;
const CATALOG_PROBE_TIMEOUT_MS = 3_000;

const checkoutWebDir = (daemonHome: string): string =>
  typeof CHECKOUT_WEB_DIR === 'string'
    ? CHECKOUT_WEB_DIR
    : resolve(findPluginInstallDir(daemonHome), '..', 'dist', 'web');

export default function contribute(server: Pick<PluginServerContext, 'registerSettings' | 'handle' | 'addHook'>) {
  const stored = server.registerSettings(settings);
  server.handle(latestRelease, () => readLatestRelease());
  const cfg = pluginPaths();
  setPluginInstallDir(findPluginInstallDir(cfg.daemonHome));

  const localAuth = localDaemonAuthOptions(cfg.daemonHome);
  const local = createPaseoClient({
    url: cfg.daemonUrl,
    clientId: 'paseo-task-manager-' + randomUUID(),
    connectTimeoutMs: DAEMON_CONNECT_TIMEOUT_MS,
    ...(localAuth as Record<string, unknown>),
  });

  // Paseo supplies the Overview for registry installations. Local installations
  // only get the host's Details section, so they need the bundled overview.
  server.handle(catalogOverview, async () => {
    // Lazy import is required by build.mjs optionalCheckout so bundles still load if internal SDK exports change.
    const { DaemonClient } = await import('@getpaseo/client/internal/daemon-client');
    const client = new DaemonClient({
      url: cfg.daemonUrl,
      clientId: randomUUID(),
      clientType: 'cli',
      connectTimeoutMs: CATALOG_PROBE_TIMEOUT_MS,
      reconnect: { enabled: false },
      ...localAuth,
    });
    try {
      await client.connect();
      const installDir = findPluginInstallDir(cfg.daemonHome);
      const entry = (await client.listPlugins()).find((p) => p.path === installDir);
      const identity = entry?.installation?.identity;
      return Boolean(identity && identity.kind !== 'directory' && identity.registry?.id);
    } finally {
      await client.close();
    }
  });

  const log = (line: string) => console.info(line);
  const analysis = analysisAgents(local, cfg.stateRoot);

  // Capture pre-boot disk signals before CenterRuntime creates a new database so fresh installs are detected accurately.
  const hadPriorDatabase = existsSync(join(dirname(cfg.configPath), 'database.json'))
    || existsSync(join(cfg.stateRoot, 'task-manager.db'));

  const paseoHost = createPaseoHostTransport({
    daemonUrl: cfg.daemonUrl,
    daemonHome: cfg.daemonHome,
    localServerId: cfg.daemonServerId,
  });

  const bridge = createPluginRpcBridge(server, () => runtime.remoteCenter, { paseoHost });

  const collectors = new CollectorManager({
    daemonUrl: cfg.daemonUrl,
    daemonHome: cfg.daemonHome,
    daemonServerId: cfg.daemonServerId,
    configPath: cfg.configPath,
    stateRoot: cfg.stateRoot,
    localClient: local,
    paseoHost,
    getRemoteTarget: () => runtime.remoteCenter,
    checkRemote: (target) => runtime.checkRemote(target),
    getLocalCenter: () => runtime.waitForLocalCenter(),
    afterBatch: () => runtime.enforceToolLimit(),
    log,
  });

  const upstream = upstreamReader(
    async (id) => {
      await local.connect();
      const api = await local.hosts.client(id);
      return { ...agentReads(api.agents), close: () => api.dispose() };
    },
    (id) => collectors.isSelected(id),
    () => collectors.preferences.readClosed,
  );

  const collectorHandlers = collectors.createRemoteCollectorHandlers(() => runtime.currentLocalCenter());
  const contextJumpBridge = createContextJumpBridge();

  const runtime = new CenterRuntime({
    paths: cfg,
    daemonServerId: cfg.daemonServerId,
    webDir: checkoutWebDir(cfg.daemonHome),
    log,
    upstream,
    jumpDispatcher: contextJumpBridge.dispatcher,
    paseoHostSelection: () => collectors.hostSelection(),
    paseoRunner: analysis.run,
    claudeModels: () => listPaseoClaudeModels(local),
    paseoModels: () => listPaseoModels(local),
    mountExtra: (app, requireUser) =>
      bridge.mountHttp(app, requireUser, { serverId: cfg.daemonServerId, version: pkg.version }, collectorHandlers),
    getRemoteCollectionMode: () => collectors.remoteCollectionMode,
    paseoHost,
    onBeforeStopLocal: async () => {
      const release = collectors.suspend();
      try {
        await collectors.stopAllWorkers();
        return release;
      } catch (err) {
        release();
        throw err;
      }
    },
    onModeChanged: () => bridge.notifyModeChanged(),
    onRefreshCollectors: () => collectors.refresh(),
  });

  let settingsReady = false;
  let stopped = false;

  const onboarding = new OnboardingStore(cfg.stateRoot);
  let onboardingInit: Promise<void> | undefined;
  const ensureOnboarding = () => {
    onboardingInit ??= (async () => {
      let hasSelectedHosts = collectors.preferences.selectedHosts.length > 0;
      if (!hasSelectedHosts && !settingsReady) {
        try {
          const initial = await stored.read();
          if (initial.status === 'ready') hasSelectedHosts = initial.values.selectedHosts.length > 0;
        } catch {
          // Fall back to pre-boot disk signals if settings cannot be read yet.
        }
      }
      onboarding.init(classifyInstall({
        hasRemoteCenter: runtime.isRemoteMode,
        hasSelectedHosts,
        hasDatabase: hadPriorDatabase,
      }));
    })();
    return onboardingInit;
  };
  server.handle(onboardingStatus, async () => {
    await ensureOnboarding();
    return onboarding.view();
  });
  server.handle(onboardingAct, async ({ action, step }) => {
    await ensureOnboarding();
    return onboarding.act(action, step ?? null);
  });

  runtime.start();
  if (!runtime.isRemoteMode) {
    void analysis.sweepOrphanWorkspaces()
      .then((count) => { if (count > 0) log(`archived ${count} leftover analysis workspace${count === 1 ? '' : 's'}`); })
      .catch((err) => console.warn('Could not sweep leftover analysis workspaces', String(err)));
  }

  const reads = runtime.reads();
  const writer = () => runtime.writeContext();
  registerBase(bridge.server, {
    ...reads,
    writer,
    onSessionMapViewed: (sessionKey) => runtime.onSessionMapViewed(sessionKey),
    schedulerActivity: () => runtime.schedulerActivity(),
  });
  contextJumpBridge.register(bridge.server);

  const paseoTools = createLocalPaseoToolsController(cfg.daemonUrl, cfg.daemonHome);
  registerModelHandlers(server, {
    currentCenter: () => runtime.currentCenter(),
    isRemoteMode: () => runtime.isRemoteMode,
    isStopped: () => runtime.isStopped,
    paseoTools,
  });

  const stewardGuard = createStewardPermissionGuard(cfg.stateRoot);
  const contextHooks = createContextLifecycleHandlers({
    serverId: cfg.daemonServerId,
    currentDb: () => runtime.currentDb(),
  });
  const removeStewardHook = server.addHook('agent.open.before', async ({ request }) =>
    analysis.open(request) ?? openSteward(request, () => runtime.stewardReadContext(), (agentId) => stewardGuard.track(agentId)),
  );
  const removeStewardPermissionHook = server.addHook('agent.permission.before', async ({ agent, request }, { paseo }) => {
    contextHooks.onPermissionBefore({ agent, request });
    try {
      await stewardGuard.handlePermission({ agent, request }, (agentId, options) =>
        paseo.agents.ref(agentId).respondToPermission(options),
      );
    } catch (error) {
      console.warn('Could not respond to Steward permission request', agent.id, request.id, String(error));
    }
  });
  const removeContextTurnAfterHook = server.addHook('agent.turn.after', async (payload) => {
    contextHooks.onTurnAfter(payload);
  });
  const removeContextPermAfterHook = server.addHook('agent.permission.after', async (payload) => {
    contextHooks.onPermissionAfter(payload);
  });
  const removeStewardArchiveHook = server.addHook('agent.archive.after', async ({ agent }) => {
    stewardGuard.forget(agent.id);
  });
  const removeStewardCloseHook = server.addHook('agent.close.after', async ({ agent }) => {
    stewardGuard.forget(agent.id);
  });
  server.handle(askSteward, async (input) => {
    const center = await runtime.requireRunningCenter('Ask Steward runs on the primary center host. Open it on your primary center host.');
    await local.connect();
    return createSteward(
      (options) => local.agents.create(options),
      cfg.stateRoot,
      cfg.daemonServerId,
      center.settings.stewardModel(),
      input,
      {
        listModes: (provider) => local.providers.listModes(provider),
        trackAgent: (agentId) => stewardGuard.track(agentId),
      },
    );
  });

  server.handle(storageState, (input) => runtime.storageUsage(input));
  server.handle(centerStatus, (input) => runtime.status(input));
  server.handle(remoteCenterConfig, (input) => runtime.configureRemote(input));
  server.handle(remoteCenterPing, async () => {
    if (runtime.isRemoteMode) {
      return { ok: false as const, error: 'Target Paseo host is in Client Mode, not Host Mode.' };
    }
    const localCenter = await runtime.waitForLocalCenter();
    if (!localCenter) {
      const status = await runtime.status({});
      return { ok: false as const, error: status.reason || 'Host Mode center is not ready yet.' };
    }
    return { ok: true as const, serverId: cfg.daemonServerId, version: pkg.version };
  });
  server.handle(remoteCollectorEnroll, async (input) => {
    if (runtime.isRemoteMode) {
      throw new Error('Target Paseo host is in Client Mode, not Host Mode.');
    }
    await runtime.waitForLocalCenter();
    return collectorHandlers.enroll(input);
  });
  server.handle(remoteCollectorIngest, async ({ op, serverId, label, payload }) => {
    if (runtime.isRemoteMode) {
      return { ok: false as const, status: 503, code: 'remote_mode', message: 'Target Paseo host is in Client Mode, not Host Mode.' };
    }
    try {
      await runtime.waitForLocalCenter();
      const result = await collectorHandlers.ingest(op, { serverId, label, payload });
      return { ok: true as const, result };
    } catch (err) {
      if (err instanceof IngestError) {
        return {
          ok: false as const,
          status: err.status,
          code: err.code,
          message: err.message,
          ...(err.checkpoint ? { checkpoint: err.checkpoint } : {}),
        };
      }
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false as const, status: 500, code: 'internal_error', message };
    }
  });
  server.handle(importProgress, () => collectors.importProgress(runtime.currentDb()));
  server.handle(contextSkills, ({ action }) =>
    action === 'install' ? installBundledSkills() : getBundledSkillsStatus(),
  );

  let settingsChanged = false;
  function applySettings(state: Awaited<ReturnType<typeof stored.read>>) {
    settingsReady = state.status === 'ready';
    const next = state.status === 'ready' ? state.values : settings.schema.parse({});
    runtime.setToolLimit(next.toolLimit, settingsReady);
    collectors.applyPreferences(next);
  }
  const unsubscribe = stored.subscribe((state) => {
    settingsChanged = true;
    applySettings(state);
  });
  void stored.read()
    .then((state) => { if (!settingsChanged && !stopped) applySettings(state); })
    .catch((err) => console.error('collector settings', String(err)));

  collectors.startPolling();

  return async () => {
    stopped = true;
    analysis.stop();
    removeStewardHook();
    removeStewardPermissionHook();
    removeStewardArchiveHook();
    removeStewardCloseHook();
    removeContextTurnAfterHook();
    removeContextPermAfterHook();
    await unsubscribe();
    try {
      await collectors.stop();
    } finally {
      try {
        await runtime.stop();
      } finally {
        try {
          await paseoHost.close();
        } finally {
          await local.close();
        }
      }
    }
  };
}
