import type {
  PaseoAgent, PaseoAgentHandle, PaseoAgentPermissionResponse, PaseoAgentTimelineEvent,
} from '@getpaseo/client';
import { usePaseo, useRpc, type PluginClientContext } from '@getpaseo/plugin/client';
import { Icon } from '@getpaseo/plugin/client/ui';
import type { AgentPermissionRequest, AgentTimelineItem } from '@getpaseo/protocol/agent-types';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  createContext, useCallback, useContext, useEffect, useMemo, useRef, useState,
  type ReactElement, type ReactNode,
} from 'react';
import { BackHandler, KeyboardAvoidingView, Platform, Pressable, ScrollView, Text, TextInput, View } from 'react-native';

import { ANALYSIS_ROLE_LABEL } from '../../src/shared/model-settings.ts';
import { baseHome } from '../shared/base.ts';
import { askSteward } from '../shared/models.ts';
import { BaseNavigationProvider, useBase, useBaseQuery } from './base/data.ts';
import { useCenterStatus } from './center-state.ts';
import { StewardAction, StewardAnswer } from './steward-answer.tsx';
import { StewardHistoryList } from './steward-history.tsx';
import {
  humanToolName, stewardSessionProjectId, stewardSessionTitle, type StewardHistoryEntry,
} from './steward-model.ts';
import { StewardPermissions } from './steward-permissions.tsx';
import {
  stewardDraftKey, stewardStore, useStewardDock,
  type StewardLayoutMode, type StewardScope,
} from './steward-store.ts';

const row = { flexDirection: 'row', flexWrap: 'wrap', gap: 6, alignItems: 'center' } as const;
const STEWARD_ROLE = 'steward';
const SPLIT_MIN_WIDTH = 920;
const WORKBENCH_SIDEBAR_MIN_WIDTH = 900;

function Words({ children, tone = 'normal' }: { children: ReactNode; tone?: 'normal' | 'heading' | 'muted' | 'warning' }): ReactElement {
  const { theme: { colors } } = useBase();
  const size = { normal: 15, heading: 17, muted: 13, warning: 14 }[tone];
  return (
    <Text style={{
      color: tone === 'muted' ? colors.foregroundMuted : tone === 'warning' ? colors.statusWarning : colors.foreground,
      fontSize: size,
      lineHeight: size + 7,
      fontWeight: tone === 'heading' ? '600' : '400',
    }}>
      {children}
    </Text>
  );
}

function ToolbarButton({
  icon,
  label,
  accessibilityLabel,
  active = false,
  onPress,
}: {
  icon: string;
  label?: string;
  accessibilityLabel: string;
  active?: boolean;
  onPress(): void;
}): ReactElement {
  const { theme: { colors } } = useBase();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ selected: active }}
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: 'row',
        alignItems: 'center',
        gap: 5,
        paddingHorizontal: label ? 8 : 7,
        paddingVertical: 6,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: active ? colors.accent : colors.border,
        backgroundColor: active || pressed ? colors.surface2 : 'transparent',
      })}
    >
      <Icon name={icon} size={14} color={active ? colors.accent : colors.foreground} />
      {label && (
        <Text style={{ color: active ? colors.foreground : colors.foregroundMuted, fontSize: 12.5, fontWeight: active ? '600' : '500' }}>
          {label}
        </Text>
      )}
    </Pressable>
  );
}

export type OpenStewardInput = StewardScope & {
  agentId?: string | null;
  layoutMode?: StewardLayoutMode;
  forceNew?: boolean;
};

const OpenSteward = createContext<(options?: OpenStewardInput) => void>(() => {});
export const useOpenSteward = () => useContext(OpenSteward);

type StewardMessage = {
  seq: number;
  key: string;
  role: 'You' | 'Steward' | 'Error';
  text: string;
};

type ActiveTool = {
  callId: string;
  name: string;
  status: 'running' | 'completed' | 'failed' | 'canceled';
};

type TimelineRefetch = PaseoAgentHandle['timeline']['refetch'];
type TimelinePage = Awaited<ReturnType<TimelineRefetch>>;
type TimelineCursor = NonNullable<NonNullable<Parameters<TimelineRefetch>[0]>['cursor']>;

type OlderTimelineState = {
  agentId: string;
  epoch: string;
  messages: StewardMessage[];
  startCursor: TimelineCursor | null;
  hasOlder: boolean;
};

function extractTimelineItems(entries: TimelinePage['entries']): {
  messages: StewardMessage[];
  runningTools: ActiveTool[];
} {
  const messages: StewardMessage[] = [];
  const runningTools: ActiveTool[] = [];
  for (const { item, seqStart } of entries) {
    if (item.type === 'error') {
      messages.push({ seq: seqStart, key: `${seqStart}:error`, role: 'Error', text: item.message });
    } else if (item.type === 'assistant_message') {
      messages.push({ seq: seqStart, key: `${seqStart}:assistant`, role: 'Steward', text: item.text });
    } else if (item.type === 'user_message') {
      messages.push({ seq: seqStart, key: `${seqStart}:user`, role: 'You', text: item.text });
    } else if (item.type === 'tool_call' && item.status === 'running') {
      runningTools.push({ callId: item.callId, name: humanToolName(item.name), status: 'running' });
    }
  }
  return { messages, runningTools };
}

