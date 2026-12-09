import { useSyncExternalStore } from 'react';

export type StewardScope = { projectId?: string; projectTitle?: string };
export type StewardLayoutMode = 'side' | 'workbench';
export type StewardHistoryFilter = 'all' | 'project';
export type StewardAttempt = { text: string; key: string };

export type StewardDockState = {
  open: boolean;
  layoutMode: StewardLayoutMode;
  activeAgentId: string | null;
  scope: StewardScope;
  historyFilter: StewardHistoryFilter;
  showHistory: boolean;
  showArchived: boolean;
  drafts: Record<string, string>;
  attempts: Record<string, StewardAttempt>;
  sending: Record<string, boolean>;
  errors: Record<string, string>;
  selectedSections: Record<string, number>;
  scrollOffsets: Record<string, number>;
  handledRequest?: string;
};

export const INITIAL_STEWARD_DOCK: StewardDockState = {
  open: false,
  layoutMode: 'side',
  activeAgentId: null,
  scope: {},
  historyFilter: 'all',
  showHistory: false,
  showArchived: false,
  drafts: {},
  attempts: {},
  sending: {},
  errors: {},
  selectedSections: {},
  scrollOffsets: {},
};

/** Draft/send state key for either an active Steward agent or a new-chat composer scoped to a project. */
export function stewardDraftKey(activeAgentId: string | null, projectId?: string): string {
  return activeAgentId ? `agent:${activeAgentId}` : `new:${projectId ?? ''}`;
}

export type OpenStewardOptions = {
  scope?: StewardScope;
  agentId?: string | null;
  layoutMode?: StewardLayoutMode;
  request?: string;
  forceNew?: boolean;
};

type Listener = () => void;

