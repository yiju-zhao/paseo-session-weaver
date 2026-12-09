import type { RpcOutput } from '@getpaseo/plugin';
import { useRpc, useSubscription } from '@getpaseo/plugin/client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type ReactElement } from 'react';
import { Text, TextInput, View } from 'react-native';

import { localTime } from '../../../src/shared/board-time.ts';
import { baseAreas, baseAreasWrite, baseChanges, baseMapQueue, boardSessionMaps } from '../../shared/base.ts';
import { queryKeys } from '../center-state.ts';
import { SettingsAction, SettingsBadge, SettingsButton, SettingsField, SettingsRow, SettingsSection, SettingsSegments, type SettingsTone, useSettingsLook } from '../settings-look.tsx';
import { hostColor } from './host-model.ts';

// The base's part of the settings screen: Areas and Context Weaving & Session Maps controls.
// Drawn in the settings screen's own look, beside its other sections.

/** The areas Home switches between. The server keeps the list whole, so a rename writes it with the old name replaced. */
export function AreaSettings({ hostId }: { hostId: string }): ReactElement {
  const { colors, font } = useSettingsLook();
  const read = useRpc(baseAreas);
  const write = useRpc(baseAreasWrite);
  const cache = useQueryClient();
  const key = queryKeys.base(hostId, 'areas', {});
  const areas = useQuery({ queryKey: key, queryFn: () => read({}), staleTime: Infinity, retry: false });
  const [renaming, setRenaming] = useState<{ from: string; to: string }>();
  const [error, setError] = useState('');
  const save = useMutation({
    mutationFn: write,
    onSuccess(answer) {
      if ('status' in answer) {
        setError(answer.message);
        return;
      }
      // Base screens learn of the change from `base.changes`; this screen is not one of them.
      cache.setQueryData(key, { value: answer.areas });
      setError('');
      setRenaming(undefined);
    },
    onError: (failure) => setError(failure.message),
  });
  const list = areas.data && 'value' in areas.data ? areas.data.value : undefined;
  const trailing = list ? <SettingsBadge label={`${list.length} ${list.length === 1 ? 'area' : 'areas'}`} /> : undefined;
  return <SettingsSection title="Areas" trailing={trailing}>
    {areas.isError && <SettingsRow label="Areas unavailable" error={areas.error.message} />}
    {areas.data && 'reason' in areas.data && <SettingsRow label="Center unavailable" hint={areas.data.reason} />}
    {list?.length === 0 && <SettingsRow label="No areas yet" hint="Home shows every project together until you add an area." />}
    {list?.map((area) => renaming?.from === area
      ? <SettingsRow key={area} label={'Rename ' + area}>
        <View style={{ flexDirection: 'row', flexShrink: 1, gap: 8 }}>
          <TextInput accessibilityLabel={'New name for ' + area} autoFocus value={renaming.to} onChangeText={(to) => setRenaming({ from: area, to })}
            style={{ ...font(), borderRadius: 6, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0, color: colors.foreground, minHeight: 32, paddingHorizontal: 8, flexGrow: 1, flexBasis: 160 }} />
          <SettingsButton label="Save" disabled={save.isPending || renaming.to.trim() === ''}
            onPress={() => save.mutate({ areas: list.map((each) => (each === area ? renaming.to.trim() : each)) })} />
          <SettingsButton label="Cancel" onPress={() => setRenaming(undefined)} />
        </View>
      </SettingsRow>
      : <SettingsRow key={area} label={area}>
        <View style={{ flexDirection: 'row', gap: 8 }}>
          <SettingsButton label="Rename" accessibilityLabel={'Rename ' + area} disabled={save.isPending} onPress={() => setRenaming({ from: area, to: area })} />
          <SettingsButton label="Remove" accessibilityLabel={'Remove ' + area} disabled={save.isPending} onPress={() => save.mutate({ areas: list.filter((each) => each !== area) })} />
        </View>
      </SettingsRow>)}
    {list && <SettingsField label="Add an area" placeholder="Company, Personal…" saving={save.isPending}
      hint="Each project is filed under at most one area. Move a project elsewhere before removing or renaming its area."
      // A failed call is already shown by the mutation; the field keeps what was typed.
      onSave={(name) => save.mutateAsync({ areas: [...list, name] }).then((answer) => 'areas' in answer, () => false)} />}
    {error !== '' && <SettingsRow label="Not saved" error={error} />}
  </SettingsSection>;
}

