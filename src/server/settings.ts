import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import {
  ANTHROPIC_ACCOUNTS, LLM_ROLES, MODEL_PROVIDERS, SECRET_SLOTS, modelRef, parseModelRef,
  type AnthropicAccount, type ModelProvider, type ModelSelection, type SecretSlot, type StewardModel,
} from '../shared/model-settings.ts';
import type { ServerConfig } from './config.ts';
import { understandingSettings } from './config.ts';

// What the UIs may change while the center runs: which model each LLM role uses, and the providers that run them.
// Choices are plain settings in the database. Provider secrets never are: they are written to files in `secretsDir`
// (next to the server config, mode 0600), read at each call, and never sent back to a browser (only their last four
// characters, to recognize them).

export { LLM_ROLES };
export type LlmRole = (typeof LLM_ROLES)[number];

export const ROLE_LABEL: Record<LlmRole, { label: string; detail: string }> = {
  digest: { label: '摘要员', detail: '把每段对话写成摘要，调用最多' },
  curate: { label: '整理员', detail: '读摘要，更新项目看板' },
  restage: { label: '复核员', detail: '规则变化后，把每个项目的阶段和优先级复核一次' },
};

/** Claude models a Claude Code login may use when the host cannot list them; any other model id can be typed in. */
export const MODEL_OPTIONS = [
  { id: 'claude-haiku-5-5', label: 'Haiku 5.5（快、便宜，适合摘要）' },
  { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5（均衡，适合整理）' },
  { id: 'claude-opus-5-5', label: 'Opus 5.5（最强）' },
  { id: 'claude-fable-5-1', label: 'Fable 5.1' },
];

export const ModelId = z
  .string()
  .min(1, 'a model id: letters, digits and / . _ : - [ ]')
  .max(200, 'a model id must be at most 200 characters')
  .regex(/^[\p{L}\p{N}._:[\]@+-]+(?:\/[\p{L}\p{N}._:[\]@+-]+)*$/u, 'a model id: letters, digits and / . _ : - [ ]');
export const PaseoProviderId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, 'a Paseo provider id');
export const EffortId = z
  .string()
  .trim()
  .min(1, 'an effort level id')
  .max(64, 'an effort level id must be at most 64 characters')
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, 'an effort level id');
const Selection = z.object({ provider: z.enum(MODEL_PROVIDERS), model: ModelId, effort: EffortId.optional() });
const ProviderPatch = z.object({
  enabled: z.boolean().optional(),
  // `null` takes the choice away, back to the default.
  account: z.enum(ANTHROPIC_ACCOUNTS).nullable().optional(),
  baseUrl: z.string().trim().url('a base URL such as https://api.example.com/v1').max(300)
    .refine(value => /^https?:\/\//.test(value), 'a base URL such as https://api.example.com/v1')
    .transform(value => value.replace(/\/+$/, '')).optional(),
});

/** How Anthropic is reached; the center's own web UI calls it the credential mode. */
export type CredentialMode = AnthropicAccount;
export type Credential = { mode: 'login' } | { mode: 'oauth_token'; token: string } | { mode: 'api_key'; key: string };

export type ProviderView = {
  mode: CredentialMode;
  /** Where the active credential comes from: chosen in the UI, the server config's oauthTokenFile, or the default. */
  origin: 'settings' | 'config' | 'default';
  /** Which secrets are stored (`oauth_token`, `api_key`), each with its last four characters. */
  stored: Partial<Record<'oauth_token' | 'api_key', string>>;
};

export type SettingsView = {
  /** Each role's model: the bare id while it runs on Anthropic, else `<provider>/<model>`. */
  models: Record<LlmRole, string>;
  model_options: typeof MODEL_OPTIONS;
  roles: Array<{ role: LlmRole; label: string; detail: string }>;
  provider: ProviderView;
  /** Whether provider secrets can be set from the UI (the center knows where to keep them). */
  secrets_writable: boolean;
};

/** A stored secret: the API key of one vendor, or the Claude Code setup token. */
export { SECRET_SLOTS, type SecretSlot };
const SECRET_FILE: Record<SecretSlot, string> = {
  anthropic: 'anthropic-api-key', claude_code: 'anthropic-oauth-token', openai: 'openai-api-key', gemini: 'gemini-api-key',
  openrouter: 'openrouter-api-key', custom: 'custom-api-key',
};
const Secret = z.string().trim().min(8, 'too short to be a key or token').max(500).regex(/^\S+$/, 'must not contain whitespace');

/** Vendors a plugin calls directly with a key. */
export type DirectProvider = Exclude<ModelProvider, 'paseo'>;

export type ProviderSettings = { enabled: boolean; account?: AnthropicAccount; baseUrl?: string };
export type Providers = Record<ModelProvider, ProviderSettings>;
const DEFAULT_PROVIDERS: Providers = {
  paseo: { enabled: false }, anthropic: { enabled: true }, openai: { enabled: false },
  gemini: { enabled: false }, openrouter: { enabled: false }, custom: { enabled: false },
};

const StewardSelection = z.object({ provider: PaseoProviderId, model: ModelId, effort: EffortId.optional() });

function cleanSelection<T extends { provider: string; model: string; effort?: string }>(value: T): T {
  const effort = typeof value.effort === 'string' && value.effort.trim() ? value.effort.trim() : undefined;
  return (effort ? { provider: value.provider, model: value.model, effort } : { provider: value.provider, model: value.model }) as T;
}

export class SettingsError extends Error {}

export class Settings {
  private readonly db: DatabaseSync;
  private readonly config: ServerConfig;
  readonly secretsDir: string | null;
  private readonly clock: () => Date;

  constructor(db: DatabaseSync, config: ServerConfig, secretsDir: string | null, clock: () => Date = () => new Date()) {
    this.db = db;
    this.config = config;
    this.secretsDir = secretsDir;
    this.clock = clock;
  }

  private read<T>(key: string): T | null {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
    return row === undefined ? null : (JSON.parse(row.value) as T);
  }

  private write(key: string, value: unknown): void {
    this.db
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, JSON.stringify(value), this.clock().toISOString());
  }

  /** The provider a center that predates providers ran its models on. */
  private legacyProvider(): ModelProvider {
    return this.read<string>('analysis_executor') === 'paseo' ? 'paseo' : 'anthropic';
  }

  /** Every provider's switch, for Anthropic how it is reached (unset means the default), and for a custom endpoint its base URL. */
  providers(): Providers {
    const stored = this.read<Partial<Record<ModelProvider, Partial<ProviderSettings>>>>('model_providers');
    if (stored) return { ...DEFAULT_PROVIDERS, ...Object.fromEntries(Object.entries(stored).map(([id, patch]) => [id, { ...DEFAULT_PROVIDERS[id as ModelProvider], ...patch }])) };
    // Nothing saved yet: a center that already ran keeps the executor and account it was using.
    const paseo = this.legacyProvider() === 'paseo';
    return { ...DEFAULT_PROVIDERS, paseo: { enabled: paseo }, anthropic: { enabled: !paseo, account: this.read<{ mode: AnthropicAccount }>('provider')?.mode } };
  }

  setProvider(provider: ModelProvider, patch: z.infer<typeof ProviderPatch>): Providers {
    const parsed = ProviderPatch.safeParse(patch);
    if (!parsed.success) throw new SettingsError(parsed.error.issues[0]!.message);
    const current = this.providers();
    const { account, ...rest } = parsed.data;
    const change = account === undefined ? rest : { ...rest, account: account ?? undefined };
    const next = { ...current, [provider]: { ...current[provider], ...change } };
    this.write('model_providers', next);
    return next;
  }

  /** Each role's provider and model: what the UI set, else what the center used before a model had a provider, else the config's. */
  selections(): Record<LlmRole, ModelSelection> {
    const u = understandingSettings(this.config);
    const stored = this.read<Partial<Record<LlmRole, ModelSelection | string>>>('models') ?? {};
    const pick = (role: LlmRole, fallback: string): ModelSelection => {
      const value = stored[role];
      return typeof value === 'string'
        ? { provider: this.legacyProvider(), model: value }
        : value
          ? cleanSelection(value)
          : { provider: this.legacyProvider(), model: fallback };
    };
    const curate = pick('curate', u.curateModel);
    // `restage` follows `curate` until it is set on its own.
    return { digest: pick('digest', u.digestModel), curate, restage: stored.restage === undefined ? curate : pick('restage', curate.model) };
  }

  setSelection(role: LlmRole, selection: ModelSelection): Record<LlmRole, ModelSelection> {
    const parsed = Selection.safeParse(selection);
    if (!parsed.success) throw new SettingsError(`${role}: ${parsed.error.issues[0]!.message}`);
    const stored = this.read<Partial<Record<LlmRole, ModelSelection | string>>>('models') ?? {};
    const current = this.selections();
    // Carrying the other roles over in the new form finishes their move off the bare model ids.
    const restage = stored.restage === undefined ? {} : { restage: current.restage };
    this.write('models', { digest: current.digest, curate: current.curate, ...restage, [role]: cleanSelection(parsed.data) });
    return this.selections();
  }

  /** Each role's model as the string a call carries: `<provider>/<model>`. */
  references(): Record<LlmRole, string> {
    const { digest, curate, restage } = this.selections();
    return { digest: modelRef(digest), curate: modelRef(curate), restage: modelRef(restage) };
  }

  /** For the center's own web UI, which only knows Claude models: the bare id on Anthropic, else `<provider>/<model>`. */
  models(): Record<LlmRole, string> {
    const { digest, curate, restage } = this.selections();
    const shown = ({ provider, model }: ModelSelection) => (provider === 'anthropic' ? model : modelRef({ provider, model }));
    return { digest: shown(digest), curate: shown(curate), restage: shown(restage) };
  }

  setModels(patch: Partial<Record<LlmRole, string>>): Record<LlmRole, string> {
    for (const [role, model] of Object.entries(patch)) {
      let selection: ModelSelection;
      try {
        selection = model.includes('/') ? parseModelRef(model) : { provider: 'anthropic', model };
      } catch (error) {
        throw new SettingsError((error as Error).message);
      }
      this.setSelection(role as LlmRole, selection);
    }
    return this.models();
  }

  stewardModel(): StewardModel {
    return cleanSelection(StewardSelection.parse(this.read<unknown>('steward_model') ?? { provider: 'claude', model: 'claude-opus-5-5' }));
  }

  setStewardModel(selection: StewardModel): void {
    const parsed = StewardSelection.safeParse(selection);
    if (!parsed.success) throw new SettingsError(`steward: ${parsed.error.issues[0]!.message}`);
    this.write('steward_model', cleanSelection(parsed.data));
  }

  private secretPath(slot: SecretSlot): string | null {
    return this.secretsDir === null ? null : join(this.secretsDir, SECRET_FILE[slot]);
  }

  secret(slot: SecretSlot): string | null {
    const path = this.secretPath(slot);
    if (path === null) return null;
    try {
      const value = readFileSync(path, 'utf8').trim();
      return value === '' ? null : value;
    } catch {
      return null;
    }
  }

  /** The last four characters of each stored secret, so the UI can show which ones are saved. */
  storedSecrets(): Partial<Record<SecretSlot, string>> {
    const stored: Partial<Record<SecretSlot, string>> = {};
    for (const slot of SECRET_SLOTS) {
      const value = this.secret(slot);
      if (value !== null) stored[slot] = value.slice(-4);
    }
    return stored;
  }

  setSecret(slot: SecretSlot, secret: string): void {
    const parsed = Secret.safeParse(secret);
    if (!parsed.success) throw new SettingsError(parsed.error.issues[0]!.message);
    if (this.secretsDir === null) throw new SettingsError('this center was started without a place for secrets');
    const path = this.secretPath(slot)!;
    mkdirSync(this.secretsDir, { recursive: true, mode: 0o700 });
    const tmp = `${path}.tmp-${process.pid}`;
    writeFileSync(tmp, `${parsed.data}\n`, { mode: 0o600 });
    renameSync(tmp, path);
  }

  removeSecret(slot: SecretSlot): void {
    const path = this.secretPath(slot);
    if (path !== null) rmSync(path, { force: true });
  }

  private configOauthToken(): string | null {
    const file = understandingSettings(this.config).oauthTokenFile;
    if (file === undefined) return null;
    try {
      const value = readFileSync(file, 'utf8').trim();
      return value === '' ? null : value;
    } catch {
      return null;
    }
  }

  /**
   * The credential Claude Code calls run under: the API key when Anthropic is reached that way, the stored setup token
   * or else the config's oauthTokenFile when that was chosen or nothing was, else the machine's Claude Code login.
   */
  credential(): Credential {
    const account = this.providers().anthropic.account;
    const key = account === 'api_key' ? this.secret('anthropic') : null;
    if (key !== null) return { mode: 'api_key', key };
    const token = account === 'login' ? null : this.secret('claude_code') ?? this.configOauthToken();
    return token === null ? { mode: 'login' } : { mode: 'oauth_token', token };
  }

  /** Why a call to Anthropic cannot start on the Claude Code side, or null when it can. */
  anthropicProblem(): string | null {
    return this.providers().anthropic.account === 'oauth_token' && this.credential().mode !== 'oauth_token' ? 'No Claude Code setup token is saved.' : null;
  }

  claudeAccountView(): ProviderView {
    const account = this.providers().anthropic.account;
    const active = this.credential();
    const stored: ProviderView['stored'] = {};
    for (const [slot, kind] of [['anthropic', 'api_key'], ['claude_code', 'oauth_token']] as const) {
      const value = this.secret(slot);
      if (value !== null) stored[kind] = value.slice(-4);
    }
    const chosen = account === 'login' || (account !== undefined && stored[account] !== undefined);
    const origin: ProviderView['origin'] = chosen ? 'settings' : active.mode === 'oauth_token' ? 'config' : 'default';
    return { mode: active.mode, origin, stored };
  }

  /**
   * Chooses how Anthropic is reached, for the center's own web UI. A way that needs a secret is refused while none is
   * stored or given, so the center never switches to a credential it does not have.
   */
  setClaudeAccount(mode: CredentialMode, secret?: string): ProviderView {
    const slot = mode === 'oauth_token' ? 'claude_code' : mode === 'api_key' ? 'anthropic' : null;
    if (slot !== null) {
      if (secret !== undefined) this.setSecret(slot, secret);
      if (this.secret(slot) === null) throw new SettingsError(`no ${mode === 'api_key' ? 'API key' : 'OAuth token'} is stored yet`);
    }
    this.setProvider('anthropic', { account: mode });
    return this.claudeAccountView();
  }

  /** Deletes one of Anthropic's secrets. When it was the chosen way in, the default takes over: the config's token file, else the login. */
  clearClaudeSecret(kind: 'oauth_token' | 'api_key'): ProviderView {
    this.removeSecret(kind === 'oauth_token' ? 'claude_code' : 'anthropic');
    if (this.providers().anthropic.account === kind) this.setProvider('anthropic', { account: null });
    return this.claudeAccountView();
  }

  callsLastWeek(
    selections?: Partial<Record<LlmRole, { provider: ModelProvider; model: string }>>,
  ): Array<{ role: LlmRole; calls: number; failures: number }> {
    const now = this.clock();
    const since = new Date(now.getTime() - 7 * 86400_000);
    if (!selections) {
      return this.db.prepare(`SELECT role, count(*) AS calls, sum(ok = 0) AS failures
        FROM llm_runs WHERE ts BETWEEN ? AND ? GROUP BY role`).all(since.toISOString(), now.toISOString()) as
        Array<{ role: LlmRole; calls: number; failures: number }>;
    }
    const stmt = this.db.prepare(
      `SELECT count(*) AS calls, coalesce(sum(ok = 0), 0) AS failures
       FROM llm_runs
       WHERE role = ? AND ts BETWEEN ? AND ?
         AND (model IS NULL OR model = ? OR model = ?)`,
    );
    const out: Array<{ role: LlmRole; calls: number; failures: number }> = [];
    for (const role of LLM_ROLES) {
      const sel = selections[role];
      if (!sel) continue;
      const row = stmt.get(role, since.toISOString(), now.toISOString(), modelRef(sel), sel.model) as
        | { calls: number; failures: number }
        | undefined;
      if (row && Number(row.calls) > 0) {
        out.push({ role, calls: Number(row.calls), failures: Number(row.failures) });
      }
    }
    return out;
  }

  view(): SettingsView {
    return {
      models: this.models(),
      model_options: MODEL_OPTIONS,
      roles: LLM_ROLES.map((role) => ({ role, ...ROLE_LABEL[role] })),
      provider: this.claudeAccountView(),
      secrets_writable: this.secretsDir !== null,
    };
  }
}
