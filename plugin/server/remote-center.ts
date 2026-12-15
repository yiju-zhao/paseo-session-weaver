import { chmodSync, existsSync, readFileSync, unlinkSync } from 'node:fs';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { hostname, networkInterfaces } from 'node:os';
import { dirname, join } from 'node:path';
import { connect as tlsConnect, type TLSSocket } from 'node:tls';
import type { Hono, MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { PluginRpcContract, PluginSubscriptionContract } from '@getpaseo/plugin';
import type { PluginServerContext, PluginSubscriptionContext } from '@getpaseo/plugin/server';
import { z } from 'zod';

import { IngestError } from '../../src/server/ingest-repo.ts';
import {
  certDerFingerprintSha256,
  fingerprintsEqual,
  normalizeCertFingerprint,
} from '../../src/server/tls.ts';
import {
  BatchAck, CheckpointResponse, LeaseReleaseResponse, LeaseResponse, SnapshotV2Response, V2Error,
} from '../../src/shared/ingest-v2.ts';
import { FatalError, RefusedError, RetryableError, type CenterClient } from './collector/client.ts';
import { writeFileAtomic } from './collector/state-store.ts';
import type { PaseoHostTransport } from './paseo-host-transport.ts';

export type HttpsRemoteCenterSettings = {
  transport?: 'https';
  url: string;
  token: string;
  /** Optional pinned SHA-256 hex digest of the primary center's self-signed TLS certificate. */
  certSha256?: string;
};

export type PaseoHostRemoteCenterSettings = {
  transport: 'paseo-host';
  serverId: string;
  /** Friendly host label captured from Paseo's host directory for display. */
  label?: string;
  /** Resolved Session Weaver plugin ID installed on the primary Paseo host. */
  pluginId?: string;
};

export type RemoteCenterSettings = HttpsRemoteCenterSettings | PaseoHostRemoteCenterSettings;

export function isPaseoHostRemote(remote: RemoteCenterSettings): remote is PaseoHostRemoteCenterSettings {
  return remote.transport === 'paseo-host';
}

/** Stable identifier string representing a remote target (`https://...` or `paseo://<serverId>`). */
export function remoteTargetUrl(remote: RemoteCenterSettings): string {
  return isPaseoHostRemote(remote) ? `paseo://${remote.serverId}` : remote.url;
}

/** Human-friendly label for logs and UI notices. */
export function remoteTargetLabel(remote: RemoteCenterSettings): string {
  if (isPaseoHostRemote(remote)) {
    return remote.label ? `${remote.label} (Paseo host)` : `paseo://${remote.serverId}`;
  }
  return remote.url;
}

export function sameRemoteSettings(a: RemoteCenterSettings | null, b: RemoteCenterSettings | null): boolean {
  if (!a || !b) return a === b;
  if (isPaseoHostRemote(a) && isPaseoHostRemote(b)) {
    return a.serverId === b.serverId && (a.pluginId ?? undefined) === (b.pluginId ?? undefined);
  }
  if (!isPaseoHostRemote(a) && !isPaseoHostRemote(b)) {
    return a.url === b.url && a.token === b.token && (a.certSha256 ?? undefined) === (b.certSha256 ?? undefined);
  }
  return false;
}

export type RemoteTransportOptions = {
  fetcher?: typeof fetch;
  paseoHost?: PaseoHostTransport;
  ephemeral?: boolean;
};

function unpackTransportOptions(arg?: typeof fetch | RemoteTransportOptions): RemoteTransportOptions {
  if (!arg) return {};
  if (typeof arg === 'function') return { fetcher: arg };
  return arg;
}

export type RemoteCenterDiskState =
  | { status: 'none' }
  | { status: 'valid'; settings: RemoteCenterSettings }
  | { status: 'insecure_legacy'; url: string; error: string };

export type RemotePingResult =
  | { ok: true; serverId: string; version: string; pluginId?: string }
  | { ok: false; error: string };

const HttpsRemoteFileSchema = z.object({
  transport: z.literal('https').optional(),
  url: z.string().min(1),
  token: z.string().min(1),
  certSha256: z.string().min(1).optional(),
});

const PaseoHostRemoteFileSchema = z.object({
  transport: z.literal('paseo-host'),
  serverId: z.string().min(1),
  label: z.string().min(1).optional(),
  pluginId: z.string().min(1).optional(),
});

const RemoteFileSchema = z.union([PaseoHostRemoteFileSchema, HttpsRemoteFileSchema]);

const InvokeRequestSchema = z.object({
  method: z.string().min(1).max(120),
  input: z.unknown(),
});

const MAX_INVOKE_BYTES = 256 * 1024;
const MAX_COLLECTOR_BYTES = 8 * 1024 * 1024;
const PING_TIMEOUT_MS = 5_000;
const INVOKE_TIMEOUT_MS = 20_000;
const COLLECTOR_TIMEOUT_MS = 30_000;
const SSE_HEARTBEAT_MS = 20_000;
const SSE_RECONNECT_BASE_MS = 1_000;
const SSE_RECONNECT_MAX_MS = 10_000;
const PAIRING_PREFIX = 'sw-pair://';

export type RemoteCollectorOp = 'lease' | 'release' | 'snapshot' | 'batch' | 'checkpoint';

const COLLECTOR_OPS = new Set<RemoteCollectorOp>(['lease', 'release', 'snapshot', 'batch', 'checkpoint']);

export type RemoteCollectorEnrollResponse =
  | { mode: 'collected_by_primary' }
  | { mode: 'push'; sourceId: string; serverId: string; machine: string };

export type RemoteCollectorHandlers = {
  enroll(input: { serverId: string; label: string }): RemoteCollectorEnrollResponse;
  ingest(op: RemoteCollectorOp, input: { serverId: string; label: string; payload: unknown }): Promise<unknown> | unknown;
};

const EnrollRequestSchema = z.object({
  serverId: z.string().min(1).max(120),
  label: z.string().max(120).default(''),
});

const CollectorIngestSchema = z.object({
  serverId: z.string().min(1).max(120),
  label: z.string().max(120).default(''),
  payload: z.unknown(),
});

const PairingPayloadSchema = z.object({
  u: z.string().min(1),
  t: z.string().min(1),
  fp: z.string().min(1).optional(),
});

export function remoteConfigPath(configPath: string): string {
  return join(dirname(configPath), 'remote-center.json');
}

/** Whether a hostname refers to the local machine's loopback interface (where plain HTTP never leaves the host). */
export function isLoopbackHostname(host: string): boolean {
  const cleaned = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!cleaned) return false;
  if (cleaned === 'localhost' || cleaned === '::1') return true;
  if (cleaned.startsWith('127.')) {
    const octets = cleaned.split('.').map(Number);
    return octets.length === 4 && octets.every((n) => Number.isInteger(n) && n >= 0 && n <= 255);
  }
  return false;
}

