import { serve } from '@hono/node-server';
import { readFileSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { defaultDeps } from '../domain/types.ts';
import { modelRef, parseModelRef, type CatalogModel } from '../shared/model-settings.ts';
import { exclusiveLock } from '../shared/exclusive-lock.ts';
import { agentSdkRunner } from '../understand/agent-sdk.ts';
import { apiRunner, directAccess } from '../understand/api-runner.ts';
import { jevDecider } from '../understand/decider.ts';
import type { LlmRunner } from '../understand/llm.ts';
import { Scheduler } from '../understand/scheduler.ts';
import { disabledStatus, type SchedulerStatus } from '../understand/status.ts';
import { ChangeFeed } from './change-feed.ts';
import { understandingSettings, type ServerConfig } from './config.ts';
import { createMergePreviews, type MergeLlm } from './merge-routes.ts';
import { openDb } from './db.ts';
import { createApp, type AppOptions } from './http.ts';
import { ModelCatalog } from './model-catalog.ts';
import { MODEL_OPTIONS, Settings } from './settings.ts';
import { attachStream } from './stream.ts';
import { certPemFingerprintSha256, type CenterTlsMaterial } from './tls.ts';

export type CenterOptions = {
  config: ServerConfig & { dbPath: string };
  configDir: string;
  webDir: string;
  log: (line: string) => void;
  runner?: LlmRunner;
  paseoRunner?: LlmRunner;
  directRunner?: LlmRunner;
  /** The Claude models the host reports; a center on its own offers a fixed list. */
  claudeModels?: () => Promise<CatalogModel[]>;
  /** All models offered across ready Paseo providers on this host; defaults to `claudeModels`. */
  paseoModels?: () => Promise<CatalogModel[]>;
  fetchImpl?: typeof fetch;
  plugin?: AppOptions['plugin'];
  upstream?: AppOptions['upstream'];
  toolUsage?: AppOptions['toolUsage'];
  afterBatch?: () => void;
  openDatabase?: typeof openDb;
  mountExtra?: AppOptions['mountExtra'];
  /** Optional TLS key/cert to serve the center over HTTPS instead of plain HTTP. */
  tls?: Pick<CenterTlsMaterial, 'key' | 'cert'> & { fingerprintSha256?: string };
};

export type RunningCenter = {
  db: DatabaseSync;
  port: number;
  protocol: 'http' | 'https';
  tlsFingerprintSha256: string | null;
  previews: ReturnType<typeof createMergePreviews>;
  scheduler: (NonNullable<AppOptions['scheduler']> & Partial<Pick<Scheduler, 'prioritizeSessionMap' | 'prioritizeRegroupSessionMap' | 'prioritizeTurnHeaders' | 'activity' | 'resetErrors' | 'getWeavingMode' | 'setWeavingMode' | 'resumeNow' | 'requestManualWeave' | 'wake'>>) | null;
  feed: ChangeFeed;
  settings: Settings;
  /** Runs one model call on the provider its model names. */
  run: LlmRunner;
  catalog: ModelCatalog;
  status(): SchedulerStatus;
  stop(): Promise<void>;
};

/**
 * The runner of a center inside Paseo, whose board is in English: what a model writes for it is asked for in English.
 * A call that keeps the language of its sources (session maps, module items) goes through unchanged.
 */
export function inEnglish(run: LlmRunner): LlmRunner {
  return (call) =>
    run(call.keepsSourceLanguage ? call : { ...call, system: call.system +
      '\nWrite new project descriptions, task details, questions, summaries and recommendations in English. Preserve source quotations, project names, identifiers and schema keys.' });
}

function readTokenFile(path: string): string {
  let token: string;
  try {
    token = readFileSync(path, 'utf8').trim();
  } catch (err) {
    throw new Error(`cannot read understanding.oauthTokenFile ${path}: ${(err as Error).message}`, { cause: err });
  }
  if (!token) throw new Error(`understanding.oauthTokenFile ${path} is empty`);
  return token;
}

export async function startCenter({ config, configDir, webDir, log, runner, paseoRunner, directRunner, claudeModels, paseoModels, fetchImpl, plugin, upstream, toolUsage, afterBatch, openDatabase = openDb, mountExtra, tls }: CenterOptions): Promise<RunningCenter> {
  const understanding = understandingSettings(config);
  let guard: DatabaseSync | undefined;
  let db: DatabaseSync | undefined;
  try {
    if (config.dbPath !== ':memory:') {
      const lock = config.dbPath + '.writer';
      guard = exclusiveLock(lock, () => {
        try {
          return 'database in use by ' + readFileSync(lock + '.owner', 'utf8');
        } catch {
          return 'database in use (writer identity unavailable)';
        }
      });
      const started = new Date(Date.now() - process.uptime() * 1000).toISOString();
      writeFileSync(lock + '.owner', `pid ${process.pid}, started ${started}`, { mode: 0o600 });
    }
    const database = openDatabase(config.dbPath);
    db = database;
    const settings = new Settings(database, config, join(configDir, 'secrets'));
    // The provider named in a call's model decides who runs it: the host's Paseo agent, the Claude Agent SDK on a
    // Claude Code account, or the vendor's own API on an API key.
    const sdk = runner ?? agentSdkRunner({ credential: () => settings.credential() });
    const direct = directRunner ?? apiRunner((provider) => directAccess(settings, provider), fetchImpl);
    const onPaseo: LlmRunner = paseoRunner ?? (async () => ({ ok: false, kind: 'other', message: 'Paseo is not available from this center', durationMs: 0 }));
    const run: LlmRunner = (call) => {
      const selection = parseModelRef(call.model);
      if (selection.provider === 'paseo') return onPaseo({ ...call, model: selection.model });
      if (selection.provider === 'anthropic' && settings.providers().anthropic.account !== 'api_key') {
        // A chosen setup token that is gone must not quietly become the machine's login.
        const problem = settings.anthropicProblem();
        if (problem) return Promise.resolve({ ok: false, kind: 'auth', message: problem, durationMs: 0 });
        return sdk({ ...call, model: selection.model });
      }
      return direct(call);
    };
    const catalog = new ModelCatalog(
      settings,
      claudeModels ?? (async () => MODEL_OPTIONS.map(({ id, label }) => ({ id, label: label.split('（')[0]! }))),
      fetchImpl,
      paseoModels,
    );
    let scheduler: Scheduler | null = null;
    let mergeLlm: MergeLlm | null = null;
    if (understanding.enabled) {
      const claudeCode = settings.providers().anthropic.account !== 'api_key' && Object.values(settings.references()).some((ref) => ref.startsWith('anthropic/'));
      if (understanding.oauthTokenFile && claudeCode) readTokenFile(understanding.oauthTokenFile);
      const withRoleEffort: LlmRunner = (call) => {
        if (call.effort !== undefined) return run(call);
        const sel = settings.selections()[call.role];
        return run(sel.effort && modelRef(sel) === call.model ? { ...call, effort: sel.effort } : call);
      };
      const llm: LlmRunner = plugin ? inEnglish(withRoleEffort) : withRoleEffort;
      const key = config.understanding?.jevKeyFile;
      const decider = key ? jevDecider({ key: readTokenFile(key), baseUrl: process.env.TYPESAFE_BASE_URL,
        model: process.env.TYPESAFE_DEFAULT_MODEL }) : undefined;
      if (decider) log('agent-pm server: questions that need no user are decided by TypeSafe Jev');
      scheduler = new Scheduler(database, defaultDeps(), llm, () => settings.references(), decider, {
        fillModules: understanding.fillModules,
        summarizeTurns: true,
      });
      mergeLlm = { runner: llm, model: () => settings.references().curate };
      if (claudeCode && settings.credential().mode === 'login' && !process.env.CLAUDE_CODE_OAUTH_TOKEN) {
        log("agent-pm server: no understanding.oauthTokenFile and no CLAUDE_CODE_OAUTH_TOKEN; model calls use this machine's Claude Code login");
      }
    }
    const previews = createMergePreviews(database, defaultDeps(), mergeLlm);
    const app = createApp(database, config, undefined, undefined, { scheduler, webDir, settings, previews, plugin, upstream, toolUsage, afterBatch, mountExtra });
    const status = () => scheduler?.status() ?? disabledStatus();
    const feed = new ChangeFeed(database, { status, boardStatus: plugin ? () => [plugin.paseoHostSelection(), toolUsage?.()] : undefined });
    const protocol: 'http' | 'https' = tls ? 'https' : 'http';
    const tlsFingerprintSha256 = tls ? (tls.fingerprintSha256 ?? certPemFingerprintSha256(tls.cert)) : null;
    const server = tls
      ? serve({
          fetch: app.fetch,
          port: config.port,
          hostname: config.listen,
          createServer: createHttpsServer,
          serverOptions: { key: tls.key, cert: tls.cert, minVersion: 'TLSv1.2' },
        })
      : serve({ fetch: app.fetch, port: config.port, hostname: config.listen });
    const stream = attachStream(server as unknown as Server, feed);
    let address: number;
    try {
      address = await new Promise<number>((resolve, reject) => {
        server.once('error', reject);
        server.once('listening', () => {
          server.off('error', reject);
          const bound = server.address();
          if (bound && typeof bound !== 'string') resolve(bound.port);
          else reject(new Error('center listener has no TCP port'));
        });
      });
    } catch (err) {
      stream.close();
      feed.stop();
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
      throw err;
    }
    scheduler?.start();
    const listening = `agent-pm server: listening on ${protocol}://:${address} (${config.listen ?? 'all interfaces'})`;
    log(plugin ? listening : `${listening}, db ${config.dbPath}, ${Object.keys(config.collectors).length} collector(s)`);
    let stopping: Promise<void> | undefined;
    async function shutdown() {
      stream.close();
      feed.stop();
      const closed = new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
      if (scheduler?.status().running) log('agent-pm server: waiting for the running model call to finish…');
      try {
        // A final in-flight HTTP edit can still wake the scheduler.
        await closed;
      } finally {
        try {
          try { await scheduler?.stop(); } finally { await previews.settled(); }
        } finally {
          database.close();
          guard?.close();
        }
      }
    }
    return { db: database, port: address, protocol, tlsFingerprintSha256, previews, scheduler, feed, settings, run, catalog, status, stop: () => stopping ??= shutdown() };
  } catch (err) {
    db?.close();
    guard?.close();
    throw err;
  }
}
