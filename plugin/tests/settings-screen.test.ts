import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { findSvgIconProblem } from '@getpaseo/plugin';
import { describe, expect, it, vi } from 'vitest';

import {
  buildReportIssueUrl, inlineRuns, isPrerelease, latestReleaseIsoDate, parseChangelog, shouldShowWhatsNew,
} from '../shared/changelog.ts';
import {
  categoriesForMode, CLIENT_SETTINGS_CATEGORIES, readWhatsNewEnabled, readWhatsNewSeen, resolveCategoryForMode,
  writeWhatsNewEnabled, writeWhatsNewSeen, type KeyValue,
} from '../shared/settings-nav.ts';

vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator',
  Animated: { Value: vi.fn(), timing: vi.fn(() => ({ start: vi.fn(), stop: vi.fn() })), View: 'AnimatedView' },
  Easing: { out: vi.fn(), cubic: vi.fn() },
  Image: 'Image',
  Modal: 'Modal',
  Platform: { OS: 'web' },
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  Switch: 'Switch',
  Text: 'Text',
  TextInput: 'TextInput',
  useWindowDimensions: () => ({ width: 1200, height: 800 }),
  View: 'View',
}));
vi.mock('@getpaseo/plugin/client', () => ({
  defineTranslations: (def: unknown) => def,
  openExternalUrl: vi.fn(() => Promise.resolve()),
  useHosts: vi.fn(() => []),
  usePaseo: vi.fn(),
  useRpc: vi.fn(),
  useSettings: vi.fn(),
  useSubscription: vi.fn(),
  useTranslation: vi.fn(),
}));
vi.mock('@getpaseo/plugin/client/ui', () => ({
  ExternalLink: 'ExternalLink',
  Icon: 'Icon',
  Markdown: 'Markdown',
  Modal: Object.assign('Modal', { Content: 'ModalContent' }),
  SettingsRow: 'SettingsRow',
}));
vi.mock('../OVERVIEW.md', () => ({ default: '# task-manager\n\nBody text. See [setup guide](README.md).\n![old](assets/x.png)\n' }));
vi.mock('../OVERVIEW.zh-CN.md', () => ({ default: '# Session Weaver\n\n中文概览。\n' }));
vi.mock('../CHANGELOG.md', () => ({
  default: [
    '**December 6, 2026 · v0.2.6 — Token Hardening**',
    '',
    '- **Hardened token reuse**: Rejects edited URLs.',
    '',
  ].join('\n'),
}));
vi.mock('../assets/icon-64.png', () => ({ default: 'data:image/png;base64,AA==' }));

type SettingsCategory = 'general' | 'sources' | 'projects' | 'models' | 'system';
type SettingsTone = 'muted' | 'accent' | 'success' | 'warning' | 'danger';
type SettingsScreenExports = {
  SETTINGS_CATEGORIES: ReadonlyArray<{ id: SettingsCategory; screenId: string; title: string; icon: string; blurb: string }>;
  resolveSettingsCategory(requested?: string): SettingsCategory;
  formatOverviewBody(raw: string): string;
  deriveSettingsStatus(input: {
    center?: { running: boolean; reason: string; mode?: 'local' | 'remote'; remoteUrl?: string; remoteConnected?: boolean };
    selectedHostsCount?: number;
    machines?: ReadonlyArray<{ state: string }>;
    stoppedMaps?: number;
  }): { pill: { label: string; tone: SettingsTone }; categoryAlerts: Partial<Record<SettingsCategory, 'warning' | 'danger' | 'accent'>> };
};

// Keep react-native and *.md client imports out of server tsconfig while still exercising live client modules in Vitest.
const settingsScreenPath = ['..', 'client', 'settings-screen.tsx'].join('/');
const settingsScreensPath = ['..', 'client', 'settings-screens.ts'].join('/');
const brandPath = ['..', 'client', 'brand.ts'].join('/');
const releaseNotesPath = ['..', 'client', 'release-notes.tsx'].join('/');
const catalogDetailsPath = ['..', 'client', 'catalog-details.ts'].join('/');
const guidePath = ['..', 'client', 'guide.tsx'].join('/');
const { SETTINGS_CATEGORIES, deriveSettingsStatus, formatOverviewBody, resolveSettingsCategory } =
  (await import(/* @vite-ignore */ settingsScreenPath)) as SettingsScreenExports;
const { canonicalDetailKey, existingDetailKeys } = (await import(/* @vite-ignore */ catalogDetailsPath)) as {
  canonicalDetailKey(label: string | null | undefined): string;
  existingDetailKeys(card: { children?: ArrayLike<{ getAttribute?: (k: string) => string | null; textContent?: string | null; childNodes?: ArrayLike<{ nodeType?: number; textContent?: string | null }> }> }): Set<string>;
};
const { createSettings, hasNativeSettingsTabs, revealTab, tabSelector } = (await import(/* @vite-ignore */ settingsScreensPath)) as {
  hasNativeSettingsTabs(client: object): boolean;
  tabSelector(screenId: string): string;
  revealTab(doc: { querySelector(q: string): unknown } | undefined, screenId: string): boolean;
  createSettings(
    client: { addSettingsScreen: (c: { id: string; title: string; icon: unknown; Component: unknown }) => () => void; openSettings: (id: string) => void; subscribe?: () => void; addSidebarView?: () => void },
    Screen: unknown,
  ): { native: boolean; mode(): 'local' | 'remote'; setMode(mode: 'local' | 'remote'): Promise<void>; open(category?: unknown): void; remove(): Promise<void> };
};
const { SESSION_WEAVER_ICON } = (await import(/* @vite-ignore */ brandPath)) as { SESSION_WEAVER_ICON: { svg: string } };
const { RELEASE_NOTES_MAX_HEIGHT } = (await import(/* @vite-ignore */ releaseNotesPath)) as { RELEASE_NOTES_MAX_HEIGHT: { desktop: number; compact: number } };
const { guideMessages, shouldShowSidebarRow } = (await import(/* @vite-ignore */ guidePath)) as {
  shouldShowSidebarRow(input: {
    mode?: 'local' | 'remote';
    remoteServerId?: string | null;
    showSidebarInRemote?: boolean;
    appHosts?: ReadonlyArray<{ serverId: string }>;
  }): boolean;
  guideMessages: { resources: { en: Record<string, string>; 'zh-CN': Record<string, string>; zh: Record<string, string> } };
};