/**
 * Validates and normalizes a remote center URL (strips trailing slashes).
 * Enforces HTTPS for all non-loopback hosts so bearer tokens and session data are never sent over plain HTTP.
 */
export function normalizeRemoteUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('Enter a remote center URL (for example https://mac-mini:7718).');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Remote center URL must be a valid https:// address (plain http:// is allowed only for loopback).');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Remote center URL must use https:// (plain http:// is allowed only for loopback).');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Pass the bearer token in the token field instead of inside the URL.');
  }
  if (parsed.protocol === 'http:' && !isLoopbackHostname(parsed.hostname)) {
    throw new Error(
      'Remote center URL must use https:// (plain http:// is allowed only for loopback addresses). '
      + 'Copy a fresh sw-pair:// pairing code from your Host Mode center, or use an HTTPS endpoint.',
    );
  }
  return parsed.origin + parsed.pathname.replace(/\/+$/, '');
}

function normalizeRemoteSettings(value: RemoteCenterSettings): RemoteCenterSettings {
  if (isPaseoHostRemote(value)) {
    const serverId = value.serverId.trim();
    if (!serverId) throw new Error('Select a paired Paseo host.');
    const label = value.label?.trim() || undefined;
    const pluginId = value.pluginId?.trim() || undefined;
    return {
      transport: 'paseo-host',
      serverId,
      ...(label ? { label } : {}),
      ...(pluginId ? { pluginId } : {}),
    };
  }
  const url = normalizeRemoteUrl(value.url);
  const token = value.token.trim();
  const certSha256 = normalizeCertFingerprint(value.certSha256);
  if (certSha256 && !url.startsWith('https://')) {
    throw new Error('A TLS certificate fingerprint requires an https:// remote center URL.');
  }
  return certSha256 ? { url, token, certSha256 } : { url, token };
}

/** Reads `remote-center.json` and distinguishes missing, valid HTTPS/loopback/Paseo-host, and legacy plaintext HTTP configs. */
export function readRemoteCenterState(configPath: string): RemoteCenterDiskState {
  const path = remoteConfigPath(configPath);
  if (!existsSync(path)) return { status: 'none' };
  let parsed: z.infer<typeof RemoteFileSchema>;
  try {
    parsed = RemoteFileSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    return { status: 'none' };
  }
  try {
    const settings = normalizeRemoteSettings(parsed);
    if (!isPaseoHostRemote(settings) && !settings.token) return { status: 'none' };
    return { status: 'valid', settings };
  } catch (err) {
    const rawUrl = 'url' in parsed ? parsed.url.trim() : '';
    if (/^http:\/\//i.test(rawUrl)) {
      return {
        status: 'insecure_legacy',
        url: rawUrl,
        error: 'Plain http:// remote centers are disabled. Copy a fresh https:// sw-pair:// pairing code from your Host Mode center and reconnect.',
      };
    }
    return {
      status: 'insecure_legacy',
      url: rawUrl,
      error: err instanceof Error ? err.message : 'Invalid remote center configuration. Reconnect with a fresh sw-pair:// code.',
    };
  }
}

export function readRemoteCenter(configPath: string): RemoteCenterSettings | null {
  const state = readRemoteCenterState(configPath);
  return state.status === 'valid' ? state.settings : null;
}

export function writeRemoteCenter(configPath: string, value: RemoteCenterSettings): RemoteCenterSettings {
  const normalized = normalizeRemoteSettings(value);
  if (!isPaseoHostRemote(normalized) && !normalized.token) {
    throw new Error('Enter the user token from the primary center.');
  }
  const path = remoteConfigPath(configPath);
  writeFileAtomic(path, JSON.stringify(normalized, null, 2) + '\n');
  try { chmodSync(path, 0o600); } catch { /* ignore on platforms without POSIX mode bits */ }
  return normalized;
}

export function clearRemoteCenter(configPath: string): void {
  const path = remoteConfigPath(configPath);
  try {
    if (existsSync(path)) unlinkSync(path);
  } catch { /* already gone */ }
}

