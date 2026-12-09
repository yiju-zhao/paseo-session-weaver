import { useState } from 'react';
import { View } from 'react-native';
import type { PluginTheme, RpcOutput } from '@getpaseo/plugin';
import { useRpc, useSettings } from '@getpaseo/plugin/client';
import { useMutation, useQuery } from '@tanstack/react-query';

import { boardOverview, boardSync } from '../shared/base.ts';
import { importProgress, settings } from '../shared/settings.ts';
import { queryKeys } from './center-state.ts';
import { SettingsAction, SettingsBadge, SettingsRow, SettingsSection, SettingsSwitch } from './settings-look.tsx';

const SOURCE_POLL_MS = 10_000;
const HISTORY_POLL_MS = 2_000;

export const HISTORY_IMPORT_DETAILS = [
  'By default, closed and archived sessions contribute metadata such as their name, status and working directory.',
  'Enable this to import their conversation history. Paseo loads saved sessions without sending prompts, starting turns or incurring model charges.',
  'Closed sessions become idle. Claude loads into daemon memory and Codex starts a persistent process.',
  'Archived sessions keep their archive flag. On 0.17.3 both providers can appear idle after reading archived history, with no persistent provider process.',
  'Turning this off stops future imports and keeps imported history. Restarting the daemon releases loaded sessions.',
].join('\n');

export function HistoryImportProgress({ selected, theme }: { selected: string[]; theme: PluginTheme }) {
  const getProgress = useRpc(importProgress);
  const query = useQuery<RpcOutput<typeof importProgress>>({
    queryKey: ['task-manager-history-progress', ...selected],
    queryFn: () => getProgress({}),
    enabled: selected.length > 0,
    refetchInterval: HISTORY_POLL_MS,
    retry: false,
  });
  if (!selected.length) return <SettingsRow label="Select hosts to import" />;
  const sources = query.data?.sources.filter(s => selected.includes(s.serverId)) ?? [];
  const ready = !query.isError && sources.length === selected.length && sources.every(s => s.ready);
  const completed = sources.reduce((n, s) => n + s.completed, 0);
  const total = sources.reduce((n, s) => n + s.total, 0);
  const percent = total ? Math.floor(100 * completed / total) : ready ? 100 : 0;
  const hint = query.isError ? 'Progress unavailable. Retrying…' : !ready ? 'Waiting for the selected hosts to finish listing sessions'
    : completed === total ? 'Import complete. You can turn off history import.' : 'Based on sessions acknowledged by the center';
  return <SettingsRow label={`History import · ${completed} / ${total} sessions`} hint={hint}>
    <View accessibilityRole="progressbar" accessibilityLabel="History import" accessibilityValue={{ min: 0, max: 100, now: percent }}
      style={{ width: 100, height: 6, borderRadius: 3, overflow: 'hidden', backgroundColor: theme.colors.surface2 }}>
      <View style={{ width: `${percent}%`, height: 6, backgroundColor: theme.colors.accent }} />
    </View>
  </SettingsRow>;
}

/**
 * Compact sync & history controls for Settings → Sources (and Client Mode → Sync).
 * Host rows live exclusively in `HostSettings` / `ClientSyncSettings` so hosts are never duplicated.
 */
export function SourceSettings({
  hostId,
  theme,
  remoteOnly = false,
}: {
  hostId: string;
  theme?: PluginTheme;
  remoteOnly?: boolean;
}) {
  const read = useRpc(boardOverview);
  const sync = useRpc(boardSync);
  const prefs = useSettings(settings);
  const [help, showHelp] = useState(false);

  const status = useQuery({
    queryKey: queryKeys.base(hostId, 'overview', {}),
    queryFn: () => read({}),
    refetchInterval: SOURCE_POLL_MS,
    retry: false,
  });
  const refresh = useMutation({
    mutationFn: async () => {
      const result = await sync({});
      if ('message' in result) throw new Error(result.message);
    },
    onSuccess: () => { void status.refetch(); },
    retry: false,
  });

  const data = status.data && 'value' in status.data ? status.data.value : undefined;
  const coverageParts = data ? [
    data.overview.undigested > 0 ? `${data.overview.undigested} waiting` : undefined,
    data.overview.refusals > 0 ? `${data.overview.refusals} refused` : undefined,
    data.contentGaps ? `${data.contentGaps} timeline gaps` : undefined,
    data.incomplete ? `${data.incomplete} observations pending` : undefined,
  ].filter(Boolean) : [];
  const coverageHint = data
    ? (coverageParts.length > 0 ? coverageParts.join(' · ') : 'All collected turns are up to date.')
    : undefined;
  const trailing = data
    ? <SettingsBadge dot tone={coverageParts.length === 0 ? 'success' : 'accent'} label={coverageParts.length === 0 ? 'Up to date' : `${data.overview.undigested || coverageParts.length} pending`} />
    : undefined;

  return <SettingsSection title={remoteOnly ? 'Host center sync' : 'Sync & history'} trailing={trailing}>
    {!remoteOnly && prefs.status === 'ready' && <>
      <SettingsSwitch
        label="Import past conversations"
        hint="Include messages from closed and archived sessions on selected hosts."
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
      {prefs.values.readClosed && theme && <HistoryImportProgress selected={prefs.values.selectedHosts} theme={theme} />}
      {prefs.saveError && <SettingsRow label="Could not save" error={prefs.saveError} />}
    </>}
    {data ? <>
      <SettingsAction
        label="Digest coverage"
        hint={coverageHint}
        actionLabel={refresh.isPending ? 'Requesting…' : 'Sync now'}
        disabled={refresh.isPending}
        onPress={() => refresh.mutate()}
      />
      {refresh.isSuccess && <SettingsRow label="Sync requested" hint="Connected hosts will report any new turns shortly." />}
      {refresh.isError && <SettingsRow label="Sync failed" error={refresh.error.message} />}
    </> : status.isPending ? (
      <SettingsRow label="Checking sync coverage…" />
    ) : (
      <SettingsAction
        label="Sync status unavailable"
        hint={status.error?.message ?? (status.data && 'reason' in status.data ? status.data.reason : undefined)}
        actionLabel="Retry"
        onPress={() => void status.refetch()}
      />
    )}
  </SettingsSection>;
}