export type MapQueueData = Extract<RpcOutput<typeof baseMapQueue>, { value: unknown }>['value'];
export type MapQueueProgressData = NonNullable<MapQueueData['progress']>;
export type MapQueueHostProgressData = NonNullable<MapQueueProgressData['byHost']>[number];
export type WeavingMode = 'auto' | 'on_demand' | 'paused';
export type MapLanguage = 'auto' | 'zh' | 'en';

export type HostProgressSummary = {
  host: string;
  color: string;
  percent: number | null;
  countsLabel: string;
  detail: string;
  tone: SettingsTone;
  isActive: boolean;
  online: boolean;
  paused: boolean;
};

/** Splits per-device weaving rows into currently connected devices vs historical offline/legacy devices. */
export function partitionHostProgress(items: readonly HostProgressSummary[]): {
  online: HostProgressSummary[];
  offline: HostProgressSummary[];
} {
  const online: HostProgressSummary[] = [];
  const offline: HostProgressSummary[] = [];
  for (const item of items) {
    if (item.online) online.push(item);
    else offline.push(item);
  }
  return { online, offline };
}

/** Formats one device's Session Map weaving status for the per-device breakdown in Settings → Projects. */
export function summarizeHostProgress(
  row: MapQueueHostProgressData,
  activeHost: string | null | undefined,
  activeKind: MapQueueProgressData['activeKind'],
): HostProgressSummary {
  const online = row.online !== false;
  const paused = Boolean(row.paused);
  const percent = row.total > 0 ? Math.min(100, Math.floor((100 * row.mapped) / row.total)) : null;
  const isActive = !paused && Boolean(activeKind && activeHost && activeHost === row.host);
  const countsLabel = row.total > 0 ? `${row.mapped} / ${row.total} · ${percent}%` : '0 / 0';
  const color = hostColor(row.host);

  const pending: string[] = [];
  const activeQueued = Math.max(0, row.due - row.stopped);
  if (activeQueued > 0) pending.push(`${activeQueued} queued`);
  if (row.unmapped > 0) pending.push(`${row.unmapped} unmapped`);
  if (row.stopped > 0) pending.push(`${row.stopped} stopped`);

  if (isActive) {
    return {
      host: row.host,
      color,
      percent,
      countsLabel,
      detail: activeKind === 'map' || activeKind === 'turn_headers' ? 'Weaving map now…' : 'Weaving context now…',
      tone: 'accent',
      isActive: true,
      online,
      paused,
    };
  }
  if (paused) {
    const detail = online
      ? (pending.length > 0 ? `Weaving paused · ${pending.join(' · ')}` : 'Weaving paused for this device')
      : (row.total === 0
        ? 'Offline · legacy source (0 sessions)'
        : pending.length > 0
          ? `Offline · weaving paused · ${pending.join(' · ')}`
          : 'Offline · weaving paused');
    return {
      host: row.host,
      color,
      percent,
      countsLabel,
      detail,
      tone: 'muted',
      isActive: false,
      online,
      paused: true,
    };
  }
  if (!online) {
    if (row.total === 0) {
      return {
        host: row.host,
        color,
        percent: null,
        countsLabel,
        detail: 'Offline · legacy source (0 sessions)',
        tone: 'muted',
        isActive: false,
        online: false,
        paused: false,
      };
    }
    return {
      host: row.host,
      color,
      percent,
      countsLabel,
      detail: pending.length === 0 ? 'Offline · all woven' : `Offline · ${pending.join(' · ')}`,
      tone: row.stopped > 0 ? 'warning' : 'muted',
      isActive: false,
      online: false,
      paused: false,
    };
  }
  if (row.total === 0) {
    return {
      host: row.host,
      color,
      percent: null,
      countsLabel,
      detail: 'Connected · no sessions with turns yet',
      tone: 'muted',
      isActive: false,
      online: true,
      paused: false,
    };
  }
  if (pending.length === 0) {
    return {
      host: row.host,
      color,
      percent,
      countsLabel,
      detail: 'All woven',
      tone: 'success',
      isActive: false,
      online: true,
      paused: false,
    };
  }
  return {
    host: row.host,
    color,
    percent,
    countsLabel,
    detail: pending.join(' · '),
    tone: row.stopped > 0 ? 'warning' : 'muted',
    isActive: false,
    online: true,
    paused: false,
  };
}