export function tokenLast4(token: string | null | undefined): string | null {
  if (!token) return null;
  const trimmed = token.trim();
  return trimmed.length >= 4 ? trimmed.slice(-4) : null;
}

function isTailscaleIpv4(address: string): boolean {
  const parts = address.split('.').map(Number);
  return parts.length === 4 && parts[0] === 100 && parts[1]! >= 64 && parts[1]! <= 127;
}

function isPrivateLanIpv4(address: string): boolean {
  const parts = address.split('.').map(Number);
  if (parts.length !== 4) return false;
  if (parts[0] === 10) return true;
  if (parts[0] === 192 && parts[1] === 168) return true;
  if (parts[0] === 172 && parts[1]! >= 16 && parts[1]! <= 31) return true;
  return false;
}

/** Picks the best reachable URL for pairing (Tailscale IPv4 > LAN IPv4 > any non-loopback IPv4 > hostname). */
export function detectPrimaryUrl(port: number, listen: string | null | undefined): string {
  const loopback = listen ? isLoopbackHostname(listen) : false;
  const ipv4s: string[] = [];
  if (!loopback) {
    for (const entries of Object.values(networkInterfaces())) {
      for (const entry of entries ?? []) {
        if (entry.family === 'IPv4' && !entry.internal && entry.address) {
          ipv4s.push(entry.address);
        }
      }
    }
  }
  const chosen =
    ipv4s.find(isTailscaleIpv4) ??
    ipv4s.find(isPrivateLanIpv4) ??
    ipv4s[0] ??
    (loopback ? '127.0.0.1' : hostname() || '127.0.0.1');
  const scheme = loopback ? 'http' : 'https';
  return `${scheme}://${chosen}:${port}`;
}

export function encodePairingCode(url: string, token: string, certSha256?: string): string {
  const normalized = normalizeRemoteSettings({ url, token, certSha256 }) as HttpsRemoteCenterSettings;
  if (!normalized.token) throw new Error('Primary center token is not ready yet.');
  const payloadObj = normalized.certSha256
    ? { u: normalized.url, t: normalized.token, fp: normalized.certSha256 }
    : { u: normalized.url, t: normalized.token };
  const payload = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
  return PAIRING_PREFIX + payload;
}

export function parsePairingCode(raw: string): HttpsRemoteCenterSettings {
  const trimmed = raw.trim();
  if (!trimmed.startsWith(PAIRING_PREFIX)) {
    throw new Error('Pairing code must start with sw-pair://.');
  }
  const encoded = trimmed.slice(PAIRING_PREFIX.length);
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
  } catch {
    throw new Error('Invalid pairing code. Copy the full sw-pair:// code from the primary host.');
  }
  const checked = PairingPayloadSchema.safeParse(parsed);
  if (!checked.success) {
    throw new Error('Invalid pairing code. Copy the full sw-pair:// code from the primary host.');
  }
  const token = checked.data.t.trim();
  if (!token) throw new Error('Pairing code is missing the bearer token.');
  return normalizeRemoteSettings({
    url: checked.data.u,
    token,
    certSha256: checked.data.fp,
  }) as HttpsRemoteCenterSettings;
}

export function resolveRemoteInput(input: {
  transport?: 'https' | 'paseo-host';
  hostServerId?: string;
  hostLabel?: string;
  pluginId?: string;
  localServerId?: string;
  pairingCode?: string;
  url?: string;
  token?: string;
  certSha256?: string;
  fallbackRemote?: RemoteCenterSettings | null;
  fallbackUrl?: string;
  fallbackToken?: string;
  fallbackCertSha256?: string;
}): RemoteCenterSettings {
  const code = input.pairingCode?.trim();
  if (code) return parsePairingCode(code);

  const fallbackHost = input.fallbackRemote && isPaseoHostRemote(input.fallbackRemote)
    ? input.fallbackRemote
    : undefined;
  const fallbackHttps = input.fallbackRemote && !isPaseoHostRemote(input.fallbackRemote)
    ? input.fallbackRemote
    : undefined;

  const explicitHostId = input.hostServerId?.trim();
  const hasHttpsFields = Boolean(input.url?.trim() || input.token?.trim() || input.certSha256?.trim());
  const wantsPaseoHost = input.transport === 'paseo-host'
    || Boolean(explicitHostId)
    || (input.transport === undefined && !hasHttpsFields && Boolean(fallbackHost));

  if (wantsPaseoHost) {
    const serverId = explicitHostId || fallbackHost?.serverId || '';
    if (!serverId) {
      throw new Error('Select a paired Paseo host to connect in Client Mode.');
    }
    if (input.localServerId && serverId === input.localServerId) {
      throw new Error('Cannot connect a host to itself in Client Mode.');
    }
    const sameSavedHost = fallbackHost !== undefined && fallbackHost.serverId === serverId;
    const label = input.hostLabel?.trim() || (sameSavedHost ? fallbackHost.label : undefined);
    const pluginId = input.pluginId?.trim() || (sameSavedHost ? fallbackHost.pluginId : undefined);
    return normalizeRemoteSettings({
      transport: 'paseo-host',
      serverId,
      ...(label ? { label } : {}),
      ...(pluginId ? { pluginId } : {}),
    });
  }

  const rawFallbackUrl = input.fallbackUrl ?? fallbackHttps?.url;
  const rawFallbackToken = input.fallbackToken ?? fallbackHttps?.token;
  const rawFallbackCert = input.fallbackCertSha256 ?? fallbackHttps?.certSha256;

  const savedUrl = rawFallbackUrl?.trim() ? normalizeRemoteUrl(rawFallbackUrl) : undefined;
  const url = normalizeRemoteUrl(input.url ?? savedUrl ?? '');
  const explicitToken = input.token?.trim() ?? '';
  const explicitFp = normalizeCertFingerprint(input.certSha256);
  // Never leak a saved bearer token or certificate pin to a different remote center URL.
  const sameSavedCenter = savedUrl !== undefined && url === savedUrl;
  const token = explicitToken || (sameSavedCenter ? (rawFallbackToken?.trim() ?? '') : '');
  const certSha256 = explicitFp ?? (sameSavedCenter ? normalizeCertFingerprint(rawFallbackCert) : undefined);
  if (!token) {
    if (savedUrl && !sameSavedCenter) {
      throw new Error('Remote center URL changed. Enter a fresh bearer token or paste a sw-pair:// pairing code for the new center.');
    }
    throw new Error('Enter the user token or paste a sw-pair:// pairing code from the primary center.');
  }
  return normalizeRemoteSettings({ url, token, certSha256 });
}

