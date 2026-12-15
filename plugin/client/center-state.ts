import type { HostDirectory } from '@getpaseo/client';
import type { RpcInput, RpcOutput } from '@getpaseo/plugin';
import { usePaseo, useRpc } from '@getpaseo/plugin/client';
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { canonicalProbeModel, type ModelProvider } from '../../src/shared/model-settings.ts';
import {
  modelCatalog, modelSettings, paseoToolsConfig, workerCheck,
  type PaseoToolsState, type ProbeMode,
} from '../shared/models.ts';
import { centerStatus, importProgress, remoteCenterConfig } from '../shared/settings.ts';

export const BASE_QUERY_PREFIX = 'task-base';
export const CENTER_STATUS_STALE_MS = 10_000;
export const MODELS_READY_STALE_MS = 15_000;
export const MODELS_POLL_MS = 30_000;
export const PROBE_POLL_MS = 1_500;
export const HOST_DIRECTORY_POLL_MS = 10_000;

export type CenterStatusData = RpcOutput<typeof centerStatus>;
export type RemoteCenterData = RpcOutput<typeof remoteCenterConfig>;
export type ModelSettingsData = RpcOutput<typeof modelSettings>;
export type ModelChange = NonNullable<RpcInput<typeof modelSettings>['change']>;
export type ModelProviderState = ModelSettingsData['providers'][number];
export type ModelCatalogEntry = RpcOutput<typeof modelCatalog>['providers'][number];
export type PaseoToolsData = PaseoToolsState;
export type LastSyncEntry = RpcOutput<typeof importProgress>['lastSync'][number];

export type RemoteConnectMethod = 'paseo-host' | 'pairing' | 'manual';

export type RemoteDraft = {
  method?: RemoteConnectMethod;
  manual?: boolean;
  hostServerId?: string;
  hostLabel?: string;
  pairingCode: string;
  url: string;
  token: string;
  certSha256?: string;
};

export type RemoteConnectPayload =
  | { transport: 'paseo-host'; hostServerId: string; hostLabel?: string }
  | { pairingCode: string }
  | { url: string; token?: string; certSha256?: string };

/** Human-friendly display label for a connected or configured remote Host Mode center. */
export function formatRemoteTarget(input: {
  remoteTransport?: 'https' | 'paseo-host';
  remoteHostLabel?: string | null;
  remoteServerId?: string | null;
  remoteUrl?: string;
} | undefined): string {
  if (!input) return '';
  if (input.remoteTransport === 'paseo-host') {
    if (input.remoteHostLabel) return `${input.remoteHostLabel} (Paseo host)`;
    if (input.remoteServerId) return `Paseo host (${input.remoteServerId})`;
  }
  return input.remoteUrl ?? '';
}

/**
 * Canonical React Query keys shared across Base screens, Settings, and Onboarding so
 * reads deduplicate automatically and `base.changes` invalidations reach every subscriber.
 */
export const queryKeys = {
  basePrefix: [BASE_QUERY_PREFIX] as const,
  base: (hostId: string, read: string, input: object = {}) => [BASE_QUERY_PREFIX, hostId, read, input] as const,
  centerStatusPrefix: ['task-manager-center-status'] as const,
  centerStatus: (hostId?: string) => (hostId ? ['task-manager-center-status', hostId] : ['task-manager-center-status']) as readonly string[],
  remoteConfigPrefix: ['task-manager-remote-config'] as const,
  remoteConfig: (hostId?: string) => (hostId ? ['task-manager-remote-config', hostId] : ['task-manager-remote-config']) as readonly string[],
  modelsPrefix: ['task-manager-models-ready'] as const,
  models: (hostId?: string) => (hostId ? ['task-manager-models-ready', hostId] : ['task-manager-models-ready']) as readonly string[],
  modelCatalogPrefix: ['task-manager-model-catalog'] as const,
  modelCatalog: (hostId: string | undefined, signature: string | undefined) => ['task-manager-model-catalog', hostId, signature] as const,
  providerProbePrefix: ['task-manager-probe'] as const,
  providerProbe: (hostId: string | undefined, provider: ModelProvider, scope: string, model?: string, mode?: ProbeMode, effort?: string) => {
    const canonical = canonicalProbeModel(provider, model);
    const trimmedEffort = effort?.trim() || undefined;
    const base = canonical
      ? ['task-manager-probe', hostId, provider, scope, canonical]
      : ['task-manager-probe', hostId, provider, scope];
    const withMode = mode && mode !== 'analysis' ? [...base, mode] : base;
    return (trimmedEffort ? [...withMode, `effort:${trimmedEffort}`] : withMode) as readonly (string | undefined)[];
  },
  paseoToolsPrefix: ['task-manager-paseo-tools'] as const,
  paseoTools: (hostId?: string) => (hostId ? ['task-manager-paseo-tools', hostId] : ['task-manager-paseo-tools']) as readonly string[],
  hostDirectory: (hostId?: string) => (hostId ? ['task-manager-host-directory', hostId] : ['task-manager-host-directory']) as readonly string[],
  importProgress: (hostId?: string) => (hostId ? ['task-manager-import-progress', hostId] : ['task-manager-import-progress']) as readonly string[],
  onboarding: (hostId: string) => ['task-manager-onboarding', hostId] as const,
  catalogOverview: (hostId: string) => ['task-manager-catalog-overview', hostId] as const,
};

