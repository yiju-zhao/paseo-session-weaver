import type { PluginTheme } from '@getpaseo/plugin';
import { useHosts, useRpc, useSettings } from '@getpaseo/plugin/client';
import { Icon } from '@getpaseo/plugin/client/ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from 'react';
import {
  ActivityIndicator, Animated, Easing, Platform, Pressable, Text, TextInput, View,
  type ScrollView as NativeScrollView, type ViewStyle,
} from 'react-native';

import { ANTHROPIC_ACCOUNTS, type AnthropicAccount, type ModelProvider } from '../../src/shared/model-settings.ts';
import {
  finishSetupLine, onboardingAct, setupPopup, setupSteps, shouldAutoEnablePaseoTools, shownStep,
  type OnboardingStep, type OnboardingView, type SetupMode,
} from '../shared/onboarding.ts';
import { settings } from '../shared/settings.ts';
import type { SettingsCategory } from '../shared/settings-nav.ts';
import {
  buildRemoteDraftPayload, canSubmitRemoteDraft, formatRemoteTarget, queryKeys,
  useCenterStatus, useHostDirectory, useModelProviders, usePaseoTools, useRemoteConnection,
  type ModelCatalogEntry, type ModelChange, type ModelProviderState, type PaseoToolsData, type RemoteConnectMethod,
} from './center-state.ts';
import { useGuideT } from './guide.tsx';
import { setupCoordinator, useOnboarding, useSetupLauncher, useSetupState } from './setup-coordinator.ts';
import { DialogButton, DoneBody, FooterLink, SetupShell, WelcomeBody, type DoneFact } from './setup-dialog.tsx';

type Colors = PluginTheme['colors'];
type ProviderState = ModelProviderState;
type CatalogEntry = ModelCatalogEntry;

const WIZARD_HOST_POLL_MS = 8_000;

export type SetupDeps = {
  hostId: string;
  openSettings(category?: SettingsCategory): void;
  openHome?(): void;
  /** True when launched from Settings (so Done button says "Done" instead of forcing a jump to Home). */
  fromSettings?: boolean;
};

function StepFade({ children, style }: { children: ReactNode; style?: ViewStyle }): ReactElement {
  const value = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    const anim = Animated.timing(value, {
      toValue: 1,
      duration: 180,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: Platform.OS !== 'web',
    });
    anim.start();
    return () => anim.stop();
  }, [value]);
  return <Animated.View style={[
    style,
    {
      opacity: value,
      transform: [{ translateY: value.interpolate({ inputRange: [0, 1], outputRange: [6, 0] }) }],
    },
  ]}>
    {children}
  </Animated.View>;
}

function Panel({ colors, children }: { colors: Colors; children: ReactNode }): ReactElement {
  return <View style={{
    borderRadius: 10,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface1,
    overflow: 'hidden',
  }}>
    {children}
  </View>;
}

function TogglePill({
  colors,
  value,
  disabled,
}: {
  colors: Colors;
  value: boolean;
  disabled?: boolean;
}): ReactElement {
  return <View style={{
    width: 36,
    height: 22,
    borderRadius: 11,
    padding: 2,
    backgroundColor: value ? colors.accent : colors.surface2,
    borderWidth: value ? 0 : 1,
    borderColor: colors.border,
    justifyContent: 'center',
    opacity: disabled ? 0.45 : 1,
  }}>
    <View style={{
      width: 18,
      height: 18,
      borderRadius: 9,
      backgroundColor: value ? colors.accentForeground : colors.foregroundMuted,
      alignSelf: value ? 'flex-end' : 'flex-start',
    }} />
  </View>;
}

function SwitchRow({
  colors,
  compact,
  label,
  hint,
  value,
  disabled,
  first,
  onChange,
  children,
}: {
  colors: Colors;
  compact: boolean;
  label: string;
  hint?: string;
  value: boolean;
  disabled?: boolean;
  first?: boolean;
  onChange(next: boolean): void;
  children?: ReactNode;
}): ReactElement {
  return <View style={{ borderTopWidth: first ? 0 : 1, borderTopColor: colors.border }}>
    <Pressable
      accessibilityRole="switch"
      accessibilityState={{ checked: value, disabled }}
      accessibilityLabel={label}
      disabled={disabled}
      onPress={() => onChange(!value)}
      style={({ pressed }) => ({
        flexDirection: 'row',
        alignItems: 'center',
        gap: 12,
        paddingHorizontal: compact ? 14 : 16,
        paddingVertical: 11,
        minHeight: compact ? 52 : 46,
        backgroundColor: pressed ? colors.surface2 : 'transparent',
      })}
    >
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text style={{ fontSize: 13.5, lineHeight: 18, fontWeight: '500', color: colors.foreground }}>{label}</Text>
        {!!hint && <Text style={{ fontSize: 12, lineHeight: 16.5, color: colors.foregroundMuted }}>{hint}</Text>}
      </View>
      <TogglePill colors={colors} value={value} disabled={disabled} />
    </Pressable>
    {children}
  </View>;
}

// ---------- Step 1: Operating Mode ----------