export type MapQueueSummary = {
  badge: { label: string; tone: SettingsTone };
  percent: number | null;
  /** Compact right-aligned counter line, e.g. "128 / 160" */
  countsLabel: string;
  /** Single high-level status line explaining current weaving state */
  statusLine: string;
  statusTone: SettingsTone;
  /** Current weaving mode (`auto`, `on_demand`, `paused`). */
  weavingMode: WeavingMode;
  /** True when the scheduler is temporarily cooling down after rate-limit/overload/auth error. */
  isCoolingDown: boolean;
  /** Optional warning text (only when an error occurred) */
  warning?: string;
  shouldPoll: boolean;
};

const MAP_QUEUE_POLL_MS = 5_000;
const MAP_QUEUE_STALE_MS = 4_000;
const MAX_BACKFILL_LIMIT = 500;

const WEAVING_MODE_OPTIONS: ReadonlyArray<{ id: WeavingMode; label: string; hint: string }> = [
  { id: 'auto', label: 'Auto', hint: 'Continuously weaves sessions into memory, project boards, and Session Maps in the background.' },
  { id: 'on_demand', label: 'On-demand', hint: 'Zero idle background token spend — weaves a Session Map only when you open it or click Weave now.' },
  { id: 'paused', label: 'Paused', hint: 'Pauses all context weaving and background model calls until you resume.' },
];

const MAP_LANGUAGE_OPTIONS: ReadonlyArray<{ id: MapLanguage; label: string; hint: string }> = [
  { id: 'auto', label: 'Auto', hint: 'Matches the language you write in each session. Click Re-weave on any map to refresh it.' },
  { id: 'zh', label: '中文', hint: 'Writes new Session Maps, topic tags, and turn headers in Simplified Chinese (click Re-weave on existing maps to refresh).' },
  { id: 'en', label: 'English', hint: 'Writes new Session Maps, topic tags, and turn headers in English (click Re-weave on existing maps to refresh).' },
];

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** Extracts a concise human-readable cause from scheduler's `pauseReason`. */
export function formatPauseCause(reason: string | null | undefined): string | null {
  if (!reason) return null;
  const trimmed = reason.trim();
  if (!trimmed) return null;
  if (/限流|429|rate_limit/i.test(trimmed)) return 'Rate limited (429)';
  if (/过载|529|overloaded/i.test(trimmed)) return 'Model overloaded (529)';
  if (/鉴权|auth|token/i.test(trimmed)) return 'Auth expired';
  return trimmed.replace(/[，,]\s*\d{4}-\d{2}-\d{2}T[\d:]+Z\s*恢复$/, '').trim() || null;
}

/** Computes connected-only queue totals when `byHost` contains offline/legacy rows alongside online Paseo hosts. */
function effectiveQueueStats(counts: MapQueueData): {
  mapped: number;
  total: number;
  due: number;
  stopped: number;
  unmapped: number;
  onlineHosts: readonly MapQueueHostProgressData[];
} {
  const p = counts.progress;
  const byHost = p?.byHost;
  if (!p || !byHost || byHost.length === 0) {
    return {
      mapped: p?.mapped ?? 0,
      total: p?.total ?? 0,
      due: counts.due,
      stopped: counts.stopped,
      unmapped: counts.unmapped,
      onlineHosts: [],
    };
  }
  const onlineHosts = byHost.filter((h) => h.online !== false);
  const hasOffline = onlineHosts.length < byHost.length;
  if (!hasOffline) {
    return {
      mapped: p.mapped,
      total: p.total,
      due: counts.due,
      stopped: counts.stopped,
      unmapped: counts.unmapped,
      onlineHosts,
    };
  }
  return {
    mapped: onlineHosts.reduce((sum, h) => sum + h.mapped, 0),
    total: onlineHosts.reduce((sum, h) => sum + h.total, 0),
    due: onlineHosts.reduce((sum, h) => sum + h.due, 0),
    stopped: onlineHosts.reduce((sum, h) => sum + h.stopped, 0),
    unmapped: onlineHosts.reduce((sum, h) => sum + h.unmapped, 0),
    onlineHosts,
  };
}