function sameQueryKey(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.length === b.length && a.every((part, idx) => Object.is(part, b[idx]));
}

/**
 * Invalidates all center-dependent caches after mode, network, or recovery transitions.
 * Pass `skipKey` when the caller just wrote the latest snapshot for that key via `setQueryData`.
 */
export function invalidateCenterQueries(
  cache: Pick<QueryClient, 'invalidateQueries'>,
  options: { skipKey?: readonly unknown[] } = {},
): void {
  const { skipKey } = options;
  const prefixes: ReadonlyArray<readonly unknown[]> = [
    queryKeys.centerStatusPrefix,
    queryKeys.basePrefix,
    queryKeys.modelsPrefix,
    queryKeys.modelCatalogPrefix,
    queryKeys.providerProbePrefix,
    queryKeys.paseoToolsPrefix,
    queryKeys.remoteConfigPrefix,
  ];
  for (const queryKey of prefixes) {
    if (skipKey && skipKey[0] === queryKey[0]) {
      void cache.invalidateQueries({ queryKey, predicate: (query) => !sameQueryKey(query.queryKey, skipKey) });
    } else {
      void cache.invalidateQueries({ queryKey });
    }
  }
}

/**
 * Whether a `center.remote` RPC response represents persisted host state safe to write into React Query cache.
 * Draft `test(payload)` probes and secret-revealing actions must never overwrite or pollute the live cache.
 */
export function shouldCacheRemoteAction(input: RpcInput<typeof remoteCenterConfig>): boolean {
  if (input.action === 'reveal_pairing' || input.action === 'reveal_local_token') return false;
  if (input.action === 'test') {
    return input.transport === undefined
      && input.hostServerId === undefined
      && input.hostLabel === undefined
      && input.pluginId === undefined
      && input.pairingCode === undefined
      && input.url === undefined
      && input.token === undefined
      && input.certSha256 === undefined;
  }
  return true;
}

/** Strips plaintext pairing code and bearer token fields before storing a `center.remote` snapshot in cache. */
export function sanitizeRemoteCache(next: RemoteCenterData): RemoteCenterData {
  if (!('localToken' in next) && !('pairingCode' in next)) return next;
  const { localToken: _localToken, pairingCode: _pairingCode, ...safe } = next;
  return safe;
}

export function isLoopbackListen(listen: string | null | undefined): boolean {
  if (!listen) return false;
  return listen === '127.0.0.1' || listen === '::1' || listen === 'localhost';
}

/** Returns true when two http(s) remote center URLs normalize to the exact same endpoint. */
export function sameRemoteUrl(a: string | undefined, b: string | undefined): boolean {
  const left = a?.trim();
  const right = b?.trim();
  if (!left || !right) return false;
  try {
    const u1 = new URL(left);
    const u2 = new URL(right);
    if ((u1.protocol !== 'http:' && u1.protocol !== 'https:') || (u2.protocol !== 'http:' && u2.protocol !== 'https:')) {
      return false;
    }
    if (u1.username || u1.password || u2.username || u2.password) return false;
    return u1.origin + u1.pathname.replace(/\/+$/, '') === u2.origin + u2.pathname.replace(/\/+$/, '');
  } catch {
    return false;
  }
}

function resolveDraftMethod(draft: RemoteDraft): RemoteConnectMethod {
  if (draft.method) return draft.method;
  return draft.manual ? 'manual' : 'pairing';
}