function ModeStep({
  colors,
  compact,
  hostId,
  actualMode,
  chosenMode,
  otherHostLabel,
  selectedHostsCount,
  remoteUrl,
  onChooseMode,
}: {
  colors: Colors;
  compact: boolean;
  hostId: string;
  actualMode: SetupMode;
  chosenMode: SetupMode;
  otherHostLabel?: string;
  selectedHostsCount: number;
  remoteUrl: string;
  onChooseMode(mode: SetupMode): void;
}): ReactElement {
  const t = useGuideT();
  const remote = useRemoteConnection({ hostId, enabled: false });

  const options: ReadonlyArray<{
    id: SetupMode;
    icon: 'Server' | 'Laptop';
    title: string;
    desc: string;
    tag?: string;
  }> = [
    { id: 'host', icon: 'Server', title: t('hostModeTitle'), desc: t('hostModeDesc'), tag: t('modeRecommended') },
    { id: 'client', icon: 'Laptop', title: t('clientModeTitle'), desc: t('clientModeDesc') },
  ];

  const showCompanionHint = actualMode === 'host' && selectedHostsCount === 0 && Boolean(otherHostLabel);

  return <View style={{ gap: 12 }}>
    {showCompanionHint && (
      <View style={{
        flexDirection: compact ? 'column' : 'row',
        alignItems: compact ? 'flex-start' : 'center',
        gap: 10,
        padding: 12,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: colors.accent,
        backgroundColor: colors.surface1,
      }}>
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text style={{ fontSize: 13, fontWeight: '600', color: colors.foreground }}>
            {t('companionBannerTitle', { host: otherHostLabel! })}
          </Text>
          <Text style={{ fontSize: 12, lineHeight: 17, color: colors.foregroundMuted }}>
            {t('companionBannerBody')}
          </Text>
        </View>
        {chosenMode !== 'client' && (
          <DialogButton colors={colors} compact={compact} kind="secondary" title={t('companionBannerCta')} onPress={() => onChooseMode('client')} />
        )}
      </View>
    )}

    <View accessibilityRole="radiogroup" accessibilityLabel={t('modeHeading')} style={{ gap: 10 }}>
      {options.map(opt => {
        const selected = chosenMode === opt.id;
        const active = actualMode === opt.id;
        return <Pressable
          key={opt.id}
          accessibilityRole="radio"
          accessibilityLabel={opt.title}
          accessibilityState={{ checked: selected }}
          onPress={() => onChooseMode(opt.id)}
          style={({ pressed }) => ({
            padding: compact ? 13 : 15,
            borderRadius: 10,
            borderWidth: selected ? 1.5 : 1,
            borderColor: selected ? colors.accent : colors.border,
            backgroundColor: selected ? colors.surface1 : colors.surface0,
            gap: 6,
            opacity: pressed ? 0.82 : 1,
          })}
        >
          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexShrink: 1 }}>
              <View style={{
                width: 15,
                height: 15,
                borderRadius: 7.5,
                borderWidth: 1.5,
                borderColor: selected ? colors.accent : colors.foregroundMuted,
                alignItems: 'center',
                justifyContent: 'center',
              }}>
                {selected && <View style={{ width: 7, height: 7, borderRadius: 3.5, backgroundColor: colors.accent }} />}
              </View>
              <Icon name={opt.icon} size={15} color={selected ? colors.accent : colors.foregroundMuted} />
              <Text style={{ fontSize: 14, fontWeight: '600', color: colors.foreground }}>{opt.title}</Text>
            </View>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
              {active && (
                <View style={{
                  flexDirection: 'row', alignItems: 'center', gap: 4,
                  paddingHorizontal: 7, paddingVertical: 2, borderRadius: 999,
                  borderWidth: 1, borderColor: colors.statusSuccess, backgroundColor: colors.surface0,
                }}>
                  <View style={{ width: 5, height: 5, borderRadius: 2.5, backgroundColor: colors.statusSuccess }} />
                  <Text style={{ fontSize: 11, fontWeight: '500', color: colors.foreground }}>{t('modeActiveBadge')}</Text>
                </View>
              )}
              {!active && opt.tag && (
                <View style={{ paddingHorizontal: 7, paddingVertical: 2, borderRadius: 999, backgroundColor: colors.surface2 }}>
                  <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>{opt.tag}</Text>
                </View>
              )}
            </View>
          </View>
          <Text style={{ fontSize: 12.5, lineHeight: 18, color: colors.foregroundMuted, paddingLeft: 23 }}>{opt.desc}</Text>
        </Pressable>;
      })}
    </View>

    {actualMode === 'client' && chosenMode === 'host' && (
      <Panel colors={colors}>
        <View style={{ padding: 14, gap: 8 }}>
          <Text style={{ fontSize: 13, fontWeight: '500', color: colors.foreground }}>
            {remoteUrl
              ? `This host currently forwards to ${remoteUrl}.`
              : 'This host is currently in Client Mode.'}
          </Text>
          {!!remote.error && <Text style={{ fontSize: 12, color: colors.statusWarning }}>{remote.error}</Text>}
          <View style={{ alignSelf: 'flex-start' }}>
            <DialogButton
              colors={colors}
              compact={compact}
              kind="secondary"
              title="Switch to Host Mode now"
              loading={remote.busy}
              onPress={() => void remote.switchToHost()}
            />
          </View>
        </View>
      </Panel>
    )}
  </View>;
}

// ---------- Step 2a: Sources (Host Mode) ----------

function SourcesStep({ colors, compact, hostId }: { colors: Colors; compact: boolean; hostId: string }): ReactElement {
  const t = useGuideT();
  const prefs = useSettings(settings);
  const { directory, known, selectableIds, failed } = useHostDirectory({ hostId, pollMs: WIZARD_HOST_POLL_MS });
  const selected = prefs.status === 'ready' ? prefs.values.selectedHosts : [];
  const readClosed = prefs.status === 'ready' ? prefs.values.readClosed : false;
  const saving = prefs.status === 'ready' ? prefs.saving : true;

  const saveHosts = (nextIds: string[]) => {
    if (prefs.status !== 'ready') return;
    void prefs.save({ ...prefs.values, selectedHosts: [...new Set(nextIds)] }, prefs.revision);
  };

  const toggleReadClosed = (value: boolean) => {
    if (prefs.status !== 'ready') return;
    void prefs.save({ ...prefs.values, readClosed: value }, prefs.revision);
  };

  const allChecked = selectableIds.length > 0 && selectableIds.every(id => selected.includes(id));

  return <View style={{ gap: 10 }}>
    <Text style={{ fontSize: 12.5, color: selected.length > 0 ? colors.statusSuccess : colors.foregroundMuted }}>
      {selected.length > 0 ? t('sourcesSelectedCount', { count: selected.length }) : t('sourcesNoneSelected')}
    </Text>

    <Panel colors={colors}>
      {!directory && !failed && (
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, padding: 16 }}>
          <ActivityIndicator size="small" color={colors.foregroundMuted} />
          <Text style={{ fontSize: 13, color: colors.foregroundMuted }}>{t('sourcesLoading')}</Text>
        </View>
      )}
      {failed && !directory && (
        <View style={{ padding: 16 }}>
          <Text style={{ fontSize: 13, color: colors.statusWarning }}>{t('sourcesUnavailable')}</Text>
        </View>
      )}
      {directory && (
        <>
          <SwitchRow
            first
            colors={colors}
            compact={compact}
            label={t('sourcesSelectAll')}
            value={allChecked}
            disabled={saving || selectableIds.length === 0}
            onChange={on => saveHosts(on ? selectableIds : [])}
          />
          <View style={{ paddingLeft: compact ? 14 : 16, paddingBottom: 4 }}>
            {known.map(host => {
              const id = host.serverId;
              const checked = Boolean(id && selected.includes(id));
              const statusText = 'status' in host
                ? ({ online: 'Online', offline: 'Offline', connecting: 'Connecting', error: 'Error', disabled: 'Disabled' })[host.status]
                : 'Local host · online';
              const online = !('status' in host) || host.status === 'online';
              return <Pressable
                key={id ?? ('registrationId' in host ? host.registrationId : host.label)}
                accessibilityRole="checkbox"
                accessibilityState={{ checked, disabled: !id || saving }}
                accessibilityLabel={host.label ?? id ?? 'Host'}
                disabled={!id || saving}
                onPress={() => {
                  if (!id) return;
                  saveHosts(checked ? selected.filter(x => x !== id) : [...selected, id]);
                }}
                style={({ pressed }) => ({
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 10,
                  minHeight: compact ? 44 : 38,
                  paddingRight: compact ? 14 : 16,
                  borderTopWidth: 1,
                  borderTopColor: colors.border,
                  backgroundColor: pressed ? colors.surface2 : 'transparent',
                })}
              >
                <View style={{
                  width: 7,
                  height: 7,
                  borderRadius: 3.5,
                  backgroundColor: online ? colors.statusSuccess : colors.foregroundMuted,
                }} />
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text numberOfLines={1} style={{ fontSize: 13, color: checked ? colors.foreground : colors.foregroundMuted, fontWeight: checked ? '500' : '400' }}>
                    {host.label ?? id ?? 'Pending host'}
                  </Text>
                </View>
                <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>{statusText}</Text>
                <View style={{
                  width: 18,
                  height: 18,
                  borderRadius: 5,
                  borderWidth: 1,
                  borderColor: checked ? colors.accent : colors.border,
                  backgroundColor: checked ? colors.accent : 'transparent',
                  alignItems: 'center',
                  justifyContent: 'center',
                }}>
                  {checked && <Icon name="Check" size={12} color={colors.accentForeground} />}
                </View>
              </Pressable>;
            })}
          </View>
        </>
      )}
      <SwitchRow
        first={!directory && !failed}
        colors={colors}
        compact={compact}
        label={t('sourcesImportClosed')}
        hint={t('sourcesImportClosedHint')}
        value={readClosed}
        disabled={saving}
        onChange={toggleReadClosed}
      />
    </Panel>

    {prefs.status === 'ready' && !!prefs.saveError && (
      <Text style={{ fontSize: 12, color: colors.statusWarning }}>{prefs.saveError}</Text>
    )}
    <Text style={{ fontSize: 12, lineHeight: 17, color: colors.foregroundMuted }}>{t('sourcesMoreHint')}</Text>
  </View>;
}