function buildCountsLabel(counts: MapQueueData): string {
  const stats = effectiveQueueStats(counts);
  if (counts.progress && stats.total > 0) {
    return stats.stopped > 0 ? `${stats.mapped} / ${stats.total} · ${stats.stopped} stopped` : `${stats.mapped} / ${stats.total}`;
  }
  const parts: string[] = [];
  if (stats.due > 0) parts.push(`${stats.due} queued`);
  if (stats.unmapped > 0) parts.push(`${stats.unmapped} unmapped`);
  if (stats.stopped > 0) parts.push(`${stats.stopped} stopped`);
  if (parts.length === 0) return 'No sessions yet';
  return parts.join(' · ');
}

/**
 * Turns a `base.map-queue` response into a high-level weaving progress summary (percentage, compact counters,
 * plain-language status using "Weaving context / memory", weaving mode, and polling flag) for Settings → Projects.
 */
export function summarizeMapQueue(counts: MapQueueData, now = new Date()): MapQueueSummary {
  const stats = effectiveQueueStats(counts);
  const allCaughtUp = stats.due === 0 && stats.stopped === 0 && stats.unmapped === 0;
  const countsLabel = buildCountsLabel(counts);
  const p = counts.progress;

  if (!p) {
    const badge: MapQueueSummary['badge'] = allCaughtUp
      ? { label: 'Memory woven', tone: 'success' }
      : stats.stopped > 0
        ? { label: `${stats.stopped} stopped`, tone: 'warning' }
        : { label: `${stats.due} queued`, tone: 'accent' };
    return {
      badge,
      percent: null,
      countsLabel,
      statusLine: allCaughtUp ? 'All sessions woven into memory & maps.' : 'Weaving context automatically in the background.',
      statusTone: allCaughtUp ? 'success' : stats.due > 0 ? 'accent' : 'muted',
      weavingMode: 'auto',
      isCoolingDown: false,
      shouldPoll: stats.due > 0,
    };
  }

  const mode: WeavingMode = p.weavingMode ?? 'auto';
  const percent = stats.total > 0 ? Math.min(100, Math.floor((100 * stats.mapped) / stats.total)) : null;
  const runnableDue = p.dueLive + p.dueBackfill;
  const warning = !p.pausedUntil && p.lastError ? p.lastError : undefined;

  if (!p.enabled) {
    return {
      badge: stats.due > 0 ? { label: percent !== null ? `${percent}% woven` : 'Model off', tone: 'warning' } : { label: 'Model off', tone: 'muted' },
      percent,
      countsLabel,
      statusLine: 'Enable an analysis provider in Models to start weaving context.',
      statusTone: 'warning',
      weavingMode: mode,
      isCoolingDown: false,
      warning,
      shouldPoll: false,
    };
  }

  if (mode === 'paused') {
    return {
      badge: { label: 'Paused', tone: 'muted' },
      percent,
      countsLabel,
      statusLine: 'Context weaving paused manually · No background model calls will run.',
      statusTone: 'muted',
      weavingMode: mode,
      isCoolingDown: false,
      warning,
      shouldPoll: false,
    };
  }

  if (p.pausedUntil) {
    const cause = formatPauseCause(p.pauseReason);
    return {
      badge: { label: 'Cooling down', tone: 'warning' },
      percent,
      countsLabel,
      statusLine: `Auto-paused until ${localTime(p.pausedUntil, now)}${cause ? ` (${cause})` : ''} — resumes automatically or click Resume now.`,
      statusTone: 'warning',
      weavingMode: mode,
      isCoolingDown: true,
      shouldPoll: true,
    };
  }

  const activeTarget = p.activeHost && stats.onlineHosts.length > 1
    ? [p.activeHost, p.activeLabel].filter(Boolean).join(' · ')
    : p.activeLabel;

  if (p.activeKind === 'map' || p.activeKind === 'turn_headers') {
    return {
      badge: { label: percent !== null ? `Weaving map · ${percent}%` : 'Weaving map', tone: 'accent' },
      percent,
      countsLabel,
      statusLine: activeTarget ? `Weaving session map (${activeTarget})…` : 'Weaving session map…',
      statusTone: 'accent',
      weavingMode: mode,
      isCoolingDown: false,
      warning,
      shouldPoll: true,
    };
  }

  if (p.activeKind !== null) {
    return {
      badge: { label: percent !== null ? `Weaving context · ${percent}%` : 'Weaving context', tone: 'accent' },
      percent,
      countsLabel,
      statusLine: activeTarget
        ? `Weaving context & memory (${activeTarget}) · Open any chat’s Map to prioritize it.`
        : 'Weaving context & memory · Open any chat’s Map to prioritize it.',
      statusTone: 'accent',
      weavingMode: mode,
      isCoolingDown: false,
      warning,
      shouldPoll: true,
    };
  }

  if (mode === 'on_demand') {
    if (allCaughtUp) {
      return {
        badge: { label: 'Memory woven', tone: 'success' },
        percent,
        countsLabel,
        statusLine: stats.total > 0
          ? `All ${stats.mapped} sessions woven · On-demand mode skips idle background calls.`
          : 'On-demand mode · Open any chat’s Map to weave it.',
        statusTone: 'success',
        weavingMode: mode,
        isCoolingDown: false,
        shouldPoll: false,
      };
    }
    return {
      badge: { label: percent !== null ? `On-demand · ${percent}%` : 'On-demand', tone: 'muted' },
      percent,
      countsLabel,
      statusLine: 'On-demand mode · Open any chat’s Map to weave it, or click Weave now below.',
      statusTone: 'muted',
      weavingMode: mode,
      isCoolingDown: false,
      warning,
      shouldPoll: false,
    };
  }

  if (allCaughtUp) {
    return {
      badge: { label: 'Memory woven', tone: 'success' },
      percent,
      countsLabel,
      statusLine: stats.total > 0 ? `All ${stats.mapped} sessions woven into memory & maps.` : 'No sessions with turns yet.',
      statusTone: 'success',
      weavingMode: mode,
      isCoolingDown: false,
      shouldPoll: false,
    };
  }

  const pausedHosts = stats.onlineHosts.filter((h) => h.paused);
  const unpausedUnmapped = stats.onlineHosts.length > 0
    ? stats.onlineHosts.reduce((sum, h) => sum + (h.paused ? 0 : h.unmapped), 0)
    : stats.unmapped;

  if (runnableDue === 0 && stats.stopped > 0) {
    return {
      badge: { label: `${stats.stopped} stopped`, tone: 'warning' },
      percent,
      countsLabel,
      statusLine: `${plural(stats.stopped, 'map', 'maps')} stopped after repeated failures. Click Retry below.`,
      statusTone: 'warning',
      weavingMode: mode,
      isCoolingDown: false,
      warning,
      shouldPoll: false,
    };
  }

  if (runnableDue === 0 && unpausedUnmapped === 0 && pausedHosts.length > 0) {
    return {
      badge: { label: percent !== null ? `${percent}% woven` : 'Device paused', tone: 'muted' },
      percent,
      countsLabel,
      statusLine: `Remaining sessions belong to ${plural(pausedHosts.length, 'paused host', 'paused hosts')} · Resume it under Sources to weave them.`,
      statusTone: 'muted',
      weavingMode: mode,
      isCoolingDown: false,
      warning,
      shouldPoll: false,
    };
  }

  if (runnableDue === 0 && unpausedUnmapped > 0) {
    return {
      badge: { label: percent !== null ? `${percent}% woven` : `${unpausedUnmapped} unmapped`, tone: 'muted' },
      percent,
      countsLabel,
      statusLine: `${plural(unpausedUnmapped, 'session has', 'sessions have')} not been woven yet · Click Weave now below.`,
      statusTone: 'muted',
      weavingMode: mode,
      isCoolingDown: false,
      warning,
      shouldPoll: false,
    };
  }

  const aheadTotal = p.dueLive > 0
    ? p.aheadReviews + p.aheadCurates + p.aheadRealtimeDigests
    : p.aheadReviews + p.aheadCurates + p.aheadRealtimeDigests + p.aheadModules;
  const badge: MapQueueSummary['badge'] = stats.stopped > 0
    ? { label: `${stats.stopped} stopped`, tone: 'warning' }
    : { label: percent !== null ? `Weaving · ${percent}%` : `${stats.due} queued`, tone: 'accent' };
  const prioritize = 'Open any chat’s Map to prioritize it.';
  const statusLine = aheadTotal > 0
    ? `Weaving context (${plural(aheadTotal, 'earlier task', 'earlier tasks')} ahead) · ${prioritize}`
    : `Queued for context weaving · ${prioritize}`;

  return {
    badge,
    percent,
    countsLabel,
    statusLine,
    statusTone: 'accent',
    weavingMode: mode,
    isCoolingDown: false,
    warning,
    shouldPoll: true,
  };
}

