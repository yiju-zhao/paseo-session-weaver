import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, test } from 'vitest';

import { parseChangelog } from '../../plugin/shared/changelog.ts';
import {
  applyVersionBump,
  buildChangelogSection,
  buildRegistrySubmission,
  computeNextVersion,
  extractReleaseNotes,
  formatChangelogDate,
  upsertChangelogSection,
} from '../../scripts/release.ts';

const tempDirs: string[] = [];
const makeTempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'sw-release-'));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('PR-driven release helper (scripts/release.ts)', () => {
  test('computeNextVersion derives semver bumps from Conventional Commits and ignores non-releasable commits in auto mode', () => {
    expect(computeNextVersion('0.2.10', [
      { subject: 'ci: add GitHub Actions workflow' },
      { subject: 'chore(release): bump version to v0.2.10' },
      { subject: 'docs: tweak readme' },
    ], 'auto')).toBeNull();

    expect(computeNextVersion('0.2.10', [
      { subject: 'fix(opencode): expose paseo_ tool names (#1)' },
    ], 'auto')).toBe('0.2.11');

    expect(computeNextVersion('0.2.10', [
      { subject: 'feat(devices): per-device pause controls' },
    ], 'auto')).toBe('0.2.11');

    // Breaking change bumps minor in 0.x and major in >=1.0.
    expect(computeNextVersion('0.2.10', [
      { subject: 'feat!: drop legacy v1 ingest endpoint' },
    ], 'auto')).toBe('0.3.0');
    expect(computeNextVersion('1.2.3', [
      { subject: 'fix: change schema', body: 'BREAKING CHANGE: new wire shape' },
    ], 'auto')).toBe('2.0.0');

    // Explicit overrides always apply even with zero releasable commits.
    expect(computeNextVersion('0.2.10', [], 'patch')).toBe('0.2.11');
    expect(computeNextVersion('0.2.10', [], 'minor')).toBe('0.3.0');
    expect(computeNextVersion('0.2.10', [], 'major')).toBe('1.0.0');
    expect(computeNextVersion('0.2.10', [], '0.5.0')).toBe('0.5.0');
  });

  test('buildChangelogSection emits markdown parsed cleanly by plugin/shared/changelog.ts', () => {
    const date = new Date('2026-12-08T18:00:00Z');
    expect(formatChangelogDate(date)).toBe('December 8, 2026');

    const section = buildChangelogSection({
      version: '0.2.11',
      date,
      commits: [
        { subject: 'fix(opencode): expose `paseo_` tool names (#1)' },
        { subject: 'feat(models): collapse inactive providers' },
        { subject: 'ci: add release workflow' },
      ],
    });
    expect(section.markdown).toContain('**December 8, 2026 · v0.2.11 — Features & Fixes**');
    expect(section.markdown).not.toContain('add release workflow');

    const parsed = parseChangelog(section.markdown);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({
      version: '0.2.11',
      isoDate: '2026-12-08',
      title: 'Features & Fixes',
    });
    expect(parsed[0]!.items).toHaveLength(2);
  });

  test('applyVersionBump synchronizes all 7 versioned files idempotently without reformatting lockfiles', () => {
    const root = makeTempDir();
    mkdirSync(join(root, 'plugin'), { recursive: true });

    writeFileSync(join(root, 'package.json'), '{\n  "name": "agent-pm",\n  "version": "0.2.10"\n}\n');
    writeFileSync(
      join(root, 'package-lock.json'),
      '{\n  "name": "agent-pm",\n  "version": "0.2.10",\n  "lockfileVersion": 3,\n  "packages": {\n    "": {\n      "name": "agent-pm",\n      "version": "0.2.10"\n    },\n    "node_modules/zod": {\n      "version": "4.6.7"\n    }\n  }\n}\n',
    );
    writeFileSync(join(root, 'plugin/package.json'), '{\n  "name": "task-manager",\n  "version": "0.2.10"\n}\n');
    writeFileSync(
      join(root, 'plugin/package-lock.json'),
      '{\n  "name": "task-manager",\n  "version": "0.2.10",\n  "lockfileVersion": 3,\n  "packages": {\n    "": {\n      "name": "task-manager",\n      "version": "0.2.10"\n    }\n  }\n}\n',
    );
    writeFileSync(join(root, 'README.md'), 'Run `paseo plugin install github:yiju-zhao/paseo-session-weaver:plugin --ref v0.2.10`\n');
    writeFileSync(join(root, 'README-zh.md'), '运行 `paseo plugin install github:yiju-zhao/paseo-session-weaver:plugin --ref v0.2.10`\n');
    writeFileSync(
      join(root, 'plugin/CHANGELOG.md'),
      '**December 8, 2026 · v0.2.10 — Previous Release**\n\n- Older item.\n',
    );

    const draft1 = '**December 9, 2026 · v0.2.11 — Draft One**\n\n- First change.';
    applyVersionBump(root, { version: '0.2.11', sectionMarkdown: draft1 });

    expect(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version).toBe('0.2.11');
    const rootLock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
    expect(rootLock.version).toBe('0.2.11');
    expect(rootLock.packages[''].version).toBe('0.2.11');
    expect(rootLock.packages['node_modules/zod'].version).toBe('4.6.7');
    expect(JSON.parse(readFileSync(join(root, 'plugin/package.json'), 'utf8')).version).toBe('0.2.11');
    const pluginLock = JSON.parse(readFileSync(join(root, 'plugin/package-lock.json'), 'utf8'));
    expect(pluginLock.version).toBe('0.2.11');
    expect(pluginLock.packages[''].version).toBe('0.2.11');
    expect(readFileSync(join(root, 'README.md'), 'utf8')).toContain('--ref v0.2.11');
    expect(readFileSync(join(root, 'README-zh.md'), 'utf8')).toContain('--ref v0.2.11');

    // Re-running prepare for the same version replaces the top draft instead of duplicating headings.
    const draft2 = '**December 9, 2026 · v0.2.11 — Polished Draft**\n\n- First change.\n- Second change.';
    const updatedChangelog = upsertChangelogSection(readFileSync(join(root, 'plugin/CHANGELOG.md'), 'utf8'), '0.2.11', draft2);
    expect(updatedChangelog.match(/v0\.2\.11/g)).toHaveLength(1);
    expect(updatedChangelog).toContain('v0.2.10 — Previous Release');

    const extracted = extractReleaseNotes(updatedChangelog, '0.2.11');
    expect(extracted).toEqual({
      version: '0.2.11',
      tag: 'v0.2.11',
      date: 'December 9, 2026',
      title: 'Polished Draft',
      body: '- First change.\n- Second change.',
    });

    const submission = buildRegistrySubmission({
      version: '0.2.11',
      prevVersion: 'v0.2.10',
      commitSha: 'abcdef123456',
      notesBody: extracted.body,
    });
    expect(submission.title).toBe('Update Session Weaver (yiju-zhao/session-weaver) to v0.2.11');
    expect(submission.body).toContain('https://github.com/yiju-zhao/paseo-session-weaver/tree/v0.2.11/plugin');
    expect(submission.body).toContain('from `v0.2.10` to `v0.2.11`');
    expect(submission.body).toContain('  - First change.');
  });
});
