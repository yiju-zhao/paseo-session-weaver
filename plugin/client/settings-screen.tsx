import type { PluginTheme } from '@getpaseo/plugin';
import { useRpc, useSettings, type PluginSurfaceProps } from '@getpaseo/plugin/client';
import { Icon, Markdown, SettingsRow as HostRow } from '@getpaseo/plugin/client/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { memo, useEffect, useMemo, useState, type ReactElement } from 'react';
import { Platform, Pressable, ScrollView, Text, View } from 'react-native';

import manifest from '../paseo-plugin.json' with { type: 'json' };
import pkg from '../package.json' with { type: 'json' };
import overview from '../OVERVIEW.md';
import overviewZh from '../OVERVIEW.zh-CN.md';
import { baseAreas, baseMapQueue, boardOverview } from '../shared/base.ts';
import { GITHUB_REPO_SLUG } from '../shared/changelog.ts';
import { setupEntryState } from '../shared/onboarding.ts';
import { catalogOverview, contextSkills, settings } from '../shared/settings.ts';
import {
  categoriesForMode, categoryTitle, hasSavedCategory, readCategory, resolveCategoryForMode, resolveSettingsCategory,
  SETTINGS_CATEGORIES, writeCategory, type SettingsCategory, type SettingsMode,
} from '../shared/settings-nav.ts';
import { AreaSettings, SessionMapSettings } from './base/settings.tsx';
import { useCatalogDetails } from './catalog-details.ts';
import { formatRemoteTarget, queryKeys, useCenterStatus, useModelProviders } from './center-state.ts';
import { useGuideLocale, useGuideT, type CenterUiMode } from './guide.tsx';
import { ModelSettings } from './models.tsx';
import { SetupGate } from './onboarding.tsx';
import { HelpSection, LATEST_RELEASE_DATE, ReleaseNotesSection, WhatsNewGate } from './release-notes.tsx';
import {
  ClientConnectionSettings, ClientSyncSettings, DatabaseSettings, HostPairingSettings, HostSettings,
  StoragePreferences, SwitchToHostCard,
} from './settings-controls.tsx';
import {
  SettingsAction, SettingsBadge, SettingsLook, SettingsRow, SettingsSection, settingsLook, useSettingsLook,
  type SettingsTone,
} from './settings-look.tsx';
import { BackHeader, CategoryList, CategoryTabs, useViewVersion } from './settings-shell.tsx';
import { useOnboarding, useSetupLauncher } from './setup-coordinator.ts';
import { SourceSettings } from './source-settings.tsx';

declare const TASK_MANAGER_REVISION: string | null;
type Colors = PluginTheme['colors'];

const SETTINGS_SUMMARY_STALE_MS = 10_000;

export { SETTINGS_CATEGORIES, resolveSettingsCategory, type SettingsCategory };

