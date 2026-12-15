import { Platform, Pressable, Text, View, type TextStyle } from 'react-native';
import { useEffect, useRef, useState } from 'react';
import { useHosts, usePaseo, useSettings, useRpc, useSubscription, type PluginSurfaceProps } from '@getpaseo/plugin/client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { SettingsAction, SettingsBadge, SettingsButton, SettingsInput, SettingsRow, SettingsSection, SettingsSwitch, SettingsToggle, useSettingsLook, type SettingsTone } from './settings-look.tsx';

import { localTime } from '../../src/shared/board-time.ts';
import { baseChanges, baseMapQueue, boardOverview, boardSessionMaps } from '../shared/base.ts';
import { settings } from '../shared/settings.ts';
import { mergeConnectedHosts } from './base/host-model.ts';
import { isCurrentDeviceHost, partitionHostProgress, summarizeHostProgress } from './base/settings.tsx';
import {
  BASE_QUERY_PREFIX, buildRemoteDraftPayload, canSubmitRemoteDraft, formatRemoteTarget, isLoopbackListen, queryKeys,
  sameRemoteUrl, useCenterStatus, useHostDirectory, useRemoteConnection, type RemoteConnectMethod,
} from './center-state.ts';
import { registerHost } from './register-host.ts';
import { HISTORY_IMPORT_DETAILS, HistoryImportProgress } from './source-settings.tsx';
import { StorageSettings } from './storage.tsx';

const DATABASE_STATUS_POLL_MS = 3_000;
const SOURCE_OVERVIEW_POLL_MS = 10_000;
const HOST_MAP_POLL_MS = 8_000;
const WEB_BREAK_ALL = Platform.OS === 'web' ? ({ overflowWrap: 'anywhere', wordBreak: 'break-all' } as TextStyle) : undefined;

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    const clip = (globalThis as { navigator?: { clipboard?: { writeText?(value: string): Promise<void> } } }).navigator?.clipboard;
    if (clip?.writeText) {
      await clip.writeText(text);
      return true;
    }
  } catch { /* fall through */ }
  return false;
}

/** Host Mode → System: share this primary center with Client Mode hosts via one sw-pair:// code. */
export function HostPairingSettings({ hostId }: { hostId?: string } = {}) {
  const { colors, font } = useSettingsLook();
  const remote = useRemoteConnection({ hostId });
  const [revealedToken, setRevealedToken] = useState<string | null>(null);
  const [revealedPairing, setRevealedPairing] = useState<string | null>(null);
  const [revealedFingerprint, setRevealedFingerprint] = useState(false);

  async function toggleNetwork(allowNetwork: boolean) {
    setRevealedPairing(null);
    setRevealedFingerprint(false);
    const next = await remote.setNetwork(allowNetwork);
    if (!next) return;
    remote.setNotice(allowNetwork
      ? `Host center is now reachable over HTTPS on 0.0.0.0:${next.localPort ?? 7718}.`
      : `Host center is now restricted to 127.0.0.1:${next.localPort ?? 7718}.`);
  }

  async function toggleRevealPairing() {
    if (revealedPairing) {
      setRevealedPairing(null);
      return;
    }
    const next = await remote.revealPairing();
    if (!next) return;
    setRevealedPairing(next.pairingCode ?? null);
    if (next.pairingCode) {
      const copied = await copyToClipboard(next.pairingCode);
      remote.setNotice(copied ? 'Pairing code copied to clipboard.' : 'Pairing code revealed below — select and copy it.');
    }
  }

  async function toggleRevealToken() {
    if (revealedToken) {
      setRevealedToken(null);
      return;
    }
    const next = await remote.revealLocalToken();
    if (next) setRevealedToken(next.localToken ?? null);
  }

  async function copyFingerprint(fp: string) {
    setRevealedFingerprint((open) => !open);
    const copied = await copyToClipboard(fp);
    if (copied) remote.setNotice('TLS certificate SHA-256 fingerprint copied to clipboard.');
  }

  const { state, busy, notice } = remote;
  const error = remote.error || remote.loadError;
  const networkEnabled = Boolean(state?.localListen && !isLoopbackListen(state.localListen));
  const badge = !state
    ? <SettingsBadge dot tone="muted" label="Checking" />
    : networkEnabled
      ? <SettingsBadge dot tone="success" label="HTTPS ready" />
      : <SettingsBadge dot tone="muted" label="Loopback only" />;

  return <SettingsSection
    title="Client host pairing"
    description="Share this Host Mode center with Client Mode hosts. Hosts already paired to this server in Paseo (including over Paseo Relay) can connect directly without enabling HTTPS below; otherwise enable HTTPS and copy one sw-pair:// code."
    trailing={badge}>
    {!state ? <SettingsRow label="Checking network settings…" error={error || undefined} /> : <>
      <SettingsRow
        label="Listening address"
        hint={state.localPort
          ? `${state.localListen ?? '0.0.0.0'}:${state.localPort}${networkEnabled ? ' · HTTPS (TLS 1.2+)' : ' · HTTP (loopback)'}${state.suggestedLocalUrl ? ` · suggested URL ${state.suggestedLocalUrl}` : ''}`
          : 'Starting local center…'}
        error={error || undefined}
      />
      {!!notice && <SettingsRow label={notice} />}
      <SettingsSwitch
        label="Accept client hosts"
        hint="Listen on 0.0.0.0 over HTTPS (TLS 1.2+ with a locally generated self-signed certificate) so Client Mode machines can connect and auto-push sessions. Keep off for loopback-only access."
        disabled={busy || !state.localPort}
        value={networkEnabled}
        onValueChange={value => void toggleNetwork(value)}
      />
      <SettingsAction
        label="One-click pairing code"
        hint={networkEnabled
          ? `Bundles ${state.suggestedLocalUrl ?? 'this HTTPS center URL'}, bearer token, and TLS certificate fingerprint into one sw-pair:// code.`
          : 'Turn on Accept client hosts above to enable HTTPS and generate a pairing code for other machines.'}
        actionLabel={revealedPairing ? 'Hide code' : 'Copy pairing code'}
        disabled={busy || !state.localTokenLast4}
        onPress={() => void toggleRevealPairing()}
      />
      {revealedPairing && <SettingsRow label="Pairing code (select to copy)" hint="Paste into Client Mode on another host and click Connect.">
        <View style={{ width: '100%', minWidth: 0 }}>
          <Text selectable style={[{ ...font(-1), color: colors.foreground, maxWidth: '100%' }, WEB_BREAK_ALL]}>{revealedPairing}</Text>
        </View>
      </SettingsRow>}
      {networkEnabled && state.localCertFingerprint && <>
        <SettingsAction
          label="TLS certificate fingerprint"
          hint={`SHA-256 ${state.localCertFingerprint.slice(0, 16)}…${state.localCertFingerprint.slice(-8)} (embedded automatically in sw-pair://; needed only for manual HTTPS setup).`}
          actionLabel={revealedFingerprint ? 'Hide SHA-256' : 'Copy SHA-256'}
          disabled={busy}
          onPress={() => void copyFingerprint(state.localCertFingerprint!)}
        />
        {revealedFingerprint && <SettingsRow label="TLS SHA-256 fingerprint (select to copy)" hint="Paste into the optional fingerprint field when pairing manually without a CA-trusted proxy.">
          <View style={{ width: '100%', minWidth: 0 }}>
            <Text selectable style={[{ ...font(-1), color: colors.foreground, maxWidth: '100%' }, WEB_BREAK_ALL]}>{state.localCertFingerprint}</Text>
          </View>
        </SettingsRow>}
      </>}
      <SettingsAction
        label="Bearer token"
        hint={state.localTokenLast4 ? `Token ending in ••••${state.localTokenLast4} (for manual setup or API access).` : 'Generated when the local center starts.'}
        actionLabel={revealedToken ? 'Hide token' : 'Reveal token'}
        disabled={busy || !state.localTokenLast4}
        onPress={() => void toggleRevealToken()}
      />
      {revealedToken && <SettingsRow label="Bearer token (select to copy)" hint="Keep private; grants read and RPC access to this center.">
        <View style={{ width: '100%', minWidth: 0 }}>
          <Text selectable style={[{ ...font(-1), color: colors.foreground, maxWidth: '100%' }, WEB_BREAK_ALL]}>{revealedToken}</Text>
        </View>
      </SettingsRow>}
    </>}
  </SettingsSection>;
}

