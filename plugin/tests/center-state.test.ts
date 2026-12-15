import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';

import { isStale } from '../client/base/data.ts';
import {
  BASE_QUERY_PREFIX, buildRemoteDraftPayload, canSubmitRemoteDraft, formatRemoteTarget, invalidateCenterQueries,
  isLoopbackListen, providerCatalogSignature, providerProbeVersion, queryKeys, sameRemoteUrl, sanitizeRemoteCache,
  shouldCacheRemoteAction, type ModelProviderState, type RemoteCenterData,
} from '../client/center-state.ts';

function provider(overrides: Partial<ModelProviderState> = {}): ModelProviderState {
  return {
    provider: 'anthropic',
    enabled: true,
    ready: true,
    account: 'login',
    stored: {},
    ...overrides,
  };
}

function remoteSnapshot(overrides: Partial<RemoteCenterData> = {}): RemoteCenterData {
  return {
    mode: 'remote',
    remoteUrl: 'http://mac-mini:7718',
    hasRemoteToken: true,
    remoteTokenLast4: '9a8b',
    remoteConnected: true,
    remoteServerId: 'srv_primary',
    remoteError: '',
    remoteCollectionMode: 'push',
    localListen: '0.0.0.0',
    localPort: 7718,
    localTokenLast4: '4c3d',
    suggestedLocalUrl: 'http://100.64.0.2:7718',
    ...overrides,
  };
}

