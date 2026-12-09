import { defineRpc } from '@getpaseo/plugin';
import { z } from 'zod';

import type { PaseoToolsStatus } from './models.ts';

/**
 * Getting started state machine for Session Weaver, adapted from Follow-up's onboarding model.
 * Pure and deterministic so install classification, adaptive mode branching, resume, and popup
 * gating are directly unit-testable without rendering.
 *
 * Every configuration change in the wizard writes directly through Session Weaver's real settings
 * and RPCs (`collection`, `center.remote`, `models.settings`, `models.worker-check`); this store
 * persists only wizard progress in `<stateRoot>/onboarding.json`.
 */

export const ONBOARDING_STEPS = ['welcome', 'mode', 'sources', 'pair', 'models', 'tour'] as const;
export type OnboardingStep = (typeof ONBOARDING_STEPS)[number];
export const isOnboardingStep = (value: unknown): value is OnboardingStep =>
  typeof value === 'string' && (ONBOARDING_STEPS as readonly string[]).includes(value);

export type SetupMode = 'host' | 'client';

/**
 * Adaptive steps for the chosen operating mode:
 * - Host Mode: Welcome → Operating Mode → Collection Hosts → Analysis Models → Tour
 * - Client Mode: Welcome → Operating Mode → Connect to Host Center → Tour
 */
export function setupSteps(mode: SetupMode): OnboardingStep[] {
  return mode === 'client'
    ? ['welcome', 'mode', 'pair', 'tour']
    : ['welcome', 'mode', 'sources', 'models', 'tour'];
}

/** Resolves a saved step against the active step list so mode switches land on the next valid step. */
export function shownStep(step: OnboardingStep, steps: readonly OnboardingStep[]): OnboardingStep {
  if (steps.includes(step)) return step;
  const at = ONBOARDING_STEPS.indexOf(step);
  return steps.find(candidate => ONBOARDING_STEPS.indexOf(candidate) > at) ?? steps.at(-1) ?? step;
}

export const INSTALL_KINDS = ['fresh', 'existing'] as const;
export type InstallKind = (typeof INSTALL_KINDS)[number];

/**
 * - `new`: fresh install, setup popup opens automatically on Home until completed, skipped, or closed.
 * - `active`: setup in progress (or explicitly restarted via "Set up again").
 * - `done` / `skipped`: settled; Home renders normally.
 * - `idle`: existing install prior to onboarding; never forced, may show one quiet dismissible offer.
 */
export const ONBOARDING_STATUSES = ['new', 'active', 'done', 'skipped', 'idle'] as const;
export type OnboardingStatus = (typeof ONBOARDING_STATUSES)[number];

export const ONBOARDING_ACTIONS = ['start', 'step', 'finish', 'skip', 'restart', 'dismiss-offer'] as const;
export type OnboardingAction = (typeof ONBOARDING_ACTIONS)[number];

export const onboardingFileSchema = z.object({
  version: z.literal(1),
  install: z.enum(INSTALL_KINDS),
  status: z.enum(ONBOARDING_STATUSES),
  step: z.enum(ONBOARDING_STEPS).nullable().default(null),
  createdAt: z.string(),
  updatedAt: z.string().nullable().default(null),
  offeredAt: z.string().nullable().default(null),
  offerDismissed: z.boolean().default(false),
  settledAt: z.string().nullable().default(null),
});
export type OnboardingFile = z.infer<typeof onboardingFileSchema>;

export const onboardingViewSchema = z.object({
  install: z.enum(INSTALL_KINDS),
  status: z.enum(ONBOARDING_STATUSES),
  step: z.enum(ONBOARDING_STEPS),
  show: z.boolean(),
  offer: z.boolean(),
});
export type OnboardingView = z.infer<typeof onboardingViewSchema>;

export const onboardingStatus = defineRpc({
  name: 'onboarding.status',
  input: z.object({}),
  output: onboardingViewSchema,
});

export const onboardingAct = defineRpc({
  name: 'onboarding.act',
  input: z.object({
    action: z.enum(ONBOARDING_ACTIONS),
    step: z.enum(ONBOARDING_STEPS).optional(),
  }),
  output: onboardingViewSchema,
});

export function classifyInstall(signals: {
  hasRemoteCenter: boolean;
  hasSelectedHosts: boolean;
  hasDatabase: boolean;
}): InstallKind {
  return signals.hasRemoteCenter || signals.hasSelectedHosts || signals.hasDatabase ? 'existing' : 'fresh';
}

export function initialOnboarding(install: InstallKind, now: Date): OnboardingFile {
  return {
    version: 1,
    install,
    status: install === 'fresh' ? 'new' : 'idle',
    step: null,
    createdAt: now.toISOString(),
    updatedAt: null,
    offeredAt: null,
    offerDismissed: false,
    settledAt: null,
  };
}