export function buildRemoteDraftPayload(draft: RemoteDraft): RemoteConnectPayload {
  const method = resolveDraftMethod(draft);
  if (method === 'paseo-host') {
    const hostServerId = draft.hostServerId?.trim() ?? '';
    const hostLabel = draft.hostLabel?.trim() || undefined;
    return {
      transport: 'paseo-host',
      hostServerId,
      ...(hostLabel ? { hostLabel } : {}),
    };
  }
  if (method === 'pairing' && draft.pairingCode.trim()) {
    return { pairingCode: draft.pairingCode.trim() };
  }
  const certSha256 = draft.certSha256?.trim() || undefined;
  return {
    url: draft.url,
    token: draft.token || undefined,
    ...(certSha256 ? { certSha256 } : {}),
  };
}

export function canSubmitRemoteDraft(
  draft: RemoteDraft & { isConnectedClient: boolean; savedRemoteUrl?: string },
): boolean {
  const method = resolveDraftMethod(draft);
  if (method === 'paseo-host') {
    return Boolean(draft.hostServerId?.trim());
  }
  if (method === 'manual') {
    if (!draft.url.trim()) return false;
    if (draft.token.trim()) return true;
    return draft.isConnectedClient && sameRemoteUrl(draft.url, draft.savedRemoteUrl);
  }
  return Boolean(draft.pairingCode.trim());
}

/** Stable credential version string for one provider so probes reset immediately on credential/endpoint edits. */
export function providerProbeVersion(provider: Pick<ModelProviderState, 'account' | 'baseUrl' | 'stored'>): string {
  return [provider.account, provider.baseUrl, provider.stored.api_key, provider.stored.oauth_token].join(':');
}

/** Stable cache key signature that changes whenever a provider's credentials or endpoint change. */
export function providerCatalogSignature(providers: ReadonlyArray<ModelProviderState>): string {
  return providers
    .map((p) => [p.provider, p.enabled, providerProbeVersion(p)].join(':'))
    .join('|');
}

export function useCenterStatus(
  hostId?: string,
  options: { pollMs?: number; staleTime?: number; enabled?: boolean } = {},
) {
  const read = useRpc(centerStatus);
  const cache = useQueryClient();
  const key = useMemo(() => queryKeys.centerStatus(hostId), [hostId]);
  const query = useQuery({
    queryKey: key,
    queryFn: () => read({}),
    enabled: options.enabled ?? true,
    staleTime: options.staleTime ?? CENTER_STATUS_STALE_MS,
    refetchInterval: options.pollMs ?? false,
    retry: false,
  });
  const recover = useMutation({
    mutationFn: (action: 'retry' | 'fresh') => read({ action }),
    onSuccess: (next) => {
      cache.setQueryData(key, next);
      invalidateCenterQueries(cache, { skipKey: key });
    },
  });
  return { ...query, recover };
}

export function useRemoteConnection(options: {
  hostId?: string;
  enabled?: boolean;
  onConnected?(next: RemoteCenterData): void;
  onSwitchedToHost?(next: RemoteCenterData): void;
} = {}) {
  const { hostId, enabled = true, onConnected, onSwitchedToHost } = options;
  const remoteRpc = useRpc(remoteCenterConfig);
  const cache = useQueryClient();
  const key = useMemo(() => queryKeys.remoteConfig(hostId), [hostId]);
  const callbacksRef = useRef({ onConnected, onSwitchedToHost });
  callbacksRef.current = { onConnected, onSwitchedToHost };
  const query = useQuery({
    queryKey: key,
    queryFn: () => remoteRpc({ action: 'get' }).then(sanitizeRemoteCache),
    enabled,
    staleTime: CENTER_STATUS_STALE_MS,
    retry: false,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const clearMessages = useCallback(() => {
    setError('');
    setNotice('');
  }, []);

  const runAction = useCallback(async (
    input: RpcInput<typeof remoteCenterConfig>,
    fallbackError: string,
    invalidate: boolean,
  ): Promise<RemoteCenterData | undefined> => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const next = await remoteRpc(input);
      const cached = shouldCacheRemoteAction(input);
      if (cached) cache.setQueryData(key, sanitizeRemoteCache(next));
      if (invalidate) invalidateCenterQueries(cache, cached ? { skipKey: key } : {});
      return next;
    } catch (err) {
      setError(err instanceof Error ? err.message : fallbackError);
      return undefined;
    } finally {
      setBusy(false);
    }
  }, [cache, key, remoteRpc]);

  const test = useCallback(async (payload?: RemoteConnectPayload): Promise<RemoteCenterData | undefined> => {
    const next = await runAction({ action: 'test', ...(payload ?? {}) }, 'Connection test failed.', false);
    if (next && !next.remoteConnected) {
      setError(next.remoteError || 'Could not reach Host Mode center.');
    }
    return next;
  }, [runAction]);

  const connect = useCallback(async (payload: RemoteConnectPayload): Promise<RemoteCenterData | undefined> => {
    const next = await runAction({ action: 'save', ...payload }, 'Could not connect to Host Mode center.', true);
    if (next) callbacksRef.current.onConnected?.(next);
    return next;
  }, [runAction]);

  const switchToHost = useCallback(async (): Promise<RemoteCenterData | undefined> => {
    const next = await runAction({ action: 'clear' }, 'Could not switch to Host Mode.', true);
    if (next) callbacksRef.current.onSwitchedToHost?.(next);
    return next;
  }, [runAction]);

  const setNetwork = useCallback((allowNetwork: boolean): Promise<RemoteCenterData | undefined> => (
    runAction({ action: 'set_network', allowNetwork }, 'Could not update network listening.', true)
  ), [runAction]);

  const revealPairing = useCallback((): Promise<RemoteCenterData | undefined> => (
    runAction({ action: 'reveal_pairing' }, 'Could not build pairing code.', false)
  ), [runAction]);

  const revealLocalToken = useCallback((): Promise<RemoteCenterData | undefined> => (
    runAction({ action: 'reveal_local_token' }, 'Could not load bearer token.', false)
  ), [runAction]);

  return {
    state: query.data,
    isLoading: query.isPending,
    loadError: query.isError ? (query.error instanceof Error ? query.error.message : 'Could not load connection settings.') : '',
    busy,
    error,
    notice,
    setError,
    setNotice,
    clearMessages,
    test,
    connect,
    switchToHost,
    setNetwork,
    revealPairing,
    revealLocalToken,
  };
}