describe('center-state canonical query keys and cache alignment', () => {
  it('aligns settings areas, map-queue, and overview keys with BaseSurface base.changes invalidation', () => {
    const areasKey = queryKeys.base('host-1', 'areas', {});
    const mapQueueKey = queryKeys.base('host-1', 'map-queue', {});
    const overviewKey = queryKeys.base('host-1', 'overview', {});

    expect(areasKey[0]).toBe(BASE_QUERY_PREFIX);
    expect(isStale({ home: true, projects: [], sessions: [] }, areasKey)).toBe(true);
    expect(isStale({ home: false, projects: ['p_1'], sessions: [] }, areasKey)).toBe(false);

    expect(isStale({ home: false, projects: [], sessions: ['s:abc123'] }, mapQueueKey)).toBe(true);
    expect(isStale({ home: true, projects: [], sessions: [] }, mapQueueKey)).toBe(false);

    expect(isStale({ home: true, projects: [], sessions: [] }, overviewKey)).toBe(true);
    expect(isStale({ home: false, projects: [], sessions: ['s:abc123'] }, overviewKey)).toBe(true);
    expect(isStale('ready', areasKey)).toBe(true);
    expect(isStale('ready', mapQueueKey)).toBe(true);
  });

  it('invalidates all center-dependent prefixes in one call including modelCatalog and providerProbe', () => {
    const invalidateQueries = vi.fn().mockResolvedValue(undefined);
    invalidateCenterQueries({ invalidateQueries });

    expect(invalidateQueries.mock.calls.map(([arg]) => arg)).toEqual([
      { queryKey: queryKeys.centerStatusPrefix },
      { queryKey: queryKeys.basePrefix },
      { queryKey: queryKeys.modelsPrefix },
      { queryKey: queryKeys.modelCatalogPrefix },
      { queryKey: queryKeys.providerProbePrefix },
      { queryKey: queryKeys.paseoToolsPrefix },
      { queryKey: queryKeys.remoteConfigPrefix },
    ]);
  });

  it('skips skipKey during invalidateCenterQueries to prevent self-refetch double-RPC while invalidating other hosts and prefixes', () => {
    const client = new QueryClient();
    const srv1Remote = queryKeys.remoteConfig('srv_1');
    const srv2Remote = queryKeys.remoteConfig('srv_2');
    const srv1Status = queryKeys.centerStatus('srv_1');
    const srv1Models = queryKeys.models('srv_1');
    const srv1Catalog = queryKeys.modelCatalog('srv_1', 'sig-1');
    const srv1Probe = queryKeys.providerProbe('srv_1', 'openai', 'v1');
    const srv1Home = queryKeys.base('srv_1', 'home', {});

    for (const key of [srv1Remote, srv2Remote, srv1Status, srv1Models, srv1Catalog, srv1Probe, srv1Home]) {
      client.setQueryData(key, { ok: true });
    }

    invalidateCenterQueries(client, { skipKey: srv1Remote });

    expect(client.getQueryState(srv1Remote)?.isInvalidated).toBe(false);
    expect(client.getQueryState(srv2Remote)?.isInvalidated).toBe(true);
    expect(client.getQueryState(srv1Status)?.isInvalidated).toBe(true);
    expect(client.getQueryState(srv1Models)?.isInvalidated).toBe(true);
    expect(client.getQueryState(srv1Catalog)?.isInvalidated).toBe(true);
    expect(client.getQueryState(srv1Probe)?.isInvalidated).toBe(true);
    expect(client.getQueryState(srv1Home)?.isInvalidated).toBe(true);
    client.clear();
  });

  it('produces host-scoped keys for status, models, catalog, probe, and host directory', () => {
    expect(queryKeys.centerStatus('srv_1')).toEqual(['task-manager-center-status', 'srv_1']);
    expect(queryKeys.centerStatus()).toEqual(['task-manager-center-status']);
    expect(queryKeys.models('srv_1')).toEqual(['task-manager-models-ready', 'srv_1']);
    expect(queryKeys.models()).toEqual(['task-manager-models-ready']);

    expect(queryKeys.modelCatalog('host-a', 'sig')).toEqual(['task-manager-model-catalog', 'host-a', 'sig']);
    expect(queryKeys.modelCatalog('host-b', 'sig')).toEqual(['task-manager-model-catalog', 'host-b', 'sig']);
    expect(queryKeys.modelCatalog('host-a', 'sig')).not.toEqual(queryKeys.modelCatalog('host-b', 'sig'));

    expect(queryKeys.providerProbe('host-a', 'paseo', 'v1')).toEqual(['task-manager-probe', 'host-a', 'paseo', 'v1']);
    expect(queryKeys.providerProbe('host-b', 'paseo', 'v1')).toEqual(['task-manager-probe', 'host-b', 'paseo', 'v1']);
    expect(queryKeys.providerProbe('host-a', 'paseo', 'v1')).not.toEqual(queryKeys.providerProbe('host-b', 'paseo', 'v1'));
    expect(queryKeys.providerProbe('host-a', 'paseo', 'v1', 'codex/gpt-5.4')).toEqual(['task-manager-probe', 'host-a', 'paseo', 'v1', 'codex/gpt-5.4']);
    expect(queryKeys.providerProbe('host-a', 'paseo', 'v1', 'claude-opus-5-5')).toEqual(
      queryKeys.providerProbe('host-a', 'paseo', 'v1', 'claude/claude-opus-5-5'),
    );
    expect(queryKeys.providerProbe('host-a', 'paseo', 'v1', 'claude/claude-opus-5-5')).not.toEqual(
      queryKeys.providerProbe('host-a', 'paseo', 'v1', 'codex/gpt-5.4'),
    );
    expect(queryKeys.providerProbe('host-a', 'paseo', 'v1', 'claude/claude-opus-5-5', 'steward')).toEqual([
      'task-manager-probe', 'host-a', 'paseo', 'v1', 'claude/claude-opus-5-5', 'steward',
    ]);
    expect(queryKeys.providerProbe('host-a', 'paseo', 'v1', 'claude/claude-opus-5-5', 'analysis')).toEqual(
      queryKeys.providerProbe('host-a', 'paseo', 'v1', 'claude/claude-opus-5-5'),
    );
    expect(queryKeys.providerProbe('host-a', 'paseo', 'v1', 'claude/claude-opus-5-5', 'analysis', 'high')).toEqual([
      'task-manager-probe', 'host-a', 'paseo', 'v1', 'claude/claude-opus-5-5', 'effort:high',
    ]);
    expect(queryKeys.providerProbe('host-a', 'paseo', 'v1', 'claude/claude-opus-5-5', 'steward', 'xhigh')).toEqual([
      'task-manager-probe', 'host-a', 'paseo', 'v1', 'claude/claude-opus-5-5', 'steward', 'effort:xhigh',
    ]);
    expect(queryKeys.providerProbe('host-a', 'paseo', 'v1', 'claude/claude-opus-5-5', 'analysis', 'low')).not.toEqual(
      queryKeys.providerProbe('host-a', 'paseo', 'v1', 'claude/claude-opus-5-5', 'analysis', 'high'),
    );

    expect(queryKeys.hostDirectory('srv_1')).toEqual(['task-manager-host-directory', 'srv_1']);
    expect(queryKeys.importProgress('srv_1')).toEqual(['task-manager-import-progress', 'srv_1']);
  });
});