/** Client Mode → Connection: pair with a Host Mode primary center and configure companion display. */
export function ClientConnectionSettings({ hostId, onConnected }: { hostId?: string; onConnected?: () => void }) {
  const { colors, compact, font } = useSettingsLook();
  const remote = useRemoteConnection({ hostId, onConnected });
  const prefs = useSettings(settings);
  const [editing, setEditing] = useState(false);
  const [method, setMethod] = useState<RemoteConnectMethod>('paseo-host');
  const [userPickedMethod, setUserPickedMethod] = useState(false);
  const [formRevision, bumpForm] = useState(0);
  const [draftHostServerId, setDraftHostServerId] = useState('');
  const [draftHostLabel, setDraftHostLabel] = useState('');
  const [draftPairing, setDraftPairing] = useState('');
  const [draftUrl, setDraftUrl] = useState('');
  const [draftToken, setDraftToken] = useState('');
  const [draftCertSha256, setDraftCertSha256] = useState('');

  const { state, busy, notice } = remote;
  const error = remote.error || remote.loadError;
  const isConnectedClient = state?.mode === 'remote';
  const showForm = !isConnectedClient || editing;
  const { directory, failed: directoryFailed } = useHostDirectory({ hostId, enabled: showForm });
  const pairedHosts = (directory?.hosts ?? []).filter((entry): entry is typeof entry & { serverId: string } => Boolean(entry.serverId));
  const seeded = useRef(false);

  useEffect(() => {
    if (state && !seeded.current) {
      seeded.current = true;
      if (state.remoteTransport === 'paseo-host') {
        setMethod('paseo-host');
        setDraftHostServerId(state.remoteServerId ?? '');
        setDraftHostLabel(state.remoteHostLabel ?? '');
      } else if (state.mode === 'remote') {
        setMethod('pairing');
        setDraftUrl(state.remoteUrl);
      }
    }
  }, [state]);

  useEffect(() => {
    if (!showForm || userPickedMethod || isConnectedClient || !directory) return;
    if (pairedHosts.length > 0) {
      setMethod('paseo-host');
      if (!draftHostServerId) {
        const preferred = pairedHosts.find((h) => h.status === 'online') ?? pairedHosts[0];
        if (preferred) {
          setDraftHostServerId(preferred.serverId);
          setDraftHostLabel(preferred.label ?? preferred.serverId);
        }
      }
    } else {
      setMethod('pairing');
    }
  }, [showForm, userPickedMethod, isConnectedClient, directory, pairedHosts.length, draftHostServerId]);

  const draft = {
    method,
    hostServerId: draftHostServerId,
    hostLabel: draftHostLabel,
    pairingCode: draftPairing,
    url: draftUrl,
    token: draftToken,
    certSha256: draftCertSha256,
  };
  const isPaseoHostConnected = state?.remoteTransport === 'paseo-host';
  const urlMatchesSaved = isConnectedClient && !isPaseoHostConnected && sameRemoteUrl(draftUrl, state?.remoteUrl);
  const canSubmitDraft = canSubmitRemoteDraft({ ...draft, isConnectedClient: isConnectedClient && !isPaseoHostConnected, savedRemoteUrl: state?.remoteUrl });

  async function testConnection(useDraft: boolean) {
    const next = await remote.test(useDraft ? buildRemoteDraftPayload(draft) : undefined);
    if (next?.remoteConnected) {
      remote.setNotice(`Verified Host Mode center (${next.remoteServerId ?? 'online'}).`);
    }
  }

  async function connectClient() {
    const next = await remote.connect(buildRemoteDraftPayload(draft));
    if (!next) return;
    setEditing(false);
    setDraftPairing('');
    setDraftToken('');
    setDraftCertSha256('');
    remote.setNotice(`Connected to ${formatRemoteTarget(next) || next.remoteUrl} in Client Mode. Local database stopped; this host’s sessions will sync automatically.`);
  }

  const collectionHint = state?.remoteCollectionMode === 'push'
    ? 'Auto-pushing this host’s sessions to the Host Mode center (no reverse daemon pairing needed).'
    : state?.remoteCollectionMode === 'collected_by_primary'
      ? 'This host’s sessions are already collected directly by the Host Mode center.'
      : 'Negotiating automatic session sync with the Host Mode center…';

  const methodOptions: ReadonlyArray<{ id: RemoteConnectMethod; label: string }> = [
    { id: 'paseo-host', label: 'Paired Paseo host' },
    { id: 'pairing', label: 'sw-pair:// code' },
    { id: 'manual', label: 'Manual HTTPS' },
  ];

  const pairingForm = <View key={formRevision}>
    <View style={{
      paddingHorizontal: 16,
      paddingVertical: compact ? 10 : 12,
      borderBottomWidth: 1,
      borderColor: colors.border,
      gap: 8,
    }}>
      <Text style={{ ...font(-1), fontWeight: '500', color: colors.foreground }}>Connection method</Text>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
        {methodOptions.map((opt) => {
          const active = method === opt.id;
          return <Pressable
            key={opt.id}
            accessibilityRole="radio"
            accessibilityState={{ checked: active }}
            disabled={busy}
            onPress={() => {
              setMethod(opt.id);
              setUserPickedMethod(true);
              remote.setError('');
            }}
            style={({ pressed }) => ({
              paddingHorizontal: 10,
              paddingVertical: 6,
              borderRadius: 6,
              borderWidth: 1,
              borderColor: active ? colors.accent : colors.border,
              backgroundColor: active ? colors.accent : pressed ? colors.surface2 : colors.surface0,
              opacity: busy ? 0.5 : 1,
            })}
          >
            <Text style={{ ...font(-1), fontWeight: '500', color: active ? colors.accentForeground : colors.foreground }}>
              {opt.label}
            </Text>
          </Pressable>;
        })}
      </View>
    </View>

    {method === 'paseo-host' ? (
      <View style={{ borderBottomWidth: 1, borderColor: colors.border }}>
        <View style={{ paddingHorizontal: 16, paddingTop: 10, paddingBottom: 6, gap: 2 }}>
          <Text style={{ ...font(-1), fontWeight: '500', color: colors.foreground }}>Select a paired Host Mode server</Text>
          <Text style={{ ...font(-2), color: colors.foregroundMuted }}>
            Reuses this daemon’s existing Paseo host link (works over Paseo Relay E2EE, SSH, or LAN) with no open port or token required.
          </Text>
        </View>
        {!directory && !directoryFailed && (
          <SettingsRow label="Loading paired Paseo hosts…" />
        )}
        {directoryFailed && !directory && (
          <SettingsRow label="Could not load paired Paseo hosts" hint="Check your local Paseo daemon connection or use a sw-pair:// code." />
        )}
        {directory && pairedHosts.length === 0 && (
          <SettingsRow
            label="No paired remote Paseo hosts"
            hint="Pair your Host Mode server in Paseo Host Settings first (supports Paseo Relay), or switch to sw-pair:// code."
          />
        )}
        {pairedHosts.map((entry) => {
          const selected = draftHostServerId === entry.serverId;
          const online = entry.status === 'online';
          const label = entry.label || entry.serverId;
          const statusInfo = DIRECTORY_STATUS_LABEL[entry.status] ?? { label: entry.status, tone: 'muted' as SettingsTone };
          return <Pressable
            key={entry.registrationId}
            accessibilityRole="radio"
            accessibilityLabel={label}
            accessibilityState={{ checked: selected }}
            disabled={busy}
            onPress={() => {
              setDraftHostServerId(entry.serverId);
              setDraftHostLabel(label);
              remote.setError('');
            }}
            style={({ pressed }) => ({
              flexDirection: 'row',
              alignItems: 'center',
              gap: 10,
              paddingHorizontal: 16,
              paddingVertical: compact ? 10 : 11,
              borderTopWidth: 1,
              borderColor: colors.border,
              backgroundColor: pressed ? colors.surface2 : selected ? colors.surface0 : 'transparent',
            })}
          >
            <View style={{
              width: 15,
              height: 15,
              borderRadius: 7.5,
              borderWidth: 1.5,
              borderColor: selected ? colors.accent : colors.foregroundMuted,
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}>
              {selected && <View style={{ width: 7, height: 7, borderRadius: 3.5, backgroundColor: colors.accent }} />}
            </View>
            <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <Text numberOfLines={1} style={{ ...font(), fontWeight: selected ? '600' : '400', color: colors.foreground }}>
                  {label}
                </Text>
                <SettingsBadge dot tone={online ? 'success' : statusInfo.tone} label={statusInfo.label} />
              </View>
              <Text numberOfLines={1} style={{ ...font(-2), color: colors.foregroundMuted }}>
                {entry.targetDescription || entry.serverId}
              </Text>
            </View>
          </Pressable>;
        })}
      </View>
    ) : method === 'pairing' ? (
      <SettingsInput
        label="Pairing code"
        hint="Open Settings → System on your Host Mode machine and click Copy pairing code."
        initialValue={draftPairing}
        secureTextEntry
        onChangeText={setDraftPairing}
        disabled={busy}
      />
    ) : <>
      <SettingsInput label="Host center URL" hint="Example: https://100.x.y.z:7718 or https://center.example.com (plain http:// is allowed for localhost only)"
        initialValue={draftUrl} onChangeText={setDraftUrl} disabled={busy} />
      <SettingsInput label="Host bearer token"
        hint={urlMatchesSaved && state?.remoteTokenLast4
          ? `Leave blank to keep the saved token (••••${state.remoteTokenLast4}) for this URL.`
          : isConnectedClient && !isPaseoHostConnected && draftUrl.trim() && !urlMatchesSaved
            ? 'URL changed — enter a fresh bearer token or paste a sw-pair:// pairing code for the new center.'
            : 'Reveal the bearer token under Settings → System on your Host Mode machine.'}
        initialValue="" secureTextEntry onChangeText={setDraftToken} disabled={busy} />
      <SettingsInput label="TLS certificate fingerprint (optional)"
        hint={urlMatchesSaved && state?.remoteCertPinned
          ? 'Leave blank to keep the pinned SHA-256 certificate fingerprint for this URL.'
          : 'Required for self-signed HTTPS Host Mode centers (auto-filled by sw-pair://). Leave blank for CA-trusted HTTPS endpoints.'}
        initialValue={draftCertSha256} onChangeText={setDraftCertSha256} disabled={busy} />
    </>}
    <SettingsRow
      label={isConnectedClient ? 'Update Host Mode connection' : 'Activate Client Mode'}
      hint={isConnectedClient ? undefined : 'Stops any local database on this host, hides the duplicate sidebar entry, and auto-pushes local sessions.'}
    >
      <View style={{ flexDirection: 'row', gap: 8, flexWrap: 'wrap' }}>
        <SettingsButton label="Test" disabled={busy || !canSubmitDraft} onPress={() => void testConnection(true)} />
        <SettingsButton label={isConnectedClient ? 'Save' : 'Connect'} variant="accent" disabled={busy || !canSubmitDraft} onPress={() => void connectClient()} />
      </View>
    </SettingsRow>
  </View>;

  const badge = !state
    ? <SettingsBadge dot tone="muted" label="Checking" />
    : isConnectedClient
      ? (state.remoteConnected
        ? <SettingsBadge dot tone="success" label="Connected" />
        : <SettingsBadge dot tone="warning" label="Offline" />)
      : <SettingsBadge dot tone="accent" label="Not paired yet" />;

  const connectionDetailLine = state && isPaseoHostConnected
    ? `Via Paseo host channel · ${state.remoteHostLabel || state.remoteServerId || state.remoteUrl}${state.remotePluginId ? ` · plugin ${state.remotePluginId}` : ''}`
    : `${state?.remoteUrl ?? ''}${state?.remoteTokenLast4 ? ` · token ••••${state.remoteTokenLast4}` : ''}${state?.remoteCertPinned ? ' · TLS cert pinned' : ''}`;

  return <View style={{ gap: 16 }}>
    <SettingsSection
      title={isConnectedClient ? 'Host center connection' : 'Connect to a Host Mode center'}
      description={isConnectedClient
        ? (isPaseoHostConnected
          ? 'All Session Maps, Project Briefs, and board views on this host forward to your primary Host Mode center through Paseo’s paired host channel (Relay / E2EE supported) with zero duplicate database or token usage.'
          : 'All Session Maps, Project Briefs, and board views on this host forward to your primary Host Mode center over HTTPS with zero duplicate database or token usage.')
        : 'Pick an already-paired Paseo host (works over Paseo Relay, SSH, or LAN) or paste a sw-pair:// code to turn this machine into a lightweight Client Mode companion.'}
      trailing={badge}>
      {!state ? <SettingsRow label="Checking connection…" error={error || undefined} /> : <>
        {isConnectedClient && <>
          <SettingsRow
            label={state.remoteConnected ? `Connected to ${state.remoteHostLabel || state.remoteServerId || 'Host Mode center'}` : 'Host Mode center unreachable'}
            hint={`${connectionDetailLine}\n${collectionHint}`}
            error={error || state.remoteError || undefined}
          />
          {!!notice && <SettingsRow label={notice} />}
          <SettingsAction label="Verify Host Mode center" hint="Test authenticated RPC reachability."
            actionLabel={busy ? 'Testing…' : 'Test connection'} disabled={busy} onPress={() => void testConnection(false)} />
          <SettingsAction label="Connection details" hint="Switch to a different Host Mode center or connection method."
            actionLabel={editing ? 'Close' : 'Edit'} disabled={busy}
            onPress={() => {
              remote.clearMessages();
              if (!editing) {
                setDraftPairing('');
                setDraftUrl(isPaseoHostConnected ? '' : state.remoteUrl);
                setDraftHostServerId(isPaseoHostConnected ? (state.remoteServerId ?? '') : '');
                setDraftHostLabel(isPaseoHostConnected ? (state.remoteHostLabel ?? '') : '');
                setDraftToken('');
                setDraftCertSha256('');
                setMethod(isPaseoHostConnected ? 'paseo-host' : 'pairing');
                setUserPickedMethod(true);
                bumpForm(v => v + 1);
              }
              setEditing(open => !open);
            }} />
        </>}
        {!isConnectedClient && <>
          {!!error && <SettingsRow label="Connection check failed" error={error} />}
          {!!notice && <SettingsRow label={notice} />}
        </>}
        {showForm && pairingForm}
      </>}
    </SettingsSection>

    {isConnectedClient && prefs.status === 'ready' && (
      <SettingsSection title="Companion sidebar">
        <SettingsSwitch
          label="Show sidebar entry on this host"
          hint="Off by default while your Host Mode machine is connected in Paseo App so you only see one Session Weaver dashboard on the left."
          disabled={prefs.saving}
          value={prefs.values.showSidebarInRemote}
          onValueChange={value => void prefs.save({ ...prefs.values, showSidebarInRemote: value }, prefs.revision)}
        />
      </SettingsSection>
    )}
  </View>;
}

/** Client Mode → Sync: shows this device's push/collection state, its own weaving control, and past-conversation import. */
export function ClientSyncSettings({ host, theme }: Pick<PluginSurfaceProps, 'host' | 'theme'>) {
  const { colors, compact, font } = useSettingsLook();
  const remote = useRemoteConnection({ hostId: host.id });
  const prefs = useSettings(settings);
  const readQueue = useRpc(baseMapQueue);
  const sessionMaps = useRpc(boardSessionMaps);
  const [help, showHelp] = useState(false);

  const queueKey = queryKeys.base(host.id, 'map-queue', {});
  const queue = useQuery({
    queryKey: queueKey,
    queryFn: () => readQueue({}),
    refetchInterval: HOST_MAP_POLL_MS,
    retry: false,
  });
  useSubscription(baseChanges, {}, (change) => {
    if (change === 'ready' || change.home || change.sessions.length > 0) void queue.refetch();
  });
  const setHostPaused = useMutation({
    mutationFn: ({ targetHost, paused }: { targetHost: string; paused: boolean }) =>
      sessionMaps({ action: 'set_host_paused', host: targetHost, paused }),
    onSuccess: () => { void queue.refetch(); },
  });

  const { state, busy } = remote;
  const error = remote.error || remote.loadError || state?.remoteError || '';
  const collectionMode = state?.remoteCollectionMode ?? 'pending';
  const connected = state?.remoteConnected === true;

  const badge = !state
    ? <SettingsBadge dot tone="muted" label="Checking" />
    : !connected
      ? <SettingsBadge dot tone="warning" label="Offline" />
      : collectionMode === 'push'
        ? <SettingsBadge dot tone="success" label="Auto-pushing" />
        : collectionMode === 'collected_by_primary'
          ? <SettingsBadge dot tone="success" label="Collected by host" />
          : <SettingsBadge dot tone="muted" label="Syncing" />;

  const deviceLabel = host.label || host.id;
  const targetLabel = formatRemoteTarget(state) || 'Host Mode center';
  const viaPaseoHost = state?.remoteTransport === 'paseo-host';
  const syncHint = !state
    ? 'Checking sync status with your Host Mode center…'
    : !connected
      ? `Waiting to reach ${targetLabel}. Local sessions queue and push automatically once online.`
      : collectionMode === 'push'
        ? `Auto-pushing sessions from this device to ${targetLabel} ${viaPaseoHost ? 'via Paseo’s paired host channel.' : 'over Bearer-authenticated HTTPS.'}`
        : collectionMode === 'collected_by_primary'
          ? `Your Host Mode center (${targetLabel}) already collects this device directly — no duplicate push needed.`
          : `Negotiating automatic session sync with ${targetLabel}…`;

  const queueValue = queue.data && 'value' in queue.data ? queue.data.value : undefined;
  const selfRow = (queueValue?.progress?.byHost ?? []).find(
    (row) => row.online !== false && isCurrentDeviceHost(row.host, host.label, host.id),
  );
  const selfProgress = selfRow
    ? summarizeHostProgress(selfRow, queueValue?.progress?.activeHost, queueValue?.progress?.activeKind ?? null)
    : undefined;
  const canImportLocally = collectionMode !== 'collected_by_primary';

  return <SettingsSection
    title="This device"
    description="Controls how sessions created on this Client Mode machine sync and weave on your Host Mode center."
    trailing={badge}>
    <SettingsRow
      label={deviceLabel}
      hint={syncHint}
      error={error || undefined}
    >
      {state && !connected && (
        <SettingsButton
          label={busy ? 'Checking…' : 'Retry'}
          disabled={busy}
          onPress={() => void remote.test()}
        />
      )}
    </SettingsRow>
    {selfProgress && (
      <View style={{
        paddingHorizontal: 16,
        paddingVertical: compact ? 11 : 13,
        borderBottomWidth: 1,
        borderColor: colors.border,
        gap: 6,
      }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 7, flex: 1, minWidth: 0 }}>
            <View style={{ width: 7, height: 7, borderRadius: 3.5, backgroundColor: selfProgress.paused ? colors.foregroundMuted : selfProgress.color }} />
            <Text style={{ ...font(-1), fontWeight: '500', color: colors.foreground }}>Session weaving</Text>
            {selfProgress.paused && <SettingsBadge tone="muted" label="Paused" />}
          </View>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            <Text style={{ ...font(-2), color: colors.foregroundMuted, fontVariant: ['tabular-nums'] }}>{selfProgress.countsLabel}</Text>
            <SettingsButton
              size="compact"
              variant={selfProgress.paused ? 'accent' : 'default'}
              label={setHostPaused.isPending ? (selfProgress.paused ? 'Resuming…' : 'Pausing…') : selfProgress.paused ? 'Resume' : 'Pause'}
              disabled={setHostPaused.isPending}
              onPress={() => setHostPaused.mutate({ targetHost: selfProgress.host, paused: !selfProgress.paused })}
            />
          </View>
        </View>
        {selfProgress.percent !== null && (
          <View style={{ width: '100%', height: 4, borderRadius: 2, overflow: 'hidden', backgroundColor: colors.surface2 }}>
            <View style={{
              width: `${selfProgress.percent}%`,
              height: 4,
              borderRadius: 2,
              backgroundColor: selfProgress.paused ? colors.foregroundMuted : selfProgress.percent === 100 ? colors.statusSuccess : selfProgress.color,
            }} />
          </View>
        )}
        <Text style={{ ...font(-2), color: colors.foregroundMuted }}>{selfProgress.detail}</Text>
        {setHostPaused.isError && <Text style={{ ...font(-2), color: colors.statusWarning }}>{setHostPaused.error.message}</Text>}
      </View>
    )}
    {canImportLocally && prefs.status === 'ready' && <>
      <SettingsSwitch
        label="Import past conversations"
        hint="Push messages from closed and archived sessions on this device to the Host Mode center."
        disabled={prefs.saving}
        value={prefs.values.readClosed}
        onValueChange={value => void prefs.save({ ...prefs.values, readClosed: value }, prefs.revision)}
      />
      <SettingsAction
        label="What gets loaded?"
        actionLabel={help ? 'Hide details' : 'Details'}
        onPress={() => showHelp(!help)}
      />
      {help && <SettingsRow label="Reading saved sessions" hint={HISTORY_IMPORT_DETAILS} />}
      {prefs.values.readClosed && <HistoryImportProgress selected={[host.id]} theme={theme} />}
      {prefs.saveError && <SettingsRow label="Could not save" error={prefs.saveError} />}
    </>}
    {!canImportLocally && (
      <SettingsRow
        label="Past-conversation import"
        hint="Managed under Sources on your Host Mode center because it collects this device directly."
      />
    )}
  </SettingsSection>;
}

