import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { OnboardingStore } from '../server/onboarding.ts';
import {
  applyOnboarding, classifyInstall, finishSetupLine, initialOnboarding, OFFER_MS, offerVisible,
  onboardingView, setupEntryState, setupOwner, setupPopup, setupSteps, shouldAutoEnablePaseoTools, shownStep,
} from '../shared/onboarding.ts';
import {
  clearSetupClosed, isSetupClosed, markSetupClosed,
} from '../client/setup-coordinator.ts';
import {
  categoryScreenId, readCategory, readOpen,
  resolveSettingsCategory, SETTINGS_CATEGORIES, writeCategory, writeOpen, type KeyValue,
} from '../shared/settings-nav.ts';

function memoryStore(): KeyValue {
  const map = new Map<string, string>();
  return {
    get: (k) => map.get(k) ?? null,
    set: (k, v) => {
      if (v === '') map.delete(k);
      else map.set(k, v);
    },
  };
}

describe('onboarding state machine & install classification', () => {
  it('branches setup steps adaptively for Host Mode vs Client Mode and resolves mode switches cleanly', () => {
    expect(setupSteps('host')).toEqual(['welcome', 'mode', 'sources', 'models', 'tour']);
    expect(setupSteps('client')).toEqual(['welcome', 'mode', 'pair', 'tour']);
    expect(shownStep('sources', setupSteps('client'))).toBe('pair');
    expect(shownStep('models', setupSteps('client'))).toBe('tour');
    expect(shownStep('pair', setupSteps('host'))).toBe('models');
    expect(shownStep('mode', setupSteps('host'))).toBe('mode');
  });

  it('classifies fresh vs existing installs accurately so existing installs are never ambushed', () => {
    expect(classifyInstall({ hasRemoteCenter: false, hasSelectedHosts: false, hasDatabase: false })).toBe('fresh');
    expect(classifyInstall({ hasRemoteCenter: true, hasSelectedHosts: false, hasDatabase: false })).toBe('existing');
    expect(classifyInstall({ hasRemoteCenter: false, hasSelectedHosts: true, hasDatabase: false })).toBe('existing');
    expect(classifyInstall({ hasRemoteCenter: false, hasSelectedHosts: false, hasDatabase: true })).toBe('existing');

    const t0 = new Date('2026-12-04T00:00:00Z');
    const fresh = initialOnboarding('fresh', t0);
    expect(onboardingView(fresh, t0.getTime())).toMatchObject({ install: 'fresh', status: 'new', step: 'welcome', show: true, offer: false });

    const existing = initialOnboarding('existing', t0);
    expect(onboardingView(existing, t0.getTime())).toMatchObject({ install: 'existing', status: 'idle', step: 'welcome', show: false, offer: true });
    expect(offerVisible({ ...existing, offeredAt: t0.toISOString() }, t0.getTime() + OFFER_MS - 1)).toBe(true);
    expect(offerVisible({ ...existing, offeredAt: t0.toISOString() }, t0.getTime() + OFFER_MS + 1)).toBe(false);
  });

  it('advances, finishes, skips, restarts, and dismisses offers through pure transitions', () => {
    const t0 = new Date('2026-12-04T00:00:00Z');
    const t1 = new Date('2026-12-04T00:05:00Z');
    const t2 = new Date('2026-12-04T00:10:00Z');

    let file = initialOnboarding('fresh', t0);
    file = applyOnboarding(file, 'step', 'sources', t1);
    expect(file.status).toBe('active');
    expect(file.step).toBe('sources');

    const viewMid = onboardingView(file, t1.getTime());
    expect(setupPopup({ view: viewMid, closed: false, done: false })).toBe('open');
    expect(setupPopup({ view: viewMid, closed: true, done: false })).toBe('closed');
    expect(finishSetupLine(viewMid, true)).toEqual({ step: 'sources' });
    expect(finishSetupLine(viewMid, false)).toBeNull();
    expect(setupEntryState(viewMid, 'host')).toEqual({
      kind: 'in_progress', resume: true, step: 'sources', stepNumber: 2, totalSteps: 4,
    });

    file = applyOnboarding(file, 'finish', null, t2);
    expect(file.status).toBe('done');
    expect(file.settledAt).toBe(t2.toISOString());
    const viewDone = onboardingView(file, t2.getTime());
    expect(viewDone.show).toBe(false);
    expect(setupPopup({ view: viewDone, closed: false, done: true })).toBe('open');
    expect(setupPopup({ view: viewDone, closed: false, done: false })).toBe('none');
    expect(setupEntryState(viewDone, 'host').kind).toBe('done');

    file = applyOnboarding(file, 'restart', null, t2);
    expect(file.status).toBe('active');
    expect(file.step).toBe('welcome');

    file = applyOnboarding(file, 'skip', null, t2);
    expect(file.status).toBe('skipped');
    expect(setupEntryState(onboardingView(file, t2.getTime()), 'client')).toEqual({
      kind: 'skipped', resume: false, step: 'welcome', stepNumber: 1, totalSteps: 3,
    });

    expect(setupOwner(null, 'home')).toBe('home');
    expect(setupOwner('home', 'settings')).toBe('home');
  });

  it('auto-enables Paseo tools during Host Mode setup only when default-on toggle stays checked and host is disabled or pending', () => {
    expect(shouldAutoEnablePaseoTools({ mode: 'host', autoEnable: true, status: 'disabled' })).toBe(true);
    expect(shouldAutoEnablePaseoTools({ mode: 'host', autoEnable: true, status: undefined })).toBe(true);
    expect(shouldAutoEnablePaseoTools({ mode: 'host', autoEnable: true, status: 'enabled' })).toBe(false);
    expect(shouldAutoEnablePaseoTools({ mode: 'host', autoEnable: true, status: 'mcp_disabled' })).toBe(false);
    expect(shouldAutoEnablePaseoTools({ mode: 'host', autoEnable: true, status: 'unavailable' })).toBe(false);
    expect(shouldAutoEnablePaseoTools({ mode: 'host', autoEnable: false, status: 'disabled' })).toBe(false);
    expect(shouldAutoEnablePaseoTools({ mode: 'client', autoEnable: true, status: 'disabled' })).toBe(false);
  });
});

