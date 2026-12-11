import type { PluginButton, PluginClientContext } from '@getpaseo/plugin/client';
import { beforeEach, describe, expect, test, vi } from 'vitest';

const platformState = { OS: 'web' as 'web' | 'ios' | 'android' };
vi.mock('react-native', () => ({ Platform: platformState }));

type HostViewHandle = object | null;

type TurnRecordItem = {
  kind: string;
  text: string;
  tool?: { name: string; input: string } | null;
};

type TurnAnchor = {
  normalized: string;
  compact: string;
  strong: boolean;
  source: 'user' | 'assistant' | 'tool' | 'summary';
};

type TurnJumpOutcome =
  | { status: 'jumped'; matchedText: string }
  | { status: 'not_found'; reason: 'no_chat' | 'no_record' | 'not_in_chat' }
  | { status: 'aborted' };

type ChatDomRect = {
  readonly top: number;
  readonly bottom: number;
  readonly left: number;
  readonly right: number;
  readonly width: number;
  readonly height: number;
};

type ChatDomTextNode = {
  readonly nodeValue: string | null;
  readonly parentElement: ChatDomElement | null;
};

type ChatDomElement = {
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

type ChatDomDocument = {
  readonly activeElement: ChatDomElement | null;
  querySelectorAll(selector: string): ArrayLike<ChatDomElement>;
  createTreeWalker(root: ChatDomElement, whatToShow: number): { nextNode(): ChatDomTextNode | null };
  addEventListener(type: string, listener: () => void, capture?: boolean): void;
  removeEventListener(type: string, listener: () => void, capture?: boolean): void;
};

type ChatDomEnv = {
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

type ChatDomAdapter = {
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

type JumpToTurnInput = {
  panelElement: HostViewHandle;
  agentAnchorElement?: HostViewHandle;
  anchors: readonly TurnAnchor[];
  turnRatio: number;
  signal: AbortSignal;
  env?: ChatDomEnv;
};

type WorkspaceAgentInfo = {
  id: string;
  workspaceId: string;
  background?: boolean;
  activityAt?: string | null;
};

type WorkspaceAgentTracker = {
  setAgents(agents: readonly WorkspaceAgentInfo[]): void;
  upsertAgent(agent: WorkspaceAgentInfo): void;
  removeAgent(agentId: string): void;
  agentsIn(workspaceId: string): readonly string[];
  select(workspaceId: string, agentId: string): void;
  setPillElement(workspaceId: string, agentId: string, element: HostViewHandle): void;
  getPillElement(workspaceId: string, agentId: string): HostViewHandle;
  pillElementsIn(workspaceId: string): ReadonlyArray<{ agentId: string; element: HostViewHandle }>;
  ping(): void;
  resolveActive(workspaceId: string, detectedAgentId?: string | null): string | undefined;
  subscribe(listener: () => void): () => void;
  getVersion(): number;
};

type SessionChatBridgeExports = {
  effectiveAnchorWeight(compact: string): number;
  normalizeForMatch(raw: string): string;
  compactForMatch(normalized: string): string;
  buildDirectAnchors(matchTexts: readonly string[], source?: TurnAnchor['source'], fallbackText?: string): TurnAnchor[];
  buildTurnAnchors(items: readonly TurnRecordItem[], fallbackSummary?: string, options?: { prefer?: 'user' | 'assistant' }): TurnAnchor[];
  createWorkspaceAgentTracker(): WorkspaceAgentTracker;
  followAgents(
    client: Pick<PluginClientContext, 'paseo' | 'addComposerPill'>,
    id: string,
    button: (agent: { agentId: string; workspaceId: string }) => PluginButton,
    tracker?: Pick<WorkspaceAgentTracker, 'setAgents' | 'upsertAgent' | 'removeAgent'>,
  ): () => void;
  NATIVE_CHAT_DOM_ADAPTER: ChatDomAdapter;
  createWebChatDomAdapter(env?: ChatDomEnv): ChatDomAdapter;
  resolveChatDomAdapter(override?: ChatDomAdapter): ChatDomAdapter;
  findChatScrollContainer(panelElement: HostViewHandle, agentAnchorElement: HostViewHandle | undefined, env: ChatDomEnv): ChatDomElement | null;
  findBestMatchInChat(chat: ChatDomElement, anchors: readonly TurnAnchor[], turnRatio: number, env: ChatDomEnv): { element: ChatDomElement; matchedText: string } | null;
};

// Keep react-native client imports out of server tsconfig (whose NodeJS.Timeout conflicts with react-native's global timer types).
const bridgePath = ['..', 'client', 'base', 'session-chat-bridge.ts'].join('/');
const {
  buildDirectAnchors, buildTurnAnchors, compactForMatch, createWebChatDomAdapter, createWorkspaceAgentTracker,
  effectiveAnchorWeight, findBestMatchInChat, findChatScrollContainer, followAgents,
  NATIVE_CHAT_DOM_ADAPTER, normalizeForMatch, resolveChatDomAdapter,
} = (await import(/* @vite-ignore */ bridgePath)) as SessionChatBridgeExports;

type MockElementInit = {
  tag?: string;
  testId?: string;
  role?: string;
  ariaHidden?: boolean;
  historyRowId?: string;
  dataIndex?: string;
  text?: string;
  rect?: ChatDomRect;
  visible?: boolean;
  connected?: boolean;
  scrollTop?: number;
  scrollHeight?: number;
  clientHeight?: number;
  overflowY?: string;
  onClick?: () => void;
};

class MockElement implements ChatDomElement {
  readonly tag: string;
  readonly attrs = new Map<string, string>();
  readonly children: MockElement[] = [];
  readonly scrollIntoViewCalls: Array<{ behavior?: string; block?: string }> = [];
  readonly animateCalls: number[] = [];

  parentElement: MockElement | null = null;
  isConnected: boolean;
  visible: boolean;
  rect: ChatDomRect;
  textContent: string | null;
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  overflowY: string;
  onClick?: () => void;

  constructor(init: MockElementInit = {}) {
    this.tag = (init.tag ?? 'div').toLowerCase();
    if (init.testId) this.attrs.set('data-testid', init.testId);
    if (init.role) this.attrs.set('role', init.role);
    if (init.ariaHidden) this.attrs.set('aria-hidden', 'true');
    if (init.historyRowId !== undefined) this.attrs.set('data-history-row-id', init.historyRowId);
    if (init.dataIndex !== undefined) this.attrs.set('data-index', init.dataIndex);
    this.isConnected = init.connected ?? true;
    this.visible = init.visible ?? true;
    this.rect = init.rect ?? { top: 0, bottom: 40, left: 0, right: 300, width: 300, height: 40 };
    this.textContent = init.text ?? null;
    this.scrollTop = init.scrollTop ?? 0;
    this.scrollHeight = init.scrollHeight ?? 40;
    this.clientHeight = init.clientHeight ?? 40;
    this.overflowY = init.overflowY ?? 'visible';
    this.onClick = init.onClick;
  }

  append(...nodes: MockElement[]): this {
    for (const child of nodes) {
      child.parentElement = this;
      this.children.push(child);
    }
    return this;
  }

  clearChildren(): void {
    for (const child of this.children) child.parentElement = null;
    this.children.length = 0;
  }

  getClientRects(): { readonly length: number } {
    return { length: this.visible && this.rect.width > 0 && this.rect.height > 0 ? 1 : 0 };
  }

  getBoundingClientRect(): ChatDomRect {
    return this.visible ? this.rect : { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 };
  }

  contains(other: ChatDomElement | null): boolean {
    for (let cur = other; cur; cur = cur.parentElement) {
      if (cur === this) return true;
    }
    return false;
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  matches(selector: string): boolean {
    const parts = selector.split(',').map((part) => part.trim()).filter(Boolean);
    return parts.some((part) => this.matchesSingle(part));
  }

  private matchesSingle(selector: string): boolean {
    const tokens = selector.split(/\s+/);
    if (tokens.length === 2) {
      const [ancestorSel, leafSel] = tokens;
      if (!this.matchesAtom(leafSel!)) return false;
      for (let cur = this.parentElement; cur; cur = cur.parentElement) {
        if (cur.matchesAtom(ancestorSel!)) return true;
      }
      return false;
    }
    return this.matchesAtom(selector);
  }

  private matchesAtom(atom: string): boolean {
    const attrMatch = /^\[([a-z0-9-]+)(?:="([^"]*)")?\]$/i.exec(atom);
    if (attrMatch) {
      const attrName = attrMatch[1]!;
      const expected = attrMatch[2];
      const actual = this.attrs.get(attrName);
      if (actual === undefined) return false;
      return expected === undefined ? true : actual === expected;
    }
    return this.tag === atom.toLowerCase();
  }

  querySelector(selector: string): ChatDomElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector: string): MockElement[] {
    const matches: MockElement[] = [];
    const visit = (node: MockElement): void => {
      for (const child of node.children) {
        if (child.matches(selector)) matches.push(child);
        visit(child);
      }
    };
    visit(this);
    return matches;
  }

  closest(selector: string): ChatDomElement | null {
    for (let cur: MockElement | null = this; cur; cur = cur.parentElement) {
      if (cur.matches(selector)) return cur;
    }
    return null;
  }

  click(): void {
    this.onClick?.();
  }

  scrollIntoView(options?: { behavior?: 'auto' | 'instant' | 'smooth'; block?: 'center' | 'end' | 'nearest' | 'start' }): void {
    this.scrollIntoViewCalls.push(options ?? {});
  }

  animate(): unknown {
    this.animateCalls.push(1);
    return {};
  }
}

function createMockDomEnv(options: {
  root: MockElement;
  activeElement?: MockElement | null;
  href?: string;
  onScroll?: (el: MockElement) => void;
  onUpwardWheel?: (el: MockElement) => void;
  onTick?: (elapsedMs: number) => void;
} = { root: new MockElement() }) {
  let activeElement: MockElement | null = options.activeElement ?? null;
  let href = options.href ?? '';
  let clockMs = 0;

  const docListeners = new Map<string, Set<() => void>>();
  const navListeners = new Set<() => void>();
  const intersectionObservers = new Map<ChatDomElement, Set<(visible: boolean) => void>>();
  const scrollEvents: number[] = [];
  const wheelEvents: number[] = [];

  const document: ChatDomDocument = {
    get activeElement(): ChatDomElement | null {
      return activeElement;
    },
    querySelectorAll(selector: string): MockElement[] {
      return options.root.querySelectorAll(selector);
    },
    createTreeWalker(root: ChatDomElement): { nextNode(): ChatDomTextNode | null } {
      const textNodes: ChatDomTextNode[] = [];
      const walk = (el: MockElement): void => {
        if (el.textContent !== null && el.textContent !== '') {
          textNodes.push({ nodeValue: el.textContent, parentElement: el });
        }
        for (const child of el.children) walk(child);
      };
      walk(root as MockElement);
      let idx = 0;
      return {
        nextNode(): ChatDomTextNode | null {
          if (idx >= textNodes.length) return null;
          const node = textNodes[idx]!;
          idx += 1;
          return node;
        },
      };
    },
    addEventListener(type: string, listener: () => void): void {
      const set = docListeners.get(type) ?? new Set<() => void>();
      set.add(listener);
      docListeners.set(type, set);
    },
    removeEventListener(type: string, listener: () => void): void {
      docListeners.get(type)?.delete(listener);
    },
  };

  const env: ChatDomEnv = {
    document,
    href: () => href,
    getOverflowY: (el) => (el as MockElement).overflowY,
    dispatchUpwardWheel: (el) => {
      wheelEvents.push(el.scrollTop);
      options.onUpwardWheel?.(el as MockElement);
    },
    dispatchScroll: (el) => {
      scrollEvents.push(el.scrollTop);
      options.onScroll?.(el as MockElement);
    },
    observeIntersection: (el, onChange) => {
      const set = intersectionObservers.get(el) ?? new Set<(v: boolean) => void>();
      set.add(onChange);
      intersectionObservers.set(el, set);
      return () => { set.delete(onChange); };
    },
    subscribeNavigation: (listener) => {
      navListeners.add(listener);
      return () => { navListeners.delete(listener); };
    },
    now: () => clockMs,
    waitMs: async (ms, signal) => {
      if (signal.aborted) return;
      clockMs += ms;
      options.onTick?.(clockMs);
      await Promise.resolve();
    },
    waitFrames: async (count, signal) => {
      if (signal.aborted) return;
      clockMs += count * 16;
      options.onTick?.(clockMs);
      await Promise.resolve();
    },
  };

  return {
    env,
    scrollEvents,
    wheelEvents,
    setActiveElement(el: MockElement | null) { activeElement = el; },
    setHref(next: string) { href = next; },
    emitDocEvent(type: string) {
      for (const listener of [...(docListeners.get(type) ?? [])]) listener();
    },
    emitNavigation() {
      for (const listener of [...navListeners]) listener();
    },
    emitIntersection(el: MockElement, isIntersecting: boolean) {
      for (const listener of [...(intersectionObservers.get(el) ?? [])]) listener(isIntersecting);
    },
    listenerCount(type: string) {
      return docListeners.get(type)?.size ?? 0;
    },
    navListenerCount() {
      return navListeners.size;
    },
    intersectionObserverCount(el: MockElement) {
      return intersectionObservers.get(el)?.size ?? 0;
    },
  };
}

function buildAgentPane(opts: { visible?: boolean; chatRect?: ChatDomRect } = {}) {
  const pane = new MockElement({ visible: opts.visible ?? true });
  const headerButton = new MockElement({ tag: 'button', text: 'Header', visible: opts.visible ?? true });
  const chat = new MockElement({
    testId: 'agent-chat-scroll',
    visible: opts.visible ?? true,
    rect: opts.chatRect ?? { top: 0, bottom: 500, left: 0, right: 600, width: 600, height: 500 },
    scrollHeight: 500,
    clientHeight: 500,
    overflowY: 'auto',
  });
  const composer = new MockElement({ visible: opts.visible ?? true });
  const pill = new MockElement({ visible: opts.visible ?? true });
  composer.append(pill);
  pane.append(headerButton, chat, composer);
  return { pane, headerButton, chat, composer, pill };
}

beforeEach(() => {
  platformState.OS = 'web';
});

describe('ChatDomAdapter platform seam (web & native)', () => {
  test('detects the single visible agent tab in a multi-tab workspace and follows tab switches', () => {
    const root = new MockElement();
    const tab1 = buildAgentPane({ visible: false });
    const tab2 = buildAgentPane({ visible: true });
    const panel = new MockElement();
    root.append(tab1.pane, tab2.pane, panel);
    const mock = createMockDomEnv({ root });
    const adapter = createWebChatDomAdapter(mock.env);

    const pills = [
      { agentId: 'agent-alpha', element: tab1.pill },
      { agentId: 'agent-beta', element: tab2.pill },
    ];
    expect(adapter.detectActiveAgent(['agent-alpha', 'agent-beta'], pills, panel)).toBe('agent-beta');

    tab2.pill.visible = false;
    tab1.pill.visible = true;
    expect(adapter.detectActiveAgent(['agent-alpha', 'agent-beta'], pills, panel)).toBe('agent-alpha');
  });

  test('detects focused pane header/composer in split-view workspaces and ignores focus inside the Session Map panel', () => {
    const root = new MockElement();
    const left = buildAgentPane({ visible: true });
    const right = buildAgentPane({ visible: true });
    const panel = new MockElement();
    const panelButton = new MockElement({ tag: 'button', text: 'Re-weave' });
    panel.append(panelButton);
    root.append(left.pane, right.pane, panel);
    const mock = createMockDomEnv({ root });
    const adapter = createWebChatDomAdapter(mock.env);

    const pills = [
      { agentId: 'agent-left', element: left.pill },
      { agentId: 'agent-right', element: right.pill },
    ];

    mock.setActiveElement(right.headerButton);
    expect(adapter.detectActiveAgent(['agent-left', 'agent-right'], pills, panel)).toBe('agent-right');

    mock.setActiveElement(panelButton);
    expect(adapter.detectActiveAgent(['agent-left', 'agent-right'], pills, panel)).toBeNull();
  });

  test('falls back to whole-segment URL matching for sidebar navigation and rejects partial substrings or short IDs', () => {
    const root = new MockElement();
    const left = buildAgentPane({ visible: true });
    const right = buildAgentPane({ visible: true });
    root.append(left.pane, right.pane);
    const mock = createMockDomEnv({ root, href: 'https://app.paseo.dev/workspaces/w1/agents/agent-beta' });
    const adapter = createWebChatDomAdapter(mock.env);

    const pills = [
      { agentId: 'agent-alpha', element: left.pill },
      { agentId: 'agent-beta', element: right.pill },
    ];
    expect(adapter.detectActiveAgent(['agent-alpha', 'agent-beta'], pills, null)).toBe('agent-beta');

    mock.setHref('https://app.paseo.dev/?p.agent=agent-alpha&tab=map');
    expect(adapter.detectActiveAgent(['agent-alpha', 'agent-beta'], pills, null)).toBe('agent-alpha');

    mock.setHref('https://app.paseo.dev/agents/agent-alpha-extended');
    expect(adapter.detectActiveAgent(['agent-alpha', 'agent-beta'], pills, null)).toBeNull();

    mock.setHref('https://app.paseo.dev/a1');
    expect(adapter.detectActiveAgent(['a1'], [], null)).toBeNull();
  });

  test('returns clean no-op behavior on empty inputs and non-web native React Native platforms', async () => {
    const root = new MockElement();
    const mock = createMockDomEnv({ root });
    expect(createWebChatDomAdapter(mock.env).detectActiveAgent([], [], null)).toBeNull();

    platformState.OS = 'ios';
    const nativeAdapter = resolveChatDomAdapter();
    expect(nativeAdapter).toBe(NATIVE_CHAT_DOM_ADAPTER);
    expect(nativeAdapter.isSupported).toBe(false);
    expect(nativeAdapter.detectActiveAgent(['agent-alpha'], [], null)).toBeNull();

    const stopPill = nativeAdapter.observePillVisibility(new MockElement(), () => { throw new Error('must not fire'); });
    const stopEvents = nativeAdapter.subscribeActiveAgentEvents(() => { throw new Error('must not fire'); });
    stopPill();
    stopEvents();

    const outcome = await nativeAdapter.jumpToTurn({
      panelElement: null,
      anchors: buildDirectAnchors(['Find this message in chat']),
      turnRatio: 0.5,
      signal: new AbortController().signal,
    });
    expect(outcome).toEqual({ status: 'not_found', reason: 'no_chat' });
  });

  test('observePillVisibility deduplicates transitions and subscribeActiveAgentEvents cancels queued microtasks on dispose', async () => {
    const root = new MockElement();
    const pill = new MockElement();
    root.append(pill);
    const mock = createMockDomEnv({ root });
    const adapter = createWebChatDomAdapter(mock.env);

    let pillHits = 0;
    const stopPill = adapter.observePillVisibility(pill, () => { pillHits += 1; });
    mock.emitIntersection(pill, true);
    mock.emitIntersection(pill, true);
    mock.emitIntersection(pill, false);
    expect(pillHits).toBe(2);
    stopPill();
    expect(mock.intersectionObserverCount(pill)).toBe(0);

    let domHits = 0;
    const stopDom = adapter.subscribeActiveAgentEvents(() => { domHits += 1; });
    mock.emitDocEvent('focusin');
    mock.emitDocEvent('pointerdown');
    mock.emitNavigation();
    await Promise.resolve();
    expect(domHits).toBe(1);

    mock.emitDocEvent('focusin');
    stopDom();
    await Promise.resolve();
    expect(domHits).toBe(1);
    expect(mock.listenerCount('focusin')).toBe(0);
    expect(mock.listenerCount('pointerdown')).toBe(0);
    expect(mock.navListenerCount()).toBe(0);
  });
});

describe('ChatDomAdapter.jumpToTurn virtualized scroll walker', () => {
  test('Pass 0: matches visible text immediately with zero scroll jitter and disambiguates duplicates by turnRatio', async () => {
    const root = new MockElement();
    const pane = buildAgentPane();
    const earlyRow = new MockElement({ tag: 'p', text: 'Deploy production database migration cleanly' });
    const midRow = new MockElement({ tag: 'p', text: 'Middle unrelated turn output' });
    const lateRow = new MockElement({ tag: 'p', text: 'Deploy production database migration cleanly' });
    pane.chat.scrollHeight = 1600;
    pane.chat.clientHeight = 500;
    pane.chat.scrollTop = 900;
    pane.chat.append(earlyRow, midRow, lateRow);
    root.append(pane.pane);
    const mock = createMockDomEnv({ root });

    const anchors = buildDirectAnchors(['Deploy production database migration cleanly'], 'user');
    const outcome = await createWebChatDomAdapter(mock.env).jumpToTurn({
      panelElement: null,
      agentAnchorElement: pane.pill,
      anchors,
      turnRatio: 0.95,
      signal: new AbortController().signal,
    });

    expect(outcome).toEqual({ status: 'jumped', matchedText: 'deploy production database migration cleanly' });
    expect(mock.scrollEvents).toEqual([]);
    expect(lateRow.scrollIntoViewCalls).toEqual([{ behavior: 'smooth', block: 'center' }]);
    expect(lateRow.animateCalls).toHaveLength(1);
    expect(earlyRow.scrollIntoViewCalls).toEqual([]);
  });

  test('Pass 1 & Pass 2: sweeps virtualized scroll bands until the target row mounts', async () => {
    const root = new MockElement();
    const pane = buildAgentPane();
    pane.chat.clientHeight = 400;
    pane.chat.scrollHeight = 2400;
    pane.chat.scrollTop = 2000;
    root.append(pane.pane);

    const targetRow = new MockElement({ tag: 'p', text: 'Fix websocket reconnect backoff jitter bug' });
    const renderVirtualWindow = (scroller: MockElement): void => {
      scroller.clearChildren();
      if (scroller.scrollTop >= 400 && scroller.scrollTop <= 800) {
        scroller.append(targetRow);
      } else {
        scroller.append(new MockElement({ tag: 'p', text: `Virtualized window at ${scroller.scrollTop}` }));
      }
    };
    renderVirtualWindow(pane.chat);

    const mock = createMockDomEnv({ root, onScroll: renderVirtualWindow });
    const anchors = buildDirectAnchors(['Fix websocket reconnect backoff jitter bug'], 'user');
    const outcome = await createWebChatDomAdapter(mock.env).jumpToTurn({
      panelElement: null,
      agentAnchorElement: pane.pill,
      anchors,
      turnRatio: 0.85,
      signal: new AbortController().signal,
    });

    expect(outcome).toEqual({ status: 'jumped', matchedText: 'fix websocket reconnect backoff jitter bug' });
    expect(mock.wheelEvents.length).toBeGreaterThan(0);
    expect(targetRow.scrollIntoViewCalls).toHaveLength(1);
  });

  test('Pass 3: triggers older-history pagination, waits for spinner to finish, and sweeps the newly prepended band', async () => {
    const root = new MockElement();
    const pane = buildAgentPane();
    pane.chat.clientHeight = 400;
    pane.chat.scrollHeight = 1200;
    pane.chat.scrollTop = 800;
    root.append(pane.pane);

    const olderSlot = new MockElement({ testId: 'older-history-slot' });
    const spinner = new MockElement({ testId: 'load-older-history-spinner', visible: false });
    olderSlot.append(spinner);

    let olderPageLoaded = false;
    let fetchStartedAt: number | null = null;
    const prependedTarget = new MockElement({
      tag: 'p',
      historyRowId: 'row-turn-2',
      dataIndex: '0',
      text: 'Initial schema migration plan for offline sync',
    });

    const renderRows = (scroller: MockElement): void => {
      scroller.clearChildren();
      scroller.append(olderSlot);
      if (olderPageLoaded && scroller.scrollTop >= 100 && scroller.scrollTop <= 600) {
        scroller.append(prependedTarget);
      } else {
        scroller.append(new MockElement({
          tag: 'p',
          historyRowId: olderPageLoaded ? 'row-turn-10' : 'row-turn-18',
          dataIndex: '10',
          text: `Recent turn window at ${scroller.scrollTop}`,
        }));
      }
    };
    renderRows(pane.chat);

    const mock = createMockDomEnv({
      root,
      onScroll: renderRows,
      onUpwardWheel: (el) => {
        if (el.scrollTop <= 1 && !olderPageLoaded && fetchStartedAt === null) {
          fetchStartedAt = mock.env.now();
          spinner.visible = true;
        }
      },
      onTick: (nowMs) => {
        if (fetchStartedAt !== null && !olderPageLoaded && nowMs - fetchStartedAt >= 120) {
          olderPageLoaded = true;
          spinner.visible = false;
          pane.chat.scrollHeight += 800;
          pane.chat.scrollTop = 800;
          renderRows(pane.chat);
        }
      },
    });

    const anchors = buildDirectAnchors(['Initial schema migration plan for offline sync'], 'assistant');
    const outcome = await createWebChatDomAdapter(mock.env).jumpToTurn({
      panelElement: null,
      agentAnchorElement: pane.pill,
      anchors,
      turnRatio: 0.1,
      signal: new AbortController().signal,
    });

    expect(outcome).toEqual({ status: 'jumped', matchedText: 'initial schema migration plan for offline sync' });
    expect(olderPageLoaded).toBe(true);
    expect(prependedTarget.scrollIntoViewCalls).toHaveLength(1);
  });

  test('Pass 3: clicks older-history Retry / Load earlier button when present in older-history-slot', async () => {
    const root = new MockElement();
    const pane = buildAgentPane();
    pane.chat.clientHeight = 400;
    pane.chat.scrollHeight = 800;
    pane.chat.scrollTop = 400;
    root.append(pane.pane);

    let clicks = 0;
    const loadedTarget = new MockElement({ tag: 'p', text: 'Recovered older history turn after retry click' });
    const olderSlot = new MockElement({ testId: 'older-history-slot' });
    const retryButton = new MockElement({
      tag: 'button',
      text: 'Retry',
      onClick: () => {
        clicks += 1;
        pane.chat.scrollHeight += 500;
        pane.chat.scrollTop = 500;
        pane.chat.clearChildren();
        pane.chat.append(loadedTarget);
      },
    });
    olderSlot.append(retryButton);
    pane.chat.append(olderSlot, new MockElement({ tag: 'p', text: 'Current bottom message' }));

    const mock = createMockDomEnv({ root });
    const outcome = await createWebChatDomAdapter(mock.env).jumpToTurn({
      panelElement: null,
      agentAnchorElement: pane.pill,
      anchors: buildDirectAnchors(['Recovered older history turn after retry click'], 'assistant'),
      turnRatio: 0.1,
      signal: new AbortController().signal,
    });

    expect(clicks).toBeGreaterThanOrEqual(1);
    expect(outcome).toEqual({ status: 'jumped', matchedText: 'recovered older history turn after retry click' });
    expect(loadedTarget.scrollIntoViewCalls).toHaveLength(1);
  });

  test('Pass 4: sweeps downward when user is reading old history near top and clicks a recent item', async () => {
    const root = new MockElement();
    const pane = buildAgentPane();
    pane.chat.clientHeight = 400;
    pane.chat.scrollHeight = 2000;
    pane.chat.scrollTop = 0;
    root.append(pane.pane);

    const recentRow = new MockElement({ tag: 'p', text: 'Final release checklist all green' });
    const renderRows = (scroller: MockElement): void => {
      scroller.clearChildren();
      if (scroller.scrollTop >= 1200) {
        scroller.append(recentRow);
      } else {
        scroller.append(new MockElement({ tag: 'p', text: `Older window at ${scroller.scrollTop}` }));
      }
    };
    renderRows(pane.chat);

    const mock = createMockDomEnv({ root, onScroll: renderRows });
    const anchors = buildDirectAnchors(['Final release checklist all green'], 'assistant');
    const outcome = await createWebChatDomAdapter(mock.env).jumpToTurn({
      panelElement: null,
      agentAnchorElement: pane.pill,
      anchors,
      turnRatio: 0.2,
      signal: new AbortController().signal,
    });

    expect(outcome).toEqual({ status: 'jumped', matchedText: 'final release checklist all green' });
    expect(recentRow.scrollIntoViewCalls).toHaveLength(1);
  });

  test('Pass 4 & not_found adjust scrollTop by prepended scrollHeight delta after Pass 3 loads older history', async () => {
    const prependedDelta = 1200;
    const originalTop = 200;
    const adjustedTop = originalTop + prependedDelta;

    const runScenario = async (mountRecentTarget: boolean) => {
      const root = new MockElement();
      const pane = buildAgentPane();
      pane.chat.clientHeight = 400;
      pane.chat.scrollHeight = 1400;
      pane.chat.scrollTop = originalTop;
      root.append(pane.pane);

      const olderSlot = new MockElement({ testId: 'older-history-slot' });
      let olderPageLoaded = false;
      const recentTarget = new MockElement({ tag: 'p', text: 'Post-pagination newer summary message below fold' });

      const renderRows = (scroller: MockElement): void => {
        scroller.clearChildren();
        scroller.append(olderSlot);
        if (mountRecentTarget && olderPageLoaded && scroller.scrollTop >= adjustedTop + 400) {
          scroller.append(recentTarget);
        } else {
          scroller.append(new MockElement({
            tag: 'p',
            historyRowId: olderPageLoaded ? 'row-prepended' : 'row-initial',
            dataIndex: '0',
            text: `Window at ${scroller.scrollTop}`,
          }));
        }
      };
      renderRows(pane.chat);

      const mock = createMockDomEnv({
        root,
        onScroll: renderRows,
        onUpwardWheel: (el) => {
          if (el.scrollTop <= 1 && !olderPageLoaded) {
            olderPageLoaded = true;
            pane.chat.scrollHeight += prependedDelta;
            pane.chat.scrollTop = prependedDelta;
            renderRows(pane.chat);
          }
        },
      });

      const outcome = await createWebChatDomAdapter(mock.env).jumpToTurn({
        panelElement: null,
        agentAnchorElement: pane.pill,
        anchors: buildDirectAnchors(['Post-pagination newer summary message below fold'], 'assistant'),
        turnRatio: 0.15,
        signal: new AbortController().signal,
      });

      return { outcome, pane, mock, recentTarget };
    };

    // Case 1: Target sits below the user's original viewport after Pass 3 grew scrollHeight by +1200px.
    // Pass 4 must start directly at adjustedTop (1400) rather than wasting sweeps from stale originalTop (200).
    const found = await runScenario(true);
    expect(found.outcome).toEqual({ status: 'jumped', matchedText: 'post-pagination newer summary message below fold' });
    expect(found.recentTarget.scrollIntoViewCalls).toHaveLength(1);
    const lastZeroIndex = found.mock.scrollEvents.lastIndexOf(0);
    expect(lastZeroIndex).toBeGreaterThan(-1);
    const pass4Scrolls = found.mock.scrollEvents.slice(lastZeroIndex + 1);
    expect(pass4Scrolls[0]).toBe(adjustedTop);

    // Case 2: Target is completely absent — not_found must restore scrollTop to adjustedTop (1400), not stale 200.
    const missing = await runScenario(false);
    expect(missing.outcome).toEqual({ status: 'not_found', reason: 'not_in_chat' });
    expect(missing.pane.chat.scrollTop).toBe(adjustedTop);
  });

  test('aborts immediately when signal is pre-aborted or aborted mid-walk', async () => {
    const root = new MockElement();
    const pane = buildAgentPane();
    pane.chat.clientHeight = 400;
    pane.chat.scrollHeight = 3200;
    pane.chat.scrollTop = 2800;
    pane.chat.append(new MockElement({ tag: 'p', text: 'Unrelated visible row' }));
    root.append(pane.pane);

    const preAborted = new AbortController();
    preAborted.abort();
    const mock1 = createMockDomEnv({ root });
    const preResult = await createWebChatDomAdapter(mock1.env).jumpToTurn({
      panelElement: null,
      agentAnchorElement: pane.pill,
      anchors: buildDirectAnchors(['Missing target text']),
      turnRatio: 0.3,
      signal: preAborted.signal,
    });
    expect(preResult).toEqual({ status: 'aborted' });
    expect(mock1.scrollEvents).toEqual([]);

    const midAbort = new AbortController();
    let scrolls = 0;
    const mock2 = createMockDomEnv({
      root,
      onScroll: () => {
        scrolls += 1;
        if (scrolls === 2) midAbort.abort();
      },
    });
    const midResult = await createWebChatDomAdapter(mock2.env).jumpToTurn({
      panelElement: null,
      agentAnchorElement: pane.pill,
      anchors: buildDirectAnchors(['Never mounted target text']),
      turnRatio: 0.5,
      signal: midAbort.signal,
    });
    expect(midResult).toEqual({ status: 'aborted' });
    expect(scrolls).toBe(2);
  });

  test('terminates gracefully when target is missing, restoring original scrollTop, and handles no_chat / no_record', async () => {
    const emptyRoot = new MockElement();
    const emptyMock = createMockDomEnv({ root: emptyRoot });
    expect(await createWebChatDomAdapter(emptyMock.env).jumpToTurn({
      panelElement: null,
      anchors: buildDirectAnchors(['Anything']),
      turnRatio: 0.5,
      signal: new AbortController().signal,
    })).toEqual({ status: 'not_found', reason: 'no_chat' });

    const root = new MockElement();
    const pane = buildAgentPane();
    pane.chat.clientHeight = 400;
    pane.chat.scrollHeight = 1400;
    pane.chat.scrollTop = 640;
    pane.chat.append(new MockElement({ tag: 'p', text: 'Only existing message in chat' }));
    root.append(pane.pane);
    const mock = createMockDomEnv({ root });
    const adapter = createWebChatDomAdapter(mock.env);

    expect(await adapter.jumpToTurn({
      panelElement: null,
      agentAnchorElement: pane.pill,
      anchors: [],
      turnRatio: 0.5,
      signal: new AbortController().signal,
    })).toEqual({ status: 'not_found', reason: 'no_record' });

    const notFound = await adapter.jumpToTurn({
      panelElement: null,
      agentAnchorElement: pane.pill,
      anchors: buildDirectAnchors(['Completely absent turn phrase']),
      turnRatio: 0.5,
      signal: new AbortController().signal,
    });
    expect(notFound).toEqual({ status: 'not_found', reason: 'not_in_chat' });
    expect(pane.chat.scrollTop).toBe(640);
  });

  test('findChatScrollContainer prefers active agent pill pane and findBestMatchInChat ignores aria-hidden text', () => {
    const root = new MockElement();
    const leftPane = buildAgentPane({ chatRect: { top: 0, bottom: 500, left: 0, right: 400, width: 400, height: 500 } });
    const rightPane = buildAgentPane({ chatRect: { top: 0, bottom: 500, left: 420, right: 820, width: 400, height: 500 } });
    const panel = new MockElement({ rect: { top: 0, bottom: 500, left: 820, right: 1120, width: 300, height: 500 } });
    root.append(leftPane.pane, rightPane.pane, panel);
    const mock = createMockDomEnv({ root });

    expect(findChatScrollContainer(panel, leftPane.pill, mock.env)).toBe(leftPane.chat);
    expect(findChatScrollContainer(panel, null, mock.env)).toBe(rightPane.chat);

    const hiddenBlock = new MockElement({ tag: 'p', ariaHidden: true, text: 'Secret hidden marker phrase' });
    const visibleBlock = new MockElement({ tag: 'p', text: 'Visible chat message marker' });
    leftPane.chat.append(hiddenBlock, visibleBlock);
    expect(findBestMatchInChat(leftPane.chat, buildDirectAnchors(['Secret hidden marker phrase']), 0.5, mock.env)).toBeNull();
    expect(findBestMatchInChat(leftPane.chat, buildDirectAnchors(['Visible chat message marker']), 0.5, mock.env)?.element).toBe(visibleBlock);
  });
});

describe('WorkspaceAgentTracker & followAgents lifecycle', () => {
  test('follows active sessions per workspace, isolates workspaces, and cleans up removed or moved agents', () => {
    const tracker = createWorkspaceAgentTracker();
    const events: number[] = [];
    const stop = tracker.subscribe(() => events.push(tracker.getVersion()));

    tracker.setAgents([
      { id: 'a1', workspaceId: 'w1', activityAt: '2026-12-01T10:00:00Z' },
      { id: 'a2', workspaceId: 'w1', activityAt: '2026-12-01T11:00:00Z' },
      { id: 'bg', workspaceId: 'w1', background: true, activityAt: '2026-12-01T12:00:00Z' },
      { id: 'b1', workspaceId: 'w2', activityAt: '2026-12-01T09:00:00Z' },
    ]);

    expect(tracker.agentsIn('w1')).toEqual(['a2', 'a1']);
    expect(tracker.resolveActive('w1')).toBe('a2');
    expect(tracker.resolveActive('w2')).toBe('b1');

    tracker.select('w1', 'a1');
    expect(tracker.resolveActive('w1')).toBe('a1');
    expect(tracker.resolveActive('w1', 'a2')).toBe('a2');
    // Foreign agent ID from another workspace cannot hijack w1.
    expect(tracker.resolveActive('w1', 'b1')).toBe('a1');

    // Pill handle deduplication & ping().
    const anchor = { id: 'pill-a1' };
    tracker.setPillElement('w1', 'a1', anchor);
    const v1 = tracker.getVersion();
    tracker.setPillElement('w1', 'a1', anchor);
    expect(tracker.getVersion()).toBe(v1);
    expect(tracker.getPillElement('w1', 'a1')).toBe(anchor);
    expect(tracker.pillElementsIn('w1')).toEqual([{ agentId: 'a1', element: anchor }]);
    tracker.ping();
    expect(tracker.getVersion()).toBe(v1 + 1);

    tracker.removeAgent('a1');
    expect(tracker.resolveActive('w1')).toBe('a2');
    expect(tracker.getPillElement('w1', 'a1')).toBeNull();

    // Moving last foreground agent out exposes background agent, then yields undefined once removed.
    tracker.upsertAgent({ id: 'a2', workspaceId: 'w2', activityAt: '2026-12-01T13:00:00Z' });
    expect(tracker.agentsIn('w1')).toEqual(['bg']);
    tracker.removeAgent('bg');
    expect(tracker.resolveActive('w1')).toBeUndefined();
    expect(tracker.resolveActive('w2')).toBe('a2');

    stop();
    expect(events.length).toBeGreaterThan(0);
  });

  test('every listed agent with a workspace gets one pill that follows moves, snapshots, removals, and unsubscribes on stop', async () => {
    const pills = new Map<string, { workspaceId: string; button: PluginButton }>();
    let added = 0;
    let unsubscribed = 0;
    let observer: { snapshot(snapshot: unknown): void; update(message: unknown): void } | undefined;

    const client = {
      addComposerPill({ agentId, workspaceId, button }: { agentId: string; workspaceId: string; button: PluginButton }) {
        added += 1;
        const pill = { workspaceId, button };
        pills.set(agentId, pill);
        return { update() {}, remove() { if (pills.get(agentId) === pill) pills.delete(agentId); } };
      },
      paseo: {
        agents: {
          list: async () => ({
            subscription: {
              subscribe(next: typeof observer) {
                observer = next;
                return () => { unsubscribed += 1; };
              },
            },
          }),
        },
      },
    } as unknown as Pick<PluginClientContext, 'paseo' | 'addComposerPill'>;

    const tracker = createWorkspaceAgentTracker();
    const stop = followAgents(
      client,
      'session-map',
      ({ agentId, workspaceId }) => ({ title: `Map of ${agentId} in ${workspaceId}`, icon: 'Map', behavior: { kind: 'action', onPress() {} } }),
      tracker,
    );
    await Promise.resolve();
    await Promise.resolve();

    observer!.snapshot({ entries: [{ agent: { id: 'a1', workspaceId: 'w1' } }, { agent: { id: 'a2', workspaceId: 'w1' } }, { agent: { id: 'draft' } }] });
    expect([...pills.keys()]).toEqual(['a1', 'a2']);
    expect(pills.get('a1')!.button.title).toBe('Map of a1 in w1');
    expect(tracker.agentsIn('w1')).toEqual(['a1', 'a2']);

    // Same workspace update leaves pill intact; workspace move recreates pill in target workspace.
    observer!.update({ type: 'agent_update', payload: { kind: 'upsert', agent: { id: 'a1', workspaceId: 'w1' } } });
    expect(added).toBe(2);
    observer!.update({ type: 'agent_update', payload: { kind: 'upsert', agent: { id: 'a1', workspaceId: 'w2' } } });
    expect(pills.get('a1')!.workspaceId).toBe('w2');
    observer!.update({ type: 'agent_update', payload: { kind: 'remove', agentId: 'a2' } });
    expect([...pills.keys()]).toEqual(['a1']);

    // Snapshot replaces the full set.
    observer!.snapshot({ entries: [{ agent: { id: 'a3', workspaceId: 'w1' } }] });
    expect([...pills.keys()]).toEqual(['a3']);

    stop();
    expect(unsubscribed).toBe(1);
    expect(pills.size).toBe(0);
    observer!.update({ type: 'agent_update', payload: { kind: 'upsert', agent: { id: 'a4', workspaceId: 'w1' } } });
    expect(pills.size).toBe(0);
  });

  test('followAgents ignores late list resolution if stopped before agents.list resolves', async () => {
    let added = 0;
    let subscribeCalled = false;
    let resolveList!: (value: { subscription: { subscribe(obs: unknown): () => void } }) => void;

    const client = {
      addComposerPill() {
        added += 1;
        return { update() {}, remove() {} };
      },
      paseo: {
        agents: {
          list: () => new Promise<{ subscription: { subscribe(obs: unknown): () => void } }>((resolve) => {
            resolveList = resolve;
          }),
        },
      },
    } as unknown as Pick<PluginClientContext, 'paseo' | 'addComposerPill'>;

    const stopEarly = followAgents(
      client,
      'session-map',
      () => ({ title: 'Map', icon: 'Map', behavior: { kind: 'action', onPress() {} } }),
    );
    stopEarly();
    resolveList({
      subscription: {
        subscribe() {
          subscribeCalled = true;
          return () => {};
        },
      },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(subscribeCalled).toBe(false);
    expect(added).toBe(0);
  });
});

describe('anchor builders & matching edge cases', () => {
  test('normalizeForMatch, compactForMatch, and effectiveAnchorWeight handle smart quotes, whitespace, and CJK', () => {
    expect(normalizeForMatch('  “Hello”\t\n  World  ')).toBe('"hello" world');
    expect(normalizeForMatch(' \t ‘Alpha’\n“Beta”   Gamma ')).toBe("'alpha' \"beta\" gamma");
    expect(compactForMatch(normalizeForMatch('A  B\tC'))).toBe('abc');
    expect(effectiveAnchorWeight('选永久保留不脱敏')).toBe(16);
    expect(effectiveAnchorWeight('ok')).toBe(2);
    expect(effectiveAnchorWeight('fix测试')).toBe(7);
  });

  test('buildDirectAnchors strips markdown/URLs, skips structural noise, deduplicates, and places strong anchors first', () => {
    const cjkDirect = buildDirectAnchors(['全部 4 步已完成上线，新的 Task Manager 已在 Paseo 侧边栏运行。'], 'assistant');
    expect(cjkDirect[0]?.strong).toBe(true);
    expect(cjkDirect[0]?.source).toBe('assistant');

    const anchors = buildDirectAnchors(
      [
        '```ts',
        '---',
        '<section>',
        'ok',
        '> - **[Release Guide](https://example.com/docs)** verifying session chat bridge scroll recovery and highlight animation cleanly',
        'ok',
      ],
      'user',
      'Fallback display summary text',
    );

    expect(anchors.length).toBeGreaterThanOrEqual(3);
    expect(anchors[0]?.strong).toBe(true);
    expect(anchors[0]?.source).toBe('user');
    expect(anchors[0]?.normalized.length).toBeLessThanOrEqual(64);
    expect(anchors.some((a) => a.normalized.includes('https://'))).toBe(false);
    const weakMatches = anchors.filter((a) => a.compact === 'ok');
    expect(weakMatches).toHaveLength(1);
    expect(anchors.indexOf(weakMatches[0]!)).toBeGreaterThan(0);
    expect(anchors.some((a) => a.source === 'summary' && a.normalized === 'fallback display summary text')).toBe(true);
  });

  test('buildTurnAnchors prioritises strong user/assistant over callbacks, strips URLs/Markdown, and enforces line/length bounds', () => {
    const withUrl = buildTurnAnchors([
      { kind: 'user', text: 'ok 没问题 按照这个计划开始写详细开发计划 https://github.com/example/repo' },
    ]);
    expect(withUrl[0]?.source).toBe('user');
    expect(withUrl[0]?.strong).toBe(true);
    expect(withUrl[0]?.normalized).toBe('ok 没问题 按照这个计划开始写详细开发计划');

    const shortUser = buildTurnAnchors([
      { kind: 'user', text: 'ok' },
      { kind: 'assistant', text: '## 问题 1：你说得对\n- **远端已经登记。** 我刚查了配置。' },
    ]);
    expect(shortUser[0]?.source).toBe('assistant');
    expect(shortUser[0]?.strong).toBe(true);
    expect(shortUser[0]?.normalized).toBe('问题 1：你说得对');

    const callbackTurn = buildTurnAnchors([
      { kind: 'assistant', text: 'Agent d346f632-60b3-410b-9cc2-17ef56584b4d (hello) finished.\n<agent-response>\n---' },
      { kind: 'assistant', text: 'B15、B16 完成了（`25d26d0`）。这次部署换到新建工作树。' },
    ]);
    expect(callbackTurn[0]?.normalized).toContain('b15、b16 完成了（25d26d0）');

    const manyLines = Array.from({ length: 10 }, (_, idx) => `Line ${idx + 1} with distinctive diagnostic payload number ${idx + 1}`).join('\n');
    const bounded = buildTurnAnchors(
      [
        { kind: 'tool', text: '', tool: { name: 'Bash', input: 'ls' } },
        { kind: 'tool', text: '', tool: { name: 'Bash', input: 'npm test -- replay --grep far-behind' } },
        { kind: 'assistant', text: manyLines },
      ],
      'Replay in pages of 500 edits',
    );
    expect(bounded.some((a) => a.normalized.includes('line 7 with distinctive'))).toBe(false);
    expect(bounded.some((a) => a.compact === 'ls')).toBe(false);
    expect(bounded.some((a) => a.source === 'tool' && a.normalized.includes('npm test -- replay'))).toBe(true);
    expect(bounded[bounded.length - 1]?.source).toBe('summary');
  });

  test('buildTurnAnchors respects prefer: assistant so key-moment fallback jumps land on the model answer first', () => {
    const items: TurnRecordItem[] = [
      { kind: 'user', text: 'Should we switch the storage engine to SQLite WAL mode or stay on JSON files?' },
      { kind: 'assistant', text: 'Switching to SQLite WAL mode eliminates lock contention across parallel readers.' },
    ];

    const userFirst = buildTurnAnchors(items, 'Adopted SQLite WAL mode');
    expect(userFirst[0]?.source).toBe('user');

    const assistantFirst = buildTurnAnchors(items, 'Adopted SQLite WAL mode', { prefer: 'assistant' });
    expect(assistantFirst[0]?.source).toBe('assistant');
    expect(assistantFirst[0]?.strong).toBe(true);
    expect(assistantFirst[0]?.normalized).toContain('switching to sqlite wal mode');
    expect(assistantFirst.some((a) => a.source === 'user')).toBe(true);
  });

  test('createWebChatDomAdapter supports injected ChatDomEnv regardless of Platform.OS', () => {
    platformState.OS = 'android';
    const root = new MockElement();
    const mock = createMockDomEnv({ root });
    const adapter = createWebChatDomAdapter(mock.env);
    expect(adapter.isSupported).toBe(true);
    expect(adapter.detectActiveAgent([], [], null)).toBeNull();
  });
});
