import {
  createHash, createPrivateKey, generateKeyPairSync, randomBytes, sign, timingSafeEqual, X509Certificate,
} from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type CenterTlsMaterial = {
  key: string;
  cert: string;
  fingerprintSha256: string;
};

const CERT_COMMON_NAME = 'Session Weaver Center';
const CERT_VALIDITY_DAYS = 3650;
const CERT_RENEW_THRESHOLD_MS = 30 * 24 * 60 * 60 * 1000;
const CLOCK_SKEW_MS = 5 * 60 * 1000;

/** Normalizes a SHA-256 certificate fingerprint (64 hex chars, optional `sha256:` prefix or colons). */
export function normalizeCertFingerprint(raw: string | null | undefined): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const cleaned = trimmed.replace(/^sha-?256:/i, '').replace(/[:\s]/g, '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(cleaned)) {
    throw new Error('TLS certificate fingerprint must be a 64-character SHA-256 hex digest.');
  }
  return cleaned;
}

/** Constant-time comparison of two normalized 64-character lowercase SHA-256 hex fingerprints. */
export function fingerprintsEqual(actualHex: string, expectedHex: string): boolean {
  if (actualHex.length !== 64 || expectedHex.length !== 64) return false;
  return timingSafeEqual(Buffer.from(actualHex, 'hex'), Buffer.from(expectedHex, 'hex'));
}

/** Computes the lowercase 64-char SHA-256 hex fingerprint of a DER-encoded X.509 certificate. */
export function certDerFingerprintSha256(der: Buffer | Uint8Array): string {
  return createHash('sha256').update(der).digest('hex');
}

/** Computes the lowercase 64-char SHA-256 hex fingerprint of a PEM-encoded X.509 certificate. */
export function certPemFingerprintSha256(pem: string): string {
  const x509 = new X509Certificate(pem);
  return certDerFingerprintSha256(x509.raw);
}

// --- Minimal RFC 5280 ASN.1 DER encoder for self-signed X.509 v3 ECDSA P-256 server certificates ---

function derLength(length: number): Buffer {
  if (length < 0x80) return Buffer.from([length]);
  const bytes: number[] = [];
  let n = length;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLength(content.length), content]);
}

function derSequence(items: Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items));
}

function derSet(items: Buffer[]): Buffer {
  return derTag(0x31, Buffer.concat(items));
}

function derExplicit(contextTag: number, content: Buffer): Buffer {
  return derTag(0xa0 | contextTag, content);
}

function derInteger(bytes: Buffer): Buffer {
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0) start += 1;
  const trimmed = bytes.subarray(start);
  const content = (trimmed[0]! & 0x80) !== 0 ? Buffer.concat([Buffer.from([0x00]), trimmed]) : trimmed;
  return derTag(0x02, content);
}

function derBitString(bytes: Buffer, unusedBits = 0): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([unusedBits]), bytes]));
}

function derOctetString(bytes: Buffer): Buffer {
  return derTag(0x04, bytes);
}

function derBoolean(value: boolean): Buffer {
  return derTag(0x01, Buffer.from([value ? 0xff : 0x00]));
}

function derUtf8String(value: string): Buffer {
  return derTag(0x0c, Buffer.from(value, 'utf8'));
}

function derOid(oid: string): Buffer {
  const parts = oid.split('.').map(Number);
  const out: number[] = [parts[0]! * 40 + parts[1]!];
  for (let i = 2; i < parts.length; i += 1) {
    let value = parts[i]!;
    const encoded: number[] = [value & 0x7f];
    value >>= 7;
    while (value > 0) {
      encoded.unshift((value & 0x7f) | 0x80);
      value >>= 7;
    }
    out.push(...encoded);
  }
  return derTag(0x06, Buffer.from(out));
}