export function useHostDirectory(options: {
  hostId?: string;
  enabled?: boolean;
  pollMs?: number;
  includeSync?: boolean;
} = {}) {
  const { hostId, enabled = true, pollMs = HOST_DIRECTORY_POLL_MS, includeSync = false } = options;
  const api = usePaseo();
  const readProgress = useRpc(importProgress);

  const directoryQuery = useQuery<HostDirectory>({
    queryKey: queryKeys.hostDirectory(hostId),
    queryFn: () => api.hosts.list(),
    enabled,
    refetchInterval: pollMs,
    retry: false,
  });

  const progressQuery = useQuery({
    queryKey: queryKeys.importProgress(hostId),
    queryFn: () => readProgress({}),
    enabled: enabled && includeSync,
    refetchInterval: pollMs,
    retry: false,
  });

  const refetchDirectory = directoryQuery.refetch;
  const refetchProgress = progressQuery.refetch;
  const reload = useCallback(async (): Promise<boolean> => {
    const [dirResult] = await Promise.all([
      refetchDirectory(),
      includeSync ? refetchProgress() : Promise.resolve(undefined),
    ]);
    return !dirResult.isError;
  }, [includeSync, refetchDirectory, refetchProgress]);

  const directory = directoryQuery.data;
  const lastSync: LastSyncEntry[] | undefined = progressQuery.data?.lastSync;
  const failed = directoryQuery.isError;

  const known = useMemo(() => (directory ? [directory.self, ...directory.hosts] : []), [directory]);
  const selectableIds = useMemo(() => known.flatMap((h) => (h.serverId ? [h.serverId] : [])), [known]);

  return { directory, known, selectableIds, lastSync, failed, reload };
}

export function useModelProviders(options: {
  hostId?: string;
  enabled?: boolean;
  pollMs?: number;
  loadCatalog?: boolean;
} = {}) {
  const { hostId, enabled = true, pollMs, loadCatalog = true } = options;
  const readSettings = useRpc(modelSettings);
  const readCatalog = useRpc(modelCatalog);
  const cache = useQueryClient();
  const [saving, setSaving] = useState(false);
  const [reloadFailed, setReloadFailed] = useState(false);

  const settingsKey = useMemo(() => queryKeys.models(hostId), [hostId]);
  const settingsQuery = useQuery({
    queryKey: settingsKey,
    queryFn: () => readSettings({}),
    enabled,
    staleTime: MODELS_READY_STALE_MS,
    refetchInterval: saving ? false : (pollMs ?? false),
    retry: false,
  });

  const signature = settingsQuery.data ? providerCatalogSignature(settingsQuery.data.providers) : undefined;
  const catalogKey = useMemo(() => queryKeys.modelCatalog(hostId, signature), [hostId, signature]);
  const catalogQuery = useQuery({
    queryKey: catalogKey,
    queryFn: () => readCatalog({}),
    enabled: loadCatalog && signature !== undefined,
    retry: false,
  });

  const save = useCallback(async (change: ModelChange): Promise<{ ok: true; data: ModelSettingsData } | { ok: false; error: unknown }> => {
    setSaving(true);
    try {
      const next = await readSettings({ change });
      cache.setQueryData(settingsKey, next);
      // Keep every other mounted models-ready observer in sync without re-fetching the key we just wrote.
      void cache.invalidateQueries({
        queryKey: queryKeys.modelsPrefix,
        predicate: (query) => !sameQueryKey(query.queryKey, settingsKey),
      });
      return { ok: true, data: next };
    } catch (error) {
      return { ok: false, error };
    } finally {
      setSaving(false);
    }
  }, [cache, readSettings, settingsKey]);

  const reloadCatalog = useCallback((): void => {
    void readCatalog({ refresh: true }).then(
      (fresh) => {
        cache.setQueryData(catalogKey, fresh);
        setReloadFailed(false);
      },
      () => setReloadFailed(true),
    );
  }, [cache, catalogKey, readCatalog]);

  const catalogFor = useCallback(
    (id: ModelProvider): ModelCatalogEntry | undefined => catalogQuery.data?.providers.find((item) => item.provider === id),
    [catalogQuery.data],
  );

  return {
    state: settingsQuery.data,
    isLoading: settingsQuery.isPending,
    readFailed: settingsQuery.isError,
    saving,
    save,
    catalog: catalogQuery,
    catalogFor,
    reloadCatalog,
    reloadFailed,
  };
}

