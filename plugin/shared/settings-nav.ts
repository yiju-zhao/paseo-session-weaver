/**
 * Settings categories and per-device UI state for Session Weaver, modeled on Follow-up's
 * Paseo-native settings structure.
 *
 * `general` keeps the legacy screen id `collection` so every existing `openSettings('collection')`
 * link and restored route lands on the first tab automatically.
 */

export const PRIMARY_SETTINGS_SCREEN = 'collection';

export const SETTINGS_CATEGORIES = [
  {
    id: 'general',
    screenId: PRIMARY_SETTINGS_SCREEN,
    title: 'General',
    icon: 'Settings2',
    blurb: 'Setup guide, mode, release notes & help',
  },
  {
    id: 'sources',
    screenId: 'sources',
    title: 'Sources',
    icon: 'Server',
    blurb: 'Connected Paseo hosts, per-host weaving & sync',
  },
  {
    id: 'projects',
    screenId: 'projects',
    title: 'Projects',
    icon: 'FolderKanban',
    blurb: 'Context weaving rules, map language & areas',
  },
  {
    id: 'models',
    screenId: 'models',
    title: 'Models',
    icon: 'Cpu',
    blurb: 'Providers, analysis models & Steward',
  },
  {
    id: 'system',
    screenId: 'system',
    title: 'System',
    icon: 'HardDrive',
    blurb: 'Client host pairing, database & storage',
  },
] as const;

export type SettingsCategory = (typeof SETTINGS_CATEGORIES)[number]['id'];
export type SettingsMode = 'local' | 'remote';
export type SettingsCategoryItem = {
  readonly id: SettingsCategory;
  readonly screenId: string;
  readonly title: string;
  readonly icon: string;
  readonly blurb: string;
};

/**
 * Compact 2-tab settings surface for Client Mode companion hosts:
 * - `General` (`collection`): Setup, Host/Client mode, Host center connection, Companion sidebar, Release notes & Help.
 * - `Sync` (`sources`): This device's push/history sync, live per-device weaving progress, and Host sync status.
 */
export const CLIENT_SETTINGS_CATEGORIES: ReadonlyArray<SettingsCategoryItem> = [
  {
    id: 'general',
    screenId: PRIMARY_SETTINGS_SCREEN,
    title: 'General',
    icon: 'Settings2',
    blurb: 'Setup, Host center connection, release notes & help',
  },
  {
    id: 'sources',
    screenId: 'sources',
    title: 'Sync',
    icon: 'RefreshCw',
    blurb: 'This device push, history import & weaving progress',
  },
];

export function categoriesForMode(mode: SettingsMode): ReadonlyArray<SettingsCategoryItem> {
  return mode === 'remote' ? CLIENT_SETTINGS_CATEGORIES : SETTINGS_CATEGORIES;
}

export const DEFAULT_CATEGORY: SettingsCategory = 'general';

export const isSettingsCategory = (value: unknown): value is SettingsCategory =>
  typeof value === 'string' && SETTINGS_CATEGORIES.some(c => c.id === value);

export function resolveSettingsCategory(requested?: string): SettingsCategory {
  if (!requested) return DEFAULT_CATEGORY;
  const lowered = requested.trim().toLowerCase();
  if (lowered === 'collection' || lowered === 'general' || lowered === 'version' || lowered === 'connection') {
    return 'general';
  }
  if (lowered === 'sync') return 'sources';
  const match = SETTINGS_CATEGORIES.find(
    c => c.id === lowered || c.screenId === lowered || c.title.toLowerCase() === lowered,
  );
  return match?.id ?? DEFAULT_CATEGORY;
}

/** Resolves a requested tab/category against the active operating mode so Client Mode never navigates to a hidden tab. */
export function resolveCategoryForMode(requested: string | undefined, mode: SettingsMode): SettingsCategory {
  const resolved = resolveSettingsCategory(requested);
  if (mode !== 'remote') return resolved;
  return resolved === 'sources' || resolved === 'projects' ? 'sources' : 'general';
}

export function categoryScreenId(id: SettingsCategory): string {
  return SETTINGS_CATEGORIES.find(c => c.id === id)?.screenId ?? PRIMARY_SETTINGS_SCREEN;
}

export function categoryTitle(id: SettingsCategory, mode: SettingsMode = 'local'): string {
  return categoriesForMode(mode).find(c => c.id === id)?.title
    ?? SETTINGS_CATEGORIES.find(c => c.id === id)?.title
    ?? 'General';
}

export type KeyValue = { get(key: string): string | null; set(key: string, value: string): void };

const memory = new Map<string, string>();
const viewListeners = new Set<() => void>();
let viewVersion = 0;

export function viewChanged(): void {
  viewVersion += 1;
  for (const listener of viewListeners) listener();
}

export const subscribeView = (listener: () => void): (() => void) => {
  viewListeners.add(listener);
  return () => { viewListeners.delete(listener); };
};

export const viewSnapshot = (): number => viewVersion;

function webStorage(): Storage | undefined {
  if (typeof window === 'undefined') return undefined;
  try {
    return (globalThis as { localStorage?: Storage }).localStorage;
  } catch {
    return undefined;
  }
}

export const deviceStorage: KeyValue = {
  get(key: string): string | null {
    try {
      const value = webStorage()?.getItem(key);
      if (value != null) return value;
    } catch { /* fall back to memory */ }
    return memory.get(key) ?? null;
  },
  set(key: string, value: string): void {
    memory.set(key, value);
    try {
      const storage = webStorage();
      if (storage) {
        if (value === '') storage.removeItem(key);
        else storage.setItem(key, value);
      }
    } catch { /* memory only */ }
    viewChanged();
  },
};

export const CATEGORY_KEY = 'session-weaver.settings.category';
export const WHATS_NEW_ENABLED_KEY = 'session-weaver.whats-new.enabled';
export const WHATS_NEW_SEEN_KEY = 'session-weaver.whats-new.seen';
export const collapseKey = (id: string): string => `session-weaver.settings.fold.${id}`;

export function readCategory(store: KeyValue = deviceStorage): SettingsCategory {
  const value = store.get(CATEGORY_KEY);
  return isSettingsCategory(value) ? value : DEFAULT_CATEGORY;
}

export const hasSavedCategory = (store: KeyValue = deviceStorage): boolean =>
  isSettingsCategory(store.get(CATEGORY_KEY));

export const writeCategory = (id: SettingsCategory, store: KeyValue = deviceStorage): void =>
  store.set(CATEGORY_KEY, id);

export function readOpen(id: string, fallback: boolean, store: KeyValue = deviceStorage): boolean {
  const value = store.get(collapseKey(id));
  return value === '1' ? true : value === '0' ? false : fallback;
}

export const writeOpen = (id: string, open: boolean, store: KeyValue = deviceStorage): void =>
  store.set(collapseKey(id), open ? '1' : '0');

/** Defaults to enabled so stable updates announce their release notes once per device. */
export function readWhatsNewEnabled(store: KeyValue = deviceStorage): boolean {
  return store.get(WHATS_NEW_ENABLED_KEY) !== '0';
}

export const writeWhatsNewEnabled = (enabled: boolean, store: KeyValue = deviceStorage): void =>
  store.set(WHATS_NEW_ENABLED_KEY, enabled ? '1' : '0');

export function readWhatsNewSeen(store: KeyValue = deviceStorage): string | null {
  const value = store.get(WHATS_NEW_SEEN_KEY);
  return value && value.trim() ? value.trim() : null;
}

export const writeWhatsNewSeen = (version: string, store: KeyValue = deviceStorage): void =>
  store.set(WHATS_NEW_SEEN_KEY, version);
