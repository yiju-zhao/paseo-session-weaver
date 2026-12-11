import {
  useComposers, useRpc,
  type PluginButton, type PluginButtonRegistration, type PluginClientContext, type PluginComposer,
} from '@getpaseo/plugin/client';
import { useQueryClient } from '@tanstack/react-query';
import {
  Component, createElement, useEffect, useMemo, useRef, useState, useSyncExternalStore,
  type ReactElement, type ReactNode, type RefObject,
} from 'react';
import { Platform } from 'react-native';

import { baseRecord } from '../../shared/base.ts';
import { BASE_QUERY_PREFIX } from '../center-state.ts';

import { recordRoute } from './address.ts';
import { useBase } from './data.ts';
import type { RoadmapChildKind, SessionMap } from './session-map-model.ts';

// Platform seam bridging Session Map to Paseo's live workspace agents and (on web) the adjacent chat DOM.
// Pure anchor matching and agent tracking sit beside a ChatDomAdapter port with two concrete implementations:
// a browser adapter guarded by `Platform.OS === 'web'` and a clean no-op adapter for native React Native.

export const CHAT_SCROLL_SELECTOR = '[data-testid="agent-chat-scroll"]';
const OLDER_SLOT_SELECTOR = '[data-testid="older-history-slot"]';
const OLDER_SPINNER_SELECTOR = '[data-testid="load-older-history-spinner"]';
const IGNORED_SELECTOR = 'input, textarea, svg, script, style, [aria-hidden="true"]';
const BLOCK_SELECTOR = 'div, p, li, td, th, pre, h1, h2, h3, h4, h5, h6, blockquote';
const LOAD_EARLIER_PATTERN = /^(?:load|show)\s+(?:earlier|older|more|previous)|retry|加载更早|显示更早|重试/i;
const SUBAGENT_CALLBACK_PATTERN = /^agent\s+[0-9a-f-]{8,}\b.*\bfinished\.?$/i;
const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/;

// DOM NodeFilter.SHOW_TEXT per DOM Level 2 Traversal spec; avoids touching global NodeFilter outside browser web.
const SHOW_TEXT_NODE_FILTER = 4;

const STRONG_MIN_WEIGHT = 14;
const WEAK_MIN_CHARS = 3;
const DIRECT_MIN_COMPACT_CHARS = 2;
const TOOL_MIN_COMPACT_CHARS = 10;
const SUMMARY_MIN_COMPACT_CHARS = 8;
const MAX_NEEDLE_CHARS = 64;
const SHORT_SLICE_CHARS = 30;
const SHORT_SLICE_GAP_CHARS = 10;
const MAX_LINES_PER_ITEM = 6;
const MIN_URL_AGENT_ID_CHARS = 4;

const RIGHT_PANE_SCORE_PENALTY_PX = 40;
const MIN_SCROLL_OVERFLOW_PX = 4;
const CHILD_SCROLL_OVERFLOW_MARGIN_PX = 8;
const UPWARD_WHEEL_DELTA_Y = -120;
const SCROLL_TOP_EPSILON_PX = 0.5;
const FOLLOW_DETACH_MARGIN_PX = 32;
const HIGHLIGHT_DURATION_MS = 1600;
const OLDER_BUTTON_MAX_TOP_OFFSET_PX = 200;
const FINGERPRINT_PREFIX_CHARS = 36;
const MAX_LOAD_PAGES = 25;
const MAX_LOCAL_SWEEP_STEPS = 48;
// Stop local sweeps just above Paseo's HISTORY_START_THRESHOLD_PX (96px) so requestOlderPage owns prevHeight capture.
const HISTORY_SWEEP_STOP_PX = 104;
const MIN_SWEEP_STEP_PX = 220;
const SWEEP_VIEWPORT_RATIO = 0.85;
const SWEEP_SETTLE_MS = 24;
const PAGE_POLL_INTERVAL_MS = 60;
const PAGE_SETTLE_MS = 40;
const MIN_HEIGHT_GROWTH_PX = 20;
const ANCHOR_SHIFT_MIN_TOP_PX = 40;
const SPINNER_RETRY_MIN_ELAPSED_MS = 300;
const NUDGE_ELAPSED_MS = 280;
const NUDGE_MIN_OVERFLOW_PX = 80;
const NUDGE_SCROLL_TOP_PX = 120;
const SPINNER_APPEAR_WAIT_MS = 650;
const SPINNER_LOAD_TIMEOUT_MS = 8000;
const MIN_PAGINATABLE_SCROLL_PX = 10;
const PROBE_MIN_VIEWPORT_MULTIPLE = 1.5;
const PROBE_SETTLE_MS = 40;
const TOP_SETTLE_MS = 30;
const DOWNWARD_SWEEP_MARGIN_RATIO = 0.5;
const FRAME_FALLBACK_MS = 20;

const LOCATING_BANNER_DELAY_MS = 250;
const LOCATED_BADGE_MS = 1600;

const NOOP = (): void => {};

export type TurnRecordItem = {
  kind: string;
  text: string;
  tool?: { name: string; input: string } | null;
};

export type TurnAnchor = {
  normalized: string;
  compact: string;
  strong: boolean;
  source: 'user' | 'assistant' | 'tool' | 'summary';
};

export type TurnJumpOutcome =
  | { status: 'jumped'; matchedText: string }
  | { status: 'not_found'; reason: 'no_chat' | 'no_record' | 'not_in_chat' }
  | { status: 'aborted' };

/** Information weight of a compact needle: CJK ideographs count as 2 units so concise 7+ char prompts stay strong. */
export function effectiveAnchorWeight(compact: string): number {
  let weight = 0;
  for (const ch of compact) weight += CJK_RE.test(ch) ? 2 : 1;
  return weight;
}

