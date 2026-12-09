import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, test, vi } from 'vitest';
import { startCenter, type CenterOptions, type RunningCenter } from '../../src/server/center.ts';
import { openDb } from '../../src/server/db.ts';
import { SettingsError } from '../../src/server/settings.ts';
import { config } from '../helpers/center.ts';

const running: RunningCenter[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const center of running.splice(0)) await center.stop();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.clearAllMocks();
});

const answer = (who: string) => vi.fn(async () => ({ ok: true as const, text: who, structured: null, usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0 }, costUsd: null, durationMs: 1 }));
const sdk = answer('sdk');
const paseo = answer('paseo');
const direct = answer('direct');

/** A center with scripted runners in place of the Claude Agent SDK, the Paseo worker and the vendor APIs. */
async function open(seed?: (db: DatabaseSync) => void, runners: Partial<CenterOptions> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'providers-'));
  dirs.push(dir);
  let dbPath = ':memory:';
  if (seed) {
    dbPath = join(dir, 'center.db');
    const db = openDb(dbPath);
    seed(db);
    db.close();
  }
  const center = await startCenter({ config: { ...config, port: 0, dbPath, understanding: { enabled: true } }, configDir: dir, webDir: dir, log: () => {},
    runner: sdk, paseoRunner: paseo, directRunner: direct, ...runners });
  running.push(center);
  return { center, dir };
}

test('A fresh center runs every role on the Claude Code account, and Paseo and the vendors are off.', async () => {
  const { center } = await open();
  expect(center.settings.providers()).toMatchObject({ paseo: { enabled: false }, anthropic: { enabled: true }, openai: { enabled: false }, custom: { enabled: false } });
  expect(center.settings.references()).toEqual({ digest: 'anthropic/claude-haiku-5-5', curate: 'anthropic/claude-sonnet-5-5', restage: 'anthropic/claude-sonnet-5-5' });
});

test('A center that ran before providers existed keeps the executor, account and models it was using.', async () => {
  const put = (db: DatabaseSync, key: string, value: unknown) => db.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)').run(key, JSON.stringify(value), '2026-11-01T00:00:00.000Z');
  const onPaseo = await open((db) => {
    put(db, 'analysis_executor', 'paseo');
    put(db, 'provider', { mode: 'api_key' });
    put(db, 'models', { digest: 'claude-haiku-5-5', curate: 'claude-fable-5-1' });
  });
  expect(onPaseo.center.settings.providers()).toMatchObject({ paseo: { enabled: true }, anthropic: { enabled: false, account: 'api_key' } });
  expect(onPaseo.center.settings.references()).toEqual({ digest: 'paseo/claude-haiku-5-5', curate: 'paseo/claude-fable-5-1', restage: 'paseo/claude-fable-5-1' });
  const onToken = await open((db) => {
    put(db, 'provider', { mode: 'oauth_token' });
    put(db, 'models', { digest: 'claude-opus-5-5' });
  });
  expect(onToken.center.settings.providers()).toMatchObject({ paseo: { enabled: false }, anthropic: { enabled: true, account: 'oauth_token' } });
  expect(onToken.center.settings.references()).toMatchObject({ digest: 'anthropic/claude-opus-5-5', curate: 'anthropic/claude-sonnet-5-5' });
});

test('The provider named in a role’s model decides who runs it: the host’s Paseo agent, the Claude Agent SDK, or the vendor API.', async () => {
  const { center } = await open();
  const { settings } = center;
  settings.setSelection('digest', { provider: 'openai', model: 'gpt-5.5' });
  settings.setSelection('curate', { provider: 'paseo', model: 'claude-sonnet-5-5' });
  settings.setSelection('restage', { provider: 'anthropic', model: 'claude-haiku-5-5' });
  for (const model of Object.values(settings.references())) await center.run({ role: 'digest', model, system: '', prompt: '', maxTurns: 1 });
  expect(direct).toHaveBeenCalledWith(expect.objectContaining({ model: 'openai/gpt-5.5' }));
  expect(paseo).toHaveBeenCalledWith(expect.objectContaining({ model: 'claude-sonnet-5-5' }));
  expect(sdk).toHaveBeenCalledWith(expect.objectContaining({ model: 'claude-haiku-5-5' }));
  // Anthropic on its API key account is a vendor call like any other.
  settings.setProvider('anthropic', { account: 'api_key' });
  await center.run({ role: 'digest', model: 'anthropic/claude-haiku-5-5', system: '', prompt: '', maxTurns: 1 });
  expect(direct).toHaveBeenCalledTimes(2);
});

