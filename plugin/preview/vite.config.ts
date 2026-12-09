import { resolve } from 'node:path';

import { defineConfig } from 'vite';

const preview = import.meta.dirname;
const hostClient = resolve(preview, 'host-client.ts');

// Serves the plugin's base screens to a plain browser: React Native through react-native-web, the host's UI kit and
// client hooks through stand-ins, and the plugin's own client code as it is.
export default defineConfig({
  root: preview,
  plugins: [
    {
      name: 'preview-host-client',
      enforce: 'pre',
      // The stand-in re-exports the real entry, so its own import must reach the package.
      resolveId: (source, importer) => (source === '@getpaseo/plugin/client' && importer !== hostClient ? hostClient : null),
    },
    {
      // The plugin's build imports Markdown as text (`server/build.mjs`); so does the preview.
      name: 'preview-markdown-as-text',
      transform: (code, id) => (id.endsWith('.md') ? `export default ${JSON.stringify(code)};` : null),
    },
  ],
  resolve: {
    alias: [
      { find: /^react-native$/, replacement: 'react-native-web' },
      { find: '@getpaseo/plugin/client/ui', replacement: resolve(preview, 'host-ui.tsx') },
    ],
    // The contracts mix files of the plugin and of the checkout root, each with its own node_modules.
    dedupe: ['react', 'react-dom', 'zod', '@tanstack/react-query', '@getpaseo/plugin'],
  },
  // `serve-copy.ts` turns PREVIEW_DATABASE on, which answers the screens from a database copy instead of the fixtures.
  define: { TASK_MANAGER_REVISION: 'null', PREVIEW_DATABASE: 'false' },
  server: { fs: { allow: [resolve(preview, '../..')] } },
});