function toNodeHeaders(headers: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  if (headers instanceof Headers) {
    headers.forEach((value, key) => { out[key] = value; });
    return out;
  }
  if (Array.isArray(headers)) {
    for (const [key, value] of headers) out[key] = value;
    return out;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (value !== undefined) out[key] = String(value);
  }
  return out;
}

function createPinnedTlsAgent(expectedSha256: string): HttpsAgent {
  const agent = new HttpsAgent({ keepAlive: false });
  const customAgent = agent as unknown as {
    createConnection(
      options: { host?: string; hostname?: string; port?: number | string },
      callback?: (err: Error | null, socket?: TLSSocket) => void,
    ): TLSSocket | undefined;
  };
  customAgent.createConnection = (options, callback) => {
    const host = options.hostname ?? options.host ?? '127.0.0.1';
    const port = Number(options.port ?? 443);
    const socket = tlsConnect({
      host,
      port,
      servername: isIP(host) === 0 ? host : undefined,
      minVersion: 'TLSv1.2',
      // Trust is established strictly by pinning the peer certificate SHA-256 fingerprint below BEFORE
      // passing the socket back to `https.request` (so no HTTP headers or bearer token ever leave the client on mismatch).
      rejectUnauthorized: false,
    });
    let settled = false;
    const finish = (err: Error | null, verified?: TLSSocket) => {
      if (settled) return;
      settled = true;
      callback?.(err, verified);
    };
    socket.once('secureConnect', () => {
      const peer = socket.getPeerCertificate(false);
      if (!peer?.raw || !Buffer.isBuffer(peer.raw)) {
        const err = new Error('Remote center presented no TLS certificate.');
        socket.destroy(err);
        finish(err);
        return;
      }
      const actual = certDerFingerprintSha256(peer.raw);
      if (!fingerprintsEqual(actual, expectedSha256)) {
        const err = new Error(
          `Remote center TLS certificate fingerprint mismatch (expected ${expectedSha256.slice(0, 12)}…, got ${actual.slice(0, 12)}…). `
          + 'Copy a fresh sw-pair:// pairing code from your Host Mode center.',
        );
        socket.destroy(err);
        finish(err);
        return;
      }
      finish(null, socket);
    });
    socket.once('error', (err) => finish(err));
    socket.once('close', () => {
      if (!settled) finish(new Error('TLS connection closed before certificate verification completed.'));
    });
    return undefined;
  };
  return agent;
}

/**
 * Returns a Fetch-compatible transport that strictly enforces HTTPS for non-loopback endpoints and pins the
 * server certificate SHA-256 fingerprint during the TLS handshake before any HTTP headers are transmitted.
 */