// ---------- Step 2b: Pair (Client Mode) ----------

function PairStep({ colors, compact, hostId }: { colors: Colors; compact: boolean; hostId: string }): ReactElement {
  const t = useGuideT();
  const remote = useRemoteConnection({ hostId });
  const { directory, failed: directoryFailed } = useHostDirectory({ hostId, pollMs: WIZARD_HOST_POLL_MS });
  const pairedHosts = (directory?.hosts ?? []).filter((entry): entry is typeof entry & { serverId: string } => Boolean(entry.serverId));
  const [method, setMethod] = useState<RemoteConnectMethod>('paseo-host');
  const [userPickedMethod, setUserPickedMethod] = useState(false);
  const [hostServerId, setHostServerId] = useState('');
  const [hostLabel, setHostLabel] = useState('');
  const [pairingCode, setPairingCode] = useState('');
  const [url, setUrl] = useState('');
  const [token, setToken] = useState('');
  const [certSha256, setCertSha256] = useState('');

  const { state, busy, error, notice } = remote;
  const seeded = useRef(false);
  useEffect(() => {
    if (state && !seeded.current) {
      seeded.current = true;
      if (state.remoteTransport === 'paseo-host') {
        setMethod('paseo-host');
        setHostServerId(state.remoteServerId ?? '');
        setHostLabel(state.remoteHostLabel ?? '');
      } else if (state.mode === 'remote') {
        setMethod('pairing');
        setUrl(state.remoteUrl);
      }
    }
  }, [state]);

  useEffect(() => {
    if (userPickedMethod || state?.mode === 'remote' || !directory) return;
    if (pairedHosts.length > 0) {
      setMethod('paseo-host');
      if (!hostServerId) {
        const preferred = pairedHosts.find((h) => h.status === 'online') ?? pairedHosts[0];
        if (preferred) {
          setHostServerId(preferred.serverId);
          setHostLabel(preferred.label ?? preferred.serverId);
        }
      }
    } else {
      setMethod('pairing');
    }
  }, [userPickedMethod, state?.mode, directory, pairedHosts.length, hostServerId]);

  const connected = state?.mode === 'remote' && state.remoteConnected;
  const draft = { method, hostServerId, hostLabel, pairingCode, url, token, certSha256 };
  const canSubmit = canSubmitRemoteDraft({
    ...draft,
    isConnectedClient: state?.mode === 'remote' && state.remoteTransport !== 'paseo-host',
    savedRemoteUrl: state?.remoteUrl,
  });

  async function runTest() {
    const next = await remote.test(buildRemoteDraftPayload(draft));
    if (next?.remoteConnected) {
      remote.setNotice(t('pairConnected', { target: next.remoteServerId ?? formatRemoteTarget(next) }));
    }
  }

  async function runConnect() {
    const next = await remote.connect(buildRemoteDraftPayload(draft));
    if (!next) return;
    setPairingCode('');
    setToken('');
    setCertSha256('');
    remote.setNotice(t('pairConnected', { target: formatRemoteTarget(next) || next.remoteUrl }));
  }

  const inputStyle = {
    borderRadius: 6,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface0,
    color: colors.foreground,
    minHeight: 36,
    paddingHorizontal: 10,
    fontSize: 13,
  };

  const tabs: ReadonlyArray<{ id: RemoteConnectMethod; label: string }> = [
    { id: 'paseo-host', label: t('pairHostTab') },
    { id: 'pairing', label: t('pairCodeTab') },
    { id: 'manual', label: t('pairManualTab') },
  ];

  return <View style={{ gap: 10 }}>
    {connected && state && (
      <View style={{
        flexDirection: 'row',
        alignItems: 'center',
        gap: 10,
        padding: 12,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: colors.statusSuccess,
        backgroundColor: colors.surface1,
      }}>
        <Icon name="CircleCheck" size={16} color={colors.statusSuccess} />
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text style={{ fontSize: 13, fontWeight: '600', color: colors.foreground }}>
            {t('pairConnected', { target: state.remoteHostLabel || state.remoteServerId || state.remoteUrl })}
          </Text>
          <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>{t('pairConnectedHint')}</Text>
        </View>
      </View>
    )}

    <Panel colors={colors}>
      <View style={{ padding: 14, gap: 10 }}>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
          {tabs.map((tab) => {
            const active = method === tab.id;
            return <Pressable
              key={tab.id}
              accessibilityRole="radio"
              accessibilityState={{ checked: active }}
              disabled={busy}
              onPress={() => {
                setMethod(tab.id);
                setUserPickedMethod(true);
                remote.setError('');
              }}
              style={({ pressed }) => ({
                paddingHorizontal: 10,
                paddingVertical: 5,
                borderRadius: 6,
                borderWidth: 1,
                borderColor: active ? colors.accent : colors.border,
                backgroundColor: active ? colors.accent : pressed ? colors.surface2 : colors.surface0,
                opacity: busy ? 0.5 : 1,
              })}
            >
              <Text style={{ fontSize: 12, fontWeight: '500', color: active ? colors.accentForeground : colors.foreground }}>
                {tab.label}
              </Text>
            </Pressable>;
          })}
        </View>

        {method === 'paseo-host' ? (
          <View style={{ gap: 8 }}>
            <View style={{ gap: 2 }}>
              <Text style={{ fontSize: 13, fontWeight: '500', color: colors.foreground }}>{t('pairHostLabel')}</Text>
              <Text style={{ fontSize: 12, lineHeight: 16.5, color: colors.foregroundMuted }}>{t('pairHostHint')}</Text>
            </View>
            {!directory && !directoryFailed && (
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 6 }}>
                <ActivityIndicator size="small" color={colors.foregroundMuted} />
                <Text style={{ fontSize: 12.5, color: colors.foregroundMuted }}>{t('sourcesLoading')}</Text>
              </View>
            )}
            {directoryFailed && !directory && (
              <Text style={{ fontSize: 12.5, color: colors.statusWarning }}>{t('sourcesUnavailable')}</Text>
            )}
            {directory && pairedHosts.length === 0 && (
              <Text style={{ fontSize: 12.5, lineHeight: 17, color: colors.foregroundMuted }}>{t('pairHostEmpty')}</Text>
            )}
            {pairedHosts.length > 0 && (
              <View style={{ borderRadius: 8, borderWidth: 1, borderColor: colors.border, overflow: 'hidden', backgroundColor: colors.surface0 }}>
                {pairedHosts.map((entry, idx) => {
                  const selected = hostServerId === entry.serverId;
                  const online = entry.status === 'online';
                  const label = entry.label || entry.serverId;
                  return <Pressable
                    key={entry.registrationId}
                    accessibilityRole="radio"
                    accessibilityLabel={label}
                    accessibilityState={{ checked: selected }}
                    disabled={busy}
                    onPress={() => {
                      setHostServerId(entry.serverId);
                      setHostLabel(label);
                      remote.setError('');
                    }}
                    style={({ pressed }) => ({
                      flexDirection: 'row',
                      alignItems: 'center',
                      gap: 10,
                      paddingHorizontal: 12,
                      paddingVertical: compact ? 10 : 9,
                      borderTopWidth: idx === 0 ? 0 : 1,
                      borderTopColor: colors.border,
                      backgroundColor: pressed ? colors.surface2 : selected ? colors.surface1 : 'transparent',
                    })}
                  >
                    <View style={{
                      width: 14,
                      height: 14,
                      borderRadius: 7,
                      borderWidth: 1.5,
                      borderColor: selected ? colors.accent : colors.foregroundMuted,
                      alignItems: 'center',
                      justifyContent: 'center',
                    }}>
                      {selected && <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: colors.accent }} />}
                    </View>
                    <View style={{
                      width: 7,
                      height: 7,
                      borderRadius: 3.5,
                      backgroundColor: online ? colors.statusSuccess : colors.foregroundMuted,
                    }} />
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <Text numberOfLines={1} style={{ fontSize: 13, fontWeight: selected ? '600' : '400', color: colors.foreground }}>
                        {label}
                      </Text>
                      {!!entry.targetDescription && (
                        <Text numberOfLines={1} style={{ fontSize: 11.5, color: colors.foregroundMuted }}>
                          {entry.targetDescription}
                        </Text>
                      )}
                    </View>
                    <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>
                      {({ online: 'Online', offline: 'Offline', connecting: 'Connecting', error: 'Error', disabled: 'Disabled' })[entry.status]}
                    </Text>
                  </Pressable>;
                })}
              </View>
            )}
          </View>
        ) : method === 'pairing' ? (
          <View style={{ gap: 6 }}>
            <Text style={{ fontSize: 13, fontWeight: '500', color: colors.foreground }}>{t('pairCodeLabel')}</Text>
            <TextInput
              accessibilityLabel={t('pairCodeLabel')}
              value={pairingCode}
              onChangeText={setPairingCode}
              placeholder={t('pairCodePlaceholder')}
              placeholderTextColor={colors.foregroundMuted}
              secureTextEntry
              autoCapitalize="none"
              autoCorrect={false}
              editable={!busy}
              style={inputStyle}
            />
          </View>
        ) : (
          <View style={{ gap: 10 }}>
            <View style={{ gap: 5 }}>
              <Text style={{ fontSize: 13, fontWeight: '500', color: colors.foreground }}>{t('pairUrlLabel')}</Text>
              <TextInput
                accessibilityLabel={t('pairUrlLabel')}
                value={url}
                onChangeText={setUrl}
                placeholder="https://100.x.y.z:7718"
                placeholderTextColor={colors.foregroundMuted}
                autoCapitalize="none"
                autoCorrect={false}
                editable={!busy}
                style={inputStyle}
              />
            </View>
            <View style={{ gap: 5 }}>
              <Text style={{ fontSize: 13, fontWeight: '500', color: colors.foreground }}>{t('pairTokenLabel')}</Text>
              <TextInput
                accessibilityLabel={t('pairTokenLabel')}
                value={token}
                onChangeText={setToken}
                placeholder="Bearer token"
                placeholderTextColor={colors.foregroundMuted}
                secureTextEntry
                autoCapitalize="none"
                autoCorrect={false}
                editable={!busy}
                style={inputStyle}
              />
            </View>
            <View style={{ gap: 5 }}>
              <Text style={{ fontSize: 13, fontWeight: '500', color: colors.foreground }}>{t('pairFingerprintLabel')}</Text>
              <TextInput
                accessibilityLabel={t('pairFingerprintLabel')}
                value={certSha256}
                onChangeText={setCertSha256}
                placeholder={t('pairFingerprintPlaceholder')}
                placeholderTextColor={colors.foregroundMuted}
                autoCapitalize="none"
                autoCorrect={false}
                editable={!busy}
                style={inputStyle}
              />
            </View>
          </View>
        )}

        {!!error && <Text style={{ fontSize: 12, color: colors.statusWarning }}>{error}</Text>}
        {!!notice && <Text style={{ fontSize: 12, color: colors.statusSuccess }}>{notice}</Text>}

        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end', flexWrap: 'wrap', gap: 8 }}>
          <DialogButton colors={colors} compact={compact} kind="secondary" title={t('pairTest')} disabled={busy || !canSubmit} onPress={() => void runTest()} />
          <DialogButton colors={colors} compact={compact} kind="primary" title={t('pairConnect')} loading={busy} disabled={!canSubmit} onPress={() => void runConnect()} />
        </View>
      </View>
    </Panel>

    <Text style={{ fontSize: 12, lineHeight: 17, color: colors.foregroundMuted }}>{t('pairNeedHostHint')}</Text>
  </View>;
}