export function isCurrentDeviceHost(
  host: string,
  currentHostLabel?: string | null,
  currentHostId?: string | null,
): boolean {
  const normalized = host.trim().toLowerCase();
  if (!normalized) return false;
  if (currentHostLabel && normalized === currentHostLabel.trim().toLowerCase()) return true;
  if (currentHostId && normalized === currentHostId.trim().toLowerCase()) return true;
  return false;
}

/**
 * Context weaving & Session Map rules for Settings → Projects:
 * global coverage bar, Auto / On-demand / Paused mode, Map language, Resume now, Weave now, and Retry.
 * Connected hosts and per-host controls live exclusively under Settings → Sources.
 */
export function SessionMapSettings({ hostId }: { hostId: string }): ReactElement {
  const { colors, compact, font } = useSettingsLook();
  const readQueue = useRpc(baseMapQueue);
  const sessionMaps = useRpc(boardSessionMaps);
  const cache = useQueryClient();
  const key = queryKeys.base(hostId, 'map-queue', {});
  const queue = useQuery({
    queryKey: key,
    queryFn: () => readQueue({}),
    staleTime: MAP_QUEUE_STALE_MS,
    retry: false,
    refetchInterval: (query) => {
      const data = query.state.data;
      if (!data || !('value' in data)) return false;
      return summarizeMapQueue(data.value).shouldPoll ? MAP_QUEUE_POLL_MS : false;
    },
  });
  useSubscription(baseChanges, {}, (change) => {
    if (change === 'ready' || change.home || change.sessions.length > 0) void queue.refetch();
  });
  const [done, setDone] = useState('');
  const syncCounts = ({ due, stopped, unmapped, weavingMode, mapLanguage }: { due: number; stopped: number; unmapped: number; weavingMode?: WeavingMode; mapLanguage?: MapLanguage }) => {
    cache.setQueryData(key, (prev: RpcOutput<typeof baseMapQueue> | undefined) => {
      const prevProgress = prev && 'value' in prev ? prev.value.progress : undefined;
      return {
        value: prevProgress
          ? {
              due,
              stopped,
              unmapped,
              progress: {
                ...prevProgress,
                dueBackfill: due,
                ...(weavingMode ? { weavingMode } : {}),
                ...(mapLanguage ? { mapLanguage } : {}),
              },
            }
          : { due, stopped, unmapped },
      };
    });
    void queue.refetch();
  };
  const backfill = useMutation({
    mutationFn: (limit: number) => sessionMaps({ action: 'backfill', limit }),
    onSuccess({ changed, ...rest }) {
      syncCounts(rest);
      setDone(changed > 0 ? `Queued ${plural(changed, 'remaining session', 'sessions')} for weaving.` : 'Started weaving queued sessions.');
    },
  });
  const retry = useMutation({
    mutationFn: () => sessionMaps({ action: 'retry' }),
    onSuccess({ changed, ...rest }) {
      syncCounts(rest);
      setDone(`${changed} stopped ${changed === 1 ? 'map gets' : 'maps get'} another round.`);
    },
  });
  const setMode = useMutation({
    mutationFn: (mode: WeavingMode) => sessionMaps({ action: 'set_mode', mode }),
    onSuccess({ changed: _changed, ...rest }) {
      syncCounts(rest);
      setDone('');
    },
  });
  const setLanguage = useMutation({
    mutationFn: (language: MapLanguage) => sessionMaps({ action: 'set_language', language }),
    onSuccess({ changed: _changed, ...rest }) {
      syncCounts(rest);
      setDone('');
    },
  });
  const resume = useMutation({
    mutationFn: () => sessionMaps({ action: 'resume' }),
    onSuccess({ changed: _changed, ...rest }) {
      syncCounts(rest);
      setDone('Resumed context weaving.');
    },
  });

  const counts = queue.data && 'value' in queue.data ? queue.data.value : undefined;
  const summary = counts ? summarizeMapQueue(counts) : undefined;
  const dotColor = summary
    ? {
        muted: colors.foregroundMuted,
        accent: colors.accent,
        success: colors.statusSuccess,
        warning: colors.statusWarning,
        danger: colors.statusDanger,
      }[summary.statusTone]
    : colors.foregroundMuted;
  const trailing = summary ? <SettingsBadge dot tone={summary.badge.tone} label={summary.badge.label} /> : undefined;
  const busy = backfill.isPending || retry.isPending || setMode.isPending || setLanguage.isPending || resume.isPending;
  const errorText = queue.isError
    ? queue.error.message
    : backfill.isError
      ? backfill.error.message
      : retry.isError
        ? retry.error.message
        : setMode.isError
          ? setMode.error.message
          : setLanguage.isError
            ? setLanguage.error.message
            : resume.isError
              ? resume.error.message
              : undefined;
  const activeMode = summary?.weavingMode ?? 'auto';
  const activeModeMeta = WEAVING_MODE_OPTIONS.find(m => m.id === activeMode) ?? WEAVING_MODE_OPTIONS[0];
  const activeLanguage: MapLanguage = counts?.progress?.mapLanguage ?? 'auto';
  const activeLanguageMeta = MAP_LANGUAGE_OPTIONS.find(l => l.id === activeLanguage) ?? MAP_LANGUAGE_OPTIONS[0];
  const byHost = counts?.progress?.byHost;
  const hasByHost = Boolean(byHost && byHost.length > 0);
  const onlineByHost = (byHost ?? []).filter((h) => h.online !== false);
  const unpausedUnmapped = hasByHost
    ? onlineByHost.reduce((sum, h) => sum + (h.paused ? 0 : h.unmapped), 0)
    : (counts?.unmapped ?? 0);
  const unpausedDue = hasByHost
    ? onlineByHost.reduce((sum, h) => sum + (h.paused ? 0 : Math.max(0, h.due - h.stopped)), 0)
    : (counts?.due ?? 0);
  const stoppedConnected = hasByHost
    ? onlineByHost.reduce((sum, h) => sum + h.stopped, 0)
    : (counts?.stopped ?? 0);
  const canWeaveNow = counts !== undefined && (unpausedUnmapped > 0 || (activeMode === 'on_demand' && unpausedDue > 0));
  const pendingWeaveCount = Math.max(1, unpausedUnmapped || unpausedDue);

  return <SettingsSection title="Context weaving & maps" trailing={trailing}>
    {queue.data && 'reason' in queue.data ? (
      <SettingsRow label="Progress" hint={queue.data.reason} error={errorText} />
    ) : (
      <View style={{
        paddingHorizontal: 16,
        paddingVertical: compact ? 11 : 14,
        borderBottomWidth: 1,
        borderColor: colors.border,
        gap: 8,
      }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
          <Text style={{ ...font(), fontWeight: compact ? '400' : '500', color: colors.foreground }}>Memory &amp; map coverage</Text>
          {summary && <Text style={{ ...font(-1), color: colors.foregroundMuted, fontVariant: ['tabular-nums'] }}>{summary.countsLabel}</Text>}
        </View>
        {summary && summary.percent !== null && (
          <View
            accessibilityRole="progressbar"
            accessibilityLabel="Context weaving progress"
            accessibilityValue={{ min: 0, max: 100, now: summary.percent }}
            style={{ width: '100%', height: 6, borderRadius: 3, overflow: 'hidden', backgroundColor: colors.surface2 }}
          >
            <View style={{
              width: `${summary.percent}%`,
              height: 6,
              borderRadius: 3,
              backgroundColor: summary.percent === 100 ? colors.statusSuccess : summary.isCoolingDown ? colors.statusWarning : colors.accent,
            }} />
          </View>
        )}
        {summary && <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 7 }}>
          <View style={{ width: 6, height: 6, borderRadius: 3, marginTop: 6, flexShrink: 0, backgroundColor: dotColor }} />
          <Text style={{ flexShrink: 1, ...font(-1), color: colors.foregroundMuted }}>{done !== '' ? done : summary.statusLine}</Text>
        </View>}
        {(errorText || summary?.warning) && (
          <Text style={{ ...font(-1), color: colors.statusWarning }}>{errorText ?? summary?.warning}</Text>
        )}
      </View>
    )}

    {counts?.progress && (
      <SettingsSegments
        label="Weaving mode"
        hint={activeModeMeta.hint}
        options={WEAVING_MODE_OPTIONS}
        value={activeMode}
        disabled={busy}
        onChange={(mode) => setMode.mutate(mode)}
      />
    )}

    {counts?.progress && (
      <SettingsSegments
        label="Map language"
        hint={activeLanguageMeta.hint}
        options={MAP_LANGUAGE_OPTIONS}
        value={activeLanguage}
        disabled={busy}
        onChange={(language) => setLanguage.mutate(language)}
      />
    )}

    {summary?.isCoolingDown && (
      <SettingsRow
        label="Provider cooldown active"
        hint="Skip the wait window and attempt weaving immediately."
      >
        <SettingsButton
          label={resume.isPending ? 'Resuming…' : 'Resume now'}
          variant="accent"
          disabled={busy}
          onPress={() => resume.mutate()}
        />
      </SettingsRow>
    )}

    {activeMode === 'paused' && counts?.progress?.enabled && (
      <SettingsRow
        label="Weaving is paused"
        hint="Resume automatic weaving or switch to On-demand above."
      >
        <SettingsButton
          label={resume.isPending ? 'Resuming…' : 'Resume weaving'}
          variant="accent"
          disabled={busy}
          onPress={() => resume.mutate()}
        />
      </SettingsRow>
    )}

    {canWeaveNow && activeMode !== 'paused' && (
      <SettingsAction
        label={unpausedUnmapped === 1 ? 'Weave remaining session' : unpausedUnmapped > 1 ? `Weave ${unpausedUnmapped} unmapped sessions` : `Weave ${unpausedDue} queued session${unpausedDue === 1 ? '' : 's'}`}
        actionLabel={backfill.isPending ? 'Weaving…' : 'Weave now'}
        disabled={busy}
        hint="Weaves pending sessions from active connected hosts into Session Maps now without waiting for background backfill."
        onPress={() => backfill.mutate(Math.min(pendingWeaveCount, MAX_BACKFILL_LIMIT))}
      />
    )}

    {stoppedConnected > 0 && (
      <SettingsAction label="Retry stopped maps" actionLabel={retry.isPending ? 'Retrying…' : 'Retry'} disabled={busy}
        hint="Maps that repeatedly fail pause until the session's next digest. Retry gives every stopped map another round now."
        onPress={() => retry.mutate()} />
    )}
  </SettingsSection>;
}
