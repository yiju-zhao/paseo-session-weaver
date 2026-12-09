import type { SettingsDefinition } from '@getpaseo/plugin';
import type { PluginHostSummary, SettingsState } from '@getpaseo/plugin/client';
import type { ZodType } from 'zod';

// Stands in for `@getpaseo/plugin/client` as Paseo's client bundle loader hands it to a plugin: the package itself, plus
// the hooks the loader supplies, which the package declares but does not export. The preview's Vite config sends every
// import of the package's client entry here, except this file's own.

export * from '@getpaseo/plugin/client';

const HOSTS: readonly PluginHostSummary[] = [
  { serverId: 'preview-host', label: 'mac-mini', status: 'online' },
  { serverId: 'srv_gpu', label: 'gpu-box', status: 'online' },
  { serverId: 'srv_laptop', label: 'laptop', status: 'online' },
];

export function useHosts(): readonly PluginHostSummary[] {
  return HOSTS;
}

/** Every settings document at its defaults, saved nowhere. */
export function useSettings<Schema extends ZodType>(definition: SettingsDefinition<Schema>): SettingsState<Schema> {
  return {
    status: 'ready', values: definition.schema.parse({}), revision: 'preview', saving: false, saveError: null,
    save: async () => true, reset: async () => true, reload: async () => {},
  };
}

/** The browser's own new tab is the opener a plain page has. */
export async function openExternalUrl(url: string): Promise<void> {
  window.open(url, '_blank', 'noopener');
}