describe('remote cache write policy and secret sanitization', () => {
  it('never caches draft test probes or secret-revealing actions, and caches persisted transitions plus draft-less tests', () => {
    expect(shouldCacheRemoteAction({ action: 'save', pairingCode: 'sw-pair://live' })).toBe(true);
    expect(shouldCacheRemoteAction({ action: 'clear' })).toBe(true);
    expect(shouldCacheRemoteAction({ action: 'set_network', allowNetwork: true })).toBe(true);
    expect(shouldCacheRemoteAction({ action: 'get' })).toBe(true);
    expect(shouldCacheRemoteAction({ action: 'test' })).toBe(true);

    // Draft connection tests must never overwrite live connection state in cache.
    expect(shouldCacheRemoteAction({ action: 'test', pairingCode: 'sw-pair://broken' })).toBe(false);
    expect(shouldCacheRemoteAction({ action: 'test', url: 'https://broken:7718', token: 'tok_bad' })).toBe(false);
    expect(shouldCacheRemoteAction({ action: 'test', url: 'https://broken:7718', token: undefined })).toBe(false);
    expect(shouldCacheRemoteAction({ action: 'test', token: 'tok_only' })).toBe(false);
    expect(shouldCacheRemoteAction({ action: 'test', certSha256: 'a1'.repeat(32) })).toBe(false);
    expect(shouldCacheRemoteAction({ action: 'test', transport: 'paseo-host', hostServerId: 'srv_relay' })).toBe(false);
    expect(shouldCacheRemoteAction({ action: 'save', transport: 'paseo-host', hostServerId: 'srv_relay' })).toBe(true);

    // Secret-revealing actions must never persist plaintext secrets in React Query cache.
    expect(shouldCacheRemoteAction({ action: 'reveal_pairing' })).toBe(false);
    expect(shouldCacheRemoteAction({ action: 'reveal_local_token' })).toBe(false);
  });

  it('strips plaintext localToken and pairingCode before caching remote snapshots', () => {
    const clean = remoteSnapshot();
    expect(sanitizeRemoteCache(clean)).toBe(clean);

    const withSecrets = remoteSnapshot({
      localToken: 'sw_secret_token_plaintext',
      pairingCode: 'sw-pair://secret-payload',
    });
    const sanitized = sanitizeRemoteCache(withSecrets);
    expect(sanitized).toEqual(clean);
    expect('localToken' in sanitized).toBe(false);
    expect('pairingCode' in sanitized).toBe(false);

    const withNullSecrets = remoteSnapshot({ localToken: null, pairingCode: null });
    const strippedNulls = sanitizeRemoteCache(withNullSecrets);
    expect('localToken' in strippedNulls).toBe(false);
    expect('pairingCode' in strippedNulls).toBe(false);
  });
});