// ---------- Step 3: Models (Host Mode) ----------

const PROVIDER_LABELS: Record<ModelProvider, string> = {
  paseo: 'Paseo',
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  gemini: 'Gemini',
  openrouter: 'OpenRouter',
  custom: 'Custom endpoint',
};

function ProviderQuickRow({
  colors,
  compact,
  provider,
  catalog,
  saving,
  first,
  save,
}: {
  colors: Colors;
  compact: boolean;
  provider: ProviderState;
  catalog?: CatalogEntry;
  saving: boolean;
  first: boolean;
  save(change: ModelChange): Promise<boolean>;
}): ReactElement {
  const t = useGuideT();
  const id = provider.provider;
  const hasConfig = id !== 'paseo';
  const [open, setOpen] = useState(false);
  const [secretDraft, setSecretDraft] = useState('');
  const [urlDraft, setUrlDraft] = useState('');

  const descMap: Record<ModelProvider, string> = {
    paseo: t('modelsPaseoDesc'),
    anthropic: t('modelsAnthropicDesc'),
    openai: t('modelsOpenaiDesc'),
    gemini: t('modelsGeminiDesc'),
    openrouter: t('modelsOpenrouterDesc'),
    custom: t('modelsCustomDesc'),
  };

  const groups = id === 'paseo' && catalog?.status === 'ready'
    ? [...new Set(catalog.models.flatMap(m => (m.group ? [m.group] : [])))]
    : [];
  const hasCatalogError = provider.enabled && provider.ready && catalog?.status === 'error';
  const statusLine = !provider.enabled
    ? descMap[id]
    : !provider.ready
      ? (provider.missing || descMap[id])
      : catalog?.status === 'error'
        ? catalog.message
        : id === 'paseo' && groups.length > 0
          ? `${groups.join(', ')} · ${catalog?.status === 'ready' ? `${catalog.models.length} models` : ''}`
          : catalog?.status === 'ready'
            ? `${catalog.models.length} models ready`
            : 'Ready';

  const account = provider.account ?? 'login';
  const secretSlot = id === 'anthropic'
    ? (account === 'oauth_token' ? 'claude_code' : account === 'api_key' ? 'anthropic' : null)
    : id === 'paseo' ? null : id;
  const hasSavedSecret = secretSlot === 'claude_code'
    ? Boolean(provider.stored.oauth_token)
    : secretSlot ? Boolean(provider.stored.api_key) : false;

  const inputStyle = {
    flex: 1,
    minWidth: 0,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface0,
    color: colors.foreground,
    minHeight: 32,
    paddingHorizontal: 8,
    fontSize: 12.5,
  };

  const headerContent = (
    <>
      {hasConfig && <Icon name={open ? 'ChevronDown' : 'ChevronRight'} size={13} color={colors.foregroundMuted} />}
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          <Text style={{ fontSize: 13.5, fontWeight: '500', color: colors.foreground }}>{PROVIDER_LABELS[id]}</Text>
          {provider.enabled && provider.ready && !hasCatalogError && (
            <Icon name="CircleCheck" size={13} color={colors.statusSuccess} />
          )}
        </View>
        <Text numberOfLines={open || hasCatalogError ? 3 : 1} style={{ fontSize: 12, color: hasCatalogError ? colors.statusWarning : colors.foregroundMuted }}>{statusLine}</Text>
      </View>
    </>
  );

  return <View style={{ borderTopWidth: first ? 0 : 1, borderTopColor: colors.border }}>
    <View style={{ flexDirection: 'row', alignItems: 'center', paddingLeft: compact ? 14 : 16, paddingRight: 12 }}>
      {hasConfig ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: open }}
          onPress={() => setOpen(v => !v)}
          style={{ flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 11, paddingRight: 8 }}
        >
          {headerContent}
        </Pressable>
      ) : (
        <View style={{ flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 11, paddingRight: 8 }}>
          {headerContent}
        </View>
      )}
      <Pressable
        accessibilityRole="switch"
        accessibilityState={{ checked: provider.enabled, disabled: saving }}
        accessibilityLabel={PROVIDER_LABELS[id]}
        disabled={saving}
        onPress={() => {
          const next = !provider.enabled;
          if (next && hasConfig) setOpen(true);
          void save({ kind: 'provider', provider: id, enabled: next });
        }}
      >
        <TogglePill colors={colors} value={provider.enabled} disabled={saving} />
      </Pressable>
    </View>

    {hasConfig && open && (
      <View style={{ paddingHorizontal: 16, paddingBottom: 12, gap: 8, backgroundColor: colors.surface0, borderTopWidth: 1, borderTopColor: colors.border, paddingTop: 10 }}>
        {id === 'anthropic' && (
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
            {ANTHROPIC_ACCOUNTS.map(method => {
              const picked = account === method;
              const labels: Record<AnthropicAccount, string> = { login: 'Claude Code login', oauth_token: 'Setup token', api_key: 'API key' };
              return <Pressable
                key={method}
                accessibilityRole="radio"
                accessibilityState={{ checked: picked }}
                disabled={saving}
                onPress={() => void save({ kind: 'provider', provider: 'anthropic', account: method })}
                style={{
                  paddingHorizontal: 9,
                  paddingVertical: 4,
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: picked ? colors.accent : colors.border,
                  backgroundColor: picked ? colors.surface2 : colors.surface1,
                }}
              >
                <Text style={{ fontSize: 12, color: picked ? colors.foreground : colors.foregroundMuted, fontWeight: picked ? '600' : '400' }}>
                  {labels[method]}
                </Text>
              </Pressable>;
            })}
          </View>
        )}

        {id === 'custom' && (
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
            <TextInput
              accessibilityLabel="Base URL"
              value={urlDraft}
              onChangeText={setUrlDraft}
              placeholder={provider.baseUrl || 'https://api.example.com/v1'}
              placeholderTextColor={colors.foregroundMuted}
              autoCapitalize="none"
              autoCorrect={false}
              style={inputStyle}
            />
            <DialogButton
              colors={colors}
              kind="secondary"
              title="Save"
              disabled={saving || !urlDraft.trim()}
              onPress={() => void save({ kind: 'provider', provider: 'custom', baseUrl: urlDraft.trim() }).then(ok => { if (ok) setUrlDraft(''); })}
            />
          </View>
        )}

        {secretSlot && (
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
            <TextInput
              accessibilityLabel={`${PROVIDER_LABELS[id]} credential`}
              value={secretDraft}
              onChangeText={setSecretDraft}
              placeholder={hasSavedSecret ? 'Saved — paste to replace' : 'Paste API key / token'}
              placeholderTextColor={colors.foregroundMuted}
              secureTextEntry
              autoCapitalize="none"
              autoCorrect={false}
              style={inputStyle}
            />
            <DialogButton
              colors={colors}
              kind="secondary"
              title="Save"
              disabled={saving || !secretDraft.trim()}
              onPress={() => void save({ kind: 'secret', slot: secretSlot, value: secretDraft.trim() }).then(ok => { if (ok) setSecretDraft(''); })}
            />
          </View>
        )}
      </View>
    )}
  </View>;
}