/** Confirmation card shown when a Client Mode host selects Host Mode in the top switcher. */
export function SwitchToHostCard({ hostId, remoteUrl, onSwitched }: { hostId?: string; remoteUrl: string; onSwitched(): void }) {
  const remote = useRemoteConnection({ hostId, enabled: false, onSwitchedToHost: onSwitched });

  return <SettingsSection
    title="Switch this host to Host Mode"
    description="Host Mode runs an independent local SQLite database, session collectors, and analysis models on this machine."
    trailing={<SettingsBadge dot tone="accent" label="Currently Client Mode" />}>
    <SettingsRow
      label="Currently connected to a remote Host Mode center"
      hint={remoteUrl
        ? `This host currently forwards to ${remoteUrl}. Switching to Host Mode stops remote forwarding and starts a local center here.`
        : 'Switching to Host Mode stops remote forwarding and starts a local center here.'}
      error={remote.error || undefined}
    />
    <SettingsRow label="Start local Host Mode center on this machine">
      <SettingsButton
        label={remote.busy ? 'Switching…' : 'Switch to Host Mode'}
        variant="accent"
        disabled={remote.busy}
        onPress={() => void remote.switchToHost()}
      />
    </SettingsRow>
  </SettingsSection>;
}

export function DatabaseSettings({ hostId }: { hostId?: string } = {}) {
  const { colors, compact, font } = useSettingsLook();
  const center = useCenterStatus(hostId, { pollMs: DATABASE_STATUS_POLL_MS, staleTime: 0 });
  const readQueue = useRpc(baseMapQueue);
  const sessionMaps = useRpc(boardSessionMaps);
  const cache = useQueryClient();
  const [confirming, confirm] = useState(false);
  const [showHistorical, setShowHistorical] = useState(false);
  const [confirmPurgeHost, setConfirmPurgeHost] = useState<string | null>(null);
  const [purgeNotice, setPurgeNotice] = useState('');
  const state = center.data;
  const isRemote = state?.mode === 'remote';
  const resetRecover = center.recover.reset;
  const isHealthy = isRemote ? state.remoteConnected === true : state?.running === true;
  useEffect(() => {
    if (isHealthy) resetRecover();
  }, [isHealthy, resetRecover]);

  const queueKey = queryKeys.base(hostId ?? 'local', 'map-queue', {});
  const queue = useQuery({
    queryKey: queueKey,
    queryFn: () => readQueue({}),
    enabled: !isRemote && state?.running === true,
    retry: false,
  });
  const purgeOfflineHost = useMutation({
    mutationFn: (host: string) => sessionMaps({ action: 'purge_offline_host', host }),
    onSuccess: (_res, host) => {
      setConfirmPurgeHost(null);
      setPurgeNotice(`Removed stored data for ${host}.`);
      void queue.refetch();
      if (hostId) void cache.invalidateQueries({ queryKey: [BASE_QUERY_PREFIX, hostId] });
    },
  });

  const error = center.recover.isError
    ? 'Operation failed. Try again.'
    : center.isError
      ? 'Could not load center status'
      : '';

  function recover(action: 'retry' | 'fresh') {
    confirm(false);
    center.recover.mutate(action);
  }

  if (isRemote) {
    const badge = state.remoteConnected
      ? <SettingsBadge dot tone="success" label="Remote" />
      : <SettingsBadge dot tone="warning" label="Offline" />;
    return <SettingsSection title="Database" trailing={badge}>
      <SettingsRow
        label="Managed on primary center"
        hint={formatRemoteTarget(state) ? `No local SQLite database runs on this host. Reads and writes forward to ${formatRemoteTarget(state)}.` : 'No local SQLite database runs on this host.'}
        error={error || state.reason || undefined}
      />
      {!state.remoteConnected && <SettingsAction label="Check primary center connection" actionLabel="Retry" disabled={center.recover.isPending} onPress={() => recover('retry')} />}
    </SettingsSection>;
  }

  const queueValue = queue.data && 'value' in queue.data ? queue.data.value : undefined;
  const offlineHosts = partitionHostProgress(
    (queueValue?.progress?.byHost ?? []).map((row) =>
      summarizeHostProgress(row, queueValue?.progress?.activeHost, queueValue?.progress?.activeKind ?? null),
    ),
  ).offline;

  const badge = state?.running
    ? <SettingsBadge dot tone="success" label="Online" />
    : state ? <SettingsBadge dot tone="warning" label="Attention" />
      : <SettingsBadge dot tone="muted" label="Checking" />;
  return <SettingsSection title="Database" trailing={badge}>
    <SettingsRow label={state?.running ? 'Center online' : state?.reason || 'Checking center status…'} hint={state?.configPath} error={error || undefined} />
    {state?.reason && <SettingsAction label="Check database and configuration" actionLabel="Retry with recovered files" disabled={center.recover.isPending} onPress={() => recover('retry')} />}
    {state?.canStartFresh && <SettingsAction label={confirming ? 'Create a database and replace the saved identity' : 'Original database missing'}
      actionLabel={confirming ? 'Confirm new database' : 'Start fresh'} disabled={center.recover.isPending} onPress={() => confirming ? recover('fresh') : confirm(true)} />}
    {!!purgeNotice && <SettingsRow label={purgeNotice} />}
    {purgeOfflineHost.isError && <SettingsRow label="Cleanup failed" error={purgeOfflineHost.error.message} />}
    {offlineHosts.length > 0 && (
      <View style={{ borderBottomWidth: 1, borderColor: colors.border }}>
        <View style={{
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          paddingHorizontal: 16,
          paddingVertical: compact ? 11 : 13,
        }}>
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <Text style={{ ...font(), fontWeight: compact ? '400' : '500', color: colors.foreground }}>
              Disconnected host data
            </Text>
            <Text style={{ ...font(-1), color: colors.foregroundMuted }}>
              {`${offlineHosts.length} disconnected or legacy ${offlineHosts.length === 1 ? 'host has' : 'hosts have'} historical records on disk (hidden from Dashboard & Sources).`}
            </Text>
          </View>
          <SettingsButton
            size="compact"
            label={showHistorical ? 'Hide' : 'Manage'}
            expanded={showHistorical}
            onPress={() => {
              setShowHistorical((prev) => !prev);
              setConfirmPurgeHost(null);
            }}
          />
        </View>
        {showHistorical && (
          <View style={{ paddingHorizontal: 16, paddingBottom: 14, gap: 10 }}>
            <Text style={{ ...font(-2), color: colors.foregroundMuted }}>
              Removing a disconnected host clears its locally collected sessions, turns, digests, and maps while keeping projects intact.
            </Text>
            {offlineHosts.map((item) => {
              const confirmThis = confirmPurgeHost === item.host;
              const purgingThis = purgeOfflineHost.isPending && purgeOfflineHost.variables === item.host;
              return (
                <View key={item.host} style={{ gap: 6, paddingTop: 8, borderTopWidth: 1, borderColor: colors.border }}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                      <Text numberOfLines={1} style={{ ...font(-1), fontWeight: '500', color: colors.foreground }}>{item.host}</Text>
                      <Text style={{ ...font(-2), color: colors.foregroundMuted }}>{`${item.countsLabel} · ${item.detail}`}</Text>
                    </View>
                    {!confirmThis && (
                      <SettingsButton
                        size="compact"
                        variant="danger"
                        label="Remove"
                        accessibilityLabel={`Remove disconnected host data for ${item.host}`}
                        disabled={purgeOfflineHost.isPending}
                        onPress={() => setConfirmPurgeHost(item.host)}
                      />
                    )}
                  </View>
                  {confirmThis && (
                    <View style={{
                      padding: 10,
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor: colors.statusDanger,
                      backgroundColor: colors.surface0,
                      gap: 8,
                    }}>
                      <Text style={{ ...font(-2), color: colors.foreground }}>
                        {`Delete all local sessions, turns, digests, and maps for "${item.host}"? Projects stay intact.`}
                      </Text>
                      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                        <SettingsButton
                          size="compact"
                          variant="danger"
                          label={purgingThis ? 'Removing…' : 'Delete data'}
                          disabled={purgeOfflineHost.isPending}
                          onPress={() => purgeOfflineHost.mutate(item.host)}
                        />
                        <SettingsButton
                          size="compact"
                          label="Cancel"
                          disabled={purgeOfflineHost.isPending}
                          onPress={() => setConfirmPurgeHost(null)}
                        />
                      </View>
                    </View>
                  )}
                </View>
              );
            })}
          </View>
        )}
      </View>
    )}
  </SettingsSection>;
}