export const OFFER_MS = 24 * 3600_000;

export function offerVisible(file: OnboardingFile, nowMs: number): boolean {
  if (file.install !== 'existing' || file.status !== 'idle' || file.offerDismissed) return false;
  return !file.offeredAt || nowMs - Date.parse(file.offeredAt) < OFFER_MS;
}

export function onboardingView(file: OnboardingFile, nowMs: number): OnboardingView {
  return {
    install: file.install,
    status: file.status,
    step: file.step ?? 'welcome',
    show: file.status === 'new' || file.status === 'active',
    offer: offerVisible(file, nowMs),
  };
}

export function applyOnboarding(
  file: OnboardingFile,
  action: OnboardingAction,
  step: OnboardingStep | null,
  now: Date,
): OnboardingFile {
  const at = now.toISOString();
  const next = { ...file, updatedAt: at };
  switch (action) {
    case 'start':
      return { ...next, status: 'active', step: file.status === 'active' ? (file.step ?? 'welcome') : 'welcome' };
    case 'step':
      return {
        ...next,
        status: file.status === 'new' || file.status === 'idle' ? 'active' : file.status,
        step: step ?? file.step,
      };
    case 'finish':
      return { ...next, status: 'done', offerDismissed: true, settledAt: file.settledAt ?? at };
    case 'skip':
      return { ...next, status: 'skipped', offerDismissed: true, settledAt: file.settledAt ?? at };
    case 'restart':
      return { ...next, status: 'active', step: 'welcome', offerDismissed: true };
    case 'dismiss-offer':
      return { ...next, offerDismissed: true };
  }
}

/** Device-local storage key set when the user closes the popup with X without skipping. */
export const SETUP_CLOSED_KEY = 'session-weaver.setup.closed';

export type SetupPopupState = 'open' | 'closed' | 'none';

export function setupPopup(input: {
  view: OnboardingView | undefined;
  closed: boolean;
  done: boolean;
  forced?: boolean;
}): SetupPopupState {
  if (input.done || input.forced) return 'open';
  if (!input.view?.show) return 'none';
  return input.closed ? 'closed' : 'open';
}

/** Quiet one-line resume bar on Home while Close has put the popup away on this device. */
export function finishSetupLine(
  view: OnboardingView | undefined,
  closed: boolean,
): { step: OnboardingStep } | null {
  return setupPopup({ view, closed, done: false }) === 'closed' ? { step: view!.step } : null;
}

/** Single popup owner per app session so Home and Settings never stack two dialogs. */
export const setupOwner = (owner: string | null, surface: string): string => owner ?? surface;

export type SetupEntryKind = 'in_progress' | 'done' | 'skipped' | 'idle';

export type SetupEntrySummary = {
  kind: SetupEntryKind;
  resume: boolean;
  step: OnboardingStep;
  stepNumber: number;
  totalSteps: number;
};

/** Computes Settings → General → Setup status from the onboarding view and active mode. */
export function setupEntryState(
  view: Pick<OnboardingView, 'status' | 'step'> | null | undefined,
  mode: SetupMode = 'host',
): SetupEntrySummary {
  const steps = setupSteps(mode);
  const numbered = steps.filter(s => s !== 'welcome');
  const step = view ? shownStep(view.step, steps) : 'welcome';
  const rawIndex = step === 'welcome' ? -1 : numbered.indexOf(step);
  const stepNumber = rawIndex >= 0 ? rawIndex + 1 : 1;
  const totalSteps = numbered.length;
  switch (view?.status) {
    case 'new':
    case 'active':
      return { kind: 'in_progress', resume: true, step, stepNumber, totalSteps };
    case 'done':
      return { kind: 'done', resume: false, step, stepNumber, totalSteps };
    case 'skipped':
      return { kind: 'skipped', resume: false, step, stepNumber, totalSteps };
    default:
      return { kind: 'idle', resume: false, step, stepNumber, totalSteps };
  }
}

/**
 * Decides whether completing the Models step or finishing Host Mode setup should automatically enable
 * Paseo agent tools on the local daemon. Checked by default in Host Mode, skipped in Client Mode or
 * when already enabled / blocked by static `daemon.mcp.enabled: false` / opted out by the user.
 */
export function shouldAutoEnablePaseoTools(input: {
  mode: SetupMode;
  autoEnable: boolean;
  status?: PaseoToolsStatus;
}): boolean {
  if (input.mode !== 'host' || !input.autoEnable) return false;
  return input.status === undefined || input.status === 'disabled';
}