const PLUGIN_DIR = resolve(import.meta.dirname, '..');
const readPluginFile = (relativePath: string) => readFileSync(resolve(PLUGIN_DIR, relativePath), 'utf8');

describe('settings screen metadata, native tabs & helpers', () => {
  it('registers five Paseo-native settings tabs with collection mapped to General and resolves params cleanly', async () => {
    expect(SETTINGS_CATEGORIES.map(cat => cat.id)).toEqual(['general', 'sources', 'projects', 'models', 'system']);
    expect(SETTINGS_CATEGORIES.map(cat => cat.screenId)).toEqual(['collection', 'sources', 'projects', 'models', 'system']);
    expect(resolveSettingsCategory()).toBe('general');
    expect(resolveSettingsCategory('collection')).toBe('general');
    expect(resolveSettingsCategory('Version')).toBe('general');
    expect(resolveSettingsCategory('projects')).toBe('projects');
    expect(resolveSettingsCategory('MODELS')).toBe('models');
    expect(resolveSettingsCategory('unknown-tab')).toBe('general');

    const added: Array<{ id: string; title: string }> = [];
    const opened: string[] = [];
    const removed: string[] = [];
    const nativeClient = {
      subscribe: () => {},
      addSidebarView: () => {},
      addSettingsScreen: (c: { id: string; title: string }) => {
        added.push({ id: c.id, title: c.title });
        return () => { removed.push(c.id); };
      },
      openSettings: (id: string) => { opened.push(id); },
    };
    expect(hasNativeSettingsTabs(nativeClient)).toBe(true);
    const native = createSettings(nativeClient, () => null);
    expect(native.native).toBe(true);
    expect(native.mode()).toBe('local');
    expect(added.map(a => a.id)).toEqual(['collection', 'sources', 'projects', 'models', 'system']);
    native.open('models');
    native.open('collection');
    expect(opened).toEqual(['models', 'collection']);

    // Switching to Client Mode keeps General (`collection`) mounted continuously and swaps secondary tabs to a single `Sync` tab.
    expect(CLIENT_SETTINGS_CATEGORIES.map(c => ({ id: c.id, title: c.title }))).toEqual([
      { id: 'general', title: 'General' },
      { id: 'sources', title: 'Sync' },
    ]);
    expect(categoriesForMode('remote').map(c => c.title)).toEqual(['General', 'Sync']);
    expect(resolveCategoryForMode('projects', 'remote')).toBe('sources');
    expect(resolveCategoryForMode('sync', 'remote')).toBe('sources');
    expect(resolveCategoryForMode('models', 'remote')).toBe('general');
    expect(resolveCategoryForMode('system', 'remote')).toBe('general');

    added.length = 0;
    removed.length = 0;
    opened.length = 0;
    await native.setMode('remote');
    expect(native.mode()).toBe('remote');
    expect(removed).toEqual(['system', 'models', 'projects', 'sources']);
    expect(added).toEqual([{ id: 'sources', title: 'Sync' }]);
    native.open('projects');
    native.open('models');
    expect(opened).toEqual(['sources', 'collection']);

    // Switching back to Host Mode restores the 4 Host secondary tabs while keeping `collection` untouched.
    added.length = 0;
    removed.length = 0;
    await native.setMode('local');
    expect(removed).toEqual(['sources']);
    expect(added.map(a => a.id)).toEqual(['sources', 'projects', 'models', 'system']);

    removed.length = 0;
    await native.remove();
    expect(removed).toEqual(['system', 'models', 'projects', 'sources', 'collection']);

    const legacyAdded: string[] = [];
    const legacyOpened: string[] = [];
    const legacyClient = {
      addSettingsScreen: (c: { id: string }) => { legacyAdded.push(c.id); return () => {}; },
      openSettings: (id: string) => { legacyOpened.push(id); },
    };
    expect(hasNativeSettingsTabs(legacyClient)).toBe(false);
    const legacy = createSettings(legacyClient, () => null);
    expect(legacy.native).toBe(false);
    expect(legacyAdded).toEqual(['collection']);
    legacy.open('models');
    expect(legacyOpened).toEqual(['collection']);

    expect(tabSelector('models')).toBe('[data-testid="plugin-settings-tabs"] [data-testid="plugin-settings-tab-models"]');
    expect(revealTab(undefined, 'models')).toBe(false);

    // Non-overflowing desktop tab strip (including rightmost `system` tab) must not scroll anything.
    const desktopScrollTo = vi.fn();
    const outerPageScrollTo = vi.fn();
    const outerPage = {
      scrollWidth: 900, clientWidth: 700, scrollLeft: 0, scrollTo: outerPageScrollTo,
      getBoundingClientRect: () => ({ left: 0, right: 700, width: 700 }),
    };
    const desktopStrip = {
      scrollWidth: 420, clientWidth: 420, scrollLeft: 0, parentElement: outerPage, scrollTo: desktopScrollTo,
      getBoundingClientRect: () => ({ left: 0, right: 420, width: 420 }),
    };
    const desktopSystemTab = {
      parentElement: desktopStrip,
      getBoundingClientRect: () => ({ left: 340, right: 420, width: 80 }),
    };
    const desktopDoc = {
      querySelector: (q: string) => (q === '[data-testid="plugin-settings-tabs"]' ? desktopStrip : q === tabSelector('system') ? desktopSystemTab : null),
    };
    expect(revealTab(desktopDoc, 'system')).toBe(false);
    expect(desktopScrollTo).not.toHaveBeenCalled();
    expect(outerPageScrollTo).not.toHaveBeenCalled();

    // Overflowing narrow/mobile tab strip scrolls ONLY the tab strip container to reveal a clipped tab.
    const mobileScrollTo = vi.fn();
    const mobileStrip = {
      scrollWidth: 500, clientWidth: 320, scrollLeft: 0, parentElement: outerPage, scrollTo: mobileScrollTo,
      getBoundingClientRect: () => ({ left: 0, right: 320, width: 320 }),
    };
    const clippedSystemTab = {
      parentElement: mobileStrip,
      getBoundingClientRect: () => ({ left: 420, right: 500, width: 80 }),
    };
    const mobileDoc = {
      querySelector: (q: string) => (q === '[data-testid="plugin-settings-tabs"]' ? mobileStrip : q === tabSelector('system') ? clippedSystemTab : null),
    };
    expect(revealTab(mobileDoc, 'system')).toBe(true);
    expect(mobileScrollTo).toHaveBeenCalledWith({ left: 180, behavior: 'auto' });
    expect(outerPageScrollTo).not.toHaveBeenCalled();
  });

  it('keeps brand icon, release notes scroll bounds, and overview markdown formatting intact', () => {
    expect(RELEASE_NOTES_MAX_HEIGHT.desktop).toBeGreaterThan(200);
    expect(RELEASE_NOTES_MAX_HEIGHT.compact).toBeGreaterThan(180);
    expect(findSvgIconProblem(SESSION_WEAVER_ICON.svg)).toBeNull();
    expect(existsSync(resolve(PLUGIN_DIR, 'assets/icon-64.png'))).toBe(true);

    const formatted = formatOverviewBody('# task-manager\n\nHello.\n![img](assets/foo.png)\nSee [guide](README.md).\n');
    expect(formatted).not.toContain('# task-manager');
    expect(formatted).not.toContain('assets/foo.png');
    expect(formatted).toContain('https://github.com/yiju-zhao/paseo-session-weaver/blob/main/plugin/README.md');

    const brandFormatted = formatOverviewBody('# Session Weaver\n\n**Every agent session, woven into projects.**\n');
    expect(brandFormatted).toContain('# Session Weaver');
  });

  it('parses CHANGELOG.md entries, gates What’s new per device cleanly, and builds safe GitHub report URLs', () => {
    const pluginPkg = JSON.parse(readPluginFile('package.json')) as { version: string };
    const changelog = readPluginFile('CHANGELOG.md');
    const entries = parseChangelog(changelog);
    expect(entries.length).toBeGreaterThanOrEqual(7);
    expect(entries[0]!.version).toBe(pluginPkg.version);
    expect(entries[0]!.isoDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(entries[0]!.title).toBeTruthy();
    expect(entries[0]!.items.length).toBeGreaterThan(0);
    expect(latestReleaseIsoDate(entries)).toBe(entries[0]!.isoDate);
    expect(entries.find((e) => e.version === '0.2.6')?.isoDate).toBe('2026-12-06');

    const legacy = entries.find((e) => e.version === null);
    expect(legacy?.isoDate).toBe('2026-11-26');
    expect(legacy?.title).toBe('Settings and navigation');

    expect(inlineRuns('**Bold lead**: use `sw-pair://` now')).toEqual([
      { text: 'Bold lead', bold: true },
      { text: ': use ' },
      { text: 'sw-pair://', code: true },
      { text: ' now' },
    ]);

    expect(isPrerelease('0.2.6')).toBe(false);
    expect(isPrerelease('0.2.7-beta.1')).toBe(true);

    // First install records silently without popping a modal.
    expect(shouldShowWhatsNew({ installed: '0.2.6', lastSeen: null, enabled: true, onboarding: false, entries }))
      .toEqual({ show: false, record: '0.2.6' });
    // Onboarding active defers without recording.
    expect(shouldShowWhatsNew({ installed: '0.2.6', lastSeen: '0.2.5', enabled: true, onboarding: true, entries }))
      .toEqual({ show: false });
    // Stable update with release notes opens once.
    expect(shouldShowWhatsNew({ installed: '0.2.6', lastSeen: '0.2.5', enabled: true, onboarding: false, entries }))
      .toEqual({ show: true });
    // Already seen stays quiet.
    expect(shouldShowWhatsNew({ installed: '0.2.6', lastSeen: '0.2.6', enabled: true, onboarding: false, entries }))
      .toEqual({ show: false });
    // Betas stay quiet and preserve lastSeen.
    expect(shouldShowWhatsNew({ installed: '0.2.7-beta.1', lastSeen: '0.2.6', enabled: true, onboarding: false, entries }))
      .toEqual({ show: false });
    // Switch off suppresses and records so re-enabling won't replay old notes.
    expect(shouldShowWhatsNew({ installed: '0.2.6', lastSeen: '0.2.5', enabled: false, onboarding: false, entries }))
      .toEqual({ show: false, record: '0.2.6' });

    const backing = new Map<string, string>();
    const store: KeyValue = { get: (k) => backing.get(k) ?? null, set: (k, v) => { backing.set(k, v); } };
    expect(readWhatsNewEnabled(store)).toBe(true);
    writeWhatsNewEnabled(false, store);
    expect(readWhatsNewEnabled(store)).toBe(false);
    expect(readWhatsNewSeen(store)).toBeNull();
    writeWhatsNewSeen('0.2.6', store);
    expect(readWhatsNewSeen(store)).toBe('0.2.6');

    const reportUrl = buildReportIssueUrl({ version: '0.2.6', revision: 'abc1234', mode: 'host' });
    const parsedReportUrl = new URL(reportUrl);
    expect(`${parsedReportUrl.origin}${parsedReportUrl.pathname}`).toBe('https://github.com/yiju-zhao/paseo-session-weaver/issues/new');
    const reportBody = parsedReportUrl.searchParams.get('body') ?? '';
    expect(reportBody).toContain('Session Weaver: v0.2.6');
    expect(reportBody).toContain('Source revision: abc1234');
    expect(reportBody).toContain('Operating mode: Host Mode');
  });

  it('deduplicates injected Details rows against Paseo host rows in both English and Chinese', () => {
    expect(canonicalDetailKey('Version')).toBe('version');
    expect(canonicalDetailKey('版本')).toBe('version');
    expect(canonicalDetailKey('Repository')).toBe('repository');
    expect(canonicalDetailKey('仓库')).toBe('repository');
    expect(canonicalDetailKey('Updated')).toBe('updated');
    expect(canonicalDetailKey('更新时间')).toBe('updated');

    const registryCard = {
      children: [
        { childNodes: [{ nodeType: 3, textContent: 'Version' }, { nodeType: 3, textContent: '0.2.6' }] },
        { childNodes: [{ nodeType: 3, textContent: '来源' }, { nodeType: 3, textContent: 'plugins.paseo.sh/...' }] },
        { childNodes: [{ nodeType: 3, textContent: 'License' }, { nodeType: 3, textContent: 'MIT' }] },
      ],
    };
    const keys = existingDetailKeys(registryCard);
    expect(keys.has('version')).toBe(true);
    expect(keys.has('source')).toBe(true);
    expect(keys.has('license')).toBe(true);
    expect(keys.has('source revision')).toBe(false);
    expect(keys.has('connected host')).toBe(false);
  });

  it('derives live status pills and category alerts accurately from host, center, and map states', () => {
    expect(deriveSettingsStatus({ center: { running: false, reason: 'db missing' }, selectedHostsCount: 2 }))
      .toEqual({ pill: { label: 'Center offline', tone: 'warning' }, categoryAlerts: { system: 'warning' } });

    expect(deriveSettingsStatus({ center: { running: true, reason: '' }, selectedHostsCount: 0 }))
      .toEqual({ pill: { label: 'Select a host', tone: 'warning' }, categoryAlerts: { sources: 'warning' } });

    expect(deriveSettingsStatus({
      center: { running: true, reason: '' },
      selectedHostsCount: 2,
      machines: [{ state: 'ok' }, { state: 'ok' }],
      stoppedMaps: 0,
    })).toEqual({ pill: { label: 'Online · 2 hosts', tone: 'success' }, categoryAlerts: {} });

    expect(deriveSettingsStatus({
      center: { running: true, reason: '' },
      selectedHostsCount: 2,
      machines: [{ state: 'ok' }, { state: 'offline' }],
      stoppedMaps: 3,
    })).toEqual({ pill: { label: '1/2 hosts online', tone: 'warning' }, categoryAlerts: { sources: 'warning', projects: 'warning' } });

    expect(deriveSettingsStatus({ center: { running: true, reason: '' }, selectedHostsCount: 1 }))
      .toEqual({ pill: { label: 'Center online', tone: 'success' }, categoryAlerts: {} });

    expect(deriveSettingsStatus({
      center: { running: true, reason: '', mode: 'remote', remoteUrl: 'http://mac-mini:7718', remoteConnected: true },
      selectedHostsCount: 0,
      stoppedMaps: 0,
    })).toEqual({ pill: { label: 'Client mode · online', tone: 'success' }, categoryAlerts: {} });

    expect(deriveSettingsStatus({
      center: { running: false, reason: 'ECONNREFUSED', mode: 'remote', remoteUrl: 'http://mac-mini:7718', remoteConnected: false },
      selectedHostsCount: 0,
      stoppedMaps: 2,
    })).toEqual({ pill: { label: 'Client mode · offline', tone: 'warning' }, categoryAlerts: { general: 'warning', system: 'warning', projects: 'warning' } });
  });

  it('auto-hides duplicate sidebar rows on remote companion hosts and keeps EN/zh-CN guide translations in sync', () => {
    expect(shouldShowSidebarRow({ mode: 'local', appHosts: [{ serverId: 'srv_primary' }] })).toBe(true);
    expect(shouldShowSidebarRow({
      mode: 'remote',
      remoteServerId: 'srv_primary',
      showSidebarInRemote: false,
      appHosts: [{ serverId: 'srv_primary' }, { serverId: 'srv_mbp' }],
    })).toBe(false);
    expect(shouldShowSidebarRow({
      mode: 'remote',
      remoteServerId: 'srv_primary',
      showSidebarInRemote: true,
      appHosts: [{ serverId: 'srv_primary' }],
    })).toBe(true);
    expect(shouldShowSidebarRow({
      mode: 'remote',
      remoteServerId: 'srv_primary',
      showSidebarInRemote: false,
      appHosts: [{ serverId: 'srv_mbp' }],
    })).toBe(true);

    expect(Object.keys(guideMessages.resources['zh-CN']).sort()).toEqual(Object.keys(guideMessages.resources.en).sort());
    expect(guideMessages.resources.en.modelsPaseoDesc).toContain('Codex');
    expect(guideMessages.resources['zh-CN'].modelsPaseoDesc).toContain('Codex');
  });
});

function collectClientFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectClientFiles(full));
    } else if (/\.(?:ts|tsx)$/.test(entry.name)) {
      results.push(full);
    }
  }
  return results.sort();
}