function ModelsStep({
  colors,
  compact,
  hostId,
  paseoTools,
  autoEnablePaseoTools,
  paseoToolsBusy,
  paseoToolsError,
  onToggleAutoEnablePaseoTools,
  onOpenModelsSettings,
}: {
  colors: Colors;
  compact: boolean;
  hostId: string;
  paseoTools?: PaseoToolsData;
  autoEnablePaseoTools: boolean;
  paseoToolsBusy: boolean;
  paseoToolsError: string;
  onToggleAutoEnablePaseoTools(next: boolean): void;
  onOpenModelsSettings(): void;
}): ReactElement {
  const t = useGuideT();
  const { state, readFailed: failed, saving, save: persist, catalogFor } = useModelProviders({ hostId });
  const [error, setError] = useState('');

  const save = async (change: ModelChange): Promise<boolean> => {
    setError('');
    const result = await persist(change);
    if (result.ok) return true;
    setError(result.error instanceof Error ? result.error.message : 'Could not save provider setting.');
    return false;
  };

  const readyProviders = (state?.providers ?? []).filter(p => p.enabled && p.ready);
  const cliCommand = paseoTools?.cliCommand ?? 'paseo daemon config set daemon.tools.enabled true';

  return <View style={{ gap: 10 }}>
    {state && (
      <Text style={{ fontSize: 12.5, color: readyProviders.length > 0 ? colors.statusSuccess : colors.foregroundMuted }}>
        {readyProviders.length > 0
          ? t('modelsReadySummary', { providers: readyProviders.map(p => PROVIDER_LABELS[p.provider]).join(', ') })
          : t('modelsNoneReady')}
      </Text>
    )}

    <Panel colors={colors}>
      {!state && !failed && (
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, padding: 16 }}>
          <ActivityIndicator size="small" color={colors.foregroundMuted} />
          <Text style={{ fontSize: 13, color: colors.foregroundMuted }}>{t('modelsLoading')}</Text>
        </View>
      )}
      {failed && !state && (
        <View style={{ padding: 16 }}>
          <Text style={{ fontSize: 13, color: colors.statusWarning }}>{t('modelsUnavailable')}</Text>
        </View>
      )}
      {state && state.providers.map((provider, index) => (
        <ProviderQuickRow
          key={provider.provider}
          colors={colors}
          compact={compact}
          provider={provider}
          catalog={catalogFor(provider.provider)}
          saving={saving}
          first={index === 0}
          save={save}
        />
      ))}
    </Panel>

    <Panel colors={colors}>
      {paseoTools?.status === 'mcp_disabled' ? (
        <View style={{ paddingHorizontal: compact ? 14 : 16, paddingVertical: 11, gap: 2 }}>
          <Text style={{ fontSize: 13.5, lineHeight: 18, fontWeight: '500', color: colors.statusWarning }}>
            {t('modelsPaseoToolsMcpOffTitle')}
          </Text>
          <Text style={{ fontSize: 12, lineHeight: 16.5, color: colors.foregroundMuted }}>
            {t('modelsPaseoToolsMcpOffHint')}
          </Text>
        </View>
      ) : paseoTools?.status === 'unavailable' ? (
        <View style={{ paddingHorizontal: compact ? 14 : 16, paddingVertical: 11, gap: 2 }}>
          <Text style={{ fontSize: 13.5, lineHeight: 18, fontWeight: '500', color: colors.foreground }}>
            {t('modelsPaseoToolsLabel')}
          </Text>
          <Text style={{ fontSize: 12, lineHeight: 16.5, color: colors.foregroundMuted }}>
            {t('modelsPaseoToolsUnavailableHint', { cmd: cliCommand })}
          </Text>
        </View>
      ) : (
        <SwitchRow
          first
          colors={colors}
          compact={compact}
          label={t('modelsPaseoToolsLabel')}
          hint={paseoTools?.status === 'enabled'
            ? t('modelsPaseoToolsAlreadyOn')
            : autoEnablePaseoTools
              ? t('modelsPaseoToolsWillEnable')
              : t('modelsPaseoToolsOffHint', { cmd: cliCommand })}
          value={paseoTools?.status === 'enabled' ? true : autoEnablePaseoTools}
          disabled={paseoToolsBusy || paseoTools?.status === 'enabled'}
          onChange={onToggleAutoEnablePaseoTools}
        />
      )}
    </Panel>

    {!!paseoToolsError && <Text style={{ fontSize: 12, color: colors.statusWarning }}>{paseoToolsError}</Text>}
    {!!error && <Text style={{ fontSize: 12, color: colors.statusWarning }}>{error}</Text>}

    <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center' }}>
      <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>{t('modelsFineTunePrefix')}</Text>
      <Pressable accessibilityRole="link" onPress={onOpenModelsSettings} hitSlop={6}>
        <Text style={{ fontSize: 12, color: colors.foreground, textDecorationLine: 'underline' }}>{t('modelsFineTuneLink')}</Text>
      </Pressable>
      <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>{t('modelsFineTuneSuffix')}</Text>
    </View>
  </View>;
}