export function createPinnedHttpsFetcher(certSha256: string): typeof fetch {
  const expectedSha256 = normalizeCertFingerprint(certSha256);
  if (!expectedSha256) throw new Error('Expected a valid SHA-256 certificate fingerprint.');

  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') {
      throw new Error('Pinned TLS transport only supports https:// URLs.');
    }
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    const headers = toNodeHeaders(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);

    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error('Request aborted.');
    }

    const agent = createPinnedTlsAgent(expectedSha256);
    return new Promise<Response>((resolve, reject) => {
      let settled = false;
      const cleanupAgent = () => { try { agent.destroy(); } catch { /* ignore */ } };
      const req = httpsRequest(parsed, { method, headers, agent }, (res) => {
        const status = res.statusCode ?? 200;
        const statusText = res.statusMessage ?? '';
        const resHeaders = new Headers();
        for (const [key, value] of Object.entries(res.headers)) {
          if (value === undefined) continue;
          if (Array.isArray(value)) {
            for (const entry of value) resHeaders.append(key, entry);
          } else {
            resHeaders.set(key, value);
          }
        }
        const nullBody = status === 204 || status === 205 || status === 304;
        if (nullBody) {
          res.resume();
          cleanupAgent();
          settled = true;
          resolve(new Response(null, { status, statusText, headers: resHeaders }));
          return;
        }
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const onAbort = () => {
              res.destroy();
              req.destroy();
              cleanupAgent();
              try { controller.error(signal?.reason instanceof Error ? signal.reason : new Error('Request aborted.')); }
              catch { /* already closed */ }
            };
            signal?.addEventListener('abort', onAbort, { once: true });
            res.on('data', (chunk: Buffer) => {
              try { controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)); }
              catch { /* stream already canceled */ }
            });
            res.once('end', () => {
              signal?.removeEventListener('abort', onAbort);
              cleanupAgent();
              try { controller.close(); } catch { /* already closed */ }
            });
            res.once('error', (err) => {
              signal?.removeEventListener('abort', onAbort);
              cleanupAgent();
              try { controller.error(err); } catch { /* already closed */ }
            });
          },
          cancel() {
            res.destroy();
            req.destroy();
            cleanupAgent();
          },
        });
        settled = true;
        resolve(new Response(stream, { status, statusText, headers: resHeaders }));
      });

      const onPreResponseAbort = () => {
        req.destroy(signal?.reason instanceof Error ? signal.reason : new Error('Request aborted.'));
      };
      signal?.addEventListener('abort', onPreResponseAbort, { once: true });

      req.once('response', () => {
        signal?.removeEventListener('abort', onPreResponseAbort);
      });
      req.once('error', (err) => {
        signal?.removeEventListener('abort', onPreResponseAbort);
        cleanupAgent();
        if (!settled) {
          settled = true;
          reject(err);
        }
      });

      const body = init?.body;
      if (typeof body === 'string') {
        req.end(body);
      } else if (body instanceof Uint8Array) {
        req.end(Buffer.from(body.buffer, body.byteOffset, body.byteLength));
      } else if (body instanceof ArrayBuffer) {
        req.end(Buffer.from(body));
      } else {
        req.end();
      }
    });
  }) as typeof fetch;
}

function resolveRemoteTransport(remote: HttpsRemoteCenterSettings, explicitFetcher?: typeof fetch): {
  remote: HttpsRemoteCenterSettings;
  fetcher: typeof fetch;
} {
  const validated = normalizeRemoteSettings(remote) as HttpsRemoteCenterSettings;
  if (explicitFetcher) return { remote: validated, fetcher: explicitFetcher };
  if (validated.certSha256) {
    return { remote: validated, fetcher: createPinnedHttpsFetcher(validated.certSha256) };
  }
  return { remote: validated, fetcher: fetch };
}

export async function enrollRemoteCollector(
  remote: RemoteCenterSettings,
  identity: { serverId: string; label: string },
  transport?: typeof fetch | RemoteTransportOptions,
): Promise<RemoteCollectorEnrollResponse> {
  const opts = unpackTransportOptions(transport);
  if (isPaseoHostRemote(remote)) {
    if (!opts.paseoHost) {
      throw new Error('Paseo host transport is not configured for collector enrollment.');
    }
    return opts.paseoHost.enrollCollector(remote, identity);
  }
  const { remote: target, fetcher } = resolveRemoteTransport(remote, opts.fetcher);
  const response = await fetcher(`${target.url}/plugin-rpc/collector/enroll`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${target.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(identity),
    signal: AbortSignal.timeout(INVOKE_TIMEOUT_MS),
  });
  const body = await response.json().catch(() => null) as (
    | { ok: true; mode: 'collected_by_primary' }
    | { ok: true; mode: 'push'; sourceId: string; serverId: string; machine: string }
    | { ok: false; error?: string }
  ) | null;
  if (!response.ok || !body || !body.ok) {
    throw new Error((body && 'error' in body && body.error) || `Collector enroll failed (HTTP ${response.status}).`);
  }
  if (body.mode === 'collected_by_primary') return { mode: 'collected_by_primary' };
  return { mode: 'push', sourceId: body.sourceId, serverId: body.serverId, machine: body.machine };
}