function derTime(date: Date): Buffer {
  const pad = (n: number, len = 2) => String(n).padStart(len, '0');
  const year = date.getUTCFullYear();
  const rest = `${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  if (year >= 1950 && year < 2050) {
    return derTag(0x17, Buffer.from(`${pad(year % 100)}${rest}`, 'ascii'));
  }
  return derTag(0x18, Buffer.from(`${pad(year, 4)}${rest}`, 'ascii'));
}

function derExtension(oid: string, critical: boolean, value: Buffer): Buffer {
  const parts: Buffer[] = [derOid(oid)];
  if (critical) parts.push(derBoolean(true));
  parts.push(derOctetString(value));
  return derSequence(parts);
}

function toPem(label: string, der: Buffer): string {
  const b64 = der.toString('base64');
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 64) lines.push(b64.slice(i, i + 64));
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

/**
 * Generates a self-signed X.509 v3 ECDSA P-256 TLS server certificate using pure Node.js `node:crypto`
 * (no external `openssl` binary or third-party dependencies).
 */
export function generateSelfSignedCert(now: Date = new Date()): CenterTlsMaterial {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;

  // Positive 16-byte serial number per RFC 5280 §4.1.2.2.
  const serialBytes = randomBytes(16);
  serialBytes[0] = (serialBytes[0]! & 0x7f) || 1;

  // ecdsa-with-SHA256 (1.2.840.10045.4.3.2), parameters omitted per RFC 5758 §3.2.
  const ecdsaWithSha256 = derSequence([derOid('1.2.840.10045.4.3.2')]);
  const commonName = derSequence([
    derSet([derSequence([derOid('2.5.4.3'), derUtf8String(CERT_COMMON_NAME)])]),
  ]);

  const notBefore = new Date(now.getTime() - CLOCK_SKEW_MS);
  const notAfter = new Date(now.getTime() + CERT_VALIDITY_DAYS * 24 * 60 * 60 * 1000);
  const validity = derSequence([derTime(notBefore), derTime(notAfter)]);

  const extensions = derExplicit(3, derSequence([
    // basicConstraints: cA = FALSE
    derExtension('2.5.29.19', true, derSequence([])),
    // keyUsage: digitalSignature (bit 0)
    derExtension('2.5.29.15', true, derBitString(Buffer.from([0x80]), 7)),
    // extKeyUsage: id-kp-serverAuth (1.3.6.1.5.5.7.3.1)
    derExtension('2.5.29.37', false, derSequence([derOid('1.3.6.1.5.5.7.3.1')])),
  ]));

  const tbsCertificate = derSequence([
    derExplicit(0, derInteger(Buffer.from([0x02]))), // X.509 v3
    derInteger(serialBytes),
    ecdsaWithSha256,
    commonName, // issuer
    validity,
    commonName, // subject
    spkiDer,
    extensions,
  ]);

  const signature = sign('sha256', tbsCertificate, privateKey);
  const certDer = derSequence([tbsCertificate, ecdsaWithSha256, derBitString(signature)]);
  const certPem = toPem('CERTIFICATE', certDer);

  const parsed = new X509Certificate(certPem);
  if (!parsed.verify(publicKey) || !parsed.checkPrivateKey(privateKey)) {
    throw new Error('Generated self-signed TLS certificate failed verification.');
  }

  return {
    key: keyPem,
    cert: certPem,
    fingerprintSha256: certDerFingerprintSha256(parsed.raw),
  };
}

function writeFileSecure(path: string, content: string): void {
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, content, { mode: 0o600 });
  renameSync(tmp, path);
  try { chmodSync(path, 0o600); } catch { /* ignore on platforms without POSIX mode bits */ }
}

/**
 * Loads an existing valid center TLS certificate from `<configDir>/tls/` or generates and persists a new one
 * (with `0700` directory and `0600` file permissions).
 */
export function ensureCenterTls(configDir: string, now: Date = new Date()): CenterTlsMaterial {
  const tlsDir = join(configDir, 'tls');
  const keyPath = join(tlsDir, 'key.pem');
  const certPath = join(tlsDir, 'cert.pem');

  if (existsSync(keyPath) && existsSync(certPath)) {
    try {
      const key = readFileSync(keyPath, 'utf8');
      const cert = readFileSync(certPath, 'utf8');
      const x509 = new X509Certificate(cert);
      const privateKey = createPrivateKey(key);
      const expiresAt = Date.parse(x509.validTo);
      if (x509.checkPrivateKey(privateKey) && Number.isFinite(expiresAt) && expiresAt - now.getTime() > CERT_RENEW_THRESHOLD_MS) {
        return { key, cert, fingerprintSha256: certDerFingerprintSha256(x509.raw) };
      }
    } catch {
      // Regenerate corrupted or mismatched TLS files below.
    }
  }

  mkdirSync(tlsDir, { recursive: true, mode: 0o700 });
  const generated = generateSelfSignedCert(now);
  writeFileSecure(keyPath, generated.key);
  writeFileSecure(certPath, generated.cert);
  return generated;
}