// ---------- Step 4: Tour (token-drawn thumbnails matching Follow-up's TourStep) ----------

const Bar = ({ width, color, height = 3 }: { width: `${number}%`; color: string; height?: number }) => (
  <View style={{ width, height, borderRadius: 2, backgroundColor: color }} />
);

function TourRow({ colors, thumb, title, line }: { colors: Colors; thumb: ReactNode; title: string; line: string }): ReactElement {
  return <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 7 }}>
    <View style={{
      width: 56,
      height: 44,
      borderRadius: 8,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surface1,
      overflow: 'hidden',
      padding: 6,
      gap: 4,
      justifyContent: 'center',
      flexShrink: 0,
    }}>
      {thumb}
    </View>
    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
      <Text style={{ fontSize: 13.5, lineHeight: 18, fontWeight: '600', color: colors.foreground }}>{title}</Text>
      <Text style={{ fontSize: 12.5, lineHeight: 17, color: colors.foregroundMuted }}>{line}</Text>
    </View>
  </View>;
}

function TourStep({ colors, mode }: { colors: Colors; mode: SetupMode }): ReactElement {
  const t = useGuideT();
  return <View style={{ gap: 2 }}>
    <TourRow
      colors={colors}
      title={t('tourHomeTitle')}
      line={t('tourHomeLine')}
      thumb={<>
        <Bar width="62%" color={colors.statusWarning} />
        <Bar width="92%" color={colors.border} />
        <Bar width="78%" color={colors.border} />
        <Bar width="86%" color={colors.border} />
      </>}
    />
    <TourRow
      colors={colors}
      title={t('tourMapTitle')}
      line={t('tourMapLine')}
      thumb={<>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 3 }}>
          <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: colors.accent }} />
          <Bar width="66%" color={colors.foregroundMuted} height={4} />
        </View>
        <Bar width="88%" color={colors.border} />
        <Bar width="72%" color={colors.border} />
      </>}
    />
    <TourRow
      colors={colors}
      title={t('tourBriefTitle')}
      line={t('tourBriefLine')}
      thumb={<>
        <Bar width="58%" color={colors.foregroundMuted} height={4} />
        <View style={{ flexDirection: 'row', gap: 3 }}>
          <View style={{ width: 14, height: 5, borderRadius: 2, backgroundColor: colors.accent }} />
          <View style={{ width: 16, height: 5, borderRadius: 2, backgroundColor: colors.border }} />
        </View>
        <Bar width="85%" color={colors.border} />
      </>}
    />
    <TourRow
      colors={colors}
      title={t('tourReviewTitle')}
      line={t('tourReviewLine')}
      thumb={<View style={{ flex: 1, borderRadius: 4, borderWidth: 1, borderColor: colors.accent, padding: 4, gap: 3, justifyContent: 'center' }}>
        <Bar width="74%" color={colors.foregroundMuted} />
        <View style={{ width: 18, height: 5, borderRadius: 2, backgroundColor: colors.accent }} />
      </View>}
    />
    {mode === 'host' && (
      <TourRow
        colors={colors}
        title={t('tourPairingTitle')}
        line={t('tourPairingLine')}
        thumb={<View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 5 }}>
          <Icon name="Server" size={13} color={colors.foregroundMuted} />
          <Icon name="ArrowLeftRight" size={11} color={colors.accent} />
          <Icon name="Laptop" size={13} color={colors.foregroundMuted} />
        </View>}
      />
    )}
  </View>;
}

// ---------- Main Setup Wizard ----------