describe('Client React Native compatibility and Models UI contracts', () => {
  it('keeps every plugin/client TypeScript module React Native compatible and free of stale previews or private names', () => {
    const clientFiles = collectClientFiles(resolve(PLUGIN_DIR, 'client'));
    expect(clientFiles.length).toBeGreaterThanOrEqual(40);
    for (const file of clientFiles) {
      const content = readFileSync(file, 'utf8');
      if (file.endsWith('.tsx')) {
        expect(content, `${file} contains web HTML JSX`).not.toMatch(/<(?:div|span|button|input|section|header|footer|ul|li|p|a)[\s>]/);
      }
      expect(content, `${file} contains web event/class props`).not.toMatch(/\bclassName=|\bonClick=/);
      expect(content, `${file} references retired preview assets`).not.toMatch(/assets\/previews\/(?:board|inbox|steward)\.jpg/);
      expect(content, `${file} contains private brand names`).not.toMatch(/\b(?:OneSent|OneHome)\b/);
    }
    const releaseNotesSource = readPluginFile('client/release-notes.tsx');
    expect(releaseNotesSource).toContain('<ScrollView');
    expect(releaseNotesSource).toContain('nestedScrollEnabled');
    expect(releaseNotesSource).not.toContain('Version & updates');
    expect(releaseNotesSource).not.toContain('Check for updates');
    expect(releaseNotesSource).toContain("Show What's new after updates");
    expect(releaseNotesSource).toContain('Opens once after an update that brings new release notes. Betas stay quiet.');
    expect(releaseNotesSource).toContain('actionLabel="See all"');
    expect(releaseNotesSource).toContain('title="Help"');
    expect(releaseNotesSource).toContain('label="Report an issue"');
    expect(releaseNotesSource).toContain('actionLabel="Report"');
    expect(releaseNotesSource).not.toContain('An agent writes it up');

    // SettingsFooter must render below EVERY settings tab (never gated inside `category === 'general'`),
    // and Overview must render open rather than hidden behind a collapsed Disclosure.
    const settingsScreenSource = readPluginFile('client/settings-screen.tsx');
    const generalBranch = settingsScreenSource.slice(
      settingsScreenSource.indexOf("category === 'general'"),
      settingsScreenSource.indexOf(": category === 'sources'"),
    );
    expect(generalBranch).not.toContain('<SettingsFooter');
    expect(generalBranch).toContain('<ReleaseNotesSection');
    expect(generalBranch).toContain('<HelpSection');
    expect(settingsScreenSource).toContain('<SettingsSection title="Overview">');
    expect(settingsScreenSource).toContain('const footer = <SettingsFooter');
    expect(settingsScreenSource).toContain('{footer}');
    // Client Mode renders its dedicated Sync tab (`ClientSyncSettings` + `remoteOnly` sync coverage),
    // never duplicates `ClientConnectionSettings` outside General, and keeps Projects free of host/legacy lists.
    expect(settingsScreenSource).toContain('<ClientSyncSettings');
    expect(settingsScreenSource).toContain('remoteOnly');
    expect(settingsScreenSource.match(/<ClientConnectionSettings\b/g)?.length).toBe(1);
    expect(settingsScreenSource).not.toContain('ClientModeNotice');
    const projectsSettingsSource = readPluginFile('client/base/settings.tsx');
    expect(projectsSettingsSource).not.toContain('By device');
    expect(projectsSettingsSource).not.toContain('Offline & legacy');
  });

  it('keeps Models UI provider chevrons clickable inside Pressable, folds inactive providers once one is enabled, tests on selected models only, and allows manual custom model IDs when /models fails', async () => {
    const modelsSource = readPluginFile('client/models.tsx');
    // Provider row chevron must sit inside the <Pressable> button so clicking the arrow expands the row.
    const providerSection = modelsSource.slice(modelsSource.indexOf('function Provider('), modelsSource.indexOf('function ModelPicker('));
    const pressableStart = providerSection.indexOf('<Pressable');
    const pressableEnd = providerSection.indexOf('</Pressable>');
    const chevronIndex = providerSection.indexOf("name={open ? 'ChevronDown' : 'ChevronRight'}");
    expect(pressableStart).toBeGreaterThan(-1);
    expect(chevronIndex).toBeGreaterThan(pressableStart);
    expect(chevronIndex).toBeLessThan(pressableEnd);
    // Provider rows stay focused on toggles/credentials without redundant provider-level Test controls.
    expect(providerSection).not.toContain('useProviderProbe');

    // Inactive providers fold behind a collapsible `More providers (N)` drawer once at least one provider is enabled.
    const modelsPath = ['..', 'client', 'models.tsx'].join('/');
    const { partitionProviders } = await import(/* @vite-ignore */ modelsPath) as {
      partitionProviders<T extends { enabled: boolean }>(providers: readonly T[]): { enabled: T[]; disabled: T[] };
    };
    const grouped = partitionProviders([
      { provider: 'paseo', enabled: true },
      { provider: 'anthropic', enabled: false },
      { provider: 'openai', enabled: false },
      { provider: 'custom', enabled: true },
    ]);
    expect(grouped.enabled.map((p) => p.provider)).toEqual(['paseo', 'custom']);
    expect(grouped.disabled.map((p) => p.provider)).toEqual(['anthropic', 'openai']);
    expect(modelsSource).toContain('More providers (${disabledProviders.length})');

    // ModelPicker carries direct per-role live testing, hides the inactive legacy `restage` role,
    // runs Steward tests in tool-only `steward` mode, renders an inline Effort selector only when the model advertises options,
    // and allows manual custom model ID entry when `/models` fails.
    const { formatEffortLabel, reconcileEffortForModel } = await import(/* @vite-ignore */ modelsPath) as {
      formatEffortLabel(id: string, label?: string): string;
      reconcileEffortForModel(
        currentEffort: string | undefined,
        nextModel: { effortOptions?: Array<{ id: string; label: string }> } | undefined,
      ): string | undefined;
    };
    expect(formatEffortLabel('low', 'low')).toBe('Low');
    expect(formatEffortLabel('xhigh', 'xhigh')).toBe('Extra High');
    expect(formatEffortLabel('xhigh', 'Extra')).toBe('Extra');
    expect(formatEffortLabel('ultra', 'ultra')).toBe('Ultra');
    expect(reconcileEffortForModel('high', { effortOptions: [{ id: 'low', label: 'Low' }, { id: 'high', label: 'High' }] })).toBe('high');
    expect(reconcileEffortForModel('xhigh', { effortOptions: [{ id: 'low', label: 'Low' }, { id: 'high', label: 'High' }] })).toBeUndefined();
    expect(reconcileEffortForModel('high', {})).toBeUndefined();
    expect(reconcileEffortForModel(undefined, { effortOptions: [{ id: 'high', label: 'High' }] })).toBeUndefined();

    const pickerSection = modelsSource.slice(modelsSource.indexOf('function ModelPicker('));
    expect(pickerSection).toContain('useProviderProbe(hostId, value.provider, probeVersion, value.model, probeMode, value.effort)');
    expect(pickerSection).toContain('const showEffort = effortOptions.length > 0 || Boolean(value.effort);');
    expect(pickerSection).toContain("panel === 'effort'");
    expect(pickerSection).toContain("provider === 'custom' && catalog.status === 'error'");
    expect(pickerSection).toContain("row.role !== 'restage'");
    expect(pickerSection).toContain('probeMode="steward"');
  });

  it('summarizes context weaving & map queue states including Auto, On-demand, Paused, Cooling down, and per-device progress', async () => {
    const baseSettingsPath = ['..', 'client', 'base', 'settings.tsx'].join('/');
    const { formatPauseCause, isCurrentDeviceHost, partitionHostProgress, summarizeHostProgress, summarizeMapQueue } = await import(/* @vite-ignore */ baseSettingsPath) as {
      formatPauseCause(reason: string | null | undefined): string | null;
      isCurrentDeviceHost(host: string, currentHostLabel?: string | null, currentHostId?: string | null): boolean;
      partitionHostProgress(items: readonly Array<{ host: string; online: boolean; paused: boolean }>[number][]): {
        online: Array<{ host: string; online: boolean; paused: boolean }>;
        offline: Array<{ host: string; online: boolean; paused: boolean }>;
      };
      summarizeHostProgress(
        row: { host: string; mapped: number; due: number; stopped: number; unmapped: number; total: number; lastMappedAt: string | null; online?: boolean; paused?: boolean },
        activeHost: string | null | undefined,
        activeKind: 'map' | 'digest' | 'curate' | 'module' | 'turn_headers' | 'review' | 'restage' | null,
      ): { host: string; color: string; percent: number | null; countsLabel: string; detail: string; tone: SettingsTone; isActive: boolean; online: boolean; paused: boolean };
      summarizeMapQueue(counts: {
        due: number;
        stopped: number;
        unmapped: number;
        progress?: {
          mapped: number;
          total: number;
          dueLive: number;
          dueBackfill: number;
          enabled: boolean;
          weavingMode?: 'auto' | 'on_demand' | 'paused';
          activeKind: 'map' | 'digest' | 'curate' | 'module' | 'turn_headers' | 'review' | 'restage' | null;
          activeLabel: string | null;
          activeHost?: string | null;
          aheadReviews: number;
          aheadCurates: number;
          aheadRealtimeDigests: number;
          aheadModules: number;
          aheadBackfillDigests: number;
          pausedUntil: string | null;
          pauseReason: string | null;
          lastError: string | null;
          lastMappedAt: string | null;
          byHost?: Array<{ host: string; mapped: number; due: number; stopped: number; unmapped: number; total: number; lastMappedAt: string | null; online?: boolean; paused?: boolean }>;
        };
      }, now?: Date): {
        badge: { label: string; tone: SettingsTone };
        percent: number | null;
        countsLabel: string;
        statusLine: string;
        statusTone: SettingsTone;
        weavingMode: 'auto' | 'on_demand' | 'paused';
        isCoolingDown: boolean;
        warning?: string;
        shouldPoll: boolean;
      };
    };

    expect(formatPauseCause('限流（429），2026-12-03T20:20:00Z 恢复')).toBe('Rate limited (429)');
    expect(formatPauseCause('模型过载（529），2026-12-03T20:20:00Z 恢复')).toBe('Model overloaded (529)');
    expect(formatPauseCause('鉴权失败（OAuth token 无效或已过期），2026-12-03T20:20:00Z 恢复')).toBe('Auth expired');

    const now = new Date('2026-12-03T20:15:00Z');
    const weavingContext = summarizeMapQueue({
      due: 32,
      stopped: 0,
      unmapped: 0,
      progress: {
        mapped: 128,
        total: 160,
        dueLive: 0,
        dueBackfill: 32,
        enabled: true,
        weavingMode: 'auto',
        activeKind: 'module',
        activeLabel: 'Session Weaver',
        aheadReviews: 0,
        aheadCurates: 0,
        aheadRealtimeDigests: 0,
        aheadModules: 10,
        aheadBackfillDigests: 25,
        pausedUntil: null,
        pauseReason: null,
        lastError: null,
        lastMappedAt: '2026-12-03T20:02:00Z',
      },
    }, now);
    expect(weavingContext.percent).toBe(80);
    expect(weavingContext.badge).toEqual({ label: 'Weaving context · 80%', tone: 'accent' });
    expect(weavingContext.countsLabel).toBe('128 / 160');
    expect(weavingContext.statusLine).toBe('Weaving context & memory (Session Weaver) · Open any chat’s Map to prioritize it.');
    expect(weavingContext.shouldPoll).toBe(true);

    const weavingMap = summarizeMapQueue({
      due: 5,
      stopped: 0,
      unmapped: 0,
      progress: {
        mapped: 95,
        total: 100,
        dueLive: 1,
        dueBackfill: 4,
        enabled: true,
        weavingMode: 'auto',
        activeKind: 'map',
        activeLabel: 'Fix auth token',
        aheadReviews: 0,
        aheadCurates: 0,
        aheadRealtimeDigests: 0,
        aheadModules: 0,
        aheadBackfillDigests: 0,
        pausedUntil: null,
        pauseReason: null,
        lastError: null,
        lastMappedAt: null,
      },
    }, now);
    expect(weavingMap.badge).toEqual({ label: 'Weaving map · 95%', tone: 'accent' });
    expect(weavingMap.statusLine).toBe('Weaving session map (Fix auth token)…');
    expect(weavingMap.shouldPoll).toBe(true);

    const coolingDown = summarizeMapQueue({
      due: 10,
      stopped: 0,
      unmapped: 0,
      progress: {
        mapped: 90,
        total: 100,
        dueLive: 0,
        dueBackfill: 10,
        enabled: true,
        weavingMode: 'auto',
        activeKind: null,
        activeLabel: null,
        aheadReviews: 0,
        aheadCurates: 0,
        aheadRealtimeDigests: 0,
        aheadModules: 0,
        aheadBackfillDigests: 0,
        pausedUntil: '2026-12-03T20:20:00Z',
        pauseReason: '限流（429），2026-12-03T20:20:00Z 恢复',
        lastError: null,
        lastMappedAt: null,
      },
    }, now);
    expect(coolingDown.badge).toEqual({ label: 'Cooling down', tone: 'warning' });
    expect(coolingDown.isCoolingDown).toBe(true);
    expect(coolingDown.statusLine).toContain('Auto-paused until ');
    expect(coolingDown.statusLine).toContain('Rate limited (429)');
    expect(coolingDown.shouldPoll).toBe(true);

    const manualPaused = summarizeMapQueue({
      due: 10,
      stopped: 0,
      unmapped: 0,
      progress: {
        mapped: 90,
        total: 100,
        dueLive: 0,
        dueBackfill: 10,
        enabled: true,
        weavingMode: 'paused',
        activeKind: null,
        activeLabel: null,
        aheadReviews: 0,
        aheadCurates: 0,
        aheadRealtimeDigests: 0,
        aheadModules: 0,
        aheadBackfillDigests: 0,
        pausedUntil: null,
        pauseReason: null,
        lastError: null,
        lastMappedAt: null,
      },
    }, now);
    expect(manualPaused.badge).toEqual({ label: 'Paused', tone: 'muted' });
    expect(manualPaused.weavingMode).toBe('paused');
    expect(manualPaused.isCoolingDown).toBe(false);
    expect(manualPaused.shouldPoll).toBe(false);

    const onDemand = summarizeMapQueue({
      due: 3,
      stopped: 0,
      unmapped: 1,
      progress: {
        mapped: 160,
        total: 164,
        dueLive: 0,
        dueBackfill: 3,
        enabled: true,
        weavingMode: 'on_demand',
        activeKind: null,
        activeLabel: null,
        aheadReviews: 0,
        aheadCurates: 0,
        aheadRealtimeDigests: 0,
        aheadModules: 0,
        aheadBackfillDigests: 0,
        pausedUntil: null,
        pauseReason: null,
        lastError: null,
        lastMappedAt: null,
      },
    }, now);
    expect(onDemand.badge).toEqual({ label: 'On-demand · 97%', tone: 'muted' });
    expect(onDemand.weavingMode).toBe('on_demand');
    expect(onDemand.shouldPoll).toBe(false);

    const allDone = summarizeMapQueue({
      due: 0,
      stopped: 0,
      unmapped: 0,
      progress: {
        mapped: 160,
        total: 160,
        dueLive: 0,
        dueBackfill: 0,
        enabled: true,
        weavingMode: 'auto',
        activeKind: null,
        activeLabel: null,
        aheadReviews: 0,
        aheadCurates: 0,
        aheadRealtimeDigests: 0,
        aheadModules: 0,
        aheadBackfillDigests: 0,
        pausedUntil: null,
        pauseReason: null,
        lastError: null,
        lastMappedAt: '2026-12-03T20:14:00Z',
      },
    }, now);
    expect(allDone.percent).toBe(100);
    expect(allDone.countsLabel).toBe('160 / 160');
    expect(allDone.badge).toEqual({ label: 'Memory woven', tone: 'success' });
    expect(allDone.statusLine).toBe('All 160 sessions woven into memory & maps.');
    expect(allDone.shouldPoll).toBe(false);

    const remainingUnmapped = summarizeMapQueue({
      due: 0,
      stopped: 0,
      unmapped: 1,
      progress: {
        mapped: 161,
        total: 162,
        dueLive: 0,
        dueBackfill: 0,
        enabled: true,
        weavingMode: 'auto',
        activeKind: null,
        activeLabel: null,
        aheadReviews: 0,
        aheadCurates: 0,
        aheadRealtimeDigests: 0,
        aheadModules: 0,
        aheadBackfillDigests: 0,
        pausedUntil: null,
        pauseReason: null,
        lastError: null,
        lastMappedAt: '2026-12-03T20:14:00Z',
      },
    }, now);
    expect(remainingUnmapped.percent).toBe(99);
    expect(remainingUnmapped.statusLine).toBe('1 session has not been woven yet · Click Weave now below.');

    // Multi-host active status line prefixes the device name, and per-device summaries reflect live/queued/stopped/0-session states.
    const multiHostWeaving = summarizeMapQueue({
      due: 4,
      stopped: 1,
      unmapped: 2,
      progress: {
        mapped: 40,
        total: 46,
        dueLive: 1,
        dueBackfill: 3,
        enabled: true,
        weavingMode: 'auto',
        activeKind: 'map',
        activeLabel: 'Fix auth token',
        activeHost: 'mbp',
        aheadReviews: 0,
        aheadCurates: 0,
        aheadRealtimeDigests: 0,
        aheadModules: 0,
        aheadBackfillDigests: 0,
        pausedUntil: null,
        pauseReason: null,
        lastError: null,
        lastMappedAt: null,
        byHost: [
          { host: 'mac-mini', mapped: 30, due: 0, stopped: 0, unmapped: 0, total: 30, lastMappedAt: '2026-12-03T20:14:00Z' },
          { host: 'mbp', mapped: 10, due: 4, stopped: 1, unmapped: 2, total: 16, lastMappedAt: null },
          { host: 'gx10', mapped: 0, due: 0, stopped: 0, unmapped: 0, total: 0, lastMappedAt: null },
        ],
      },
    }, now);
    expect(multiHostWeaving.statusLine).toBe('Weaving session map (mbp · Fix auth token)…');

    expect(summarizeHostProgress({ host: 'mac-mini', mapped: 30, due: 0, stopped: 0, unmapped: 0, total: 30, lastMappedAt: null }, 'mbp', 'map'))
      .toMatchObject({ host: 'mac-mini', percent: 100, countsLabel: '30 / 30 · 100%', detail: 'All woven', tone: 'success', isActive: false });
    expect(summarizeHostProgress({ host: 'mbp', mapped: 10, due: 4, stopped: 1, unmapped: 2, total: 16, lastMappedAt: null }, 'mbp', 'map'))
      .toMatchObject({ host: 'mbp', percent: 62, countsLabel: '10 / 16 · 62%', detail: 'Weaving map now…', tone: 'accent', isActive: true });
    expect(summarizeHostProgress({ host: 'mbp', mapped: 10, due: 4, stopped: 1, unmapped: 2, total: 16, lastMappedAt: null }, null, null))
      .toMatchObject({ detail: '3 queued · 2 unmapped · 1 stopped', tone: 'warning', isActive: false });
    expect(summarizeHostProgress({ host: 'gx10', mapped: 0, due: 0, stopped: 0, unmapped: 0, total: 0, lastMappedAt: null, online: true, paused: false }, null, null))
      .toMatchObject({ percent: null, countsLabel: '0 / 0', detail: 'Connected · no sessions with turns yet', tone: 'muted', isActive: false, online: true, paused: false });
    expect(summarizeHostProgress({ host: 'laptop', mapped: 0, due: 0, stopped: 0, unmapped: 0, total: 0, lastMappedAt: null, online: false, paused: false }, null, null))
      .toMatchObject({ percent: null, countsLabel: '0 / 0', detail: 'Offline · legacy source (0 sessions)', tone: 'muted', isActive: false, online: false, paused: false });
    expect(summarizeHostProgress({ host: 'gx10-c757', mapped: 5, due: 0, stopped: 0, unmapped: 0, total: 5, lastMappedAt: null, online: false, paused: false }, null, null))
      .toMatchObject({ percent: 100, countsLabel: '5 / 5 · 100%', detail: 'Offline · all woven', tone: 'muted', isActive: false, online: false, paused: false });
    expect(summarizeHostProgress({ host: 'gx10-090e', mapped: 135, due: 0, stopped: 0, unmapped: 1, total: 136, lastMappedAt: null, online: true, paused: true }, 'gx10-090e', 'map'))
      .toMatchObject({ detail: 'Weaving paused · 1 unmapped', tone: 'muted', isActive: false, online: true, paused: true });

    const split = partitionHostProgress([
      summarizeHostProgress({ host: 'mac-mini', mapped: 58, due: 0, stopped: 0, unmapped: 0, total: 58, lastMappedAt: null, online: true, paused: false }, null, null),
      summarizeHostProgress({ host: 'gx10-c757', mapped: 5, due: 0, stopped: 0, unmapped: 0, total: 5, lastMappedAt: null, online: false, paused: false }, null, null),
      summarizeHostProgress({ host: 'laptop', mapped: 0, due: 0, stopped: 0, unmapped: 0, total: 0, lastMappedAt: null, online: false, paused: false }, null, null),
    ]);
    expect(split.online.map((h) => h.host)).toEqual(['mac-mini']);
    expect(split.offline.map((h) => h.host)).toEqual(['gx10-c757', 'laptop']);

    // When all remaining pending/due sessions belong to paused devices, summarizeMapQueue must not poll or claim "Weaving".
    const pausedDeviceOnly = summarizeMapQueue({
      due: 1,
      stopped: 0,
      unmapped: 1,
      progress: {
        mapped: 58,
        total: 60,
        dueLive: 0,
        dueBackfill: 0,
        enabled: true,
        weavingMode: 'auto',
        activeKind: null,
        activeLabel: null,
        aheadReviews: 0,
        aheadCurates: 0,
        aheadRealtimeDigests: 0,
        aheadModules: 0,
        aheadBackfillDigests: 0,
        pausedUntil: null,
        pauseReason: null,
        lastError: null,
        lastMappedAt: null,
        byHost: [
          { host: 'mac-mini', mapped: 58, due: 0, stopped: 0, unmapped: 0, total: 58, lastMappedAt: null, online: true, paused: false },
          { host: 'gx10-090e', mapped: 0, due: 1, stopped: 0, unmapped: 1, total: 2, lastMappedAt: null, online: true, paused: true },
        ],
      },
    }, now);
    expect(pausedDeviceOnly.shouldPoll).toBe(false);
    expect(pausedDeviceOnly.statusTone).toBe('muted');
    expect(pausedDeviceOnly.statusLine).toContain('paused host');

    // Offline/legacy hosts are excluded from Projects coverage totals and active status.
    const withLegacyHosts = summarizeMapQueue({
      due: 0,
      stopped: 0,
      unmapped: 0,
      progress: {
        mapped: 238,
        total: 238,
        dueLive: 0,
        dueBackfill: 0,
        enabled: true,
        weavingMode: 'auto',
        activeKind: null,
        activeLabel: null,
        aheadReviews: 0,
        aheadCurates: 0,
        aheadRealtimeDigests: 0,
        aheadModules: 0,
        aheadBackfillDigests: 0,
        pausedUntil: null,
        pauseReason: null,
        lastError: null,
        lastMappedAt: null,
        byHost: [
          { host: 'gx10-090e', mapped: 158, due: 0, stopped: 0, unmapped: 0, total: 158, lastMappedAt: null, online: true, paused: false },
          { host: 'mac-mini', mapped: 70, due: 0, stopped: 0, unmapped: 0, total: 70, lastMappedAt: null, online: true, paused: false },
          { host: 'eason’s MacBook Pro', mapped: 5, due: 0, stopped: 0, unmapped: 0, total: 5, lastMappedAt: null, online: true, paused: false },
          { host: 'gx10-c757', mapped: 5, due: 0, stopped: 0, unmapped: 0, total: 5, lastMappedAt: null, online: false, paused: false },
          { host: 'laptop', mapped: 0, due: 0, stopped: 0, unmapped: 0, total: 0, lastMappedAt: null, online: false, paused: false },
        ],
      },
    }, now);
    expect(withLegacyHosts.countsLabel).toBe('233 / 233');
    expect(withLegacyHosts.percent).toBe(100);
    expect(withLegacyHosts.statusLine).toBe('All 233 sessions woven into memory & maps.');

    expect(isCurrentDeviceHost('MBP', 'mbp', 'srv_mbp')).toBe(true);
    expect(isCurrentDeviceHost('srv_mbp', 'mbp', 'srv_mbp')).toBe(true);
    expect(isCurrentDeviceHost('mac-mini', 'mbp', 'srv_mbp')).toBe(false);

    const { mergeConnectedHosts } = await import('../client/base/host-model.ts');
    const merged = mergeConnectedHosts({
      directory: [
        { serverId: 'srv_mini', label: 'eason’s Mac mini', isLocal: true, status: 'online' },
        { serverId: 'srv_gx10', label: 'gx10-090e', isLocal: false, status: 'online' },
      ],
      selectedHosts: ['srv_mini', 'srv_gx10'],
      overviewMachines: [
        { id: 'paseo-mac-mini', machine: 'mac-mini', state: 'ok', last_sync: '2026-12-09T21:43:34.000Z', serverId: 'srv_mini', mode: 'direct' },
        { id: 'paseo-gx10-090e', machine: 'gx10-090e', state: 'ok', last_sync: '2026-12-09T21:43:33.000Z', serverId: 'srv_gx10', mode: 'direct' },
        { id: 'paseo-mbp', machine: 'eason’s MacBook Pro', state: 'ok', last_sync: '2026-12-09T21:43:34.000Z', serverId: 'srv_mbp', mode: 'client_push' },
      ],
      byHost: [
        { host: 'mac-mini', mapped: 70, due: 0, stopped: 0, unmapped: 0, total: 70, lastMappedAt: null, online: true, paused: false },
        { host: 'gx10-090e', mapped: 158, due: 0, stopped: 0, unmapped: 0, total: 158, lastMappedAt: null, online: true, paused: false },
        { host: 'eason’s MacBook Pro', mapped: 5, due: 0, stopped: 0, unmapped: 0, total: 5, lastMappedAt: null, online: true, paused: false },
        { host: 'gx10-c757', mapped: 5, due: 0, stopped: 0, unmapped: 0, total: 5, lastMappedAt: null, online: false, paused: false },
        { host: 'laptop', mapped: 0, due: 0, stopped: 0, unmapped: 0, total: 0, lastMappedAt: null, online: false, paused: false },
      ],
    });
    expect(merged.map((r) => ({ label: r.label, kind: r.kind, weaving: r.weaving?.host, lastSync: r.lastSyncAt }))).toEqual([
      { label: 'eason’s Mac mini', kind: 'local', weaving: 'mac-mini', lastSync: '2026-12-09T21:43:34.000Z' },
      { label: 'gx10-090e', kind: 'direct', weaving: 'gx10-090e', lastSync: '2026-12-09T21:43:33.000Z' },
      { label: 'eason’s MacBook Pro', kind: 'client_push', weaving: 'eason’s MacBook Pro', lastSync: '2026-12-09T21:43:34.000Z' },
    ]);
  });
});