describe('remote pairing draft helpers and listen classification', () => {
  it('builds pairing-code payloads when pairing mode is active and URL/token/certSha256 payloads in manual mode', () => {
    expect(buildRemoteDraftPayload({
      manual: false, pairingCode: '  sw-pair://abc  ', url: 'https://ignored:7718', token: 'ignored',
    })).toEqual({ pairingCode: 'sw-pair://abc' });

    expect(buildRemoteDraftPayload({
      manual: true, pairingCode: 'sw-pair://ignored', url: 'https://100.64.0.1:7718', token: 'tok_123', certSha256: '  ' + 'a1'.repeat(32) + '  ',
    })).toEqual({ url: 'https://100.64.0.1:7718', token: 'tok_123', certSha256: 'a1'.repeat(32) });

    expect(buildRemoteDraftPayload({
      manual: true, pairingCode: '', url: 'https://100.64.0.1:7718', token: '', certSha256: '   ',
    })).toEqual({ url: 'https://100.64.0.1:7718', token: undefined });

    expect(buildRemoteDraftPayload({
      method: 'paseo-host', hostServerId: '  srv_relay  ', hostLabel: '  Mac Mini  ', pairingCode: '', url: '', token: '',
    })).toEqual({ transport: 'paseo-host', hostServerId: 'srv_relay', hostLabel: 'Mac Mini' });
    expect(canSubmitRemoteDraft({
      method: 'paseo-host', hostServerId: '', pairingCode: '', url: '', token: '', isConnectedClient: false,
    })).toBe(false);
    expect(canSubmitRemoteDraft({
      method: 'paseo-host', hostServerId: 'srv_relay', pairingCode: '', url: '', token: '', isConnectedClient: false,
    })).toBe(true);
    expect(formatRemoteTarget({
      remoteTransport: 'paseo-host', remoteHostLabel: 'Mac Mini', remoteServerId: 'srv_relay', remoteUrl: 'paseo://srv_relay',
    })).toBe('Mac Mini (Paseo host)');
    expect(formatRemoteTarget({
      remoteTransport: 'paseo-host', remoteHostLabel: null, remoteServerId: 'srv_relay', remoteUrl: 'paseo://srv_relay',
    })).toBe('Paseo host (srv_relay)');
    expect(formatRemoteTarget({
      remoteTransport: 'https', remoteUrl: 'https://100.64.0.1:7718',
    })).toBe('https://100.64.0.1:7718');
  });

  it('validates submission requirements for fresh pairing vs updating an existing client connection', () => {
    expect(canSubmitRemoteDraft({ manual: false, pairingCode: '   ', url: '', token: '', isConnectedClient: false })).toBe(false);
    expect(canSubmitRemoteDraft({ manual: false, pairingCode: 'sw-pair://x', url: '', token: '', isConnectedClient: false })).toBe(true);

    // Fresh manual setup requires both URL and token.
    expect(canSubmitRemoteDraft({ manual: true, pairingCode: '', url: 'http://h:7718', token: '', isConnectedClient: false })).toBe(false);
    expect(canSubmitRemoteDraft({ manual: true, pairingCode: '', url: 'http://h:7718', token: 'secret', isConnectedClient: false })).toBe(true);

    // Editing an existing remote connection may omit token ONLY when the URL matches the saved center URL.
    expect(canSubmitRemoteDraft({ manual: true, pairingCode: '', url: 'http://h:7718', token: '', isConnectedClient: true, savedRemoteUrl: 'http://h:7718' })).toBe(true);
    expect(canSubmitRemoteDraft({ manual: true, pairingCode: '', url: 'HTTP://H:7718/', token: '', isConnectedClient: true, savedRemoteUrl: 'http://h:7718' })).toBe(true);
    expect(canSubmitRemoteDraft({ manual: true, pairingCode: '', url: 'http://other:7718', token: '', isConnectedClient: true, savedRemoteUrl: 'http://h:7718' })).toBe(false);
    expect(canSubmitRemoteDraft({ manual: true, pairingCode: '', url: 'http://other:7718', token: 'fresh', isConnectedClient: true, savedRemoteUrl: 'http://h:7718' })).toBe(true);
    expect(canSubmitRemoteDraft({ manual: true, pairingCode: '', url: 'http://h:7718', token: '', isConnectedClient: true })).toBe(false);
    expect(canSubmitRemoteDraft({ manual: true, pairingCode: '', url: '   ', token: '', isConnectedClient: true, savedRemoteUrl: 'http://h:7718' })).toBe(false);

    expect(sameRemoteUrl('http://mac-mini:7718/', 'HTTP://MAC-MINI:7718')).toBe(true);
    expect(sameRemoteUrl('http://mac-mini:7718', 'http://other:7718')).toBe(false);
    expect(sameRemoteUrl('http://mac-mini:7718', 'https://mac-mini:7718')).toBe(false);
    expect(sameRemoteUrl('not-a-url', 'http://mac-mini:7718')).toBe(false);
  });

  it('classifies loopback vs network-reachable listen addresses', () => {
    expect(isLoopbackListen('127.0.0.1')).toBe(true);
    expect(isLoopbackListen('::1')).toBe(true);
    expect(isLoopbackListen('localhost')).toBe(true);
    expect(isLoopbackListen('0.0.0.0')).toBe(false);
    expect(isLoopbackListen('100.64.0.2')).toBe(false);
    expect(isLoopbackListen(null)).toBe(false);
    expect(isLoopbackListen(undefined)).toBe(false);
  });
});

describe('providerCatalogSignature', () => {
  it('changes when credentials, account, endpoint, or enabled state change, and ignores transient readiness', () => {
    const base = [provider(), provider({ provider: 'openai', enabled: false, account: undefined })];
    const same = [provider({ ready: false, missing: 'Checking' }), provider({ provider: 'openai', enabled: false, account: undefined })];
    expect(providerCatalogSignature(base)).toBe(providerCatalogSignature(same));

    expect(providerCatalogSignature([provider({ account: 'api_key' }), base[1]])).not.toBe(providerCatalogSignature(base));
    expect(providerCatalogSignature([provider({ stored: { api_key: '1234' } }), base[1]])).not.toBe(providerCatalogSignature(base));
    expect(providerCatalogSignature([provider({ baseUrl: 'https://example.com/v1' }), base[1]])).not.toBe(providerCatalogSignature(base));
    expect(providerCatalogSignature([provider({ enabled: false }), base[1]])).not.toBe(providerCatalogSignature(base));

    const v0 = providerProbeVersion(provider());
    expect(providerProbeVersion(provider({ account: 'api_key' }))).not.toBe(v0);
    expect(providerProbeVersion(provider({ baseUrl: 'https://api.example.com/v1' }))).not.toBe(v0);
    expect(providerProbeVersion(provider({ stored: { api_key: '9999' } }))).not.toBe(v0);
    expect(providerProbeVersion(provider({ stored: { oauth_token: '8888' } }))).not.toBe(v0);
  });
});