/** CenterClient that pushes a secondary host's own Paseo sessions to the primary center over HTTPS or a paired Paseo host channel. */
export function createRemoteCollectorClient(
  remote: RemoteCenterSettings,
  identity: { serverId: string; label: string },
  transport?: typeof fetch | RemoteTransportOptions,
): CenterClient {
  const opts = unpackTransportOptions(transport);
  if (isPaseoHostRemote(remote)) {
    if (!opts.paseoHost) {
      throw new Error('Paseo host transport is not configured for collector ingest.');
    }
    return opts.paseoHost.createCollectorClient(remote, identity);
  }
  const { remote: target, fetcher } = resolveRemoteTransport(remote, opts.fetcher);
  async function call<T>(op: RemoteCollectorOp, schema: z.ZodType<T>, payload: unknown): Promise<T> {
    const what = `POST /plugin-rpc/collector/${op}`;
    let res: Response;
    let text: string;
    try {
      res = await fetcher(`${target.url}/plugin-rpc/collector/${op}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${target.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ serverId: identity.serverId, label: identity.label, payload }),
        signal: AbortSignal.timeout(COLLECTOR_TIMEOUT_MS),
      });
      text = await res.text();
    } catch (err) {
      throw new RetryableError(`${what} failed: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
    if (res.status >= 500 || res.status === 408 || res.status === 429) throw new RetryableError(`${what} -> HTTP ${res.status}`);
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new RetryableError(`${what} -> HTTP ${res.status} with a non-JSON body`);
    }
    if (!res.ok) {
      const refusal = V2Error.safeParse(json);
      if (res.status === 409 && refusal.success && refusal.data.error !== 'identity_mismatch') {
        throw new RefusedError(res.status, refusal.data);
      }
      const code = refusal.success ? refusal.data.error : (json as { error?: unknown })?.error;
      throw new FatalError(`${what} -> HTTP ${res.status} ${typeof code === 'string' ? code : ''}`.trim());
    }
    const envelope = json as { ok?: boolean; result?: unknown };
    const parsed = schema.safeParse(envelope?.ok ? envelope.result : json);
    if (!parsed.success) throw new FatalError(`${what} returned an unexpected body`);
    return parsed.data;
  }

  return {
    lease: req => call('lease', LeaseResponse, req),
    releaseLease: writer => call('release', LeaseReleaseResponse, writer),
    snapshot: body => call('snapshot', SnapshotV2Response, body),
    checkpoint: agentId => call('checkpoint', CheckpointResponse, { agentId }),
    batch: body => call('batch', BatchAck, body),
  };
}

export async function pingRemoteCenter(
  remote: RemoteCenterSettings,
  transport?: typeof fetch | RemoteTransportOptions,
): Promise<RemotePingResult> {
  const opts = unpackTransportOptions(transport);
  if (isPaseoHostRemote(remote)) {
    if (!opts.paseoHost) {
      return { ok: false, error: 'Paseo host transport is not available on this daemon.' };
    }
    return opts.paseoHost.ping(remote, { ephemeral: opts.ephemeral });
  }
  try {
    const { remote: target, fetcher } = resolveRemoteTransport(remote, opts.fetcher);
    const response = await fetcher(`${target.url}/plugin-rpc/ping`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${target.token}` },
      signal: AbortSignal.timeout(PING_TIMEOUT_MS),
    });
    if (response.status === 401 || response.status === 403) {
      return { ok: false, error: 'Authentication failed (HTTP ' + response.status + '). Check the user token from the primary center.' };
    }
    if (!response.ok) {
      return { ok: false, error: `Remote center returned HTTP ${response.status}.` };
    }
    const body = await response.json() as { ok?: boolean; serverId?: string; version?: string };
    if (!body?.ok || typeof body.serverId !== 'string') {
      return { ok: false, error: 'The URL responded, but it is not a compatible Session Weaver center (v0.2.0+).' };
    }
    return { ok: true, serverId: body.serverId, version: String(body.version ?? '') };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `Could not reach ${remote.url}: ${msg}` };
  }
}

export async function invokeRemoteRpc(
  remote: RemoteCenterSettings,
  method: string,
  input: unknown,
  transport?: typeof fetch | RemoteTransportOptions,
): Promise<unknown> {
  const opts = unpackTransportOptions(transport);
  if (isPaseoHostRemote(remote)) {
    if (!opts.paseoHost) {
      throw new Error('Paseo host transport is not available on this daemon.');
    }
    return opts.paseoHost.invoke(remote, method, input);
  }
  const { remote: target, fetcher } = resolveRemoteTransport(remote, opts.fetcher);
  const response = await fetcher(`${target.url}/plugin-rpc/invoke`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${target.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ method, input }),
    signal: AbortSignal.timeout(INVOKE_TIMEOUT_MS),
  });
  if (response.status === 401 || response.status === 403) {
    throw new Error('Remote center rejected the bearer token (HTTP ' + response.status + ').');
  }
  const payload = await response.json().catch(() => null) as { ok?: boolean; result?: unknown; error?: string } | null;
  if (!response.ok || !payload?.ok) {
    throw new Error(payload?.error || `Remote center RPC ${method} failed (HTTP ${response.status}).`);
  }
  return payload.result;
}

/** Subscribes to a remote center's event stream (SSE over HTTPS or native Paseo plugin subscription) and forwards events. */
export async function subscribeRemoteEvents(
  remote: RemoteCenterSettings,
  method: string,
  context: Pick<PluginSubscriptionContext, 'push' | 'signal'>,
  transport?: typeof fetch | RemoteTransportOptions,
  input: unknown = {},
): Promise<void> {
  const opts = unpackTransportOptions(transport);
  if (isPaseoHostRemote(remote)) {
    if (!opts.paseoHost) return;
    return opts.paseoHost.subscribe(remote, method, input, context);
  }
  let target: HttpsRemoteCenterSettings;
  let fetcher: typeof fetch;
  try {
    ({ remote: target, fetcher } = resolveRemoteTransport(remote, opts.fetcher));
  } catch {
    return;
  }
  let attempt = 0;
  let hadConnection = false;
  while (!context.signal.aborted) {
    try {
      const response = await fetcher(`${target.url}/plugin-rpc/events?method=${encodeURIComponent(method)}`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${target.token}`,
          Accept: 'text/event-stream',
        },
        signal: context.signal,
      });
      if (!response.ok || !response.body) {
        throw new Error(`HTTP ${response.status}`);
      }
      if (hadConnection && method === 'base.changes') {
        await context.push('ready');
      }
      hadConnection = true;
      attempt = 0;

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      try {
        while (!context.signal.aborted) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split('\n\n');
          buffer = frames.pop() ?? '';
          for (const frame of frames) {
            const dataLines = frame
              .split('\n')
              .filter(line => line.startsWith('data:'))
              .map(line => line.slice(5).trimStart());
            if (dataLines.length === 0) continue;
            const raw = dataLines.join('\n');
            try {
              await context.push(JSON.parse(raw));
            } catch { /* ignore malformed frame */ }
          }
        }
      } finally {
        reader.releaseLock();
      }
    } catch {
      if (context.signal.aborted) return;
    }
    const delayMs = Math.min(SSE_RECONNECT_MAX_MS, SSE_RECONNECT_BASE_MS * Math.pow(2, attempt++));
    await waitAbortable(delayMs, context.signal);
  }
}

function waitAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) { resolve(); return; }
    const onAbort = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

type LocalRpcHandler = (input: unknown, context: unknown) => unknown;
type LocalSubHandler = (input: unknown, context: PluginSubscriptionContext) => void | Promise<void>;

/**
 * Detects whether an RPC output schema explicitly accepts a `{ reason: string }` fallback object
 * without falsely matching catch-all schemas like `z.record(...)`, `z.looseObject({})`, or `z.unknown()`.
 */
export function supportsReasonFallback(output: PluginRpcContract['output']): boolean {
  return output.safeParse({ reason: 'probe' }).success
    && !output.safeParse({}).success
    && !output.safeParse({ __probe__: '' }).success;
}

export type PluginRpcBridgeOptions = {
  fetcher?: typeof fetch;
  paseoHost?: PaseoHostTransport;
  /**
   * Optional explicit set of RPC method names that return `{ reason: string }` when the remote center is unreachable.
   * When omitted, each RPC contract's output schema is checked once at registration time via `supportsReasonFallback`.
   */
  reasonFallbackRpcs?: ReadonlySet<string>;
};

export type PluginRpcBridge = {
  /** Proxy `server.handle` passed to registerBase so calls work locally or remotely. */
  server: Pick<PluginServerContext, 'handle'>;
  /** RPC method names configured or detected to fall back to `{ reason }` when the remote center is unreachable. */
  readonly reasonFallbackRpcs: ReadonlySet<string>;
  /** Mounts `/plugin-rpc/ping`, `/plugin-rpc/invoke`, `/plugin-rpc/events`, and `/plugin-rpc/collector/*` onto the local center HTTP app. */
  mountHttp(
    app: Hono,
    requireUser: MiddlewareHandler,
    info: { serverId: string; version: string },
    collector?: RemoteCollectorHandlers,
  ): void;
  /** Rebinds active `base.changes` subscriptions when switching between local and remote center mode. */
  notifyModeChanged(): void;
};

/**
 * Intercepts plugin RPC and subscription registrations so:
 *  - In Local Center mode, they run locally AND are exposed over Bearer-authenticated `/plugin-rpc/*` HTTP/SSE routes.
 *  - In Remote Center mode, they transparently forward to the configured primary center without starting a local DB.
 */