function mergeMessages(older: readonly StewardMessage[], newer: readonly StewardMessage[]): StewardMessage[] {
  if (older.length === 0) return [...newer];
  const byKey = new Map<string, StewardMessage>();
  for (const msg of older) byKey.set(msg.key, msg);
  for (const msg of newer) byKey.set(msg.key, msg);
  return [...byKey.values()].sort((a, b) => a.seq - b.seq);
}

/**
 * Wraps a Session Weaver screen or workspace panel with a persistent Ask Steward dock.
 * State lives in `stewardStore` keyed by `namespace`, so navigating across dashboard screens
 * keeps the Ask Steward side panel, active conversation, tab selections, scroll offset, and drafts intact.
 */
export function StewardHost({
  children,
  namespace,
  handoffNamespace,
  request,
  defaultOpen = false,
  defaultLayoutMode,
  projectId,
  projectTitle,
  active,
  openSource,
}: StewardScope & {
  children: ReactNode;
  namespace: string;
  handoffNamespace?: string;
  request?: string;
  defaultOpen?: boolean;
  defaultLayoutMode?: StewardLayoutMode;
  active: boolean;
  openSource: PluginClientContext['openScreen'];
}): ReactElement {
  const { layout } = useBase();
  const [width, setWidth] = useState(0);
  const dock = useStewardDock(namespace);
  const didDefaultOpen = useRef(false);

  useEffect(() => {
    if (!defaultOpen || didDefaultOpen.current) return;
    didDefaultOpen.current = true;
    stewardStore.open(namespace, {
      ...(projectId || projectTitle ? { scope: { projectId, projectTitle } } : {}),
      layoutMode: defaultLayoutMode ?? 'workbench',
    });
  }, [defaultOpen, defaultLayoutMode, namespace, projectId, projectTitle]);

  useEffect(() => {
    if (!request) return;
    stewardStore.open(namespace, {
      ...(projectId || projectTitle ? { scope: { projectId, projectTitle } } : {}),
      ...(defaultLayoutMode ? { layoutMode: defaultLayoutMode } : {}),
      request,
    });
  }, [defaultLayoutMode, namespace, projectId, projectTitle, request]);

  const open = useCallback((options: OpenStewardInput = {}) => {
    const { agentId, layoutMode, forceNew, ...scope } = options;
    const hasScope = scope.projectId !== undefined || scope.projectTitle !== undefined;
    stewardStore.open(namespace, {
      ...(hasScope ? { scope } : {}),
      ...(agentId !== undefined ? { agentId } : {}),
      ...(layoutMode !== undefined ? { layoutMode } : {}),
      ...(forceNew !== undefined ? { forceNew } : {}),
    });
  }, [namespace]);

  const close = useCallback(() => {
    stewardStore.close(namespace);
  }, [namespace]);

  const split = !layout.compact && width >= SPLIT_MIN_WIDTH;
  const isWorkbench = dock.open && dock.layoutMode === 'workbench';
  const hideMain = dock.open && (isWorkbench || !split);
  const sideWidth = Math.min(540, Math.max(380, Math.round(width * 0.4)));

  const openCitation = useCallback<PluginClientContext['openScreen']>((input) => {
    const compact = layout.compact || (width > 0 && width < SPLIT_MIN_WIDTH);
    if (handoffNamespace) {
      stewardStore.handoff(namespace, handoffNamespace, { compact });
    } else {
      stewardStore.prepareForNavigation(namespace, { compact });
    }
    openSource(input);
  }, [handoffNamespace, layout.compact, namespace, openSource, width]);

  return (
    <OpenSteward.Provider value={open}>
      <View
        style={{ flex: 1, minHeight: 0, flexDirection: 'row' }}
        onLayout={(e) => setWidth(e.nativeEvent.layout.width)}
      >
        <View style={{ flex: 1, minWidth: 0, minHeight: 0, display: hideMain ? 'none' : 'flex' }}>
          {children}
        </View>
        {dock.open && (
          <View style={isWorkbench || !split ? { flex: 1, minWidth: 0, minHeight: 0 } : { width: sideWidth, minHeight: 0 }}>
            <BaseNavigationProvider openScreen={openCitation}>
              <StewardPane
                namespace={namespace}
                active={active}
                split={split}
                containerWidth={width}
                close={close}
              />
            </BaseNavigationProvider>
          </View>
        )}
      </View>
    </OpenSteward.Provider>
  );
}