/** Normalises text from stored Markdown or rendered DOM into a common lowercase form for substring matching. */
export function normalizeForMatch(raw: string): string {
  return raw
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** Whitespace-stripped lowercase form used as a secondary check when inline spans alter spacing around CJK/code. */
export function compactForMatch(normalized: string): string {
  return normalized.replace(/\s+/g, '');
}

/** Strips Markdown syntax and bare URLs (which chat renderers may replace with title chips) from one line. */
function cleanMarkdownLine(line: string): string[] {
  const trimmed = line.trim();
  if (trimmed === '' || /^```/.test(trimmed) || /^[-*_]{3,}$/.test(trimmed) || /^<\/?[a-zA-Z][\w-]*[^>]*>$/.test(trimmed)) {
    return [];
  }
  const stripped = trimmed
    .replace(/^#{1,6}\s+/, '')
    .replace(/^>+\s*/, '')
    .replace(/^(?:[-*+]|\d+[.)])\s+/, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[`*~]+/g, '')
    .replace(/(^|[\s([{"'])_+|_+(?=$|[\s.,;:!?)\]}"'])/g, '$1')
    .replace(/<\/?[a-zA-Z][\w-]*[^>]*>/g, ' ');

  const withoutUrls = stripped.split(/https?:\/\/\S+/g).map(normalizeForMatch).filter((part) => part.length > 0);
  if (withoutUrls.length > 0) return withoutUrls;
  const full = normalizeForMatch(stripped);
  return full.length > 0 ? [full] : [];
}

/** Slices a cleaned line into resilient matching needles (full/leading phrase plus a shorter prefix for long lines). */
function needlesFromLine(cleaned: string): string[] {
  const results: string[] = [];
  if (cleaned.length <= MAX_NEEDLE_CHARS) {
    results.push(cleaned);
    if (cleaned.length > SHORT_SLICE_CHARS + SHORT_SLICE_GAP_CHARS) {
      results.push(cleaned.slice(0, SHORT_SLICE_CHARS).trim());
    }
    return results;
  }
  results.push(cleaned.slice(0, MAX_NEEDLE_CHARS).trim());
  results.push(cleaned.slice(0, SHORT_SLICE_CHARS).trim());
  return results;
}

/**
 * Builds direct item-level anchors from server-extracted `match_texts` (and optional display fallback) so clicking
 * any Level-3 item scrolls straight to that specific prompt, output, tool, subagent, or question.
 */
export function buildDirectAnchors(
  matchTexts: readonly string[],
  source: TurnAnchor['source'] = 'assistant',
  fallbackText?: string,
): TurnAnchor[] {
  const strong: TurnAnchor[] = [];
  const weak: TurnAnchor[] = [];
  const seen = new Set<string>();

  const push = (raw: string, anchorSource: TurnAnchor['source']): void => {
    for (const part of cleanMarkdownLine(raw)) {
      for (const needle of needlesFromLine(part)) {
        const normalized = normalizeForMatch(needle);
        const compact = compactForMatch(normalized);
        if (compact.length < DIRECT_MIN_COMPACT_CHARS || seen.has(compact)) continue;
        seen.add(compact);
        const isStrong = effectiveAnchorWeight(compact) >= STRONG_MIN_WEIGHT;
        (isStrong ? strong : weak).push({ normalized, compact, strong: isStrong, source: anchorSource });
      }
    }
  };

  for (const text of matchTexts) push(text, source);
  if (fallbackText) push(fallbackText, 'summary');
  return [...strong, ...weak];
}

/**
 * Builds prioritised plain-text anchors from a turn's stored items so the live Paseo chat DOM matches reliably
 * across chat renderers. Order: strong user -> strong assistant -> strong callback -> weak user -> weak assistant
 * -> tool inputs -> optional summary fallback.
 */
export function buildTurnAnchors(
  items: readonly TurnRecordItem[],
  fallbackSummary?: string,
  options: { prefer?: 'user' | 'assistant' } = {},
): TurnAnchor[] {
  const strongUser: TurnAnchor[] = [];
  const strongAssistant: TurnAnchor[] = [];
  const strongCallback: TurnAnchor[] = [];
  const weakUser: TurnAnchor[] = [];
  const weakAssistant: TurnAnchor[] = [];
  const toolAnchors: TurnAnchor[] = [];
  const summaryAnchors: TurnAnchor[] = [];
  const seen = new Set<string>();

  const push = (bucket: TurnAnchor[], text: string, source: TurnAnchor['source'], strong: boolean): void => {
    const normalized = normalizeForMatch(text);
    const compact = compactForMatch(normalized);
    if (compact.length < WEAK_MIN_CHARS || seen.has(compact)) return;
    seen.add(compact);
    bucket.push({ normalized, compact, strong, source });
  };

  for (const item of items) {
    if (item.tool) {
      const input = normalizeForMatch(item.tool.input ?? '');
      if (compactForMatch(input).length >= TOOL_MIN_COMPACT_CHARS) {
        for (const needle of needlesFromLine(input)) {
          if (compactForMatch(needle).length >= TOOL_MIN_COMPACT_CHARS) push(toolAnchors, needle, 'tool', false);
        }
      }
      continue;
    }
    if (item.kind !== 'user' && item.kind !== 'assistant') continue;
    const isCallback = item.kind === 'assistant' && SUBAGENT_CALLBACK_PATTERN.test(item.text.trim().split('\n')[0] ?? '');
    const lines = item.text.split(/\r?\n/);
    let lineBudget = MAX_LINES_PER_ITEM;
    for (const rawLine of lines) {
      if (lineBudget <= 0) break;
      const parts = cleanMarkdownLine(rawLine);
      if (parts.length === 0) continue;
      lineBudget -= 1;
      for (const part of parts) {
        for (const needle of needlesFromLine(part)) {
          const isStrong = effectiveAnchorWeight(compactForMatch(needle)) >= STRONG_MIN_WEIGHT;
          if (item.kind === 'user') {
            push(isStrong ? strongUser : weakUser, needle, 'user', isStrong);
          } else if (isCallback) {
            push(isStrong ? strongCallback : weakAssistant, needle, 'assistant', isStrong);
          } else {
            push(isStrong ? strongAssistant : weakAssistant, needle, 'assistant', isStrong);
          }
        }
      }
    }
  }

  if (fallbackSummary) {
    for (const part of cleanMarkdownLine(fallbackSummary)) {
      for (const needle of needlesFromLine(part)) {
        if (compactForMatch(needle).length >= SUMMARY_MIN_COMPACT_CHARS) push(summaryAnchors, needle, 'summary', false);
      }
    }
  }

  if (options.prefer === 'assistant') {
    return [...strongAssistant, ...strongUser, ...strongCallback, ...weakAssistant, ...weakUser, ...toolAnchors, ...summaryAnchors];
  }
  return [...strongUser, ...strongAssistant, ...strongCallback, ...weakUser, ...weakAssistant, ...toolAnchors, ...summaryAnchors];
}

/** Opaque handle to a mounted host view/pill node (native View handle on RN, DOM element on RN Web). */
export type HostViewHandle = object | null;

type ListedAgent = {
  id: string;
  workspaceId?: string | null;
  background?: boolean;
  lastActivityAt?: string | null;
  updatedAt?: string | null;
};

export type WorkspaceAgentInfo = {
  id: string;
  workspaceId: string;
  background?: boolean;
  activityAt?: string | null;
};

/**
 * Tracks all agents per workspace, mounted composer pill anchors, and the last active agent for each workspace so a
 * single Explorer `Session map` panel cleanly follows whichever agent window is active without duplicating tabs.
 */
export type WorkspaceAgentTracker = {
  setAgents(agents: readonly WorkspaceAgentInfo[]): void;
  upsertAgent(agent: WorkspaceAgentInfo): void;
  removeAgent(agentId: string): void;
  agentsIn(workspaceId: string): readonly string[];
  select(workspaceId: string, agentId: string): void;
  setPillElement(workspaceId: string, agentId: string, element: HostViewHandle): void;
  getPillElement(workspaceId: string, agentId: string): HostViewHandle;
  pillElementsIn(workspaceId: string): ReadonlyArray<{ agentId: string; element: HostViewHandle }>;
  /** Notifies subscribers that a mounted pill's visibility changed without replacing its handle. */
  ping(): void;
  resolveActive(workspaceId: string, detectedAgentId?: string | null): string | undefined;
  subscribe(listener: () => void): () => void;
  getVersion(): number;
};

function compareActivityDesc(a: WorkspaceAgentInfo, b: WorkspaceAgentInfo): number {
  const ta = a.activityAt ? Date.parse(a.activityAt) : 0;
  const tb = b.activityAt ? Date.parse(b.activityAt) : 0;
  if (tb !== ta) return tb - ta;
  return a.id.localeCompare(b.id);
}

/** Creates an isolated reactive tracker for workspace agents and the active session inside each workspace. */
export function createWorkspaceAgentTracker(): WorkspaceAgentTracker {
  const agents = new Map<string, WorkspaceAgentInfo>();
  const selected = new Map<string, string>();
  const pillElements = new Map<string, { workspaceId: string; element: object }>();
  const listeners = new Set<() => void>();
  let version = 0;

  const notify = (): void => {
    version += 1;
    for (const listener of [...listeners]) listener();
  };

  const agentsIn = (workspaceId: string): readonly string[] => {
    const inWorkspace: WorkspaceAgentInfo[] = [];
    for (const info of agents.values()) {
      if (info.workspaceId === workspaceId) inWorkspace.push(info);
    }
    const foreground = inWorkspace.filter((info) => !info.background);
    const ordered = (foreground.length > 0 ? foreground : inWorkspace).sort(compareActivityDesc);
    return ordered.map((info) => info.id);
  };

  const pruneStaleSelections = (): void => {
    for (const [workspaceId, agentId] of [...selected.entries()]) {
      const info = agents.get(agentId);
      if (!info || info.workspaceId !== workspaceId) selected.delete(workspaceId);
    }
  };

  return {
    setAgents(list) {
      agents.clear();
      for (const info of list) agents.set(info.id, info);
      pruneStaleSelections();
      notify();
    },
    upsertAgent(info) {
      const prev = agents.get(info.id);
      if (prev && prev.workspaceId !== info.workspaceId && selected.get(prev.workspaceId) === info.id) {
        selected.delete(prev.workspaceId);
      }
      agents.set(info.id, info);
      notify();
    },
    removeAgent(agentId) {
      const prev = agents.get(agentId);
      agents.delete(agentId);
      pillElements.delete(agentId);
      if (prev && selected.get(prev.workspaceId) === agentId) selected.delete(prev.workspaceId);
      notify();
    },
    agentsIn,
    select(workspaceId, agentId) {
      if (selected.get(workspaceId) === agentId) return;
      selected.set(workspaceId, agentId);
      notify();
    },
    setPillElement(workspaceId, agentId, element) {
      if (element === null) {
        if (pillElements.delete(agentId)) notify();
        return;
      }
      const prev = pillElements.get(agentId);
      if (prev && prev.workspaceId === workspaceId && prev.element === element) return;
      pillElements.set(agentId, { workspaceId, element });
      notify();
    },
    getPillElement(workspaceId, agentId) {
      const entry = pillElements.get(agentId);
      return entry && entry.workspaceId === workspaceId ? entry.element : null;
    },
    pillElementsIn(workspaceId) {
      const result: Array<{ agentId: string; element: HostViewHandle }> = [];
      for (const [agentId, entry] of pillElements.entries()) {
        if (entry.workspaceId === workspaceId) {
          result.push({ agentId, element: entry.element });
        }
      }
      return result;
    },
    ping() {
      notify();
    },
    resolveActive(workspaceId, detectedAgentId) {
      const known = agentsIn(workspaceId);
      const knownSet = new Set(known);
      if (detectedAgentId && (knownSet.size === 0 || knownSet.has(detectedAgentId))) {
        return detectedAgentId;
      }
      const explicit = selected.get(workspaceId);
      if (explicit && (knownSet.size === 0 || knownSet.has(explicit))) {
        return explicit;
      }
      return known[0];
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getVersion: () => version,
  };
}

/**
 * Registers `button` on every listed Paseo agent's composer and keeps it synchronized as agents come, move workspace,
 * and go. Optionally feeds live workspace membership into `tracker`. Returns a cleanup that unsubscribes and removes
 * every registered pill.
 */
export function followAgents(
  client: Pick<PluginClientContext, 'paseo' | 'addComposerPill'>,
  id: string,
  button: (agent: { agentId: string; workspaceId: string }) => PluginButton,
  tracker?: Pick<WorkspaceAgentTracker, 'setAgents' | 'upsertAgent' | 'removeAgent'>,
): () => void {
  const pills = new Map<string, { workspaceId: string; registration: PluginButtonRegistration }>();
  const lifetime = new AbortController();
  let unsubscribe: (() => void) | undefined;

  const toInfo = (agent: ListedAgent): WorkspaceAgentInfo | null => (
    agent.workspaceId
      ? {
        id: agent.id,
        workspaceId: agent.workspaceId,
        background: agent.background,
        activityAt: agent.lastActivityAt ?? agent.updatedAt ?? null,
      }
      : null
  );
  const remove = (agentId: string): void => {
    pills.get(agentId)?.registration.remove();
    pills.delete(agentId);
  };
  const add = (agent: ListedAgent): void => {
    const { id: agentId, workspaceId } = agent;
    // Draft agents have no workspace yet, and late messages can arrive after cleanup begins.
    if (!workspaceId || lifetime.signal.aborted || pills.get(agentId)?.workspaceId === workspaceId) return;
    remove(agentId);
    pills.set(agentId, {
      workspaceId,
      registration: client.addComposerPill({ id, workspaceId, agentId, button: button({ agentId, workspaceId }) }),
    });
  };

  void client.paseo.agents.list({ subscribe: {}, signal: lifetime.signal }).then(({ subscription }) => {
    if (lifetime.signal.aborted) return;
    unsubscribe = subscription.subscribe({
      snapshot({ entries }) {
        if (lifetime.signal.aborted) return;
        const listed = new Set(entries.map(({ agent }) => agent.id));
        for (const agentId of [...pills.keys()]) {
          if (!listed.has(agentId)) remove(agentId);
        }
        const infos: WorkspaceAgentInfo[] = [];
        for (const { agent } of entries) {
          add(agent);
          const info = toInfo(agent);
          if (info) infos.push(info);
        }
        tracker?.setAgents(infos);
      },
      update(message) {
        if (lifetime.signal.aborted || message.type !== 'agent_update') return;
        if (message.payload.kind === 'remove') {
          remove(message.payload.agentId);
          tracker?.removeAgent(message.payload.agentId);
        } else {
          add(message.payload.agent);
          const info = toInfo(message.payload.agent);
          if (info) tracker?.upsertAgent(info);
        }
      },
    });
  }).catch((error: unknown) => {
    if (!lifetime.signal.aborted) console.error('Session Weaver could not follow the agent list', error);
  });

  return () => {
    lifetime.abort();
    unsubscribe?.();
    unsubscribe = undefined;
    for (const agentId of [...pills.keys()]) remove(agentId);
  };
}

export type ChatDomRect = {
  readonly top: number;
  readonly bottom: number;
  readonly left: number;
  readonly right: number;
  readonly width: number;
  readonly height: number;
};

export type ChatDomTextNode = {
  readonly nodeValue: string | null;
  readonly parentElement: ChatDomElement | null;
};

export type ChatDomTreeWalker = {
  nextNode(): ChatDomTextNode | null;
};

export type ChatDomElement = {
  readonly isConnected: boolean;
  readonly parentElement: ChatDomElement | null;
  readonly textContent: string | null;
  scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
  getClientRects(): { readonly length: number };
  getBoundingClientRect(): ChatDomRect;
  contains(other: ChatDomElement | null): boolean;
  matches(selector: string): boolean;
  querySelector(selector: string): ChatDomElement | null;
  querySelectorAll(selector: string): ArrayLike<ChatDomElement>;
  closest(selector: string): ChatDomElement | null;
  getAttribute(name: string): string | null;
  click?: () => void;
  scrollIntoView(options?: { behavior?: 'auto' | 'instant' | 'smooth'; block?: 'center' | 'end' | 'nearest' | 'start' }): void;
  animate?: (keyframes: Keyframe[], options?: KeyframeAnimationOptions) => unknown;
};

export type ChatDomDocument = {
  readonly activeElement: ChatDomElement | null;
  querySelectorAll(selector: string): ArrayLike<ChatDomElement>;
  createTreeWalker(root: ChatDomElement, whatToShow: number): ChatDomTreeWalker;
  addEventListener(type: string, listener: () => void, capture?: boolean): void;
  removeEventListener(type: string, listener: () => void, capture?: boolean): void;
};

export type ChatDomEnv = {
  readonly document: ChatDomDocument;
  href(): string;
  getOverflowY(element: ChatDomElement): string;
  dispatchUpwardWheel(element: ChatDomElement): void;
  dispatchScroll(element: ChatDomElement): void;
  observeIntersection(element: ChatDomElement, onChange: (isIntersecting: boolean) => void): () => void;
  subscribeNavigation(listener: () => void): () => void;
  now(): number;
  waitMs(ms: number, signal: AbortSignal): Promise<void>;
  waitFrames(count: number, signal: AbortSignal): Promise<void>;
};

export type JumpToTurnInput = {
  panelElement: HostViewHandle;
  agentAnchorElement?: HostViewHandle;
  anchors: readonly TurnAnchor[];
  turnRatio: number;
  signal: AbortSignal;
  env?: ChatDomEnv;
};

export type ChatDomAdapter = {
  readonly isSupported: boolean;
  detectActiveAgent(
    agentIds: readonly string[],
    pillElements: ReadonlyArray<{ agentId: string; element: HostViewHandle }>,
    panelElement: HostViewHandle,
  ): string | null;
  observePillVisibility(element: HostViewHandle, onChange: () => void): () => void;
  subscribeActiveAgentEvents(onChange: () => void): () => void;
  jumpToTurn(input: JumpToTurnInput): Promise<TurnJumpOutcome>;
};

/** Clean no-op adapter used on native React Native (iOS / Android) where no browser DOM exists. */
export const NATIVE_CHAT_DOM_ADAPTER: ChatDomAdapter = {
  isSupported: false,
  detectActiveAgent: () => null,
  observePillVisibility: () => NOOP,
  subscribeActiveAgentEvents: () => NOOP,
  jumpToTurn: async () => ({ status: 'not_found', reason: 'no_chat' }),
};

function waitTimerMs(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function waitBrowserFrames(count: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  if (Platform.OS !== 'web' || typeof requestAnimationFrame !== 'function') {
    return waitTimerMs(count * FRAME_FALLBACK_MS, signal);
  }
  return new Promise((resolve) => {
    let remaining = count;
    let rafId = 0;
    const onAbort = (): void => {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
      resolve();
    };
    const step = (): void => {
      if (signal.aborted || remaining <= 0) {
        signal.removeEventListener('abort', onAbort);
        resolve();
        return;
      }
      remaining -= 1;
      rafId = requestAnimationFrame(step);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    rafId = requestAnimationFrame(step);
  });
}

function isDomElement(value: HostViewHandle | undefined): value is ChatDomElement {
  return Boolean(
    value &&
    typeof value === 'object' &&
    'getBoundingClientRect' in value &&
    'parentElement' in value,
  );
}

/**
 * Constructs a `ChatDomEnv` backed by the browser's live DOM. Guarded strictly by `Platform.OS === 'web'` so
 * native React Native runtimes never touch browser globals.
 */
function createBrowserDomEnv(): ChatDomEnv | null {
  if (Platform.OS !== 'web' || typeof document === 'undefined') return null;

  const browserDoc: ChatDomDocument = {
    get activeElement(): ChatDomElement | null {
      const active = document.activeElement;
      return isDomElement(active) ? active : null;
    },
    querySelectorAll(selector: string): ArrayLike<ChatDomElement> {
      return document.querySelectorAll<HTMLElement>(selector) as unknown as ArrayLike<ChatDomElement>;
    },
    createTreeWalker(root: ChatDomElement, whatToShow: number): ChatDomTreeWalker {
      const walker = document.createTreeWalker(root as unknown as Node, whatToShow);
      return {
        nextNode(): ChatDomTextNode | null {
          const node = walker.nextNode();
          if (!node) return null;
          const parent = node.parentElement;
          return {
            nodeValue: node.nodeValue,
            parentElement: isDomElement(parent) ? parent : null,
          };
        },
      };
    },
    addEventListener(type: string, listener: () => void, capture?: boolean): void {
      document.addEventListener(type, listener, capture);
    },
    removeEventListener(type: string, listener: () => void, capture?: boolean): void {
      document.removeEventListener(type, listener, capture);
    },
  };

  return {
    document: browserDoc,
    href: () => (typeof window !== 'undefined' && window.location?.href ? window.location.href : ''),
    getOverflowY: (element) => (
      typeof getComputedStyle === 'function'
        ? getComputedStyle(element as unknown as Element).overflowY
        : 'auto'
    ),
    dispatchUpwardWheel: (element) => {
      if (typeof WheelEvent === 'function') {
        (element as unknown as EventTarget).dispatchEvent(
          new WheelEvent('wheel', { deltaY: UPWARD_WHEEL_DELTA_Y, deltaMode: 0, bubbles: true, cancelable: true }),
        );
      }
    },
    dispatchScroll: (element) => {
      if (typeof Event === 'function') {
        (element as unknown as EventTarget).dispatchEvent(new Event('scroll', { bubbles: false }));
      }
    },
    observeIntersection: (element, onChange) => {
      if (typeof IntersectionObserver === 'undefined') return NOOP;
      const observer = new IntersectionObserver((entries) => {
        onChange(entries.some((entry) => entry.isIntersecting));
      });
      observer.observe(element as unknown as Element);
      return () => observer.disconnect();
    },
    subscribeNavigation: (listener) => {
      if (typeof window === 'undefined') return NOOP;
      window.addEventListener('popstate', listener);
      window.addEventListener('hashchange', listener);
      return () => {
        window.removeEventListener('popstate', listener);
        window.removeEventListener('hashchange', listener);
      };
    },
    now: () => Date.now(),
    waitMs: waitTimerMs,
    waitFrames: waitBrowserFrames,
  };
}

function isVisible(element: ChatDomElement): boolean {
  if (element.getClientRects().length === 0) return false;
  const rect = element.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function visibleChats(root: Pick<ChatDomDocument, 'querySelectorAll'>): ChatDomElement[] {
  return Array.from(root.querySelectorAll(CHAT_SCROLL_SELECTOR)).filter(isVisible);
}

/** Finds the nearest pane container holding an agent's composer pill and its single visible chat scroll container. */
function findAgentPane(pillElement: ChatDomElement): { pane: ChatDomElement; chat: ChatDomElement } | null {
  if (!pillElement.isConnected || !isVisible(pillElement)) return null;
  for (let current = pillElement.parentElement; current; current = current.parentElement) {
    const chats = visibleChats(current);
    if (chats.length === 1) return { pane: current, chat: chats[0]! };
    if (chats.length > 1) return null;
  }
  return null;
}

function isOverflowScrollable(element: ChatDomElement, env: ChatDomEnv): boolean {
  const overflowY = env.getOverflowY(element);
  return overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay';
}

/** Returns `chat` itself when scrollable, otherwise its largest scrollable descendant. */
function resolveScrollElement(chat: ChatDomElement, env: ChatDomEnv): ChatDomElement {
  if (chat.scrollHeight > chat.clientHeight + MIN_SCROLL_OVERFLOW_PX && isOverflowScrollable(chat, env)) {
    return chat;
  }
  let best = chat;
  let bestSpan = 0;
  for (const child of Array.from(chat.querySelectorAll('div'))) {
    const span = child.scrollHeight - child.clientHeight;
    if (span > bestSpan + CHILD_SCROLL_OVERFLOW_MARGIN_PX && isVisible(child) && isOverflowScrollable(child, env)) {
      best = child;
      bestSpan = span;
    }
  }
  return best;
}

type TextBlock = {
  element: ChatDomElement;
  normalized: string;
  compact: string;
};

/** Collects visible leaf text blocks in reading order inside `chat`, joining inline spans per block. */
function collectVisibleBlocks(chat: ChatDomElement, env: ChatDomEnv): TextBlock[] {
  const groups = new Map<ChatDomElement, string[]>();
  const visibilityCache = new Map<ChatDomElement, boolean>();
  const walker = env.document.createTreeWalker(chat, SHOW_TEXT_NODE_FILTER);

  const checkVisible = (parent: ChatDomElement): boolean => {
    const cached = visibilityCache.get(parent);
    if (cached !== undefined) return cached;
    const visible = !parent.closest(IGNORED_SELECTOR) && isVisible(parent);
    visibilityCache.set(parent, visible);
    return visible;
  };

  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const parent = node.parentElement;
    if (!parent || !(node.nodeValue ?? '').trim()) continue;
    if (!checkVisible(parent)) continue;
    const block = parent.closest(BLOCK_SELECTOR) ?? chat;
    const parts = groups.get(block) ?? [];
    parts.push(node.nodeValue ?? '');
    groups.set(block, parts);
  }

  const blocks: TextBlock[] = [];
  for (const [element, parts] of groups.entries()) {
    const normalized = normalizeForMatch(parts.join(''));
    if (normalized === '') continue;
    blocks.push({ element, normalized, compact: compactForMatch(normalized) });
  }
  return blocks;
}

/**
 * Finds the visible Paseo `[data-testid="agent-chat-scroll"]` belonging to the active agent pane.
 * Prefers climbing from `agentAnchorElement` so split-pane workspaces target the exact active agent's chat.
 */
export function findChatScrollContainer(
  panelElement: HostViewHandle,
  agentAnchorElement: HostViewHandle | undefined,
  env: ChatDomEnv,
): ChatDomElement | null {
  if (isDomElement(agentAnchorElement)) {
    const exact = findAgentPane(agentAnchorElement);
    if (exact) return exact.chat;
  }

  const panelDom = isDomElement(panelElement) ? panelElement : null;

  const pickClosest = (chats: ChatDomElement[]): ChatDomElement | null => {
    if (chats.length === 0) return null;
    if (chats.length === 1 || !panelDom) return chats[0] ?? null;
    const panelRect = panelDom.getBoundingClientRect();
    let best = chats[0]!;
    let bestScore = Number.POSITIVE_INFINITY;
    for (const chat of chats) {
      const rect = chat.getBoundingClientRect();
      const leftGap = Math.abs(rect.right - panelRect.left);
      const rightGap = Math.abs(panelRect.right - rect.left);
      const score = Math.min(leftGap, rightGap + RIGHT_PANE_SCORE_PENALTY_PX);
      if (score < bestScore) {
        bestScore = score;
        best = chat;
      }
    }
    return best;
  };

  for (let current = panelDom; current; current = current.parentElement) {
    if (current.matches(CHAT_SCROLL_SELECTOR) && isVisible(current)) return current;
    const chats = visibleChats(current);
    if (chats.length > 0) return pickClosest(chats);
  }

  const all = visibleChats(env.document);
  return all.length === 1 ? (all[0] ?? null) : null;
}

/**
 * Searches `chat`'s currently rendered text blocks for the highest-priority anchor.
 * When multiple blocks match the same anchor, picks the one closest to `turnRatio`.
 */
export function findBestMatchInChat(
  chat: ChatDomElement,
  anchors: readonly TurnAnchor[],
  turnRatio: number,
  env: ChatDomEnv,
): { element: ChatDomElement; matchedText: string } | null {
  if (anchors.length === 0) return null;
  const blocks = collectVisibleBlocks(chat, env);
  if (blocks.length === 0) return null;

  const pickByRatio = (indices: number[]): number => {
    if (indices.length === 1) return indices[0]!;
    const denom = Math.max(1, blocks.length - 1);
    let bestIndex = indices[0]!;
    let bestDist = Number.POSITIVE_INFINITY;
    for (const index of indices) {
      const dist = Math.abs(index / denom - turnRatio);
      if (dist < bestDist) {
        bestDist = dist;
        bestIndex = index;
      }
    }
    return bestIndex;
  };

  for (const anchor of anchors) {
    const allowCompact = anchor.strong && effectiveAnchorWeight(anchor.compact) >= STRONG_MIN_WEIGHT;
    const hits: number[] = [];
    for (let i = 0; i < blocks.length; i += 1) {
      const block = blocks[i]!;
      if (block.normalized.includes(anchor.normalized)) {
        hits.push(i);
      } else if (allowCompact && block.compact.includes(anchor.compact)) {
        hits.push(i);
      }
    }
    if (hits.length > 0) {
      const chosen = blocks[pickByRatio(hits)]!;
      return { element: chosen.element, matchedText: anchor.normalized };
    }
  }
  return null;
}

function setScrollTopWithIntent(scroller: ChatDomElement, top: number, env: ChatDomEnv): void {
  const clamped = Math.max(0, Math.min(top, Math.max(0, scroller.scrollHeight - scroller.clientHeight)));
  if (clamped < scroller.scrollTop - SCROLL_TOP_EPSILON_PX) {
    env.dispatchUpwardWheel(scroller);
  }
  scroller.scrollTop = clamped;
  env.dispatchScroll(scroller);
}

/** Scrolls `element` into the centre of the chat viewport (detaching follow-output if needed) and highlights it. */
export function scrollAndHighlight(element: ChatDomElement, scroller: ChatDomElement | undefined, env: ChatDomEnv): void {
  if (scroller) {
    const scrollerRect = scroller.getBoundingClientRect();
    const elemRect = element.getBoundingClientRect();
    const isAboveBottom =
      elemRect.bottom < scrollerRect.bottom - FOLLOW_DETACH_MARGIN_PX ||
      scroller.scrollTop < scroller.scrollHeight - scroller.clientHeight - FOLLOW_DETACH_MARGIN_PX;
    if (isAboveBottom) env.dispatchUpwardWheel(scroller);
  }
  element.scrollIntoView({ behavior: 'smooth', block: 'center' });
  if (typeof element.animate === 'function') {
    element.animate(
      [
        { boxShadow: '0 0 0 2px rgba(96, 165, 250, 0.9)', backgroundColor: 'rgba(96, 165, 250, 0.16)', borderRadius: '6px' },
        { boxShadow: '0 0 0 2px rgba(96, 165, 250, 0.9)', backgroundColor: 'rgba(96, 165, 250, 0.16)', borderRadius: '6px', offset: 0.6 },
        { boxShadow: '0 0 0 0 rgba(96, 165, 250, 0)', backgroundColor: 'transparent', borderRadius: '6px' },
      ],
      { duration: HIGHLIGHT_DURATION_MS, easing: 'ease-out' },
    );
  }
}

function isOlderSpinnerVisible(chat: ChatDomElement): boolean {
  const spinner = chat.querySelector(OLDER_SPINNER_SELECTOR);
  return spinner !== null && isVisible(spinner);
}

function clickOlderSlotOrButton(chat: ChatDomElement): boolean {
  const slotButton = chat.querySelector(`${OLDER_SLOT_SELECTOR} button, ${OLDER_SLOT_SELECTOR} [role="button"]`);
  if (slotButton && isVisible(slotButton)) {
    slotButton.click?.();
    return true;
  }
  const chatTop = chat.getBoundingClientRect().top;
  for (const el of Array.from(chat.querySelectorAll('button, [role="button"]'))) {
    if (!isVisible(el)) continue;
    if (el.getBoundingClientRect().top > chatTop + OLDER_BUTTON_MAX_TOP_OFFSET_PX) continue;
    const label = (el.textContent ?? '').trim();
    if (label !== '' && LOAD_EARLIER_PATTERN.test(label)) {
      el.click?.();
      return true;
    }
  }
  return false;
}

function topRowFingerprint(chat: ChatDomElement, env: ChatDomEnv): string {
  const firstRow = chat.querySelector('[data-history-row-id]');
  if (firstRow) {
    return `row:${firstRow.getAttribute('data-history-row-id') ?? ''}:${firstRow.getAttribute('data-index') ?? ''}`;
  }
  const blocks = collectVisibleBlocks(chat, env);
  return blocks.slice(0, 2).map((block) => block.compact.slice(0, FINGERPRINT_PREFIX_CHARS)).join('|');
}

/**
 * Sweeps `scroller` through `[fromTop .. toTop]` in ~85%-viewport steps so virtualised rows mount in that band,
 * checking `findBestMatchInChat` at each window.
 */
async function sweepRange(input: {
  chat: ChatDomElement;
  scroller: ChatDomElement;
  anchors: readonly TurnAnchor[];
  turnRatio: number;
  fromTop: number;
  toTop: number;
  maxSteps: number;
  signal: AbortSignal;
  env: ChatDomEnv;
}): Promise<{ element: ChatDomElement; matchedText: string } | null> {
  const { chat, scroller, anchors, turnRatio, fromTop, toTop, maxSteps, signal, env } = input;
  const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  const start = Math.max(0, Math.min(fromTop, maxScroll));
  const end = Math.max(0, Math.min(toTop, maxScroll));
  const step = Math.max(MIN_SWEEP_STEP_PX, Math.round(scroller.clientHeight * SWEEP_VIEWPORT_RATIO));
  const direction = end >= start ? 1 : -1;
  const distance = Math.abs(end - start);
  const steps = Math.min(maxSteps, Math.max(1, Math.ceil(distance / step)));

  for (let i = 0; i <= steps; i += 1) {
    if (signal.aborted) return null;
    const targetTop = i === steps ? end : Math.round(start + direction * Math.min(distance, i * step));
    setScrollTopWithIntent(scroller, targetTop, env);
    await env.waitFrames(2, signal);
    await env.waitMs(SWEEP_SETTLE_MS, signal);
    if (signal.aborted) return null;
    const hit = findBestMatchInChat(chat, anchors, turnRatio, env);
    if (hit) return hit;
  }
  return null;
}

/**
 * Triggers Paseo's older-history pagination at `scrollTop === 0` using upward wheel input evidence, then waits
 * for the async daemon fetch (spinner disappearance or scrollHeight/top-row growth) to settle.
 */
async function requestOlderPage(input: {
  chat: ChatDomElement;
  scroller: ChatDomElement;
  signal: AbortSignal;
  env: ChatDomEnv;
}): Promise<{ loaded: boolean; addedHeight: number; newScrollTop: number }> {
  const { chat, scroller, signal, env } = input;
  const prevHeight = scroller.scrollHeight;
  const prevTopFp = topRowFingerprint(chat, env);

  const triggerAtTop = async (): Promise<void> => {
    if (scroller.scrollTop > 1) {
      setScrollTopWithIntent(scroller, 0, env);
      await env.waitFrames(1, signal);
    }
    // Satisfies Paseo's markUpwardViewportInput at scrollTop <= 1 to re-arm historyStartPagination.
    env.dispatchUpwardWheel(scroller);
    clickOlderSlotOrButton(chat);
  };

  await triggerAtTop();
  if (signal.aborted) return { loaded: false, addedHeight: 0, newScrollTop: scroller.scrollTop };

  let sawSpinner = isOlderSpinnerVisible(chat);
  let grew = false;
  let retryNudged = false;
  const startedAt = env.now();

  while (!signal.aborted) {
    await env.waitMs(PAGE_POLL_INTERVAL_MS, signal);
    if (signal.aborted) break;

    const nowSpinner = isOlderSpinnerVisible(chat);
    if (nowSpinner) sawSpinner = true;

    const heightDelta = scroller.scrollHeight - prevHeight;
    const fpChanged = topRowFingerprint(chat, env) !== prevTopFp;
    const anchorShifted = scroller.scrollTop > ANCHOR_SHIFT_MIN_TOP_PX && heightDelta > MIN_HEIGHT_GROWTH_PX;
    if (heightDelta > MIN_HEIGHT_GROWTH_PX || fpChanged || anchorShifted) {
      grew = true;
    }

    const elapsed = env.now() - startedAt;

    if (grew && !nowSpinner) {
      await env.waitFrames(2, signal);
      await env.waitMs(PAGE_SETTLE_MS, signal);
      return { loaded: true, addedHeight: Math.max(0, scroller.scrollHeight - prevHeight), newScrollTop: scroller.scrollTop };
    }

    if (sawSpinner && !nowSpinner && elapsed > SPINNER_RETRY_MIN_ELAPSED_MS) {
      if (clickOlderSlotOrButton(chat) && elapsed < SPINNER_LOAD_TIMEOUT_MS / 2) {
        sawSpinner = isOlderSpinnerVisible(chat);
        continue;
      }
      return { loaded: false, addedHeight: 0, newScrollTop: scroller.scrollTop };
    }

    if (!sawSpinner && !grew && !retryNudged && elapsed >= NUDGE_ELAPSED_MS) {
      retryNudged = true;
      if (scroller.scrollHeight > scroller.clientHeight + NUDGE_MIN_OVERFLOW_PX) {
        setScrollTopWithIntent(scroller, NUDGE_SCROLL_TOP_PX, env);
        await env.waitFrames(2, signal);
        if (signal.aborted) break;
      }
      await triggerAtTop();
      continue;
    }

    if (!sawSpinner && !grew && elapsed >= SPINNER_APPEAR_WAIT_MS) {
      return { loaded: false, addedHeight: 0, newScrollTop: scroller.scrollTop };
    }
    if (elapsed >= SPINNER_LOAD_TIMEOUT_MS) {
      return { loaded: grew, addedHeight: Math.max(0, scroller.scrollHeight - prevHeight), newScrollTop: scroller.scrollTop };
    }
  }

  return { loaded: false, addedHeight: 0, newScrollTop: scroller.scrollTop };
}

/** Creates a concrete web `ChatDomAdapter` bound to `env` (or the live browser DOM when omitted on web). */
export function createWebChatDomAdapter(env?: ChatDomEnv): ChatDomAdapter {
  const resolvedEnv = env ?? createBrowserDomEnv();
  if (!resolvedEnv) return NATIVE_CHAT_DOM_ADAPTER;

  return {
    isSupported: true,

    detectActiveAgent(agentIds, pillElements, panelElement): string | null {
      const visiblePills: Array<{ agentId: string; element: ChatDomElement }> = [];
      for (const entry of pillElements) {
        if (isDomElement(entry.element) && entry.element.isConnected && isVisible(entry.element)) {
          visiblePills.push({ agentId: entry.agentId, element: entry.element });
        }
      }

      const panelDom = isDomElement(panelElement) ? panelElement : null;
      const activeEl = resolvedEnv.document.activeElement;
      if (activeEl && (!panelDom || !panelDom.contains(activeEl))) {
        for (const { agentId, element } of visiblePills) {
          const found = findAgentPane(element);
          if (found && found.pane.contains(activeEl)) return agentId;
        }
      }

      if (visiblePills.length === 1) return visiblePills[0]!.agentId;

      const href = resolvedEnv.href();
      if (href !== '') {
        for (const agentId of agentIds) {
          if (agentId.length < MIN_URL_AGENT_ID_CHARS) continue;
          const escaped = agentId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          if (new RegExp(`(?:^|[/?=&#])${escaped}(?:$|[/?=&#])`).test(href)) return agentId;
        }
      }

      return null;
    },

    observePillVisibility(element, onChange): () => void {
      if (!isDomElement(element)) return NOOP;
      let lastVisible: boolean | undefined;
      return resolvedEnv.observeIntersection(element, (nextVisible) => {
        if (nextVisible !== lastVisible) {
          lastVisible = nextVisible;
          onChange();
        }
      });
    },

    subscribeActiveAgentEvents(onChange): () => void {
      let queued = false;
      let disposed = false;
      const schedule = (): void => {
        if (queued || disposed) return;
        queued = true;
        queueMicrotask(() => {
          queued = false;
          if (!disposed) onChange();
        });
      };
      resolvedEnv.document.addEventListener('focusin', schedule, true);
      resolvedEnv.document.addEventListener('pointerdown', schedule, true);
      const stopNavigation = resolvedEnv.subscribeNavigation(schedule);
      return () => {
        disposed = true;
        resolvedEnv.document.removeEventListener('focusin', schedule, true);
        resolvedEnv.document.removeEventListener('pointerdown', schedule, true);
        stopNavigation();
      };
    },

    async jumpToTurn(input): Promise<TurnJumpOutcome> {
      const { panelElement, agentAnchorElement, anchors, turnRatio, signal } = input;
      const activeEnv = input.env ?? resolvedEnv;
      if (signal.aborted) return { status: 'aborted' };

      const chat = findChatScrollContainer(panelElement, agentAnchorElement, activeEnv);
      if (!chat) return { status: 'not_found', reason: 'no_chat' };
      if (anchors.length === 0) return { status: 'not_found', reason: 'no_record' };

      const scroller = resolveScrollElement(chat, activeEnv);

      // Pass 0: Check currently mounted DOM immediately (zero scroll jitter).
      const immediate = findBestMatchInChat(chat, anchors, turnRatio, activeEnv);
      if (immediate) {
        scrollAndHighlight(immediate.element, scroller, activeEnv);
        return { status: 'jumped', matchedText: immediate.matchedText };
      }

      const originalScrollTop = scroller.scrollTop;
      const originalScrollHeight = scroller.scrollHeight;
      const adjustedOriginalTop = (): number => (
        originalScrollTop + Math.max(0, scroller.scrollHeight - originalScrollHeight)
      );
      const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      const canPaginateUp = chat.querySelector(OLDER_SLOT_SELECTOR) !== null || maxScroll > MIN_PAGINATABLE_SCROLL_PX;
      if (!canPaginateUp) return { status: 'not_found', reason: 'not_in_chat' };

      // Pass 1: Probe near estimated vertical ratio on already-loaded long chats.
      if (maxScroll > scroller.clientHeight * PROBE_MIN_VIEWPORT_MULTIPLE) {
        const probeTop = Math.round(maxScroll * turnRatio);
        setScrollTopWithIntent(scroller, probeTop, activeEnv);
        await activeEnv.waitFrames(2, signal);
        await activeEnv.waitMs(PROBE_SETTLE_MS, signal);
        if (signal.aborted) return { status: 'aborted' };
        const probed = findBestMatchInChat(chat, anchors, turnRatio, activeEnv);
        if (probed) {
          scrollAndHighlight(probed.element, scroller, activeEnv);
          return { status: 'jumped', matchedText: probed.matchedText };
        }
      }

      // Pass 2: Sweep upward through already-loaded virtualised history to just above Paseo's pagination threshold.
      if (maxScroll > MIN_PAGINATABLE_SCROLL_PX) {
        const localUp = await sweepRange({
          chat, scroller, anchors, turnRatio,
          fromTop: Math.min(originalScrollTop, maxScroll),
          toTop: Math.min(HISTORY_SWEEP_STOP_PX, maxScroll),
          maxSteps: MAX_LOCAL_SWEEP_STEPS,
          signal,
          env: activeEnv,
        });
        if (signal.aborted) return { status: 'aborted' };
        if (localUp) {
          scrollAndHighlight(localUp.element, scroller, activeEnv);
          return { status: 'jumped', matchedText: localUp.matchedText };
        }
      }

      // Pass 3: Load older pages progressively, sweeping each newly prepended band as it arrives.
      for (let page = 0; page < MAX_LOAD_PAGES; page += 1) {
        if (signal.aborted) return { status: 'aborted' };
        const { loaded, addedHeight, newScrollTop } = await requestOlderPage({ chat, scroller, signal, env: activeEnv });
        if (signal.aborted) return { status: 'aborted' };
        if (!loaded) break;

        const scanStart = Math.max(newScrollTop, addedHeight);
        const hitInNewPage = await sweepRange({
          chat, scroller, anchors, turnRatio,
          fromTop: scanStart,
          toTop: Math.min(HISTORY_SWEEP_STOP_PX, scanStart),
          maxSteps: MAX_LOCAL_SWEEP_STEPS,
          signal,
          env: activeEnv,
        });
        if (signal.aborted) return { status: 'aborted' };
        if (hitInNewPage) {
          scrollAndHighlight(hitInNewPage.element, scroller, activeEnv);
          return { status: 'jumped', matchedText: hitInNewPage.matchedText };
        }
      }

      // Final top check at scrollTop = 0 once older history is exhausted, in case row 0 sits above 104px.
      if (scroller.scrollTop > 0) {
        setScrollTopWithIntent(scroller, 0, activeEnv);
        await activeEnv.waitFrames(2, signal);
        await activeEnv.waitMs(TOP_SETTLE_MS, signal);
        if (signal.aborted) return { status: 'aborted' };
        const veryTop = findBestMatchInChat(chat, anchors, turnRatio, activeEnv);
        if (veryTop) {
          scrollAndHighlight(veryTop.element, scroller, activeEnv);
          return { status: 'jumped', matchedText: veryTop.matchedText };
        }
      }

      // Pass 4: Sweep downward from adjustedOriginalTop in case the user was reading older history and clicked a newer node.
      const finalMax = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      const resumeTop = adjustedOriginalTop();
      if (resumeTop < finalMax - scroller.clientHeight * DOWNWARD_SWEEP_MARGIN_RATIO) {
        const localDown = await sweepRange({
          chat, scroller, anchors, turnRatio,
          fromTop: resumeTop,
          toTop: finalMax,
          maxSteps: MAX_LOCAL_SWEEP_STEPS,
          signal,
          env: activeEnv,
        });
        if (signal.aborted) return { status: 'aborted' };
        if (localDown) {
          scrollAndHighlight(localDown.element, scroller, activeEnv);
          return { status: 'jumped', matchedText: localDown.matchedText };
        }
      }

      if (!signal.aborted) setScrollTopWithIntent(scroller, adjustedOriginalTop(), activeEnv);
      return { status: 'not_found', reason: 'not_in_chat' };
    },
  };
}

let cachedWebAdapter: ChatDomAdapter | null = null;

/** Resolves the active platform adapter: explicit override -> cached web adapter on web -> native no-op on RN. */
export function resolveChatDomAdapter(override?: ChatDomAdapter): ChatDomAdapter {
  if (override) return override;
  if (Platform.OS !== 'web') return NATIVE_CHAT_DOM_ADAPTER;
  if (cachedWebAdapter) return cachedWebAdapter;
  const adapter = createWebChatDomAdapter();
  if (adapter.isSupported) cachedWebAdapter = adapter;
  return adapter;
}

export type JumpNotice = {
  turn: number;
  address: string;
  reason: 'no_chat' | 'no_record' | 'not_in_chat';
};

export type JumpRequest = {
  key: string;
  address: string;
  turn: number;
  kind?: RoadmapChildKind;
  matchTexts?: readonly string[];
  fallbackSummary?: string;
};

export type JumpController = {
  locatingKey: string | undefined;
  locatingTurn: number | undefined;
  showLocatingBanner: boolean;
  locatedKey: string | undefined;
  notice: JumpNotice | undefined;
  jump(input: JumpRequest): void;
  cancel(): void;
  dismissNotice(): void;
};

class OptionalComposerBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError(): { failed: boolean } { return { failed: true }; }
  override render(): ReactNode { return this.state.failed ? null : this.props.children; }
}

type ComposerFocusBridgeProps = {
  agents: readonly string[];
  resolveByAgent: (agentId: string) => PluginComposer | undefined;
  onFocusedAgent(agentId: string | null): void;
};

function FocusedComposerSubscriber({ agents, resolveByAgent, onFocusedAgent }: ComposerFocusBridgeProps): null {
  const [focused] = useComposers({ focused: true });
  useEffect(() => {
    if (!focused) {
      onFocusedAgent(null);
      return;
    }
    let matched: string | null = null;
    for (const agentId of agents) {
      if (resolveByAgent(agentId) === focused) {
        matched = agentId;
        break;
      }
    }
    onFocusedAgent(matched);
  }, [focused, agents, resolveByAgent, onFocusedAgent]);
  return null;
}

/** Error-bounded subscriber to Paseo's focused composer tab (safe if a host renders without PluginComposersProvider). */
export function ComposerFocusBridge(props: ComposerFocusBridgeProps): ReactElement {
  return createElement(OptionalComposerBoundary, null, createElement(FocusedComposerSubscriber, props));
}

/** Registers a mounted composer pill ref with `tracker` and observes its visibility transitions via `adapter`. */
export function useAgentPillAnchor(
  tracker: WorkspaceAgentTracker,
  workspaceId: string,
  agentId: string,
  ref: RefObject<HostViewHandle>,
  adapter?: ChatDomAdapter,
): void {
  useEffect(() => {
    const node = ref.current;
    tracker.setPillElement(workspaceId, agentId, node);
    const stopObserve = resolveChatDomAdapter(adapter).observePillVisibility(node, () => tracker.ping());
    return () => {
      stopObserve();
      tracker.setPillElement(workspaceId, agentId, null);
    };
  }, [tracker, workspaceId, agentId, ref, adapter]);
}

/** Tracks the active agent in a workspace via Paseo's agent tracker, focused composer, and platform DOM adapter. */
export function useActiveWorkspaceAgent(input: {
  workspaceId: string;
  tracker: WorkspaceAgentTracker;
  panelRef: RefObject<HostViewHandle>;
  focusedAgentId: string | null;
  adapter?: ChatDomAdapter;
}): {
  agents: readonly string[];
  activeAgentId: string | undefined;
  agentAnchorElement: HostViewHandle;
} {
  const { workspaceId, tracker, panelRef, focusedAgentId, adapter } = input;
  const trackerVersion = useSyncExternalStore(tracker.subscribe, tracker.getVersion, tracker.getVersion);
  const resolvedAdapter = resolveChatDomAdapter(adapter);
  const agents = useMemo(() => tracker.agentsIn(workspaceId), [tracker, workspaceId, trackerVersion]);

  const [domAgentId, setDomAgentId] = useState<string | null>(() => (
    resolvedAdapter.detectActiveAgent(agents, tracker.pillElementsIn(workspaceId), panelRef.current)
  ));
  const latestRef = useRef({ resolvedAdapter, agents, tracker, workspaceId, panelRef });
  latestRef.current = { resolvedAdapter, agents, tracker, workspaceId, panelRef };

  useEffect(() => {
    const next = resolvedAdapter.detectActiveAgent(agents, tracker.pillElementsIn(workspaceId), panelRef.current);
    setDomAgentId(next);
  }, [resolvedAdapter, agents, tracker, workspaceId, panelRef, trackerVersion]);

  useEffect(() => {
    return resolvedAdapter.subscribeActiveAgentEvents(() => {
      const latest = latestRef.current;
      const next = latest.resolvedAdapter.detectActiveAgent(
        latest.agents,
        latest.tracker.pillElementsIn(latest.workspaceId),
        latest.panelRef.current,
      );
      setDomAgentId(next);
    });
  }, [resolvedAdapter]);

  const detectedAgentId = focusedAgentId ?? domAgentId;
  useEffect(() => {
    if (detectedAgentId) tracker.select(workspaceId, detectedAgentId);
  }, [tracker, workspaceId, detectedAgentId]);

  const activeAgentId = tracker.resolveActive(workspaceId, detectedAgentId);
  const agentAnchorElement = activeAgentId ? tracker.getPillElement(workspaceId, activeAgentId) : null;
  return { agents, activeAgentId, agentAnchorElement };
}

function anchorSourceFor(kind: RoadmapChildKind | undefined): TurnAnchor['source'] {
  if (kind === 'user') return 'user';
  if (kind === 'tool' || kind === 'subagent' || kind === 'question') return 'tool';
  return 'assistant';
}

/** Coordinates jumping from a roadmap item straight to that exact item inside the adjacent Paseo conversation window. */
export function useChatJump(
  map: SessionMap | undefined,
  panelRef: RefObject<HostViewHandle>,
  inAgentPanel: boolean,
  agentAnchorElement?: HostViewHandle,
  adapter?: ChatDomAdapter,
): JumpController {
  const { host, openScreen } = useBase();
  const readRecord = useRpc(baseRecord);
  const cache = useQueryClient();

  const [locating, setLocating] = useState<{ key: string; turn: number }>();
  const [showLocatingBanner, setShowLocatingBanner] = useState(false);
  const [locatedKey, setLocatedKey] = useState<string>();
  const [notice, setNotice] = useState<JumpNotice>();

  const abortRef = useRef<AbortController | null>(null);
  const bannerTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const locatedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearBannerTimer = (): void => {
    if (bannerTimerRef.current !== null) {
      clearTimeout(bannerTimerRef.current);
      bannerTimerRef.current = null;
    }
  };

  const clearAllTimers = (): void => {
    clearBannerTimer();
    if (locatedTimerRef.current !== null) {
      clearTimeout(locatedTimerRef.current);
      locatedTimerRef.current = null;
    }
  };

  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    clearAllTimers();
    setLocating(undefined);
    setShowLocatingBanner(false);
    setLocatedKey(undefined);
    setNotice(undefined);
  }, [map?.session]);

  useEffect(() => () => {
    abortRef.current?.abort();
    abortRef.current = null;
    clearAllTimers();
  }, []);

  const cancel = (): void => {
    abortRef.current?.abort();
    abortRef.current = null;
    clearBannerTimer();
    setLocating(undefined);
    setShowLocatingBanner(false);
  };

  const jump: JumpController['jump'] = ({ key, address, turn, kind, matchTexts, fallbackSummary }) => {
    if (!inAgentPanel) {
      const route = recordRoute(address);
      if (route) openScreen(route);
      return;
    }

    abortRef.current?.abort();
    abortRef.current = null;
    clearAllTimers();
    setLocating(undefined);
    setShowLocatingBanner(false);
    setNotice(undefined);
    setLocatedKey(undefined);

    const resolvedAdapter = resolveChatDomAdapter(adapter);
    if (!resolvedAdapter.isSupported) {
      setNotice({ turn, address, reason: 'no_chat' });
      return;
    }

    const controller = new AbortController();
    abortRef.current = controller;
    setLocating({ key, turn });
    bannerTimerRef.current = setTimeout(() => {
      if (!controller.signal.aborted) setShowLocatingBanner(true);
    }, LOCATING_BANNER_DELAY_MS);

    void (async () => {
      const turnRatio = Math.max(0, Math.min(1, turn / Math.max(1, map?.turns ?? turn)));

      // Fast path: server-extracted verbatim item needles jump directly with zero extra RPC.
      // When no verbatim needles were supplied, fetch the saved turn record so we match real message text
      // (preferring the model's answer for key moments and chapter outcomes).
      const directNeedles = (matchTexts ?? []).filter((text) => text.trim() !== '');
      let anchors = directNeedles.length > 0
        ? buildDirectAnchors(directNeedles, anchorSourceFor(kind), fallbackSummary)
        : [];
      if (anchors.length === 0) {
        let fetched: Awaited<ReturnType<typeof readRecord>>;
        try {
          fetched = await cache.fetchQuery({
            queryKey: [BASE_QUERY_PREFIX, host.id, 'record', { address }],
            queryFn: () => readRecord({ address }),
            staleTime: Infinity,
          });
        } catch {
          if (controller.signal.aborted) return;
          clearBannerTimer();
          setLocating(undefined);
          setShowLocatingBanner(false);
          setNotice({ turn, address, reason: 'no_record' });
          return;
        }
        if (controller.signal.aborted) return;
        const record = fetched && 'value' in fetched ? fetched.value : null;
        if (record?.kind === 'item') {
          anchors = buildDirectAnchors([record.text], anchorSourceFor(kind), fallbackSummary);
        } else if (record?.kind === 'turn') {
          const prefer = kind === 'output' || kind === 'summary' ? 'assistant' : 'user';
          anchors = buildTurnAnchors(record.items, fallbackSummary, { prefer });
        } else if (fallbackSummary) {
          anchors = buildDirectAnchors([], anchorSourceFor(kind), fallbackSummary);
        }
      }

      const outcome = await resolvedAdapter.jumpToTurn({
        panelElement: panelRef.current,
        agentAnchorElement,
        anchors,
        turnRatio,
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;

      clearBannerTimer();
      setLocating(undefined);
      setShowLocatingBanner(false);

      if (outcome.status === 'jumped') {
        setLocatedKey(key);
        locatedTimerRef.current = setTimeout(() => {
          locatedTimerRef.current = null;
          setLocatedKey((cur) => (cur === key ? undefined : cur));
        }, LOCATED_BADGE_MS);
      } else if (outcome.status === 'not_found') {
        setNotice({ turn, address, reason: outcome.reason });
      }
    })();
  };

  return {
    locatingKey: locating?.key,
    locatingTurn: locating?.turn,
    showLocatingBanner,
    locatedKey,
    notice,
    jump,
    cancel,
    dismissNotice: () => setNotice(undefined),
  };
}