export function createPluginRpcBridge(
  hostServer: Pick<PluginServerContext, 'handle'>,
  getRemote: () => RemoteCenterSettings | null,
  options: PluginRpcBridgeOptions = {},
): PluginRpcBridge {
  const transportOpts: RemoteTransportOptions = {
    fetcher: options.fetcher,
    paseoHost: options.paseoHost,
  };
  const inferReasonFallback = options.reasonFallbackRpcs === undefined;
  const fallbackRpcs = new Set<string>(options.reasonFallbackRpcs);
  const rpcHandlers = new Map<string, LocalRpcHandler>();
  const subHandlers = new Map<string, LocalSubHandler>();
  const modeListeners = new Set<() => void>();

  const isSubscription = (contract: PluginRpcContract | PluginSubscriptionContract): contract is PluginSubscriptionContract =>
    'event' in contract;

  const proxyServer: Pick<PluginServerContext, 'handle'> = {
    handle(contract: PluginRpcContract | PluginSubscriptionContract, handler: LocalRpcHandler | LocalSubHandler) {
      if (isSubscription(contract)) {
        const subHandler = handler as LocalSubHandler;
        subHandlers.set(contract.name, subHandler);
        hostServer.handle(contract, (input, context) => {
          if (context.signal.aborted) return;
          let activeLeg = new AbortController();
          const startLeg = () => {
            activeLeg.abort();
            if (context.signal.aborted) return;
            const leg = new AbortController();
            activeLeg = leg;
            const legContext: PluginSubscriptionContext = { ...context, signal: leg.signal };
            const remote = getRemote();
            if (remote) {
              void subscribeRemoteEvents(remote, contract.name, legContext, transportOpts, input);
            } else {
              void Promise.resolve(subHandler(input, legContext)).catch(() => {});
            }
          };
          const onModeChange = () => {
            startLeg();
            if (!context.signal.aborted) void context.push('ready').catch(() => {});
          };
          modeListeners.add(onModeChange);
          context.signal.addEventListener('abort', () => {
            modeListeners.delete(onModeChange);
            activeLeg.abort();
          }, { once: true });
          startLeg();
        });
        return;
      }
      const rpcHandler = handler as LocalRpcHandler;
      rpcHandlers.set(contract.name, rpcHandler);
      // Checking once at registration avoids a hardcoded method allowlist and keeps per-call overhead at one boolean.
      const hasReasonFallback = inferReasonFallback
        ? supportsReasonFallback(contract.output)
        : fallbackRpcs.has(contract.name);
      if (hasReasonFallback) {
        fallbackRpcs.add(contract.name);
      }
      hostServer.handle(contract, async (input, context) => {
        const remote = getRemote();
        if (!remote) return rpcHandler(input, context);
        try {
          return await invokeRemoteRpc(remote, contract.name, input, transportOpts);
        } catch (err) {
          if (hasReasonFallback) {
            const message = err instanceof Error ? err.message : String(err);
            return { reason: `Remote center (${remoteTargetLabel(remote)}): ${message}` };
          }
          throw err;
        }
      });
    },
  };

  return {
    server: proxyServer,
    reasonFallbackRpcs: fallbackRpcs,
    notifyModeChanged() {
      for (const listener of [...modeListeners]) listener();
    },
    mountHttp(app, requireUser, info, collector) {
      app.get('/plugin-rpc/ping', requireUser, (c) => c.json({ ok: true, serverId: info.serverId, version: info.version }));

      if (collector) {
        app.post(
          '/plugin-rpc/collector/enroll',
          requireUser,
          bodyLimit({ maxSize: MAX_INVOKE_BYTES, onError: (c) => c.json({ ok: false, error: 'request body too large' }, 413) }),
          async (c) => {
            const parsed = EnrollRequestSchema.safeParse(await c.req.json().catch(() => null));
            if (!parsed.success) return c.json({ ok: false, error: 'invalid collector enrollment request' }, 400);
            try {
              const res = collector.enroll(parsed.data);
              return c.json({ ok: true, ...res });
            } catch (err) {
              const message = err instanceof Error ? err.message : String(err);
              return c.json({ ok: false, error: message }, 503);
            }
          },
        );

        app.post(
          '/plugin-rpc/collector/:op',
          requireUser,
          bodyLimit({ maxSize: MAX_COLLECTOR_BYTES, onError: (c) => c.json({ ok: false, error: 'request body too large' }, 413) }),
          async (c) => {
            const op = c.req.param('op') as RemoteCollectorOp;
            if (!COLLECTOR_OPS.has(op)) return c.json({ ok: false, error: `unknown collector op: ${op}` }, 404);
            const parsed = CollectorIngestSchema.safeParse(await c.req.json().catch(() => null));
            if (!parsed.success) return c.json({ ok: false, error: 'invalid collector ingest request' }, 400);
            try {
              const result = await collector.ingest(op, parsed.data);
              return c.json({ ok: true, result });
            } catch (err) {
              if (err instanceof IngestError) {
                return c.json(
                  { error: err.code, message: err.message, ...(err.checkpoint ? { checkpoint: err.checkpoint } : {}) },
                  err.status,
                );
              }
              const message = err instanceof Error ? err.message : String(err);
              return c.json({ error: 'internal_error', message }, 500);
            }
          },
        );
      }

      app.post(
        '/plugin-rpc/invoke',
        requireUser,
        bodyLimit({ maxSize: MAX_INVOKE_BYTES, onError: (c) => c.json({ ok: false, error: 'request body too large' }, 413) }),
        async (c) => {
          const parsed = InvokeRequestSchema.safeParse(await c.req.json().catch(() => null));
          if (!parsed.success) return c.json({ ok: false, error: 'invalid plugin RPC request' }, 400);
          const handler = rpcHandlers.get(parsed.data.method);
          if (!handler) return c.json({ ok: false, error: `unknown RPC method: ${parsed.data.method}` }, 404);
          try {
            const result = await handler(parsed.data.input, { paseo: undefined });
            return c.json({ ok: true, result });
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            return c.json({ ok: false, error: message }, 500);
          }
        },
      );

      app.get('/plugin-rpc/events', requireUser, (c) => {
        const method = c.req.query('method') ?? 'base.changes';
        const handler = subHandlers.get(method);
        if (!handler) return c.json({ ok: false, error: `unknown subscription: ${method}` }, 404);

        const controller = new AbortController();
        const encoder = new TextEncoder();
        const reqSignal = c.req.raw.signal;

        let heartbeat: ReturnType<typeof setInterval> | undefined;
        let closeStream: (() => void) | undefined;
        const cleanup = () => {
          if (heartbeat) { clearInterval(heartbeat); heartbeat = undefined; }
          reqSignal.removeEventListener('abort', onReqAbort);
          if (!controller.signal.aborted) controller.abort();
          closeStream?.();
          closeStream = undefined;
        };
        const onReqAbort = () => cleanup();
        if (reqSignal.aborted) controller.abort();
        else reqSignal.addEventListener('abort', onReqAbort, { once: true });

        const stream = new ReadableStream<Uint8Array>({
          start(streamController) {
            closeStream = () => { try { streamController.close(); } catch { /* already closed */ } };
            const safeEnqueue = (chunk: string) => {
              if (controller.signal.aborted) return;
              try { streamController.enqueue(encoder.encode(chunk)); }
              catch { cleanup(); }
            };
            safeEnqueue(': connected\n\n');
            heartbeat = setInterval(() => safeEnqueue(': ping\n\n'), SSE_HEARTBEAT_MS);
            heartbeat.unref?.();

            const subContext: PluginSubscriptionContext = {
              paseo: undefined as unknown as PluginSubscriptionContext['paseo'],
              signal: controller.signal,
              async push(event) {
                safeEnqueue(`data: ${JSON.stringify(event)}\n\n`);
              },
            };
            // Handlers like baseChanges return void and stay active until signal aborts.
            Promise.resolve(handler({}, subContext)).catch(() => cleanup());
            if (controller.signal.aborted) cleanup();
          },
          cancel() {
            cleanup();
          },
        });

        return new Response(stream, {
          status: 200,
          headers: {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
          },
        });
      });
    },
  };
}