test('A chosen setup token that is not there stops Anthropic as auth instead of falling back to the machine’s login.', async () => {
  const { center } = await open();
  center.settings.setProvider('anthropic', { account: 'oauth_token' });
  expect(await center.run({ role: 'digest', model: 'anthropic/claude-haiku-5-5', system: '', prompt: '', maxTurns: 1 }))
    .toMatchObject({ ok: false, kind: 'auth', message: 'No Claude Code setup token is saved.' });
  expect(sdk).not.toHaveBeenCalled();
  center.settings.setSecret('claude_code', 'sk-ant-oat01-synthetic-token-0001');
  expect(center.settings.anthropicProblem()).toBeNull();
  expect(center.settings.credential()).toEqual({ mode: 'oauth_token', token: 'sk-ant-oat01-synthetic-token-0001' });
});

test('A role left on Paseo fails as other where there is no Paseo, instead of throwing.', async () => {
  const { center } = await open(undefined, { paseoRunner: undefined });
  expect(await center.run({ role: 'digest', model: 'paseo/claude-haiku-5-5', system: '', prompt: '', maxTurns: 1 })).toMatchObject({ ok: false, kind: 'other', message: 'Paseo is not available from this center' });
});

test('Each vendor key lives in its own file and is known to the UI only by its last four characters.', async () => {
  const { center, dir } = await open();
  for (const slot of ['openai', 'gemini', 'openrouter', 'custom', 'anthropic', 'claude_code'] as const) center.settings.setSecret(slot, 'sk-test-' + slot + '-0001');
  expect(readdirSync(join(dir, 'secrets')).sort()).toEqual(['anthropic-api-key', 'anthropic-oauth-token', 'custom-api-key', 'gemini-api-key', 'openai-api-key', 'openrouter-api-key']);
  expect(statSync(join(dir, 'secrets', 'openai-api-key')).mode & 0o777).toBe(0o600);
  expect(center.settings.storedSecrets()).toEqual({ anthropic: '0001', claude_code: '0001', custom: '0001', gemini: '0001', openai: '0001', openrouter: '0001' });
  center.settings.removeSecret('openai');
  expect(center.settings.storedSecrets().openai).toBeUndefined();
});

test('Provider fields and model selections are checked before they are stored.', async () => {
  const { center } = await open();
  expect(() => center.settings.setProvider('custom', { baseUrl: 'ftp://api.example.com/v4' })).toThrow(SettingsError);
  expect(() => center.settings.setSelection('digest', { provider: 'openai', model: 'has spaces' })).toThrow(/a model id/);
  expect(() => center.settings.setSelection('digest', { provider: 'paseo', model: '/leading-slash' })).toThrow(/a model id/);
  center.settings.setProvider('custom', { enabled: true, baseUrl: 'https://api.example.com/v4/' });
  expect(center.settings.providers().custom).toEqual({ enabled: true, baseUrl: 'https://api.example.com/v4' });
  // Multi-provider Paseo IDs (including nested/Unicode OpenCode provider IDs) and OpenRouter IDs with slashes are accepted.
  center.settings.setSelection('digest', { provider: 'paseo', model: 'opencode/zhipuai-coding-plan/glm-5.4' });
  center.settings.setSelection('curate', { provider: 'paseo', model: 'opencode/火山AI网关/tencent/deepseek-v4.1-flash' });
  center.settings.setSelection('restage', { provider: 'openrouter', model: 'anthropic/claude-sonnet-4.5' });
  expect(center.settings.references()).toEqual({
    digest: 'paseo/opencode/zhipuai-coding-plan/glm-5.4',
    curate: 'paseo/opencode/火山AI网关/tencent/deepseek-v4.1-flash',
    restage: 'openrouter/anthropic/claude-sonnet-4.5',
  });
  expect(() => center.settings.setSelection('curate', { provider: 'paseo', model: 'opencode/bad;cmd' })).toThrow(/a model id/);
  expect(() => center.settings.setSelection('curate', { provider: 'paseo', model: 'opencode/a//b' })).toThrow(/a model id/);
});