function StewardPane({
  namespace,
  active,
  split,
  containerWidth,
  close,
}: {
  namespace: string;
  active: boolean;
  split: boolean;
  containerWidth: number;
  close(): void;
}): ReactElement {
  const { host, layout, theme: { colors }, openScreen, openSettings } = useBase();
  const api = usePaseo();
  const create = useRpc(askSteward);
  const cache = useQueryClient();
  const dock = useStewardDock(namespace);
  const center = useCenterStatus(host.id, { enabled: active });
  const isClientMode = center.data?.mode === 'remote';

  const scrollRef = useRef<ScrollView>(null);
  const atEnd = useRef(true);
  const scrollYRef = useRef(0);
  const scrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const restoredForAgentRef = useRef<string | null>(null);
  const panel = useRef<View>(null);
  const input = useRef<TextInput>(null);
  const previousFocus = useRef<HTMLElement | null>(null);

  const [workbenchSidebarHidden, setWorkbenchSidebarHidden] = useState(false);
  const [olderState, setOlderState] = useState<OlderTimelineState | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [archivingId, setArchivingId] = useState<string | null>(null);
  const [permBusyId, setPermBusyId] = useState<string | null>(null);
  const [permError, setPermError] = useState<string | undefined>(undefined);
  const [liveStatus, setLiveStatus] = useState<PaseoAgent['status'] | undefined>(undefined);
  const [liveTools, setLiveTools] = useState<Record<string, ActiveTool>>({});
  const [streamingText, setStreamingText] = useState('');

  const activeAgentId = dock.activeAgentId;
  const draftKey = stewardDraftKey(activeAgentId, dock.scope.projectId);
  const draft = dock.drafts[draftKey] ?? '';
  const sending = Boolean(dock.sending[draftKey]);
  const error = dock.errors[draftKey];
  const attempt = dock.attempts[draftKey];

  const isWorkbench = dock.layoutMode === 'workbench';
  const canToggleLayout = !layout.compact && containerWidth >= SPLIT_MIN_WIDTH;
  const isWorkbenchWide = isWorkbench && containerWidth >= WORKBENCH_SIDEBAR_MIN_WIDTH;
  const showSidebar = isWorkbenchWide && !workbenchSidebarHidden;
  const showDrawer = !isWorkbenchWide && dock.showHistory;

  // Project titles map for resolving `task-manager/project` labels on Paseo-persisted Steward sessions.
  const homeQuery = useBaseQuery(baseHome, { language: 'en' }, active && !isClientMode);
  const projectTitles = useMemo<Record<string, string>>(() => {
    const map: Record<string, string> = {};
    const home = homeQuery.data && 'value' in homeQuery.data ? homeQuery.data.value : undefined;
    if (home) {
      for (const line of home.lines) map[line.project_id] = line.title;
      for (const closed of home.closed) map[closed.project_id] = closed.title;
    }
    if (dock.scope.projectId && dock.scope.projectTitle) {
      map[dock.scope.projectId] = dock.scope.projectTitle;
    }
    return map;
  }, [dock.scope.projectId, dock.scope.projectTitle, homeQuery.data]);

  // Paseo-backed Steward conversation history (includes `background: true` agents).
  const historyQuery = useQuery({
    queryKey: ['steward-history', host.id, dock.showArchived],
    enabled: active && !isClientMode,
    retry: false,
    queryFn: async (): Promise<StewardHistoryEntry[]> => {
      const result = await api.agents.list({
        includeBackground: true,
        filter: {
          labels: { [ANALYSIS_ROLE_LABEL]: STEWARD_ROLE },
          includeBackground: true,
          includeArchived: dock.showArchived,
        },
        sort: [{ key: 'updated_at', direction: 'desc' }],
        page: { limit: 50 },
      });
      return result.entries;
    },
    refetchInterval: active && !isClientMode ? 15_000 : false,
  });

  // Active Steward conversation timeline (tail page + snapshot).
  const timeline = useQuery({
    queryKey: ['steward-conversation', host.id, activeAgentId],
    enabled: active && !isClientMode && !!activeAgentId,
    retry: false,
    queryFn: async () => {
      const handle = api.agents.ref(activeAgentId!);
      const page = await handle.timeline.refetch({ direction: 'tail', limit: 64, projection: 'projected' });
      if (page.error) throw new Error(page.error);
      const snapshot = page.agent ?? (await handle.refresh())?.agent ?? null;
      const { messages, runningTools } = extractTimelineItems(page.entries);
      return {
        agent: snapshot,
        status: snapshot?.status ?? 'unavailable',
        archived: Boolean(snapshot?.archivedAt),
        pendingPermissions: (snapshot?.pendingPermissions ?? []) as AgentPermissionRequest[],
        hasOlder: page.hasOlder,
        startCursor: page.startCursor,
        epoch: page.epoch,
        messages,
        runningTools,
      };
    },
    refetchInterval: (q) => {
      if (!active || isClientMode) return false;
      const status = q.state.data?.status;
      return status === 'running' || status === 'initializing' ? 2_000 : 12_000;
    },
  });

  // Reset transient stream/paging state when switching conversations.
  useEffect(() => {
    setOlderState(null);
    setLoadingOlder(false);
    setLiveStatus(undefined);
    setLiveTools({});
    setStreamingText('');
    setPermBusyId(null);
    setPermError(undefined);
    restoredForAgentRef.current = null;
    const saved = activeAgentId ? dock.scrollOffsets[activeAgentId] : undefined;
    atEnd.current = saved === undefined || saved <= 0;
    scrollYRef.current = saved ?? 0;
  }, [activeAgentId]);

  // Drop older pages if the daemon replaced the timeline epoch.
  useEffect(() => {
    if (!olderState || !timeline.data) return;
    if (olderState.agentId !== activeAgentId || olderState.epoch !== timeline.data.epoch) {
      setOlderState(null);
    }
  }, [activeAgentId, olderState, timeline.data]);

  // Flush pending scroll offset on unmount or agent change so navigation preserves exact position.
  useEffect(() => {
    const agentKey = activeAgentId;
    return () => {
      if (scrollTimerRef.current) {
        clearTimeout(scrollTimerRef.current);
        scrollTimerRef.current = null;
      }
      if (agentKey) {
        stewardStore.setScrollOffset(namespace, agentKey, Math.round(scrollYRef.current));
      }
    };
  }, [activeAgentId, namespace]);

  // Live Paseo timeline + agent status subscriptions for real-time tool progress, streaming preview, and instant refresh.
  useEffect(() => {
    if (!active || isClientMode || !activeAgentId) return;
    let disposed = false;
    const handle = api.agents.ref(activeAgentId);

    const refreshConversation = (alsoHistory = false) => {
      if (disposed) return;
      void cache.invalidateQueries({ queryKey: ['steward-conversation', host.id, activeAgentId] });
      if (alsoHistory) {
        void cache.invalidateQueries({ queryKey: ['steward-history', host.id] });
      }
    };

    const timelineSub = handle.timeline.subscribe((ev: PaseoAgentTimelineEvent) => {
      if (disposed) return;
      const event = ev.event;
      if (event.type === 'timeline') {
        const item = event.item as AgentTimelineItem;
        if (item.type === 'tool_call') {
          setLiveTools((prev) => ({
            ...prev,
            [item.callId]: { callId: item.callId, name: humanToolName(item.name), status: item.status },
          }));
        } else if (item.type === 'assistant_message') {
          setStreamingText(item.text);
        } else if (item.type === 'user_message' || item.type === 'error') {
          refreshConversation(false);
        }
      } else if (event.type === 'turn_started') {
        setLiveStatus('running');
        setLiveTools({});
        setStreamingText('');
        refreshConversation(true);
      } else if (event.type === 'turn_completed' || event.type === 'turn_failed' || event.type === 'turn_canceled') {
        setLiveStatus(undefined);
        setLiveTools({});
        setStreamingText('');
        refreshConversation(true);
      } else if (
        event.type === 'permission_requested'
        || event.type === 'permission_resolved'
        || event.type === 'attention_required'
        || event.type === 'subscription_restored'
        || event.type === 'replacement'
        || event.type === 'error'
      ) {
        refreshConversation(true);
      }
    });
    void timelineSub.ready.catch(() => undefined);

    const unsubAgent = handle.subscribe((update) => {
      if (disposed) return;
      if (update.kind === 'upsert') {
        setLiveStatus(update.agent.status);
        if (update.agent.status !== 'running' && update.agent.status !== 'initializing') {
          setLiveTools({});
          setStreamingText('');
        }
        refreshConversation(true);
      }
    });

    return () => {
      disposed = true;
      try { timelineSub(); } catch { /* ignore */ }
      try { unsubAgent(); } catch { /* ignore */ }
    };
  }, [active, activeAgentId, api, cache, host.id, isClientMode]);

  const effectiveStatus = liveStatus ?? timeline.data?.status ?? 'unavailable';
  const isRunning = effectiveStatus === 'running' || effectiveStatus === 'initializing';
  const isArchived = Boolean(timeline.data?.archived);
  const pendingPermissions = timeline.data?.pendingPermissions ?? [];

  const historyEntry = useMemo(
    () => historyQuery.data?.find((entry) => entry.agent.id === activeAgentId)?.agent,
    [activeAgentId, historyQuery.data],
  );
  const activeAgentSnapshot = timeline.data?.agent ?? historyEntry ?? null;
  const activeProjectId = activeAgentSnapshot ? stewardSessionProjectId(activeAgentSnapshot) : dock.scope.projectId;
  const activeProjectLabel = activeProjectId
    ? (projectTitles[activeProjectId] ?? (activeProjectId === dock.scope.projectId ? dock.scope.projectTitle : undefined) ?? activeProjectId)
    : 'All projects';
  const activeTitle = activeAgentSnapshot ? stewardSessionTitle(activeAgentSnapshot) : null;

  const combinedMessages = useMemo(
    () => mergeMessages(
      olderState && olderState.agentId === activeAgentId ? olderState.messages : [],
      timeline.data?.messages ?? [],
    ),
    [activeAgentId, olderState, timeline.data?.messages],
  );

  const hasOlder = olderState && olderState.agentId === activeAgentId
    ? olderState.hasOlder
    : Boolean(timeline.data?.hasOlder);
  const oldestCursor = olderState && olderState.agentId === activeAgentId
    ? olderState.startCursor
    : timeline.data?.startCursor ?? null;

  const lastAssistantText = useMemo(() => {
    for (let i = combinedMessages.length - 1; i >= 0; i -= 1) {
      if (combinedMessages[i].role === 'Steward') return combinedMessages[i].text;
    }
    return '';
  }, [combinedMessages]);

  const activeRunningTools = useMemo(() => {
    const byId = new Map<string, ActiveTool>();
    for (const tool of timeline.data?.runningTools ?? []) byId.set(tool.callId, tool);
    for (const tool of Object.values(liveTools)) {
      if (tool.status === 'running') byId.set(tool.callId, tool);
      else byId.delete(tool.callId);
    }
    return [...byId.values()];
  }, [liveTools, timeline.data?.runningTools]);

  const showStreamingPreview = isRunning && streamingText.trim().length > 0 && streamingText !== lastAssistantText;

  async function loadOlderMessages() {
    if (!activeAgentId || !oldestCursor || loadingOlder) return;
    setLoadingOlder(true);
    try {
      const handle = api.agents.ref(activeAgentId);
      const page = await handle.timeline.refetch({
        direction: 'before',
        cursor: oldestCursor,
        limit: 64,
        projection: 'projected',
      });
      if (page.error) throw new Error(page.error);
      const { messages } = extractTimelineItems(page.entries);
      atEnd.current = false;
      setOlderState((prev) => ({
        agentId: activeAgentId,
        epoch: page.epoch,
        messages: mergeMessages(messages, prev && prev.agentId === activeAgentId ? prev.messages : []),
        startCursor: page.startCursor,
        hasOlder: page.hasOlder,
      }));
    } catch (err) {
      stewardStore.setSendState(namespace, draftKey, {
        error: err instanceof Error ? err.message : 'Could not load earlier messages.',
      });
    } finally {
      setLoadingOlder(false);
    }
  }

  async function send() {
    if (sending || isClientMode) return;
    const text = draft.trim();
    const nextAttempt = attempt?.text === text
      ? attempt
      : { text, key: 'steward-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2) };
    stewardStore.setSendState(namespace, draftKey, { sending: true, error: '', attempt: nextAttempt });
    try {
      if (activeAgentId) {
        if (!text) {
          stewardStore.setSendState(namespace, draftKey, { sending: false, attempt: null });
          return;
        }
        const handle = api.agents.ref(activeAgentId);
        const refreshed = await handle.refresh();
        const status = refreshed?.agent?.status ?? handle.status;
        if (refreshed?.agent?.archivedAt) {
          throw new Error('This conversation is archived. Start a new conversation to continue.');
        }
        if (status !== 'idle') {
          throw new Error('Wait for Steward to finish this turn before sending another question.');
        }
        await handle.send(text, { messageId: nextAttempt.key });
        atEnd.current = true;
        setLiveStatus('running');
        stewardStore.setSendState(namespace, draftKey, { sending: false, clearDraft: true, attempt: null });
        void cache.invalidateQueries({ queryKey: ['steward-conversation', host.id, activeAgentId] });
        void cache.invalidateQueries({ queryKey: ['steward-history', host.id] });
      } else {
        const created = await create({
          question: text,
          projectId: dock.scope.projectId,
          projectTitle: dock.scope.projectTitle?.trim() || undefined,
          requestKey: nextAttempt.key,
        });
        atEnd.current = true;
        stewardStore.setSendState(namespace, draftKey, { sending: false, clearDraft: true, attempt: null });
        stewardStore.selectAgent(namespace, created.agentId, dock.scope);
        void cache.invalidateQueries({ queryKey: ['steward-history', host.id] });
      }
    } catch (err) {
      stewardStore.setSendState(namespace, draftKey, {
        sending: false,
        error: err instanceof Error ? err.message : 'Could not send the question. Try again.',
      });
    }
  }

  async function respondToPermission(request: AgentPermissionRequest, response: PaseoAgentPermissionResponse) {
    if (!activeAgentId || permBusyId) return;
    setPermBusyId(request.id);
    setPermError(undefined);
    try {
      await api.agents.ref(activeAgentId).respondToPermission({ requestId: request.id, response });
      void cache.invalidateQueries({ queryKey: ['steward-conversation', host.id, activeAgentId] });
      void cache.invalidateQueries({ queryKey: ['steward-history', host.id] });
    } catch (err) {
      setPermError(err instanceof Error ? err.message : 'Could not submit permission response.');
    } finally {
      setPermBusyId(null);
    }
  }

  async function archiveSession(agentId: string) {
    if (archivingId) return;
    setArchivingId(agentId);
    try {
      await api.agents.ref(agentId).archive();
      if (activeAgentId === agentId && !dock.showArchived) {
        stewardStore.startNewChat(namespace);
      }
      void cache.invalidateQueries({ queryKey: ['steward-history', host.id] });
      void cache.invalidateQueries({ queryKey: ['steward-conversation', host.id, agentId] });
    } catch (err) {
      stewardStore.setSendState(namespace, draftKey, {
        error: err instanceof Error ? err.message : 'Could not archive conversation.',
      });
    } finally {
      setArchivingId(null);
    }
  }

  const selectHistoryAgent = useCallback((agent: PaseoAgent) => {
    const pid = stewardSessionProjectId(agent);
    const nextScope: StewardScope = pid ? { projectId: pid, projectTitle: projectTitles[pid] } : {};
    stewardStore.selectAgent(namespace, agent.id, nextScope);
    if (!isWorkbenchWide) stewardStore.setShowHistory(namespace, false);
  }, [isWorkbenchWide, namespace, projectTitles]);

  const startNew = useCallback(() => {
    stewardStore.startNewChat(namespace);
    if (!isWorkbenchWide) stewardStore.setShowHistory(namespace, false);
    requestAnimationFrame(() => input.current?.focus());
  }, [isWorkbenchWide, namespace]);

  const back = useCallback(() => {
    close();
    const previous = previousFocus.current;
    if (previous) requestAnimationFrame(() => { if (previous.isConnected) previous.focus(); });
  }, [close]);

  useEffect(() => {
    if (!active) return;
    const element = panel.current as unknown as HTMLElement | null;
    const doc = element?.ownerDocument;
    previousFocus.current = doc?.activeElement as HTMLElement | null;
    if (doc) element?.focus({ preventScroll: true });
    // Escape inside the conversation should not consume keyboard shortcuts on the board.
    const keydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && element?.contains(event.target as Node)) {
        event.preventDefault();
        event.stopPropagation();
        back();
      }
    };
    element?.addEventListener?.('keydown', keydown);
    const listener = Platform.OS === 'android'
      ? BackHandler.addEventListener('hardwareBackPress', () => { back(); return true; })
      : undefined;
    return () => {
      element?.removeEventListener?.('keydown', keydown);
      listener?.remove();
    };
  }, [active, back]);

  const suggestions = dock.scope.projectId
    ? ['What is blocking this project?', 'What changed recently?', 'What should I do next?']
    : ['Which projects need my input?', 'Summarize recent decisions.', 'What should I prioritize today?'];

  const composer = (
    <View style={{ gap: 8 }}>
      <TextInput
        ref={input}
        multiline
        editable={!sending && !isClientMode && !isArchived}
        accessibilityLabel="Your question"
        placeholder={activeAgentId ? 'Ask a follow-up…' : dock.scope.projectId ? 'Ask about this project…' : 'Ask about your projects…'}
        value={draft}
        onChangeText={(text) => stewardStore.setDraft(namespace, draftKey, text)}
        placeholderTextColor={colors.foregroundMuted}
        style={{
          minHeight: 72,
          maxHeight: 132,
          textAlignVertical: 'top',
          padding: 11,
          color: colors.foreground,
          borderWidth: 1,
          borderRadius: 8,
          borderColor: colors.border,
          backgroundColor: colors.surface0,
        }}
      />
      {error && <Words tone="warning">{error}</Words>}
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <StewardAction
          primary
          label={sending ? 'Sending…' : draft.trim() || activeAgentId ? 'Send question' : 'Get a briefing'}
          disabled={sending || isClientMode || isArchived || (!!activeAgentId && (!draft.trim() || effectiveStatus !== 'idle'))}
          onPress={() => void send()}
        />
        {activeAgentId && isRunning && (
          <Text style={{ color: colors.foregroundMuted, fontSize: 12.5 }}>Steward is responding…</Text>
        )}
      </View>
    </View>
  );

  const historyPanel = (
    <StewardHistoryList
      entries={historyQuery.data ?? []}
      loading={historyQuery.isPending}
      error={historyQuery.isError ? (historyQuery.error instanceof Error ? historyQuery.error.message : 'Could not load history.') : undefined}
      activeAgentId={activeAgentId}
      scopeProjectId={activeProjectId}
      filter={dock.historyFilter}
      showArchived={dock.showArchived}
      projectTitles={projectTitles}
      archivingId={archivingId}
      sidebar={isWorkbenchWide}
      onSelect={selectHistoryAgent}
      onArchive={(id) => void archiveSession(id)}
      onNewChat={startNew}
      onFilterChange={(filter) => stewardStore.setHistoryFilter(namespace, filter)}
      onToggleArchived={() => stewardStore.setShowArchived(namespace, !dock.showArchived)}
      onRetry={() => void historyQuery.refetch()}
    />
  );

  return (
    <View
      ref={panel}
      role="region"
      tabIndex={-1}
      accessibilityLabel="Steward conversation"
      style={{
        flex: 1,
        minHeight: 0,
        backgroundColor: colors.surface1,
        borderLeftWidth: split && !isWorkbench ? 1 : 0,
        borderColor: colors.border,
      }}
    >
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={{ flex: 1, minHeight: 0 }}>
        {/* Header bar */}
        <View style={{
          ...row,
          paddingHorizontal: 14,
          paddingVertical: 8,
          minHeight: 52,
          borderBottomWidth: 1,
          borderColor: colors.border,
        }}>
          {!split && !isWorkbench && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Back to workspace"
              onPress={back}
              style={{ ...row, paddingVertical: 6, paddingRight: 6 }}
            >
              <Icon name="ArrowLeft" size={16} color={colors.foreground} />
              <Text style={{ color: colors.foreground, fontSize: 14 }}>Back</Text>
            </Pressable>
          )}
          <View style={{ flex: 1, minWidth: 100, flexDirection: 'row', alignItems: 'center', gap: 6 }}>
            <Icon name="MessageCircle" size={16} color={colors.accent} />
            <Words tone="heading">Steward</Words>
          </View>
          {!isClientMode && (
            <ToolbarButton
              icon="History"
              label={isWorkbenchWide ? undefined : 'History'}
              accessibilityLabel={showSidebar || showDrawer ? 'Hide Steward history' : 'Show Steward history'}
              active={showSidebar || showDrawer}
              onPress={() => {
                if (isWorkbenchWide) setWorkbenchSidebarHidden((prev) => !prev);
                else stewardStore.setShowHistory(namespace, !dock.showHistory);
              }}
            />
          )}
          {!isClientMode && (
            <ToolbarButton
              icon="Plus"
              label="New"
              accessibilityLabel="New Steward conversation"
              onPress={startNew}
            />
          )}
          {canToggleLayout && (
            <ToolbarButton
              icon={isWorkbench ? 'PanelRight' : 'Maximize2'}
              label={isWorkbench ? 'Dock side' : 'Expand'}
              accessibilityLabel={isWorkbench ? 'Dock Ask Steward as side panel' : 'Expand Ask Steward workbench'}
              onPress={() => stewardStore.setLayoutMode(namespace, isWorkbench ? 'side' : 'workbench')}
            />
          )}
          {(split || isWorkbench) && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Close Steward"
              onPress={back}
              style={({ pressed }) => ({ padding: 7, opacity: pressed ? 0.7 : 1 })}
            >
              <Icon name="X" size={17} color={colors.foregroundMuted} />
            </Pressable>
          )}
        </View>

        {/* Body: optional persistent sidebar in wide workbench, or collapsible drawer in side/narrow view */}
        <View style={{ flex: 1, minHeight: 0, flexDirection: isWorkbenchWide ? 'row' : 'column' }}>
          {!isClientMode && (showSidebar || showDrawer) && historyPanel}

          <View style={{ flex: 1, minWidth: 0, minHeight: 0 }}>
            {/* Context / scope bar */}
            <View style={{
              flexDirection: 'row',
              alignItems: 'center',
              gap: 8,
              paddingHorizontal: 16,
              paddingVertical: 9,
              backgroundColor: colors.surface0,
              borderBottomWidth: 1,
              borderColor: colors.border,
            }}>
              <Icon name={activeProjectId ? 'Folder' : 'Layers'} size={14} color={colors.foregroundMuted} />
              <View style={{ flex: 1, minWidth: 0 }}>
                {activeTitle && activeTitle !== 'Steward' && (
                  <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: 13.5, fontWeight: '600' }}>
                    {activeTitle}
                  </Text>
                )}
                <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 12.5 }}>
                  {activeProjectLabel}{isArchived ? ' · Archived' : ''}
                </Text>
              </View>
              {!activeAgentId && dock.scope.projectId && (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Switch scope to all projects"
                  onPress={() => stewardStore.startNewChat(namespace, {})}
                  style={({ pressed }) => ({
                    paddingHorizontal: 7,
                    paddingVertical: 3,
                    borderRadius: 5,
                    borderWidth: 1,
                    borderColor: colors.border,
                    opacity: pressed ? 0.7 : 1,
                  })}
                >
                  <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>All projects</Text>
                </Pressable>
              )}
            </View>

            {isClientMode ? (
              <View style={{ padding: 20, gap: 12 }}>
                <Words tone="heading">Ask Steward runs on your Host Mode machine</Words>
                <Words tone="muted">
                  This machine is connected in Client Mode. Switch to your Host Mode device to ask Steward questions or manage Steward conversations.
                </Words>
                <StewardAction label="Open Settings" onPress={() => openSettings('general')} />
              </View>
            ) : (
              <>
                <ScrollView
                  ref={scrollRef}
                  keyboardShouldPersistTaps="handled"
                  style={{ flex: 1, minHeight: 0 }}
                  contentContainerStyle={{
                    padding: 16,
                    gap: 14,
                    ...(isWorkbench ? { maxWidth: 1080, width: '100%', alignSelf: 'center' } : {}),
                  }}
                  scrollEventThrottle={120}
                  onScroll={({ nativeEvent: e }) => {
                    scrollYRef.current = e.contentOffset.y;
                    atEnd.current = e.contentSize.height - e.layoutMeasurement.height - e.contentOffset.y < 72;
                    if (activeAgentId) {
                      if (scrollTimerRef.current) clearTimeout(scrollTimerRef.current);
                      const agentKey = activeAgentId;
                      const offset = Math.round(e.contentOffset.y);
                      scrollTimerRef.current = setTimeout(() => {
                        scrollTimerRef.current = null;
                        stewardStore.setScrollOffset(namespace, agentKey, offset);
                      }, 250);
                    }
                  }}
                  onContentSizeChange={() => {
                    if (!activeAgentId) return;
                    const saved = dock.scrollOffsets[activeAgentId];
                    if (restoredForAgentRef.current !== activeAgentId && saved !== undefined && saved > 0) {
                      restoredForAgentRef.current = activeAgentId;
                      scrollRef.current?.scrollTo({ y: saved, animated: false });
                      return;
                    }
                    if (atEnd.current) {
                      scrollRef.current?.scrollToEnd({ animated: false });
                    }
                  }}
                >
                  {!activeAgentId ? (
                    <>
                      {composer}
                      <View style={{ gap: 2 }}>
                        {suggestions.map((prompt) => (
                          <Pressable
                            key={prompt}
                            accessibilityRole="button"
                            disabled={sending}
                            onPress={() => {
                              stewardStore.setDraft(namespace, draftKey, prompt);
                              input.current?.focus();
                            }}
                            style={({ pressed }) => ({
                              ...row,
                              paddingVertical: 8,
                              paddingHorizontal: 6,
                              borderRadius: 6,
                              backgroundColor: pressed ? colors.surface2 : 'transparent',
                            })}
                          >
                            <Icon name="CornerDownRight" size={14} color={colors.foregroundMuted} />
                            <Text style={{ flex: 1, color: colors.foreground, fontSize: 14 }}>{prompt}</Text>
                          </Pressable>
                        ))}
                      </View>
                    </>
                  ) : (
                    <>
                      {hasOlder && (
                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                          <StewardAction
                            label={loadingOlder ? 'Loading earlier…' : 'Load earlier messages'}
                            disabled={loadingOlder || !oldestCursor}
                            onPress={() => void loadOlderMessages()}
                          />
                        </View>
                      )}

                      {combinedMessages.map((message) => {
                        const messageKey = `${activeAgentId}:${message.seq}`;
                        return (
                          <View key={message.key} style={{ gap: 5 }}>
                            <Words tone={message.role === 'Error' ? 'warning' : 'muted'}>{message.role}</Words>
                            {message.role === 'Steward' ? (
                              <StewardAnswer
                                text={message.text}
                                openScreen={openScreen}
                                selectedSection={dock.selectedSections[messageKey]}
                                onSelectSection={(index) => stewardStore.setSelectedSection(namespace, messageKey, index)}
                              />
                            ) : (
                              <Words tone={message.role === 'Error' ? 'warning' : 'normal'}>{message.text}</Words>
                            )}
                          </View>
                        );
                      })}

                      {showStreamingPreview && (
                        <View style={{
                          gap: 5,
                          padding: 12,
                          borderRadius: 8,
                          borderWidth: 1,
                          borderColor: colors.border,
                          backgroundColor: colors.surface0,
                        }}>
                          <Words tone="muted">Steward (drafting…)</Words>
                          <Words>{streamingText}</Words>
                        </View>
                      )}

                      {pendingPermissions.length > 0 && (
                        <StewardPermissions
                          requests={pendingPermissions}
                          busyId={permBusyId}
                          error={permError}
                          onRespond={(req, response) => void respondToPermission(req, response)}
                        />
                      )}

                      {timeline.isError ? (
                        <View style={{ gap: 8 }}>
                          <Words tone="warning">
                            {timeline.error instanceof Error ? timeline.error.message : 'Could not load conversation.'}
                          </Words>
                          <StewardAction label="Retry" onPress={() => void timeline.refetch()} />
                        </View>
                      ) : isRunning ? (
                        <View style={{
                          flexDirection: 'row',
                          alignItems: 'center',
                          gap: 8,
                          paddingHorizontal: 10,
                          paddingVertical: 8,
                          borderRadius: 8,
                          backgroundColor: colors.surface0,
                          borderWidth: 1,
                          borderColor: colors.border,
                        }}>
                          <Icon name={activeRunningTools.length > 0 ? 'Wrench' : 'RefreshCw'} size={14} color={colors.accent} />
                          <Text style={{ flex: 1, color: colors.foregroundMuted, fontSize: 13 }}>
                            {activeRunningTools.length > 0
                              ? activeRunningTools.map((t) => t.name).join(' · ')
                              : 'Steward is working…'}
                          </Text>
                        </View>
                      ) : pendingPermissions.length === 0 ? (
                        <Words tone="muted">
                          {timeline.isPending
                            ? 'Loading conversation…'
                            : isArchived
                              ? 'Archived conversation (read-only).'
                              : effectiveStatus === 'idle'
                                ? 'Ready for a follow-up.'
                                : effectiveStatus}
                        </Words>
                      ) : null}
                    </>
                  )}
                </ScrollView>

                {activeAgentId && (
                  <View style={{
                    padding: 14,
                    borderTopWidth: 1,
                    borderColor: colors.border,
                    ...(isWorkbench ? { maxWidth: 1080, width: '100%', alignSelf: 'center' } : {}),
                  }}>
                    {isArchived ? (
                      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                        <Text style={{ flex: 1, color: colors.foregroundMuted, fontSize: 13 }}>
                          This conversation is archived.
                        </Text>
                        <StewardAction primary label="Start new conversation" onPress={startNew} />
                      </View>
                    ) : composer}
                  </View>
                )}
              </>
            )}
          </View>
        </View>
      </KeyboardAvoidingView>
    </View>
  );
}