export function useProviderProbe(hostId: string | undefined, provider: ModelProvider, scope: string, model?: string, mode?: ProbeMode, effort?: string) {
  const check = useRpc(workerCheck);
  const cache = useQueryClient();
  const [started, setStarted] = useState(false);
  const trimmedModel = model?.trim() || undefined;
  const trimmedEffort = effort?.trim() || undefined;
  const canonicalModel = canonicalProbeModel(provider, trimmedModel);
  const effectiveMode = mode && mode !== 'analysis' ? mode : undefined;
  const key = useMemo(
    () => queryKeys.providerProbe(hostId, provider, scope, canonicalModel, effectiveMode, trimmedEffort),
    [hostId, provider, scope, canonicalModel, effectiveMode, trimmedEffort],
  );
  const currentKeyRef = useRef(key);
  currentKeyRef.current = key;
  const probe = useQuery({
    queryKey: key,
    queryFn: () => check({
      provider,
      ...(trimmedModel ? { model: trimmedModel } : {}),
      ...(trimmedEffort ? { effort: trimmedEffort } : {}),
      ...(effectiveMode ? { mode: effectiveMode } : {}),
    }),
    enabled: started,
    retry: false,
    refetchInterval: (query) => (query.state.data?.status === 'running' ? PROBE_POLL_MS : false),
  });
  const start = useMutation({
    mutationFn: () => check({
      provider,
      ...(trimmedModel ? { model: trimmedModel } : {}),
      ...(trimmedEffort ? { effort: trimmedEffort } : {}),
      ...(effectiveMode ? { mode: effectiveMode } : {}),
      start: true,
    }),
    onMutate: () => currentKeyRef.current,
    onSuccess: (data, _vars, requestKey) => {
      if (!requestKey || !sameQueryKey(requestKey, currentKeyRef.current)) return;
      cache.setQueryData(requestKey, data);
      setStarted(true);
    },
  });
  const resetStart = start.reset;
  useEffect(() => {
    setStarted(false);
    resetStart();
  }, [hostId, provider, scope, canonicalModel, effectiveMode, trimmedEffort, resetStart]);
  return {
    started,
    probe,
    start,
    isRunning: start.isPending || probe.data?.status === 'running',
  };
}

export function usePaseoTools(options: { hostId?: string; enabled?: boolean } = {}) {
  const { hostId, enabled = true } = options;
  const rpc = useRpc(paseoToolsConfig);
  const cache = useQueryClient();
  const key = useMemo(() => queryKeys.paseoTools(hostId), [hostId]);
  const query = useQuery({
    queryKey: key,
    queryFn: () => rpc({ action: 'get' }),
    enabled,
    staleTime: MODELS_READY_STALE_MS,
    retry: false,
  });
  const enable = useMutation({
    mutationFn: () => rpc({ action: 'enable' }),
    onSuccess: (next) => {
      cache.setQueryData(key, next);
      void cache.invalidateQueries({
        queryKey: queryKeys.paseoToolsPrefix,
        predicate: (item) => !sameQueryKey(item.queryKey, key),
      });
      if (next.status === 'enabled') {
        void cache.invalidateQueries({ queryKey: queryKeys.providerProbePrefix });
      }
    },
  });
  return { ...query, enable };
}