describe('OnboardingStore persistence', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('persists onboarding.json atomically and remembers steps across reloads', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sw-onboarding-'));
    dirs.push(dir);
    let now = new Date('2026-12-04T01:00:00Z');

    const store1 = new OnboardingStore(dir, () => now);
    store1.init('fresh');
    expect(await store1.view()).toMatchObject({ install: 'fresh', status: 'new', step: 'welcome', show: true });

    await store1.act('step', 'models');
    const savedRaw = JSON.parse(readFileSync(join(dir, 'onboarding.json'), 'utf8')) as { status: string; step: string };
    expect(savedRaw.status).toBe('active');
    expect(savedRaw.step).toBe('models');

    // Reloading on the same state directory resumes where the user left off and does not overwrite install kind.
    const store2 = new OnboardingStore(dir, () => now);
    store2.init('existing');
    expect(await store2.view()).toMatchObject({ install: 'fresh', status: 'active', step: 'models', show: true });

    await store2.act('finish');
    expect(await store2.view()).toMatchObject({ status: 'done', show: false, offer: false });

    // Existing install starts idle and records offeredAt on first view, expiring after 24h.
    const dir2 = mkdtempSync(join(tmpdir(), 'sw-onboarding-existing-'));
    dirs.push(dir2);
    const existingStore = new OnboardingStore(dir2, () => now);
    existingStore.init('existing');
    expect(await existingStore.view()).toMatchObject({ install: 'existing', status: 'idle', show: false, offer: true });
    now = new Date(now.getTime() + OFFER_MS + 1000);
    expect(await existingStore.view()).toMatchObject({ install: 'existing', status: 'idle', show: false, offer: false });

    // Corrupted onboarding.json falls back safely without forcing a popup.
    const dir3 = mkdtempSync(join(tmpdir(), 'sw-onboarding-corrupt-'));
    dirs.push(dir3);
    writeFileSync(join(dir3, 'onboarding.json'), '{not-json');
    const corruptStore = new OnboardingStore(dir3, () => now);
    expect(await corruptStore.view()).toMatchObject({ status: 'done', show: false, offer: false });
  });
});

describe('settings navigation & device storage', () => {
  it('maps native categories with collection kept for General and remembers folds & closed setup per device', () => {
    expect(SETTINGS_CATEGORIES.map(c => c.id)).toEqual(['general', 'sources', 'projects', 'models', 'system']);
    expect(categoryScreenId('general')).toBe('collection');
    expect(categoryScreenId('models')).toBe('models');

    expect(resolveSettingsCategory()).toBe('general');
    expect(resolveSettingsCategory('collection')).toBe('general');
    expect(resolveSettingsCategory('Version')).toBe('general');
    expect(resolveSettingsCategory('Connection')).toBe('general');
    expect(resolveSettingsCategory('MODELS')).toBe('models');
    expect(resolveSettingsCategory('sources')).toBe('sources');
    expect(resolveSettingsCategory('unknown')).toBe('general');

    const store = memoryStore();
    expect(readCategory(store)).toBe('general');
    writeCategory('models', store);
    expect(readCategory(store)).toBe('models');

    expect(readOpen('general.release-notes', false, store)).toBe(false);
    writeOpen('general.release-notes', true, store);
    expect(readOpen('general.release-notes', false, store)).toBe(true);

    expect(isSetupClosed(store)).toBe(false);
    markSetupClosed(store);
    expect(isSetupClosed(store)).toBe(true);
    clearSetupClosed(store);
    expect(isSetupClosed(store)).toBe(false);
  });
});