// The gallery supplies media and resolves relative links. Inside settings, keep the brand heading
// (`# Session Weaver`) just like Follow-up's Overview, stripping only the retired `# task-manager` slug.
export function formatOverviewBody(raw: string): string {
  return raw
    .replace(/^# task-manager\s*\n/i, '')
    .replace(/^!\[.*?\]\(.*?\)\s*$/gm, '')
    .replace('(README.md)', '(https://github.com/yiju-zhao/paseo-session-weaver/blob/main/plugin/README.md)')
    .trim();
}

const overviewBodyEn = formatOverviewBody(overview);
const overviewBodyZh = formatOverviewBody(overviewZh);

export function deriveSettingsStatus(input: {
  center?: { running: boolean; reason: string; mode?: 'local' | 'remote'; remoteUrl?: string; remoteConnected?: boolean };
  selectedHostsCount?: number;
  machines?: ReadonlyArray<{ state: string }>;
  stoppedMaps?: number;
}): { pill: { label: string; tone: SettingsTone }; categoryAlerts: Partial<Record<SettingsCategory, 'warning' | 'danger' | 'accent'>> } {
  const categoryAlerts: Partial<Record<SettingsCategory, 'warning' | 'danger' | 'accent'>> = {};
  if ((input.stoppedMaps ?? 0) > 0) categoryAlerts.projects = 'warning';

  if (input.center?.mode === 'remote') {
    if (input.center.remoteConnected) {
      return { pill: { label: 'Client mode · online', tone: 'success' }, categoryAlerts };
    }
    categoryAlerts.general = 'warning';
    categoryAlerts.system = 'warning';
    return { pill: { label: 'Client mode · offline', tone: 'warning' }, categoryAlerts };
  }
  if (input.center && !input.center.running) {
    categoryAlerts.system = 'warning';
    return { pill: { label: 'Center offline', tone: 'warning' }, categoryAlerts };
  }
  if (input.selectedHostsCount === 0) {
    categoryAlerts.sources = 'warning';
    return { pill: { label: 'Select a host', tone: 'warning' }, categoryAlerts };
  }
  if (input.machines && input.machines.length > 0) {
    const online = input.machines.filter(m => m.state === 'ok').length;
    if (online === input.machines.length) {
      return { pill: { label: `Online · ${online} ${online === 1 ? 'host' : 'hosts'}`, tone: 'success' }, categoryAlerts };
    }
    categoryAlerts.sources = 'warning';
    return { pill: { label: `${online}/${input.machines.length} hosts online`, tone: 'warning' }, categoryAlerts };
  }
  if (input.center?.running) {
    return { pill: { label: 'Center online', tone: 'success' }, categoryAlerts };
  }
  return { pill: { label: 'Checking status', tone: 'muted' }, categoryAlerts };
}

/** Compact Host Mode vs Client Mode radio section inside Settings → General. */
function OperatingModeSection({
  colors,
  compact,
  actualMode,
  selectedMode,
  statusPill,
  onSelectMode,
}: {
  colors: Colors;
  compact: boolean;
  actualMode: CenterUiMode;
  selectedMode: CenterUiMode;
  statusPill: { label: string; tone: SettingsTone };
  onSelectMode(mode: CenterUiMode): void;
}): ReactElement {
  const t = useGuideT();
  const { font } = useSettingsLook();
  const options: ReadonlyArray<{ id: CenterUiMode; icon: 'Server' | 'Laptop'; title: string; desc: string }> = [
    { id: 'host', icon: 'Server', title: t('hostModeTitle'), desc: t('hostModeDesc') },
    { id: 'client', icon: 'Laptop', title: t('clientModeTitle'), desc: t('clientModeDesc') },
  ];

  return <SettingsSection
    title={t('modeHeading')}
    description={t('modeHint')}
    trailing={<SettingsBadge dot tone={statusPill.tone} label={statusPill.label} />}
  >
    <View accessibilityRole="radiogroup" accessibilityLabel={t('modeHeading')}>
      {options.map(option => {
        const selected = selectedMode === option.id;
        const active = actualMode === option.id;
        return <Pressable
          key={option.id}
          accessibilityRole="radio"
          accessibilityLabel={option.title}
          accessibilityState={{ checked: selected }}
          onPress={() => onSelectMode(option.id)}
          style={({ pressed }) => ({
            flexDirection: 'row',
            alignItems: 'flex-start',
            gap: 12,
            paddingHorizontal: 16,
            paddingVertical: compact ? 12 : 13,
            borderBottomWidth: 1,
            borderColor: colors.border,
            backgroundColor: pressed ? colors.surface2 : selected ? colors.surface0 : 'transparent',
          })}
        >
          <View style={{
            width: 15,
            height: 15,
            marginTop: 3,
            borderRadius: 7.5,
            borderWidth: 1.5,
            borderColor: selected ? colors.accent : colors.foregroundMuted,
            alignItems: 'center',
            justifyContent: 'center',
            flexShrink: 0,
          }}>
            {selected && <View style={{ width: 7, height: 7, borderRadius: 3.5, backgroundColor: colors.accent }} />}
          </View>
          <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <Icon name={option.icon} size={14} color={selected ? colors.accent : colors.foregroundMuted} />
              <Text style={{ ...font(), fontWeight: '500', color: colors.foreground }}>{option.title}</Text>
              {active && <SettingsBadge dot tone="success" label={t('modeActiveBadge')} />}
              {!active && selected && <SettingsBadge tone="accent" label={t('modePreviewBadge')} />}
            </View>
            <Text style={{ ...font(-1), color: colors.foregroundMuted }}>{option.desc}</Text>
          </View>
        </Pressable>;
      })}
    </View>
  </SettingsSection>;
}

/** First section on Settings → General: mirrors Follow-up's Setup entry card. */
function SetupSection({
  hostId,
  actualMode,
}: {
  hostId: string;
  actualMode: CenterUiMode;
}): ReactElement {
  const t = useGuideT();
  const onboarding = useOnboarding(hostId);
  const launcher = useSetupLauncher(hostId);
  const entry = setupEntryState(onboarding.data, actualMode);

  const label = entry.kind === 'in_progress'
    ? t('settingsSetupContinueTitle')
    : entry.kind === 'done'
      ? t('settingsSetupAgainTitle')
      : t('settingsSetupStartTitle');

  const hint = entry.kind === 'in_progress'
    ? t('settingsSetupInProgressHint', { current: entry.stepNumber, total: entry.totalSteps })
    : entry.kind === 'done'
      ? t('settingsSetupDoneHint')
      : entry.kind === 'skipped'
        ? t('settingsSetupSkippedHint')
        : t('settingsSetupIdleHint');

  const badge = entry.kind === 'done'
    ? <SettingsBadge dot tone="success" label={t('settingsSetupBadgeReady')} />
    : entry.kind === 'in_progress'
      ? <SettingsBadge dot tone="accent" label={t('settingsSetupBadgeProgress')} />
      : <SettingsBadge tone="muted" label={t('settingsSetupBadgePending')} />;

  return <SettingsSection title={t('settingsSetupSection')} trailing={badge}>
    <SettingsAction
      label={label}
      hint={hint}
      actionLabel={entry.resume ? t('settingsSetupActionContinue') : t('settingsSetupActionOpen')}
      disabled={launcher.isPending}
      onPress={() => launcher.openFromSettings(onboarding.data, actualMode)}
    />
  </SettingsSection>;
}

/** Installs Session Weaver's bundled Context & Project Dashboard skills into local agent skill directories. */
function ContextSkillsSection({ hostId }: { hostId: string }): ReactElement | null {
  const rpc = useRpc(contextSkills);
  const queryClient = useQueryClient();
  const key = ['settings.context-skills', hostId] as const;
  const status = useQuery({
    queryKey: key,
    queryFn: () => rpc({ action: 'status' }),
    staleTime: SETTINGS_SUMMARY_STALE_MS,
    retry: false,
  });
  const install = useMutation({
    mutationFn: () => rpc({ action: 'install' }),
    onSuccess: (next) => { queryClient.setQueryData(key, next); },
  });

  const data = status.data;
  if (!data || !data.available) return null;

  const targetList = data.targets.map((t) => t.label).join(', ');
  const badge = data.allUpToDate
    ? <SettingsBadge dot tone="success" label="Installed" />
    : data.allInstalled
      ? <SettingsBadge dot tone="warning" label="Update available" />
      : <SettingsBadge tone="muted" label="Not installed" />;

  const actionLabel = install.isPending
    ? 'Installing…'
    : data.allUpToDate
      ? 'Reinstall skills'
      : data.allInstalled
        ? 'Update skills'
        : 'Install skills';

  const hint = install.isError
    ? `Install failed: ${String((install.error as Error)?.message ?? install.error)}`
    : `Installs ${data.skills.map((s) => s.name).join(' & ')} into ${targetList}.`;

  return <SettingsSection title="Agent Skills" trailing={badge}>
    <SettingsAction
      label="Context & Project Dashboard skills"
      hint={hint}
      actionLabel={actionLabel}
      disabled={install.isPending}
      onPress={() => install.mutate()}
    />
  </SettingsSection>;
}

const SettingsFooter = memo(function SettingsFooter({
  colors,
  host,
  embedded,
}: {
  colors: Colors;
  host: PluginSurfaceProps['host'];
  embedded: boolean;
}) {
  const { font } = useSettingsLook();
  const locale = useGuideLocale();
  const { source, attached } = useCatalogDetails(embedded);
  const readCatalog = useRpc(catalogOverview);
  const catalog = useQuery({
    queryKey: queryKeys.catalogOverview(host.id),
    queryFn: () => readCatalog({}),
    enabled: embedded,
    staleTime: Infinity,
    retry: false,
  });
  const isRegistryInstall = catalog.data === true;
  const rows: ReadonlyArray<[string, string]> = [
    ['Version', pkg.version],
    ['Source', isRegistryInstall ? `plugins.paseo.sh/yiju-zhao/session-weaver · ${pkg.version}` : `Local installation · ${pkg.version}`],
    ['License', 'MIT'],
    ...(LATEST_RELEASE_DATE ? [['Updated', LATEST_RELEASE_DATE] as [string, string]] : []),
    ['Repository', `github.com/${GITHUB_REPO_SLUG}`],
    ['Source revision', TASK_MANAGER_REVISION ?? 'Unavailable'],
    ['Manifest ID', manifest.id],
    ['Paseo requirement', manifest.requirements.paseo],
    ['Node.js requirement', pkg.engines.node],
    ['Connected host', host.label || host.id],
  ];
  const value = (text: string) => (
    <Text selectable numberOfLines={1} style={{ color: colors.foregroundMuted, maxWidth: 320, ...font() }}>
      {text}
    </Text>
  );
  const showOverview = !embedded || catalog.isError || catalog.data === false;
  const overviewMarkdown = locale.toLowerCase().startsWith('zh') ? overviewBodyZh : overviewBodyEn;
  return <>
    {/* Host rows for Paseo's gallery Details card; `useCatalogDetails` skips any label already rendered by Paseo. */}
    {embedded && Platform.OS === 'web' && (
      <View ref={source} style={{ display: 'none' }}>
        {rows.map(([label, text]) => (
          <View key={label} accessibilityLabel={label} style={{ borderTopWidth: 1, borderTopColor: colors.border }}>
            <HostRow label={label}>{value(text)}</HostRow>
          </View>
        ))}
      </View>
    )}
    {(showOverview || !attached) && (
      <View style={{ width: '100%', maxWidth: '100%', gap: 18 }}>
        {showOverview && (
          <SettingsSection title="Overview">
            <View style={{ padding: 16 }}>
              <Markdown>{overviewMarkdown}</Markdown>
            </View>
          </SettingsSection>
        )}
        {!attached && (
          <SettingsSection title="Details">
            {rows.map(([label, text]) => <SettingsRow key={label} label={label}>{value(text)}</SettingsRow>)}
          </SettingsSection>
        )}
      </View>
    )}
  </>;
});

export type SettingsScreenProps = PluginSurfaceProps & {
  params?: Record<string, string>;
  embedded?: boolean;
  /** Supplied when Paseo renders each category as its own native settings tab. */
  category?: SettingsCategory;
  openSettings?(category?: SettingsCategory): void;
  /** Keeps Paseo's registered native settings tabs synchronized with Host vs Client operating mode. */
  onModeSync?(mode: SettingsMode): void;
  openHome?(): void;
};

/**
 * Session Weaver's settings screen, modeled on Follow-up's Paseo-native structure:
 * - In Host Mode: renders 5 native tabs (`General`, `Sources`, `Projects`, `Models`, `System`).
 * - In Client Mode: collapses to 2 companion tabs (`General` and `Sync`) with zero duplicate connection cards
 *   or dead-end Host-only tabs.
 * - On hosts without native tabs (or standalone preview), renders mode-scoped `CategoryTabs` / `CategoryList`.
 */
export function SettingsScreen(props: SettingsScreenProps): ReactElement {
  const { theme: { colors }, category: nativeCategory, embedded = false, onModeSync } = props;
  const compact = props.layout.compact;
  const look = useMemo(() => settingsLook(props.theme, compact), [props.theme, compact]);

  useViewVersion();
  const [chosenMobileDrill, setDrilled] = useState<boolean | null>(null);
  const drilled = chosenMobileDrill ?? hasSavedCategory();
  const [selectedMode, setSelectedMode] = useState<CenterUiMode>();

  // Share canonical query keys with child panels and BaseSurface so header/lead summaries add zero duplicate requests.
  const prefs = useSettings(settings);
  const readOverview = useRpc(boardOverview);
  const readQueue = useRpc(baseMapQueue);
  const readAreas = useRpc(baseAreas);

  const centerQuery = useCenterStatus(props.host.id);
  const isRemoteMode = centerQuery.data?.mode === 'remote';
  const settingsMode: SettingsMode = isRemoteMode ? 'remote' : 'local';
  const actualMode: CenterUiMode = isRemoteMode ? 'client' : 'host';
  const viewMode: CenterUiMode = selectedMode ?? actualMode;
  const remoteUrl = formatRemoteTarget(centerQuery.data);

  useEffect(() => {
    const mode = centerQuery.data?.mode;
    if (mode === 'local' || mode === 'remote') onModeSync?.(mode);
  }, [centerQuery.data?.mode, onModeSync]);

  const requested = props.params?.tab ? resolveSettingsCategory(props.params.tab) : undefined;
  const rawCategory: SettingsCategory = nativeCategory ?? requested ?? readCategory();
  const category: SettingsCategory = isRemoteMode ? resolveCategoryForMode(rawCategory, 'remote') : rawCategory;
  useEffect(() => {
    if (nativeCategory && readCategory() !== category) writeCategory(category);
  }, [nativeCategory, category]);

  const navigateCategory = (next: SettingsCategory) => {
    const target = resolveCategoryForMode(next, settingsMode);
    writeCategory(target);
    if (props.openSettings) props.openSettings(target);
  };

  const visibleCategories = categoriesForMode(settingsMode);

  const overviewQuery = useQuery({
    queryKey: queryKeys.base(props.host.id, 'overview', {}),
    queryFn: () => readOverview({}),
    enabled: category === 'general' || category === 'sources',
    staleTime: SETTINGS_SUMMARY_STALE_MS,
    retry: false,
  });
  const queueQuery = useQuery({
    queryKey: queryKeys.base(props.host.id, 'map-queue', {}),
    queryFn: () => readQueue({}),
    enabled: category === 'projects' || category === 'sources' || category === 'system' || !nativeCategory,
    staleTime: SETTINGS_SUMMARY_STALE_MS,
    retry: false,
  });
  const areasQuery = useQuery({
    queryKey: queryKeys.base(props.host.id, 'areas', {}),
    queryFn: () => readAreas({}),
    enabled: !isRemoteMode && category === 'projects',
    staleTime: Infinity,
    retry: false,
  });
  const { state: modelsData } = useModelProviders({
    hostId: props.host.id,
    enabled: !isRemoteMode && centerQuery.data?.running === true && (category === 'models' || !nativeCategory),
    loadCatalog: false,
  });

  const machines = overviewQuery.data && 'value' in overviewQuery.data ? overviewQuery.data.value.machines : undefined;
  const queueValue = queueQuery.data && 'value' in queueQuery.data ? queueQuery.data.value : undefined;
  const areasList = areasQuery.data && 'value' in areasQuery.data ? areasQuery.data.value : undefined;
  const selectedHostsCount = prefs.status === 'ready' ? prefs.values.selectedHosts.length : undefined;

  const derived = deriveSettingsStatus({
    center: centerQuery.data,
    selectedHostsCount,
    machines,
    stoppedMaps: queueValue?.stopped,
  });

  const readyModelNames = (modelsData?.providers ?? [])
    .filter(p => p.enabled && p.ready)
    .map(p => p.provider);

  const onlineMachinesCount = machines ? machines.filter(m => m.state === 'ok').length : 0;
  const connectedHostSummary = machines && machines.length > 0
    ? `${onlineMachinesCount}/${machines.length} Paseo ${machines.length === 1 ? 'host' : 'hosts'} connected`
    : selectedHostsCount !== undefined
      ? `${selectedHostsCount} ${selectedHostsCount === 1 ? 'host' : 'hosts'} selected`
      : null;

  const connectedByHost = queueValue?.progress?.byHost?.filter(h => h.online !== false);
  const connectedMapped = connectedByHost && connectedByHost.length > 0
    ? connectedByHost.reduce((sum, h) => sum + h.mapped, 0)
    : queueValue?.progress?.mapped;
  const connectedTotal = connectedByHost && connectedByHost.length > 0
    ? connectedByHost.reduce((sum, h) => sum + h.total, 0)
    : queueValue?.progress?.total;

  const summaries: Partial<Record<SettingsCategory, string | null>> = {
    general: `${derived.pill.label} · v${pkg.version}`,
    sources: isRemoteMode
      ? [
          remoteUrl ? `Host center ${remoteUrl}` : 'Client Mode sync',
          connectedTotal ? `${connectedMapped} / ${connectedTotal} sessions woven` : null,
        ].filter(Boolean).join(' · ')
      : connectedHostSummary,
    projects: connectedTotal !== undefined
      ? `${areasList ? `${areasList.length} ${areasList.length === 1 ? 'area' : 'areas'} · ` : ''}${connectedMapped} / ${connectedTotal} sessions woven`
      : areasList ? `${areasList.length} ${areasList.length === 1 ? 'area' : 'areas'}` : null,
    models: readyModelNames.length > 0
      ? `Ready: ${readyModelNames.join(', ')}`
      : modelsData ? 'No provider enabled yet' : null,
    system: centerQuery.data?.running ? 'Local center online · pairing & storage' : null,
  };

  const leadLine = summaries[category];

  const categoryBody = category === 'general' ? (
    <>
      <SetupSection hostId={props.host.id} actualMode={actualMode} />
      <OperatingModeSection
        colors={colors}
        compact={compact}
        actualMode={actualMode}
        selectedMode={viewMode}
        statusPill={derived.pill}
        onSelectMode={setSelectedMode}
      />
      {viewMode === 'client' && (
        <ClientConnectionSettings hostId={props.host.id} onConnected={() => setSelectedMode(undefined)} />
      )}
      {actualMode === 'client' && viewMode === 'host' && (
        <SwitchToHostCard hostId={props.host.id} remoteUrl={remoteUrl} onSwitched={() => setSelectedMode(undefined)} />
      )}
      <ContextSkillsSection hostId={props.host.id} />
      <ReleaseNotesSection />
      <HelpSection mode={actualMode} revision={TASK_MANAGER_REVISION} />
    </>
  ) : category === 'sources' ? (
    isRemoteMode ? (
      <>
        <ClientSyncSettings host={props.host} theme={props.theme} />
        <SourceSettings hostId={props.host.id} remoteOnly />
      </>
    ) : (
      <>
        <HostSettings {...props} />
        <SourceSettings hostId={props.host.id} theme={props.theme} />
      </>
    )
  ) : category === 'projects' ? (
    <>
      <SessionMapSettings hostId={props.host.id} />
      <AreaSettings hostId={props.host.id} />
    </>
  ) : category === 'models' ? (
    <ModelSettings hostId={props.host.id} wide={false} />
  ) : (
    <>
      <HostPairingSettings hostId={props.host.id} />
      <DatabaseSettings hostId={props.host.id} />
      <StoragePreferences />
    </>
  );

  const footer = <SettingsFooter colors={colors} host={props.host} embedded={embedded} />;

  const gates = (
    <>
      <SetupGate
        surface="settings"
        hostId={props.host.id}
        colors={colors}
        compact={compact}
        autoOpen={false}
        openSettings={navigateCategory}
        openHome={props.openHome}
      />
      <WhatsNewGate
        surface="settings"
        hostId={props.host.id}
        colors={colors}
        compact={compact}
      />
    </>
  );

  // Under Paseo's native plugin settings tabs: clean single column lined up directly under the host's tab bar.
  if (nativeCategory) {
    return <SettingsLook.Provider value={look}>
      <View style={{ width: '100%', maxWidth: '100%', alignSelf: 'stretch', gap: 18, paddingTop: 12, paddingBottom: 40, minWidth: 0 }}>
        {!!leadLine && (
          <View style={{ paddingHorizontal: compact ? 16 : 4, maxWidth: 680 }}>
            <Text style={{ ...look.font(-1), color: colors.foregroundMuted }}>{leadLine}</Text>
          </View>
        )}
        {categoryBody}
        {footer}
      </View>
      {gates}
    </SettingsLook.Provider>;
  }

  // Fallback for hosts without native tabs (or standalone preview): mode-scoped CategoryTabs / mobile CategoryList.
  const fallbackBody = compact ? (
    drilled ? (
      <>
        <BackHeader title={categoryTitle(category, settingsMode)} onBack={() => setDrilled(false)} colors={colors} />
        {!!leadLine && <Text style={{ ...look.font(-1), color: colors.foregroundMuted, paddingHorizontal: 4 }}>{leadLine}</Text>}
        {categoryBody}
        {footer}
      </>
    ) : (
      <>
        <CategoryList categories={visibleCategories} summaries={summaries} onOpen={id => { writeCategory(id); setDrilled(true); }} />
        {footer}
      </>
    )
  ) : (
    <>
      <CategoryTabs categories={visibleCategories} value={category} onChange={id => writeCategory(id)} alerts={derived.categoryAlerts} />
      {!!leadLine && <Text style={{ ...look.font(-1), color: colors.foregroundMuted, paddingHorizontal: 4, marginTop: -6 }}>{leadLine}</Text>}
      {categoryBody}
      {footer}
    </>
  );

  if (embedded) {
    return <SettingsLook.Provider value={look}>
      <View style={{ alignSelf: 'stretch', backgroundColor: colors.surface0, paddingVertical: 14, gap: 18, minWidth: 0 }}>
        {fallbackBody}
      </View>
      {gates}
    </SettingsLook.Provider>;
  }

  return <SettingsLook.Provider value={look}>
    <ScrollView
      style={{ flex: 1, backgroundColor: colors.surface0 }}
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={{
        alignSelf: 'center',
        width: '100%',
        maxWidth: 740,
        paddingHorizontal: compact ? 14 : 24,
        paddingVertical: compact ? 10 : 20,
        paddingBottom: 40,
        gap: 18,
      }}
    >
      {fallbackBody}
    </ScrollView>
    {gates}
  </SettingsLook.Provider>;
}