test('Setting one role leaves the others as they were and moves them to the new form together.', async () => {
  const { center } = await open((db) => db.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)').run('models', JSON.stringify({ digest: 'claude-fable-5-1' }), '2026-11-01T00:00:00.000Z'));
  center.settings.setSelection('curate', { provider: 'openai', model: 'gpt-5.5' });
  expect(center.settings.selections()).toEqual({ digest: { provider: 'anthropic', model: 'claude-fable-5-1' }, curate: { provider: 'openai', model: 'gpt-5.5' }, restage: { provider: 'openai', model: 'gpt-5.5' } });
  const stored = JSON.parse((center.db.prepare('SELECT value FROM settings WHERE key = ?').get('models') as { value: string }).value);
  expect(stored).toEqual({ digest: { provider: 'anthropic', model: 'claude-fable-5-1' }, curate: { provider: 'openai', model: 'gpt-5.5' } });
});

test('The center’s own web UI keeps seeing Claude models and writes them to Anthropic.', async () => {
  const { center } = await open();
  center.settings.setSelection('digest', { provider: 'openai', model: 'gpt-5.5' });
  expect(center.settings.view().models).toEqual({ digest: 'openai/gpt-5.5', curate: 'claude-sonnet-5-5', restage: 'claude-sonnet-5-5' });
  expect(center.settings.setModels({ digest: 'claude-haiku-5-5', curate: 'openai/gpt-5.5' })).toEqual({ digest: 'claude-haiku-5-5', curate: 'openai/gpt-5.5', restage: 'openai/gpt-5.5' });
});

test('Role and steward selections persist, validate, inherit, and clear optional effort without altering modelRef.', async () => {
  const { center } = await open();
  center.settings.setSelection('curate', { provider: 'paseo', model: 'codex/gpt-6.2-sol', effort: 'high' });
  expect(center.settings.selections().curate).toEqual({ provider: 'paseo', model: 'codex/gpt-6.2-sol', effort: 'high' });
  // restage follows curate (including its effort) until set independently.
  expect(center.settings.selections().restage).toEqual({ provider: 'paseo', model: 'codex/gpt-6.2-sol', effort: 'high' });
  expect(center.settings.references().curate).toBe('paseo/codex/gpt-6.2-sol');

  // Clearing effort omits the key cleanly.
  center.settings.setSelection('curate', { provider: 'paseo', model: 'codex/gpt-6.2-sol' });
  expect(center.settings.selections().curate).toEqual({ provider: 'paseo', model: 'codex/gpt-6.2-sol' });
  expect('effort' in center.settings.selections().curate).toBe(false);

  center.settings.setStewardModel({ provider: 'claude', model: 'claude-opus-5-5', effort: 'xhigh' });
  expect(center.settings.stewardModel()).toEqual({ provider: 'claude', model: 'claude-opus-5-5', effort: 'xhigh' });
  center.settings.setStewardModel({ provider: 'claude', model: 'claude-opus-5-5' });
  expect(center.settings.stewardModel()).toEqual({ provider: 'claude', model: 'claude-opus-5-5' });

  expect(() => center.settings.setSelection('digest', { provider: 'paseo', model: 'claude/claude-opus-5-5', effort: 'bad effort' })).toThrow(SettingsError);
  expect(() => center.settings.setStewardModel({ provider: 'claude', model: 'claude-opus-5-5', effort: 'bad/effort' })).toThrow(SettingsError);
});