export function Setup({
  colors,
  compact,
  view,
  deps,
}: {
  colors: Colors;
  compact: boolean;
  view: OnboardingView;
  deps: SetupDeps;
}): ReactElement {
  const t = useGuideT();
  const act = useRpc(onboardingAct);
  const cache = useQueryClient();
  const prefs = useSettings(settings);
  const appHosts = useHosts();
  const otherHosts = useMemo(() => appHosts.filter(h => h.serverId !== deps.hostId), [appHosts, deps.hostId]);

  const center = useCenterStatus(deps.hostId);
  const actualMode: SetupMode = center.data?.mode === 'remote' ? 'client' : 'host';
  const [chosenMode, setChosenMode] = useState<SetupMode | null>(null);
  const effectiveMode: SetupMode = chosenMode ?? actualMode;

  const { state: modelsData } = useModelProviders({
    hostId: deps.hostId,
    enabled: actualMode === 'host' && center.data?.running === true,
    loadCatalog: false,
  });
  const paseoTools = usePaseoTools({
    hostId: deps.hostId,
    enabled: effectiveMode === 'host' && center.data?.running === true,
  });
  const [autoEnablePaseoTools, setAutoEnablePaseoTools] = useState(true);
  const [paseoToolsError, setPaseoToolsError] = useState('');

  const [savedStep, setSavedStep] = useState<OnboardingStep>(view.step);
  const stepSeqRef = useRef(0);

  const scroll = useRef<NativeScrollView>(null);
  const steps = useMemo(() => setupSteps(effectiveMode), [effectiveMode]);
  const step = shownStep(savedStep, steps);
  const index = Math.max(0, steps.indexOf(step));
  const last = index === steps.length - 1;

  const move = useMutation({
    mutationFn: async (input: Parameters<typeof act>[0]) => {
      const seq = ++stepSeqRef.current;
      const next = await act(input);
      return { seq, next };
    },
    onSuccess: ({ seq, next }) => {
      if (seq !== stepSeqRef.current) return;
      cache.setQueryData(queryKeys.onboarding(deps.hostId), next);
    },
  });

  const isMovingRef = useRef(false);
  isMovingRef.current = move.isPending;
  useEffect(() => {
    if (!isMovingRef.current) setSavedStep(view.step);
  }, [view.step]);

  const ui = useSetupState();

  const ensurePaseoToolsIfNeeded = async () => {
    if (!shouldAutoEnablePaseoTools({ mode: effectiveMode, autoEnable: autoEnablePaseoTools, status: paseoTools.data?.status })) {
      return;
    }
    setPaseoToolsError('');
    try {
      const next = await paseoTools.enable.mutateAsync();
      if (next.status === 'disabled' || next.status === 'unavailable') {
        setPaseoToolsError(next.message || `Enable “Paseo tools” in Paseo Host Settings or run \`${next.cliCommand}\`.`);
      }
    } catch (err) {
      setPaseoToolsError(err instanceof Error ? err.message : 'Could not enable Paseo tools automatically.');
    }
  };

  const go = (next: OnboardingStep) => {
    setSavedStep(next);
    scroll.current?.scrollTo({ y: 0, animated: false });
    move.mutate({ action: 'step', step: next });
  };

  const advance = async () => {
    if (step === 'models') {
      await ensurePaseoToolsIfNeeded();
    }
    go(steps[index + 1] ?? 'tour');
  };

  const finish = async () => {
    await ensurePaseoToolsIfNeeded();
    setupCoordinator.set({ done: true });
    move.mutate({ action: 'finish' }, {
      onError: () => setupCoordinator.set({ done: false }),
    });
  };

  const handleClose = () => {
    setupCoordinator.close();
  };

  const handleCloseDone = () => {
    setupCoordinator.set({ done: false, forcedSurface: null });
    if (!deps.fromSettings) deps.openHome?.();
  };

  const handleSkip = () => {
    move.mutate({ action: 'skip' }, {
      onSuccess: ({ seq }) => {
        if (seq !== stepSeqRef.current) return;
        setupCoordinator.set({ forcedSurface: null, done: false });
      },
    });
  };

  const moveError = move.isError && (move.variables?.action === 'finish' || move.variables?.action === 'skip')
    ? (move.error instanceof Error ? move.error.message : 'Could not update setup state. Try again.')
    : '';

  const selectedHostsCount = prefs.status === 'ready' ? prefs.values.selectedHosts.length : 0;
  const readyProviders = (modelsData?.providers ?? []).filter(p => p.enabled && p.ready);
  const remoteUrl = center.data?.remoteUrl ?? '';

  if (ui.done) {
    const facts: DoneFact[] = effectiveMode === 'client'
      ? [
          { icon: 'Laptop', tone: center.data?.remoteConnected ? 'success' : 'warning', line: t('doneFactClientMode', { url: remoteUrl || 'primary center' }) },
          { icon: 'Map', tone: 'muted', line: t('doneFactMap') },
        ]
      : [
          { icon: 'Server', tone: 'success', line: t('doneFactHostMode') },
          {
            icon: 'Radio',
            tone: selectedHostsCount > 0 ? 'success' : 'warning',
            line: selectedHostsCount > 0 ? t('doneFactHosts', { count: selectedHostsCount }) : t('doneFactNoHosts'),
          },
          {
            icon: 'Cpu',
            tone: readyProviders.length > 0 ? 'success' : 'warning',
            line: readyProviders.length > 0
              ? t('doneFactModels', { providers: readyProviders.map(p => PROVIDER_LABELS[p.provider]).join(', ') })
              : t('doneFactNoModels'),
          },
          ...(paseoTools.data?.status === 'enabled'
            ? [{ icon: 'Wrench' as const, tone: 'success' as const, line: t('doneFactPaseoToolsOn') }]
            : paseoTools.data?.status === 'mcp_disabled'
              ? [{ icon: 'Wrench' as const, tone: 'warning' as const, line: t('doneFactPaseoToolsMcpOff') }]
              : paseoTools.data?.status === 'disabled' || Boolean(paseoToolsError)
                ? [{
                    icon: 'Wrench' as const,
                    tone: 'warning' as const,
                    line: t('doneFactPaseoToolsOff', { cmd: paseoTools.data?.cliCommand ?? 'paseo daemon config set daemon.tools.enabled true' }),
                  }]
                : []),
          { icon: 'Map', tone: 'muted', line: t('doneFactMap') },
        ];

    return <SetupShell
      colors={colors}
      compact={compact}
      open
      page={{ kind: 'cover' }}
      onClose={handleCloseDone}
      scrollRef={scroll}
      footer={<>
        <View style={{ flex: 1 }} />
        <DialogButton
          colors={colors}
          compact={compact}
          grow={compact}
          kind="primary"
          title={deps.fromSettings || compact ? t('doneClose') : t('goToHome')}
          onPress={handleCloseDone}
        />
      </>}
    >
      <StepFade key="done">
        <DoneBody colors={colors} compact={compact} isClientMode={effectiveMode === 'client'} facts={facts} />
      </StepFade>
    </SetupShell>;
  }

  if (step === 'welcome') {
    return <SetupShell
      colors={colors}
      compact={compact}
      open
      page={{ kind: 'cover' }}
      onClose={handleClose}
      scrollRef={scroll}
      footer={<>
        {!compact && <FooterLink colors={colors} title={t('skipSetup')} onPress={handleSkip} />}
        <View style={{ flex: 1 }} />
        <DialogButton
          colors={colors}
          compact={compact}
          grow={compact}
          kind="primary"
          title={t('welcomeStart')}
          onPress={() => go(steps[1] ?? 'mode')}
        />
      </>}
    >
      <StepFade key="welcome" style={moveError ? { gap: 12 } : undefined}>
        <WelcomeBody colors={colors} compact={compact} />
        {!!moveError && (
          <Text style={{ fontSize: 12, lineHeight: 16.5, color: colors.statusWarning, textAlign: compact ? 'left' : 'center' }}>
            {moveError}
          </Text>
        )}
      </StepFade>
    </SetupShell>;
  }

  const stepMeta: Record<Exclude<OnboardingStep, 'welcome'>, { title: string; lead: string }> = {
    mode: { title: t('stepModeTitle'), lead: t('stepModeLead') },
    sources: { title: t('stepSourcesTitle'), lead: t('stepSourcesLead') },
    pair: { title: t('stepPairTitle'), lead: t('stepPairLead') },
    models: { title: t('stepModelsTitle'), lead: t('stepModelsLead') },
    tour: { title: t('stepTourTitle'), lead: t('stepTourLead') },
  };
  const currentMeta = stepMeta[step];
  const needsMoreAttention = (step === 'sources' && selectedHostsCount === 0)
    || (step === 'pair' && !(center.data?.mode === 'remote' && center.data?.remoteConnected))
    || (step === 'models' && readyProviders.length === 0);

  const body = step === 'mode' ? (
    <ModeStep
      colors={colors}
      compact={compact}
      hostId={deps.hostId}
      actualMode={actualMode}
      chosenMode={effectiveMode}
      otherHostLabel={otherHosts[0]?.label}
      selectedHostsCount={selectedHostsCount}
      remoteUrl={remoteUrl}
      onChooseMode={setChosenMode}
    />
  ) : step === 'sources' ? (
    <SourcesStep colors={colors} compact={compact} hostId={deps.hostId} />
  ) : step === 'pair' ? (
    <PairStep colors={colors} compact={compact} hostId={deps.hostId} />
  ) : step === 'models' ? (
    <ModelsStep
      colors={colors}
      compact={compact}
      hostId={deps.hostId}
      paseoTools={paseoTools.data}
      autoEnablePaseoTools={autoEnablePaseoTools}
      paseoToolsBusy={paseoTools.enable.isPending}
      paseoToolsError={paseoToolsError}
      onToggleAutoEnablePaseoTools={setAutoEnablePaseoTools}
      onOpenModelsSettings={() => {
        setupCoordinator.close();
        deps.openSettings('models');
      }}
    />
  ) : (
    <TourStep colors={colors} mode={effectiveMode} />
  );

  return <SetupShell
    colors={colors}
    compact={compact}
    open
    page={{ kind: 'step', index: index - 1, count: steps.length - 1 }}
    onClose={handleClose}
    scrollRef={scroll}
    footer={<>
      {!compact && <FooterLink colors={colors} title={t('skipSetup')} onPress={handleSkip} />}
      <View style={{ flex: compact ? 0 : 1 }} />
      <DialogButton
        colors={colors}
        compact={compact}
        kind="ghost"
        icon="ChevronLeft"
        title={t('back')}
        onPress={() => go(steps[Math.max(0, index - 1)] ?? 'welcome')}
      />
      <DialogButton
        colors={colors}
        compact={compact}
        grow={compact}
        kind="primary"
        icon={last ? 'Check' : undefined}
        title={last ? t('finish') : needsMoreAttention ? t('continueAnyway') : t('continue')}
        loading={paseoTools.enable.isPending || (last && move.isPending)}
        onPress={() => void (last ? finish() : advance())}
      />
    </>}
  >
    <StepFade key={step} style={{ gap: compact ? 14 : 16 }}>
      <View style={{ gap: 5 }}>
        <Text accessibilityRole="header" style={{ color: colors.foreground, fontSize: 19, lineHeight: 25, fontWeight: '600' }}>
          {currentMeta.title}
        </Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: 13, lineHeight: 19 }}>
          {currentMeta.lead}
        </Text>
      </View>
      {body}
      {!!moveError && (
        <Text style={{ fontSize: 12, lineHeight: 16.5, color: colors.statusWarning }}>
          {moveError}
        </Text>
      )}
    </StepFade>
  </SetupShell>;
}