const SYNC_STATUS_LABEL: Record<string, { label: string; tone: SettingsTone }> = {
  ok: { label: 'Online', tone: 'success' },
  offline: { label: 'Offline', tone: 'warning' },
  never_reported: { label: 'Awaiting sync', tone: 'muted' },
  daemon_down: { label: 'Daemon offline', tone: 'danger' },
};

const DIRECTORY_STATUS_LABEL: Record<string, { label: string; tone: SettingsTone }> = {
  online: { label: 'Online', tone: 'success' },
  offline: { label: 'Offline', tone: 'warning' },
  connecting: { label: 'Connecting', tone: 'muted' },
  error: { label: 'Error', tone: 'warning' },
  disabled: { label: 'Disabled', tone: 'muted' },
};

/**
 * Single unified Paseo hosts list for Settings → Sources:
 * - Shows every local/paired Paseo daemon (collect toggle + live sync/weaving progress + per-host Pause/Resume)
 * - Shows every actively connected Client Mode companion pushing sessions (`Client push`)
 * - Never shows disconnected/legacy non-Paseo hosts.
 */
export function HostSettings({ host }: PluginSurfaceProps) {
  const { colors, compact, font } = useSettingsLook();
  const api = usePaseo();
  const prefs = useSettings(settings);
  const readOverview = useRpc(boardOverview);
  const readQueue = useRpc(baseMapQueue);
  const sessionMaps = useRpc(boardSessionMaps);
  const appHosts = useHosts();
  const {
    directory: hosts, known, selectableIds: ids, lastSync: sync, failed: directoryFailed, reload,
  } = useHostDirectory({ hostId: host.id, enabled: true, includeSync: true });

  const overviewQuery = useQuery({
    queryKey: queryKeys.base(host.id, 'overview', {}),
    queryFn: () => readOverview({}),
    refetchInterval: SOURCE_OVERVIEW_POLL_MS,
    retry: false,
  });
  const queueQuery = useQuery({
    queryKey: queryKeys.base(host.id, 'map-queue', {}),
    queryFn: () => readQueue({}),
    refetchInterval: HOST_MAP_POLL_MS,
    retry: false,
  });
  useSubscription(baseChanges, {}, (change) => {
    if (change === 'ready' || change.home || change.sessions.length > 0) {
      void queueQuery.refetch();
      void overviewQuery.refetch();
    }
  });
  const setHostPaused = useMutation({
    mutationFn: ({ targetHost, paused }: { targetHost: string; paused: boolean }) =>
      sessionMaps({ action: 'set_host_paused', host: targetHost, paused }),
    onSuccess: () => { void queueQuery.refetch(); },
  });

  const [form, setForm] = useState<{ label: string; connection: string }>();
  const [formRevision, resetForm] = useState(0);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState('');

  if (prefs.status !== 'ready') {
    return <SettingsSection title="Paseo hosts"><SettingsRow label={prefs.status === 'loading' ? 'Loading hosts…' : 'Could not load settings'} /></SettingsSection>;
  }
  const { selectedHosts } = prefs.values;
  const setHostsSelected = (nextIds: string[]) => {
    void prefs.save({ ...prefs.values, selectedHosts: [...new Set(nextIds)] }, prefs.revision);
  };
  function openForm(label: string) {
    setError('');
    resetForm(value => value + 1);
    setForm({ label, connection: '' });
  }
  async function add() {
    if (!form || adding) return;
    setAdding(true);
    const code = await registerHost(api.hosts, form.label, form.connection);
    setAdding(false);
    if (code) { setError(code); return; }
    setForm(undefined);
    setError('');
    if (!(await reload())) setError('Could not load hosts');
  }

  const lastSyncMap = new Map((sync ?? []).flatMap(s => s.at ? [[s.serverId, s.at] as const] : []));
  const overviewData = overviewQuery.data && 'value' in overviewQuery.data ? overviewQuery.data.value : undefined;
  const queueData = queueQuery.data && 'value' in queueQuery.data ? queueQuery.data.value : undefined;
  const directoryInputs = known.map((entry) => ({
    serverId: entry.serverId,
    label: entry.label,
    isLocal: !('status' in entry),
    status: 'status' in entry ? entry.status : 'online',
  }));
  const rows = mergeConnectedHosts({
    directory: directoryInputs,
    selectedHosts,
    overviewMachines: overviewData?.machines,
    byHost: queueData?.progress?.byHost,
    lastSyncByServerId: lastSyncMap,
  });

  const connectedServerIds = new Set(rows.map((r) => r.serverId).filter((id): id is string => Boolean(id)));
  const activeCount = rows.filter((r) => r.selected && (r.syncState === 'ok' || r.directoryStatus === 'online' || r.kind === 'client_push')).length;
  const selectedTotal = rows.filter((r) => r.selected).length;
  const badge = selectedTotal === 0
    ? <SettingsBadge dot tone="warning" label="Select a host" />
    : <SettingsBadge dot tone={activeCount === selectedTotal ? 'success' : 'warning'} label={`${activeCount} connected`} />;

  return <SettingsSection
    title="Paseo hosts"
    description="Only Paseo daemons connected to this center appear here and on the Dashboard."
    trailing={badge}
  >
    {directoryFailed && <SettingsRow label="Host directory unavailable" hint="Retrying automatically." />}
    {!hosts && !directoryFailed && rows.length === 0 && <SettingsRow label="Loading Paseo hosts…" />}
    {!!error && <SettingsRow label={error} />}
    {setHostPaused.isError && <SettingsRow label="Could not update weaving pause" error={setHostPaused.error.message} />}
    {ids.length > 1 && (
      <SettingsSwitch
        label="Collect all paired hosts"
        disabled={prefs.saving || !ids.length}
        value={ids.every(id => selectedHosts.includes(id))}
        onValueChange={on => setHostsSelected(on ? ids : [])}
      />
    )}
    {rows.map((row) => {
      const summary = row.weaving
        ? summarizeHostProgress(row.weaving, queueData?.progress?.activeHost, queueData?.progress?.activeKind ?? null)
        : undefined;
      const isOnline = row.kind === 'client_push'
        ? true
        : row.selected && row.syncState
          ? row.syncState === 'ok'
          : row.directoryStatus === 'online';
      const roleLabel = row.kind === 'local'
        ? 'This host'
        : row.kind === 'client_push'
          ? 'Client push'
          : 'Paired';
      const statusBadge = row.kind === 'client_push'
        ? { label: 'Online', tone: 'success' as SettingsTone }
        : row.selected && row.syncState
          ? (SYNC_STATUS_LABEL[row.syncState] ?? { label: row.syncState, tone: 'muted' as SettingsTone })
          : (DIRECTORY_STATUS_LABEL[row.directoryStatus] ?? { label: row.directoryStatus, tone: 'muted' as SettingsTone });
      const metaParts = [
        !row.selected
          ? 'Not collecting'
          : summary
            ? `${summary.countsLabel} · ${summary.detail}`
            : null,
        row.selected && row.lastSyncAt ? `Synced ${localTime(row.lastSyncAt)}` : null,
      ].filter(Boolean);
      const togglingPause = setHostPaused.isPending && setHostPaused.variables?.targetHost === summary?.host;

      return (
        <View
          key={row.key}
          style={{
            paddingHorizontal: 16,
            paddingVertical: compact ? 11 : 13,
            borderBottomWidth: 1,
            borderColor: colors.border,
            gap: 6,
          }}
        >
          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
            <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                <View style={{
                  width: 7,
                  height: 7,
                  borderRadius: 3.5,
                  backgroundColor: row.selected && isOnline && !summary?.paused ? row.color : colors.foregroundMuted,
                  opacity: row.selected && isOnline ? 1 : 0.45,
                }} />
                <Text numberOfLines={1} style={{ ...font(), fontWeight: '500', color: row.selected ? colors.foreground : colors.foregroundMuted, flexShrink: 1 }}>
                  {row.label}
                </Text>
                <SettingsBadge tone="muted" label={roleLabel} />
                <SettingsBadge dot tone={statusBadge.tone} label={statusBadge.label} />
                {summary?.paused && <SettingsBadge tone="muted" label="Weaving paused" />}
              </View>
              {metaParts.length > 0 && (
                <Text style={{ ...font(-1), color: colors.foregroundMuted }}>
                  {metaParts.join(' · ')}
                </Text>
              )}
            </View>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, flexShrink: 0 }}>
              {row.selected && summary && (
                <SettingsButton
                  size="compact"
                  variant={summary.paused ? 'accent' : 'default'}
                  label={togglingPause ? (summary.paused ? 'Resuming…' : 'Pausing…') : summary.paused ? 'Resume' : 'Pause'}
                  accessibilityLabel={`${summary.paused ? 'Resume' : 'Pause'} weaving for ${row.label}`}
                  disabled={setHostPaused.isPending}
                  onPress={() => setHostPaused.mutate({ targetHost: summary.host, paused: !summary.paused })}
                />
              )}
              {row.kind !== 'client_push' && (
                <SettingsToggle
                  label={`Collect ${row.label}`}
                  disabled={!row.serverId || prefs.saving}
                  value={row.selected}
                  onValueChange={(on) => {
                    if (row.serverId) {
                      setHostsSelected(on ? [...selectedHosts, row.serverId] : selectedHosts.filter(id => id !== row.serverId));
                    }
                  }}
                />
              )}
            </View>
          </View>
          {row.selected && summary && summary.percent !== null && (
            <View
              accessibilityRole="progressbar"
              accessibilityLabel={`${row.label} session weaving progress`}
              accessibilityValue={{ min: 0, max: 100, now: summary.percent }}
              style={{ width: '100%', height: 4, borderRadius: 2, overflow: 'hidden', backgroundColor: colors.surface2 }}
            >
              <View style={{
                width: `${summary.percent}%`,
                height: 4,
                borderRadius: 2,
                backgroundColor: summary.paused
                  ? colors.foregroundMuted
                  : summary.percent === 100
                    ? colors.statusSuccess
                    : summary.tone === 'warning'
                      ? colors.statusWarning
                      : row.color,
              }} />
            </View>
          )}
        </View>
      );
    })}
    {appHosts.filter(h => h.status === 'online' && !ids.includes(h.serverId) && !connectedServerIds.has(h.serverId)).map(h => (
      <SettingsAction key={h.serverId} label={h.label} hint="Online in Paseo App — register to collect directly." actionLabel="Connect" onPress={() => openForm(h.label)} />
    ))}
    <SettingsAction label="Add Paseo host" hint="Pair another Paseo daemon by address or pairing link." actionLabel={form ? 'Close' : 'Add host'} onPress={() => form ? setForm(undefined) : openForm('')} />
    {form && <View key={formRevision}>
      <SettingsInput label="Host name" initialValue={form.label} onChangeText={label => setForm(value => value && { ...value, label })} />
      <SettingsInput label="Connection address" hint="Enter the daemon address (host:port) or a pairing link from paseo daemon pair on that host."
        initialValue="" onChangeText={connection => setForm(value => value && { ...value, connection })} />
      <SettingsAction label="Register host" actionLabel="Connect" disabled={adding || !form.connection.trim()} onPress={() => void add()} />
      <SettingsAction label="Discard registration" actionLabel="Cancel" disabled={adding} onPress={() => setForm(undefined)} />
    </View>}
    {prefs.saveError && <SettingsRow label="Could not save" error={prefs.saveError} />}
  </SettingsSection>;
}
export function StoragePreferences() {
  const prefs = useSettings(settings);
  if (prefs.status !== 'ready') return <SettingsSection title="Tool detail storage"><SettingsRow label={prefs.status === 'loading' ? 'Loading storage…' : 'Storage settings unavailable'} /></SettingsSection>;
  return <><StorageSettings key={prefs.values.toolLimit} limit={prefs.values.toolLimit} saving={prefs.saving}
    save={toolLimit => void prefs.save({ ...prefs.values, toolLimit }, prefs.revision)} />
    {prefs.saveError && <SettingsRow label={prefs.saveError} />}</>;
}
