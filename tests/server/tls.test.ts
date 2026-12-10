import { X509Certificate, createPrivateKey, createPublicKey } from 'node:crypto';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  certDerFingerprintSha256,
  certPemFingerprintSha256,
  ensureCenterTls,
  fingerprintsEqual,
  generateSelfSignedCert,
  normalizeCertFingerprint,
} from '../../src/server/tls.ts';

describe('center TLS certificate generation and persistence', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('generates a valid self-signed ECDSA P-256 X.509 v3 certificate verifiable by OpenSSL', () => {
    const now = new Date('2026-12-10T12:00:00Z');
    const generated = generateSelfSignedCert(now);

    const x509 = new X509Certificate(generated.cert);
    const privateKey = createPrivateKey(generated.key);
    const publicKey = createPublicKey(privateKey);

    expect(x509.verify(publicKey)).toBe(true);
    expect(x509.checkPrivateKey(privateKey)).toBe(true);
    expect(x509.subject).toContain('CN=Session Weaver Center');
    expect(x509.issuer).toBe(x509.subject);
    expect(generated.fingerprintSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(certPemFingerprintSha256(generated.cert)).toBe(generated.fingerprintSha256);
    expect(certDerFingerprintSha256(x509.raw)).toBe(generated.fingerprintSha256);
    expect(new Date(x509.validTo).getUTCFullYear()).toBe(2036);
  });

  it('persists tls/{key,cert}.pem with 0600 permissions, reuses valid certs, and regenerates corrupt or expiring certs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sw-tls-'));
    dirs.push(dir);
    const now = new Date('2026-12-10T12:00:00Z');

    const first = ensureCenterTls(dir, now);
    const keyPath = join(dir, 'tls', 'key.pem');
    const certPath = join(dir, 'tls', 'cert.pem');
    if (process.platform !== 'win32') {
      expect(statSync(join(dir, 'tls')).mode & 0o777).toBe(0o700);
      expect(statSync(keyPath).mode & 0o777).toBe(0o600);
      expect(statSync(certPath).mode & 0o777).toBe(0o600);
    }

    // Reuses the exact same key/cert while well within validity window
    const reused = ensureCenterTls(dir, new Date('2027-01-15T12:00:00Z'));
    expect(reused.fingerprintSha256).toBe(first.fingerprintSha256);
    expect(reused.cert).toBe(first.cert);
    expect(reused.key).toBe(first.key);

    // Regenerates when within 30 days of expiry
    const nearExpiry = new Date('2036-11-25T12:00:00Z');
    const rotated = ensureCenterTls(dir, nearExpiry);
    expect(rotated.fingerprintSha256).not.toBe(first.fingerprintSha256);
    expect(new X509Certificate(rotated.cert).checkPrivateKey(createPrivateKey(rotated.key))).toBe(true);

    // Regenerates if cert/key on disk is corrupted
    writeFileSync(certPath, 'corrupt-pem', 'utf8');
    const recovered = ensureCenterTls(dir, now);
    expect(recovered.fingerprintSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(new X509Certificate(recovered.cert).checkPrivateKey(createPrivateKey(recovered.key))).toBe(true);
  });

  it('normalizes and compares SHA-256 fingerprints cleanly', () => {
    const hex = 'a1'.repeat(32);
    const colonUpper = hex.toUpperCase().match(/.{2}/g)!.join(':');

    expect(normalizeCertFingerprint(undefined)).toBeUndefined();
    expect(normalizeCertFingerprint('   ')).toBeUndefined();
    expect(normalizeCertFingerprint(hex)).toBe(hex);
    expect(normalizeCertFingerprint(`sha256:${colonUpper}`)).toBe(hex);
    expect(normalizeCertFingerprint(`SHA256:${hex.slice(0, 32)} ${hex.slice(32)}`)).toBe(hex);
    expect(() => normalizeCertFingerprint('not-a-digest')).toThrow(/64-character SHA-256/);
    expect(() => normalizeCertFingerprint('a1'.repeat(31))).toThrow(/64-character SHA-256/);

    expect(fingerprintsEqual(hex, hex)).toBe(true);
    expect(fingerprintsEqual(hex, 'b2'.repeat(32))).toBe(false);
    expect(fingerprintsEqual(hex, 'short')).toBe(false);
  });
});