/**
 * Mounts Session Weaver's setup wizard modal on a surface (Home or Settings), enforcing a single
 * popup owner at a time via `setupCoordinator`.
 */
export function SetupGate({
  surface,
  hostId,
  colors,
  compact,
  autoOpen = true,
  openSettings,
  openHome,
}: {
  surface: string;
  hostId: string;
  colors: Colors;
  compact: boolean;
  autoOpen?: boolean;
  openSettings(category?: SettingsCategory): void;
  openHome?(): void;
}): ReactElement | null {
  const onboarding = useOnboarding(hostId);
  const session = useSetupState();
  const view = onboarding.data;
  const forced = session.forcedSurface === surface;
  const decision = setupPopup({
    view: autoOpen || forced ? view : undefined,
    closed: forced ? false : session.closed,
    done: session.done && session.owner === surface,
    forced,
  });

  // Once setup settles (finished or skipped), clear device-local Close so a later "Set up again" opens automatically.
  useEffect(() => {
    if (view && !view.show && !session.done) setupCoordinator.reopen();
  }, [view, session.done]);

  useEffect(() => {
    if (decision === 'open' && session.owner == null) {
      setupCoordinator.claimOwner(surface);
    } else if (decision !== 'open' && session.owner === surface) {
      setupCoordinator.releaseOwner(surface);
    }
  }, [decision, session.owner, surface]);

  useEffect(() => () => {
    setupCoordinator.releaseOwner(surface, true);
  }, [surface]);

  if (decision !== 'open' || session.owner !== surface || !view) return null;

  return <Setup
    colors={colors}
    compact={compact}
    view={view}
    deps={{
      hostId,
      openSettings,
      openHome,
      fromSettings: !autoOpen,
    }}
  />;
}

// ---------- Home Quiet Banners (SetupOffer & FinishSetupLine) ----------

/** Quiet 1-line dismissible offer shown on Home for existing installs (at most 24h, never forced). */
export function SetupOffer({
  colors,
  compact,
  hostId,
  view,
}: {
  colors: Colors;
  compact: boolean;
  hostId: string;
  view: OnboardingView | undefined;
}): ReactElement | null {
  const t = useGuideT();
  const launcher = useSetupLauncher(hostId);
  if (!view?.offer) return null;

  if (compact) {
    return <View style={{
      flexDirection: 'row',
      alignItems: 'center',
      marginBottom: 14,
      borderRadius: 10,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surface1,
      overflow: 'hidden',
    }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t('offerOpen')}
        disabled={launcher.isPending}
        onPress={() => launcher.restart()}
        style={({ pressed }) => ({
          flex: 1,
          minWidth: 0,
          flexDirection: 'row',
          alignItems: 'center',
          gap: 10,
          minHeight: 52,
          paddingLeft: 14,
          paddingRight: 6,
          paddingVertical: 8,
          backgroundColor: pressed ? colors.surface2 : 'transparent',
        })}
      >
        <Icon name="ListChecks" size={16} color={colors.foregroundMuted} />
        <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
          <Text numberOfLines={1} style={{ fontSize: 13.5, fontWeight: '500', color: colors.foreground }}>{t('offerTitleCompact')}</Text>
          <Text numberOfLines={1} style={{ fontSize: 12, color: colors.foregroundMuted }}>{t('offerMetaCompact')}</Text>
        </View>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Dismiss setup offer"
        disabled={launcher.isPending}
        onPress={() => launcher.dismissOffer()}
        style={({ pressed }) => ({
          padding: 12,
          opacity: pressed ? 0.65 : 1,
        })}
      >
        <Icon name="X" size={14} color={colors.foregroundMuted} />
      </Pressable>
    </View>;
  }

  return <View style={{
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginBottom: 14,
    paddingLeft: 12,
    paddingRight: 6,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface1,
  }}>
    <Icon name="ListChecks" size={14} color={colors.foregroundMuted} />
    <Text style={{ flex: 1, fontSize: 12.5, color: colors.foregroundMuted }}>{t('offerLine')}</Text>
    <DialogButton colors={colors} kind="ghost" title={t('offerOpen')} loading={launcher.isPending && launcher.activeKind === 'restart'} onPress={() => launcher.restart()} />
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="Dismiss setup offer"
      disabled={launcher.isPending}
      onPress={() => launcher.dismissOffer()}
      style={({ pressed }) => ({ padding: 6, borderRadius: 6, backgroundColor: pressed ? colors.surface2 : 'transparent' })}
    >
      <Icon name="X" size={14} color={colors.foregroundMuted} />
    </Pressable>
  </View>;
}

/** Quiet 1-line resume bar on Home while Close has put the setup modal away on this device. */
export function FinishSetupLine({
  colors,
  compact,
  view,
}: {
  colors: Colors;
  compact: boolean;
  view: OnboardingView | undefined;
}): ReactElement | null {
  const t = useGuideT();
  const { closed } = useSetupState();
  const line = finishSetupLine(view, closed);
  if (!line) return null;

  const titles: Record<OnboardingStep, string> = {
    welcome: t('welcomeHeading'),
    mode: t('stepModeTitle'),
    sources: t('stepSourcesTitle'),
    pair: t('stepPairTitle'),
    models: t('stepModelsTitle'),
    tour: t('stepTourTitle'),
  };
  const meta = line.step === 'welcome'
    ? t('finishSetupNotStarted')
    : t('finishSetupNext', { title: titles[line.step] });

  if (compact) {
    return <Pressable
      accessibilityRole="button"
      accessibilityLabel={t('finishSetup')}
      accessibilityHint={meta}
      onPress={() => setupCoordinator.reopen()}
      style={({ pressed }) => ({
        flexDirection: 'row',
        alignItems: 'center',
        gap: 10,
        minHeight: 52,
        marginBottom: 14,
        paddingHorizontal: 14,
        paddingVertical: 10,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: pressed ? colors.surface2 : colors.surface1,
      })}
    >
      <Icon name="ListChecks" size={16} color={colors.accent} />
      <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
        <Text numberOfLines={1} style={{ fontSize: 13.5, fontWeight: '500', color: colors.foreground }}>{t('finishSetup')}</Text>
        <Text numberOfLines={1} style={{ fontSize: 12, color: colors.foregroundMuted }}>{meta}</Text>
      </View>
      <Icon name="ChevronRight" size={16} color={colors.foregroundMuted} />
    </Pressable>;
  }

  return <View style={{
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginBottom: 14,
    paddingLeft: 12,
    paddingRight: 6,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface1,
  }}>
    <Icon name="ListChecks" size={14} color={colors.accent} />
    <Text style={{ flex: 1, fontSize: 12.5, color: colors.foregroundMuted }}>{meta}</Text>
    <DialogButton colors={colors} kind="ghost" title={t('finishSetup')} onPress={() => setupCoordinator.reopen()} />
  </View>;
}
