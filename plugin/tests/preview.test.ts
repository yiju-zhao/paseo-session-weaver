import { join } from 'node:path';

import { build } from 'vite';
import { expect, test } from 'vitest';

// The preview is started by hand, so nothing else notices when it stops loading: a client import its stand-ins do not
// provide, or a file type its config cannot read. A build of it resolves every import of every screen through the same
// config and plugins the dev server uses, and fails on either.
test('the preview builds: every import of the screens resolves to something that exports it', async () => {
  await expect(build({ configFile: join(import.meta.dirname, '../preview/vite.config.ts'), logLevel: 'silent', build: { write: false } })).resolves.toBeDefined();
}, 60_000);
