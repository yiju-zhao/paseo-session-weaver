// Pure host color assignment and multi-select filtering helpers shared by Home and Project screens.

export const HOST_PALETTE = [
  '#3B82F6', // blue
  '#10B981', // emerald
  '#F59E0B', // amber
  '#A855F7', // violet
  '#EC4899', // rose
  '#06B6D4', // cyan
  '#F97316', // orange
  '#6366F1', // indigo
] as const;

/** Stable, deterministic accent color for a host label across every screen. */
export function hostColor(host: string): string {
  const normalized = host.trim().toLowerCase();
  let hash = 2166136261;
  for (let i = 0; i < normalized.length; i++) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return HOST_PALETTE[(hash >>> 0) % HOST_PALETTE.length]!;
}

/** Collects distinct hosts from a list of items with `hosts`, ordered by count desc then name asc. */
export function collectHostCounts(items: ReadonlyArray<{ hosts?: readonly string[] }>): Array<{ host: string; count: number; color: string }> {
  const counts = new Map<string, number>();
  for (const item of items) {
    for (const raw of item.hosts ?? []) {
      const host = raw.trim();
      if (!host) continue;
      counts.set(host, (counts.get(host) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([host, count]) => ({ host, count, color: hostColor(host) }));
}

/** Toggles a host in a multi-select filter list. */
export function toggleHostSelection(selected: readonly string[], host: string): string[] {
  return selected.includes(host) ? selected.filter((item) => item !== host) : [...selected, host];
}

/** Matches an item against a multi-select host filter; empty selection matches everything. */
export function matchesHostFilter(itemHosts: readonly string[] | undefined, selected: readonly string[]): boolean {
  if (selected.length === 0) return true;
  if (!itemHosts || itemHosts.length === 0) return false;
  return itemHosts.some((host) => selected.includes(host));
}

export type DirectoryHostInput = {
  serverId: string | null;
  label?: string | null;
  isLocal?: boolean;
  status?: string;
};

export type OverviewMachineInput = {
  id: string;
  machine: string;
  state: string;
  last_sync: string | null;
  serverId?: string | null;
  mode?: 'direct' | 'client_push';
};

export type HostWeavingInput = {
  host: string;
  mapped: number;
  due: number;
  stopped: number;
  unmapped: number;
  total: number;
  lastMappedAt: string | null;
  online?: boolean;
  paused?: boolean;
};

export type ConnectedHostRow = {
  key: string;
  label: string;
  serverId: string | null;
  kind: 'local' | 'direct' | 'client_push';
  directoryStatus: string;
  selected: boolean;
  syncState: string | null;
  lastSyncAt: string | null;
  weaving?: HostWeavingInput;
  color: string;
};

function normHost(value: string | null | undefined): string {
  return (value ?? '').trim().toLowerCase();
}

/**
 * Merges Paseo's live host directory, `board.overview.machines`, and `base.map-queue.progress.byHost`
 * into one unified list of Paseo hosts for Settings → Sources:
 * - Every direct Paseo directory host appears once (matched via `serverId`, never duplicated by alias label).
 * - Every actively connected Client Mode push companion appears alongside them.
 * - Disconnected / legacy non-Paseo hosts never appear.
 */
export function mergeConnectedHosts(input: {
  directory: readonly DirectoryHostInput[];
  selectedHosts: readonly string[];
  overviewMachines?: readonly OverviewMachineInput[];
  byHost?: readonly HostWeavingInput[];
  lastSyncByServerId?: ReadonlyMap<string, string>;
}): ConnectedHostRow[] {
  const overview = input.overviewMachines ?? [];
  const onlineByHost = (input.byHost ?? []).filter((row) => row.online !== false);
  const findWeaving = (names: ReadonlyArray<string | null | undefined>): HostWeavingInput | undefined => {
    for (const candidate of names) {
      const key = normHost(candidate);
      if (!key) continue;
      const found = onlineByHost.find((row) => normHost(row.host) === key);
      if (found) return found;
    }
    return undefined;
  };

  const seenServerIds = new Set<string>();
  const seenMachines = new Set<string>();
  const rows: ConnectedHostRow[] = [];

  for (const host of input.directory) {
    const serverId = host.serverId ?? null;
    if (serverId) seenServerIds.add(serverId);
    const matchedOverview = overview.find((m) =>
      (serverId && m.serverId && m.serverId === serverId)
      || (!m.serverId && normHost(m.machine) !== '' && normHost(m.machine) === normHost(host.label)),
    );
    if (matchedOverview) {
      seenMachines.add(normHost(matchedOverview.machine));
      if (matchedOverview.serverId) seenServerIds.add(matchedOverview.serverId);
    }
    const label = host.label?.trim() || matchedOverview?.machine || serverId || 'Pending host';
    const weaving = findWeaving([matchedOverview?.machine, host.label, serverId]);
    if (weaving) seenMachines.add(normHost(weaving.host));
    const colorKey = weaving?.host ?? matchedOverview?.machine ?? label;
    rows.push({
      key: serverId ?? `dir:${label}`,
      label,
      serverId,
      kind: host.isLocal ? 'local' : 'direct',
      directoryStatus: host.isLocal ? 'online' : (host.status ?? 'online'),
      selected: Boolean(serverId && input.selectedHosts.includes(serverId)),
      syncState: matchedOverview?.state ?? null,
      lastSyncAt: matchedOverview?.last_sync ?? (serverId ? input.lastSyncByServerId?.get(serverId) ?? null : null),
      weaving,
      color: hostColor(colorKey),
    });
  }

  for (const machine of overview) {
    if (machine.mode !== 'client_push') continue;
    if (machine.serverId && seenServerIds.has(machine.serverId)) continue;
    if (seenMachines.has(normHost(machine.machine))) continue;
    seenMachines.add(normHost(machine.machine));
    if (machine.serverId) seenServerIds.add(machine.serverId);
    const weaving = findWeaving([machine.machine, machine.serverId]);
    rows.push({
      key: `push:${machine.id}`,
      label: machine.machine,
      serverId: machine.serverId ?? null,
      kind: 'client_push',
      directoryStatus: 'online',
      selected: true,
      syncState: machine.state,
      lastSyncAt: machine.last_sync,
      weaving,
      color: hostColor(weaving?.host ?? machine.machine),
    });
  }

  return rows;
}