export function createStewardStore() {
  const states = new Map<string, StewardDockState>();
  const listeners = new Map<string, Set<Listener>>();

  function get(namespace: string): StewardDockState {
    return states.get(namespace) ?? INITIAL_STEWARD_DOCK;
  }

  function set(namespace: string, updater: (prev: StewardDockState) => StewardDockState): StewardDockState {
    const prev = get(namespace);
    const next = updater(prev);
    if (next === prev) return prev;
    states.set(namespace, next);
    const subs = listeners.get(namespace);
    if (subs) for (const listener of [...subs]) listener();
    return next;
  }

  function subscribe(namespace: string, listener: Listener): () => void {
    let subs = listeners.get(namespace);
    if (!subs) {
      subs = new Set();
      listeners.set(namespace, subs);
    }
    subs.add(listener);
    return () => {
      subs?.delete(listener);
      if (subs?.size === 0) listeners.delete(namespace);
    };
  }

  function open(namespace: string, options: OpenStewardOptions = {}): StewardDockState {
    return set(namespace, (prev) => {
      if (options.request !== undefined && prev.handledRequest === options.request) return prev;
      const nextScope = options.scope !== undefined ? options.scope : prev.scope;
      const projectChanged = options.scope !== undefined && options.scope.projectId !== prev.scope.projectId;
      let nextAgentId = prev.activeAgentId;
      if (options.agentId !== undefined) nextAgentId = options.agentId;
      else if (options.forceNew || (projectChanged && nextScope.projectId)) nextAgentId = null;

      const nextFilter: StewardHistoryFilter = nextScope.projectId
        ? (projectChanged ? 'project' : prev.historyFilter)
        : 'all';

      return {
        ...prev,
        open: true,
        layoutMode: options.layoutMode ?? prev.layoutMode,
        activeAgentId: nextAgentId,
        scope: nextScope,
        historyFilter: nextFilter,
        ...(options.request !== undefined ? { handledRequest: options.request } : {}),
      };
    });
  }

  function close(namespace: string): StewardDockState {
    return set(namespace, (prev) => (prev.open ? { ...prev, open: false } : prev));
  }

  function setLayoutMode(namespace: string, layoutMode: StewardLayoutMode): StewardDockState {
    return set(namespace, (prev) => (prev.layoutMode === layoutMode ? prev : { ...prev, layoutMode }));
  }

  function selectAgent(namespace: string, agentId: string | null, scope?: StewardScope): StewardDockState {
    return set(namespace, (prev) => ({
      ...prev,
      activeAgentId: agentId,
      ...(scope !== undefined ? { scope } : {}),
    }));
  }

  function startNewChat(namespace: string, scope?: StewardScope): StewardDockState {
    return set(namespace, (prev) => {
      const nextScope = scope !== undefined ? scope : prev.scope;
      return {
        ...prev,
        activeAgentId: null,
        scope: nextScope,
        historyFilter: nextScope.projectId ? prev.historyFilter : 'all',
      };
    });
  }

  /**
   * Keeps the Ask Steward side panel open and intact across Session Weaver dashboard navigation on wide screens;
   * on compact layouts, yields the screen to the opened record while retaining the active conversation to return to.
   */
  function prepareForNavigation(namespace: string, { compact }: { compact: boolean }): StewardDockState {
    return set(namespace, (prev) => {
      if (compact) return prev.open ? { ...prev, open: false } : prev;
      if (prev.open && prev.layoutMode === 'side') return prev;
      return { ...prev, open: true, layoutMode: 'side' };
    });
  }

  /** Transfers an active conversation from a workspace panel into the main Session Weaver host dock. */
  function handoff(fromNamespace: string, toNamespace: string, { compact }: { compact: boolean }): StewardDockState {
    const source = get(fromNamespace);
    return set(toNamespace, (prev) => ({
      ...prev,
      open: !compact,
      layoutMode: 'side',
      activeAgentId: source.activeAgentId,
      scope: source.scope,
      selectedSections: { ...prev.selectedSections, ...source.selectedSections },
      scrollOffsets: { ...prev.scrollOffsets, ...source.scrollOffsets },
    }));
  }

  function setShowHistory(namespace: string, showHistory: boolean): StewardDockState {
    return set(namespace, (prev) => (prev.showHistory === showHistory ? prev : { ...prev, showHistory }));
  }

  function setShowArchived(namespace: string, showArchived: boolean): StewardDockState {
    return set(namespace, (prev) => (prev.showArchived === showArchived ? prev : { ...prev, showArchived }));
  }

  function setHistoryFilter(namespace: string, historyFilter: StewardHistoryFilter): StewardDockState {
    return set(namespace, (prev) => (prev.historyFilter === historyFilter ? prev : { ...prev, historyFilter }));
  }

  function setDraft(namespace: string, key: string, value: string): StewardDockState {
    return set(namespace, (prev) => (prev.drafts[key] === value ? prev : { ...prev, drafts: { ...prev.drafts, [key]: value } }));
  }

  function setSendState(
    namespace: string,
    key: string,
    patch: { sending?: boolean; error?: string; attempt?: StewardAttempt | null; clearDraft?: boolean },
  ): StewardDockState {
    return set(namespace, (prev) => {
      const nextSending = patch.sending === undefined ? prev.sending : { ...prev.sending, [key]: patch.sending };
      const nextErrors = { ...prev.errors };
      if (patch.error !== undefined) {
        if (patch.error === '') delete nextErrors[key];
        else nextErrors[key] = patch.error;
      }
      const nextAttempts = { ...prev.attempts };
      if (patch.attempt === null) delete nextAttempts[key];
      else if (patch.attempt !== undefined) nextAttempts[key] = patch.attempt;
      const nextDrafts = patch.clearDraft ? { ...prev.drafts, [key]: '' } : prev.drafts;
      return { ...prev, sending: nextSending, errors: nextErrors, attempts: nextAttempts, drafts: nextDrafts };
    });
  }

  function setSelectedSection(namespace: string, messageKey: string, index: number): StewardDockState {
    return set(namespace, (prev) => (prev.selectedSections[messageKey] === index
      ? prev
      : { ...prev, selectedSections: { ...prev.selectedSections, [messageKey]: index } }));
  }

  function setScrollOffset(namespace: string, agentKey: string, offset: number): StewardDockState {
    return set(namespace, (prev) => (prev.scrollOffsets[agentKey] === offset
      ? prev
      : { ...prev, scrollOffsets: { ...prev.scrollOffsets, [agentKey]: offset } }));
  }

  function reset(namespace?: string): void {
    if (namespace === undefined) {
      const keys = [...states.keys()];
      states.clear();
      for (const key of keys) {
        const subs = listeners.get(key);
        if (subs) for (const listener of [...subs]) listener();
      }
      return;
    }
    states.delete(namespace);
    const subs = listeners.get(namespace);
    if (subs) for (const listener of [...subs]) listener();
  }

  return {
    get,
    subscribe,
    open,
    close,
    setLayoutMode,
    selectAgent,
    startNewChat,
    prepareForNavigation,
    handoff,
    setShowHistory,
    setShowArchived,
    setHistoryFilter,
    setDraft,
    setSendState,
    setSelectedSection,
    setScrollOffset,
    reset,
  };
}

export const stewardStore = createStewardStore();

export function useStewardDock(namespace: string): StewardDockState {
  return useSyncExternalStore(
    (listener) => stewardStore.subscribe(namespace, listener),
    () => stewardStore.get(namespace),
    () => stewardStore.get(namespace),
  );
}
