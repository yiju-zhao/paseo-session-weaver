import type { PluginCleanup } from '@getpaseo/plugin';
import {
  useRpc,
  type PluginButtonIconProps, type PluginClientContext, type PluginComposer,
} from '@getpaseo/plugin/client';
import { Icon } from '@getpaseo/plugin/client/ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement, type ReactNode, type RefObject } from 'react';
import { Pressable, Text, View } from 'react-native';

import { baseSessionMap, boardSessionMaps } from '../../shared/base.ts';
import { BASE_QUERY_PREFIX } from '../center-state.ts';
import { useStewardDock } from '../steward-store.ts';
import { useOpenSteward } from '../steward.tsx';

import { projectRoute, recordRoute, SCREENS } from './address.ts';
import { BaseSurface, useBase, useBaseQuery } from './data.ts';
import { addressLabel } from './record-model.ts';
import {
  ComposerFocusBridge, createWorkspaceAgentTracker, followAgents, useActiveWorkspaceAgent, useAgentPillAnchor, useChatJump,
  type HostViewHandle, type JumpController, type WorkspaceAgentTracker,
} from './session-chat-bridge.ts';
import {
  advanceRegroup, advanceReweave, chaptersSignature, chapterTopicOf, collectChapterTopics, filterChaptersByTopic,
  groupByTurn, IDLE_REGROUP_STATE, IDLE_REWEAVE_STATE, liveRoadmapChildren, railDotOpacity, railTitleOpacity,
  REWEAVE_POLL_INTERVAL_MS, reweaveNoteOf, roadmapChildren, shortTurnSpan, shouldHighlightRegroup,
  shouldShowRegroupButton, startRegroup, startReweave, summarizeSessionMapWeaving, turnOf, WEAVING_POLL_INTERVAL_MS,
  type Chapter, type ChapterTopic, type RegroupState, type ReweaveNote, type ReweaveState, type RoadmapChild,
  type RoadmapChildKind, type SessionMap, type SessionMapWeavingAction, type SessionMapWeavingNotice,
  type SessionNode, type TurnGroup, type TurnHeader,
} from './session-map-model.ts';
import {
  Button, Frame, HeaderBar, LinkButton, Loaded, Screen, ScrollTarget, SESSION_STATE_LABELS, SessionMark, SourceChip,
  SourceList, Spacer, ToneChip, Txt, useLayout, useUiFont, type SessionState,
} from './ui.tsx';

// Session map UI: Overview (+ optional active `/goal`) paired with a pinned Outline header, topic filter strip,
// legend, and 3-level chronological rail whose items jump directly into Paseo's conversation window via session-chat-bridge.

const PANEL_ID = 'session-map';
const PILL_ID = 'session-map';
const EMPTY_CHAPTERS: readonly Chapter[] = [];
const EMPTY_NODES: readonly SessionNode[] = [];
const EMPTY_TURN_HEADERS: readonly TurnHeader[] = [];
const EMPTY_TURN_GROUPS: readonly TurnGroup[] = [];
const FILTERED_MIN_DOT_OPACITY = 0.88;
const FILTERED_MIN_TITLE_OPACITY = 0.94;
const ACTIVE_MIN_TITLE_OPACITY = 0.92;
const POSITION_OPACITY_BOOST = 0.12;
const MIN_TAG_OPACITY = 0.62;
const TAG_OPACITY_BOOST = 0.1;

type LegendKey = 'user' | 'output' | 'tool_ok' | 'tool_failed' | 'subagent' | 'question';

const LEGEND_META: Record<LegendKey, { label: string; kind: RoadmapChildKind; status?: 'ok' | 'failed' }> = {
  user: { label: 'prompt', kind: 'user' },
  output: { label: 'output', kind: 'output' },
  tool_ok: { label: 'tool', kind: 'tool', status: 'ok' },
  tool_failed: { label: 'error', kind: 'tool', status: 'failed' },
  subagent: { label: 'subagent', kind: 'subagent' },
  question: { label: 'question', kind: 'question' },
};

const LEGEND_ORDER: readonly LegendKey[] = ['user', 'output', 'tool_ok', 'tool_failed', 'subagent', 'question'];

type ReweaveController = {
  isBusy: boolean;
  note: ReweaveNote;
  error?: string;
  trigger(): void;
};

type RegroupController = {
  canShow: boolean;
  recommend: boolean;
  isBusy: boolean;
  state: RegroupState;
  error?: string;
  trigger(): void;
  dismiss(): void;
};

type WeavingController = {
  notice: SessionMapWeavingNotice | null;
  isBusy: boolean;
  error?: string;
  run(kind: SessionMapWeavingAction): void;
};

/** Renders the Map pill icon while registering its mounted anchor + visibility transitions with `tracker`. */
function createTrackedMapIcon(tracker: WorkspaceAgentTracker, fallbackWorkspaceId: string, fallbackAgentId: string) {
  return function TrackedMapIcon(props: PluginButtonIconProps): ReactElement {
    const workspaceId = props.workspaceId || fallbackWorkspaceId;
    const agentId = props.context === 'agent' ? props.agentId : fallbackAgentId;
    const ref = useRef<View>(null);
    useAgentPillAnchor(tracker, workspaceId, agentId, ref);
    return <View ref={ref} collapsable={false}>
      <Icon name="Map" size={props.size} color={props.color} />
    </View>;
  };
}

/**
 * Registers one workspace-scoped Session map panel in the Explorer (never duplicating tabs across agents in the same
 * workspace) plus the composer `Map` pill on every agent. The Explorer panel follows whichever agent is active.
 */
export function registerSessionMap(
  client: Pick<PluginClientContext, 'addWorkspacePanel' | 'addComposerPill' | 'openPanel' | 'paseo' | 'openScreen' | 'openSettings'> &
    Partial<Pick<PluginClientContext, 'composers'>>,
): PluginCleanup[] {
  const tracker = createWorkspaceAgentTracker();
  const resolveByAgent = client.composers
    ? (agentId: string): PluginComposer | undefined => client.composers!({ agentId })[0]
    : undefined;

  return [
    client.addWorkspacePanel({
      id: PANEL_ID, title: 'Session map', icon: 'Map', locations: ['explorer', 'workspace'],
      Component: (props) => <BaseSurface surface={{ ...props, openScreen: client.openScreen, openSettings: client.openSettings }}>
        <WorkspaceSessionMapPanel workspaceId={props.workspaceId} serverId={props.host.id}
          tracker={tracker} resolveByAgent={resolveByAgent} />
      </BaseSurface>,
    }),
    followAgents(client, PILL_ID, ({ agentId, workspaceId }) => ({
      title: 'Open the session map',
      icon: createTrackedMapIcon(tracker, workspaceId, agentId),
      label: 'Map',
      behavior: {
        kind: 'action',
        onPress: () => {
          tracker.select(workspaceId, agentId);
          client.openPanel(PANEL_ID, { workspaceId, location: 'explorer' });
        },
      },
    }), tracker),
  ];
}

/** Single Explorer Session map panel for a workspace: follows whichever agent session window is active. */
function WorkspaceSessionMapPanel({
  workspaceId,
  serverId,
  tracker,
  resolveByAgent,
}: {
  workspaceId: string;
  serverId: string;
  tracker: WorkspaceAgentTracker;
  resolveByAgent: ((agentId: string) => PluginComposer | undefined) | undefined;
}): ReactElement {
  const panelRef = useRef<View>(null);
  const [focusedAgentId, setFocusedAgentId] = useState<string | null>(null);
  const handleFocusedAgent = useCallback((agentId: string | null) => {
    setFocusedAgentId((prev) => (prev === agentId ? prev : agentId));
  }, []);

  const { agents, activeAgentId, agentAnchorElement } = useActiveWorkspaceAgent({
    workspaceId,
    tracker,
    panelRef,
    focusedAgentId,
  });

  return <View ref={panelRef} collapsable={false} style={{ flex: 1, minWidth: 0, minHeight: 0 }}>
    {resolveByAgent && (
      <ComposerFocusBridge agents={agents} resolveByAgent={resolveByAgent} onFocusedAgent={handleFocusedAgent} />
    )}
    {activeAgentId
      ? <SessionMapPanel agentId={activeAgentId} serverId={serverId} panelRef={panelRef} agentAnchorElement={agentAnchorElement} />
      : <Frame top={<View />}><Empty title="No active session" text="Select or start an agent in this workspace to view its Session map." /></Frame>}
  </View>;
}

/** Map of the session running in one agent, sitting beside Paseo's conversation window. */
function SessionMapPanel({
  agentId,
  serverId,
  panelRef,
  agentAnchorElement,
}: {
  agentId: string;
  serverId: string;
  panelRef: RefObject<View | null>;
  agentAnchorElement: HostViewHandle;
}): ReactElement {
  const query = useBaseQuery(baseSessionMap, { agentId, serverId });
  const map = query.data && 'value' in query.data && query.data.value !== null ? query.data.value : undefined;
  return <SessionMapView map={map} query={query} inAgentPanel
    panelRef={panelRef} agentAnchorElement={agentAnchorElement}
    onOpen={undefined}
    emptyTitle="Not collected yet"
    emptyText="Session Weaver has no record of this session. It appears here once its first turns are collected from this host." />;
}

/** Map of a session opened standalone by its short address (`s:<short>`), e.g. from a Steward citation. */
export function SessionMapByAddress({ address }: { address: string }): ReactElement {
  const { navigation } = useBase();
  const query = useBaseQuery(baseSessionMap, { session: address });
  const map = query.data && 'value' in query.data && query.data.value !== null ? query.data.value : undefined;
  return <SessionMapView map={map} query={query} inAgentPanel={false}
    onOpen={map?.agent && navigation ? () => navigation.openAgent(map.agent!) : undefined}
    emptyTitle="Session not found"
    emptyText={`No collected session matches ${address}.`} />;
}

function SessionMapView({ map, query, inAgentPanel, panelRef: externalPanelRef, agentAnchorElement, onOpen, emptyTitle, emptyText }: {
  map: SessionMap | undefined;
  query: ReturnType<typeof useBaseQuery<typeof baseSessionMap.input, typeof baseSessionMap.output>>;
  inAgentPanel: boolean;
  panelRef?: RefObject<View | null>;
  agentAnchorElement?: HostViewHandle;
  onOpen: (() => void) | undefined;
  emptyTitle: string;
  emptyText: string;
}): ReactElement {
  const { host, openSettings } = useBase();
  const cache = useQueryClient();
  const sessionMaps = useRpc(boardSessionMaps);
  const ownPanelRef = useRef<View>(null);
  const panelRef = externalPanelRef ?? ownPanelRef;
  const jump = useChatJump(map, panelRef, inAgentPanel, agentAnchorElement);
  const [selectedTopic, setSelectedTopic] = useState<string | null>(null);
  const [reweaveState, setReweaveState] = useState<ReweaveState>(IDLE_REWEAVE_STATE);
  const [regroupState, setRegroupState] = useState<RegroupState>(IDLE_REGROUP_STATE);
  const [regroupRevision, bumpRegroupRevision] = useState(0);
  const [longHintDismissed, setLongHintDismissed] = useState(false);

  const chapters = map?.chapters ?? EMPTY_CHAPTERS;
  const sessionNodes = map?.nodes ?? EMPTY_NODES;
  const chapterGroups = useMemo(
    () => (map ? map.chapters.map((chapter) => ({ chapter, children: roadmapChildren(chapter, sessionNodes) })) : []),
    [map, sessionNodes],
  );
  const topics = useMemo(() => collectChapterTopics(chapters), [chapters]);
  const liveChildren = useMemo(() => liveRoadmapChildren(sessionNodes), [sessionNodes]);
  const allShown = useMemo<RoadmapChild[]>(
    () => [...chapterGroups.flatMap((group) => group.children), ...liveChildren],
    [chapterGroups, liveChildren],
  );
  const currentSignature = useMemo(() => chaptersSignature(chapters), [chapters]);
  const reweaveNote = reweaveNoteOf(reweaveState);
  const weavingNotice = useMemo(() => (map ? summarizeSessionMapWeaving(map) : null), [map]);

  const chaptersRef = useRef(chapters);
  chaptersRef.current = chapters;
  const currentSessionRef = useRef(map?.session);
  currentSessionRef.current = map?.session;
  const fetchStatusRef = useRef(query.fetchStatus);
  fetchStatusRef.current = query.fetchStatus;
  const refetchRef = useRef(query.refetch);
  refetchRef.current = query.refetch;

  const reweave = useMutation({
    mutationFn: (session: string) => sessionMaps({ action: 'reweave', session }),
    onSuccess(result, session) {
      if (session !== currentSessionRef.current) return;
      setSelectedTopic(null);
      setRegroupState(IDLE_REGROUP_STATE);
      setReweaveState(
        result.changed > 0
          ? startReweave(result.weavingMode, chaptersSignature(chaptersRef.current), Date.now())
          : result.weavingMode === 'paused'
            ? { status: 'paused' }
            : IDLE_REWEAVE_STATE,
      );
      if (fetchStatusRef.current !== 'fetching') void refetchRef.current();
    },
  });
  const regroup = useMutation({
    mutationFn: (session: string) => sessionMaps({ action: 'regroup', session }),
    onSuccess(result, session) {
      if (session !== currentSessionRef.current) return;
      setSelectedTopic(null);
      setReweaveState(IDLE_REWEAVE_STATE);
      setRegroupState(
        result.changed > 0
          ? startRegroup(result.weavingMode, chaptersSignature(chaptersRef.current), chaptersRef.current.length, Date.now())
          : result.weavingMode === 'paused'
            ? { status: 'paused' }
            : IDLE_REGROUP_STATE,
      );
      if (fetchStatusRef.current !== 'fetching') void refetchRef.current();
    },
  });
  const retryMaps = useMutation({
    mutationFn: () => sessionMaps({ action: 'retry' }),
    onSuccess() {
      void cache.invalidateQueries({ queryKey: [BASE_QUERY_PREFIX, host.id, 'map-queue'] });
      if (fetchStatusRef.current !== 'fetching') void refetchRef.current();
    },
  });
  const resumeWeaving = useMutation({
    mutationFn: () => sessionMaps({ action: 'resume' }),
    onSuccess() {
      void cache.invalidateQueries({ queryKey: [BASE_QUERY_PREFIX, host.id, 'map-queue'] });
      if (fetchStatusRef.current !== 'fetching') void refetchRef.current();
    },
  });
  const resumeHost = useMutation({
    mutationFn: (targetHost: string) => sessionMaps({ action: 'set_host_paused', host: targetHost, paused: false }),
    onSuccess() {
      void cache.invalidateQueries({ queryKey: [BASE_QUERY_PREFIX, host.id, 'map-queue'] });
      if (fetchStatusRef.current !== 'fetching') void refetchRef.current();
    },
  });
  const resetReweave = reweave.reset;
  const resetRegroup = regroup.reset;
  const resetRetry = retryMaps.reset;
  const resetResume = resumeWeaving.reset;
  const resetResumeHost = resumeHost.reset;

  useEffect(() => {
    setSelectedTopic(null);
    setReweaveState(IDLE_REWEAVE_STATE);
    setRegroupState(IDLE_REGROUP_STATE);
    setLongHintDismissed(false);
    resetReweave();
    resetRegroup();
    resetRetry();
    resetResume();
    resetResumeHost();
  }, [map?.session, resetReweave, resetRegroup, resetRetry, resetResume, resetResumeHost]);

  useEffect(() => {
    if (selectedTopic !== null && !topics.some((topic) => topic.key === selectedTopic)) {
      setSelectedTopic(null);
    }
  }, [selectedTopic, topics]);

  useEffect(() => {
    if (reweaveState.status !== 'weaving') return;
    setReweaveState((prev) => advanceReweave(prev, chapters, Date.now()));
  }, [reweaveState.status, chapters, currentSignature]);

  useEffect(() => {
    if (regroupState.status !== 'regrouping') return;
    const next = advanceRegroup(regroupState, chapters, Date.now(), weavingNotice?.state);
    if (next !== regroupState) {
      setRegroupState(next);
      if (next.status === 'done') bumpRegroupRevision((n) => n + 1);
    }
  }, [regroupState, chapters, currentSignature, weavingNotice?.state]);

  useEffect(() => {
    if (reweaveState.status !== 'weaving') return;
    const timer = setInterval(() => {
      const next = advanceReweave(reweaveState, chaptersRef.current, Date.now());
      if (next.status !== 'weaving') {
        setReweaveState(next);
        return;
      }
      if (fetchStatusRef.current !== 'fetching') void refetchRef.current();
    }, REWEAVE_POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [reweaveState]);

  useEffect(() => {
    if (regroupState.status !== 'regrouping') return;
    const timer = setInterval(() => {
      const next = advanceRegroup(regroupState, chaptersRef.current, Date.now(), weavingNotice?.state);
      if (next.status !== 'regrouping') {
        setRegroupState(next);
        if (next.status === 'done') bumpRegroupRevision((n) => n + 1);
        return;
      }
      if (fetchStatusRef.current !== 'fetching') void refetchRef.current();
    }, REWEAVE_POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [regroupState, weavingNotice?.state]);

  useEffect(() => {
    if (!weavingNotice?.shouldPoll || reweaveState.status === 'weaving' || regroupState.status === 'regrouping') return;
    const timer = setInterval(() => {
      if (fetchStatusRef.current !== 'fetching') void refetchRef.current();
    }, WEAVING_POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [weavingNotice?.shouldPoll, reweaveState.status, regroupState.status]);

  const isMapBusy = reweave.isPending || regroup.isPending || reweaveNote === 'weaving' || regroupState.status === 'regrouping' || weavingNotice?.state === 'weaving';

  const reweaveCtrl: ReweaveController = {
    isBusy: isMapBusy,
    note: reweaveNote,
    error: reweave.isError ? reweave.error.message : undefined,
    trigger: () => {
      if (map) reweave.mutate(map.session);
    },
  };

  const regroupCtrl: RegroupController = {
    canShow: shouldShowRegroupButton(chapterGroups.length),
    recommend: shouldHighlightRegroup(chapterGroups.length) && !longHintDismissed,
    isBusy: regroup.isPending || regroupState.status === 'regrouping',
    state: regroupState,
    error: regroup.isError ? regroup.error.message : undefined,
    trigger: () => {
      if (map) regroup.mutate(map.session);
    },
    dismiss: () => {
      setRegroupState(IDLE_REGROUP_STATE);
      setLongHintDismissed(true);
    },
  };

  const weavingCtrl: WeavingController = {
    notice: weavingNotice,
    isBusy: reweave.isPending || regroup.isPending || retryMaps.isPending || resumeWeaving.isPending || resumeHost.isPending,
    error: retryMaps.isError
      ? retryMaps.error.message
      : resumeWeaving.isError
        ? resumeWeaving.error.message
        : resumeHost.isError
          ? resumeHost.error.message
          : undefined,
    run(kind) {
      if (kind === 'weave') {
        if (map) reweave.mutate(map.session);
      } else if (kind === 'retry') {
        retryMaps.mutate();
      } else if (kind === 'resume') {
        resumeWeaving.mutate();
      } else if (kind === 'resume_host') {
        if (weavingNotice?.pausedHost) resumeHost.mutate(weavingNotice.pausedHost);
      } else if (kind === 'open_models') {
        openSettings('models');
      } else if (kind === 'open_sync') {
        openSettings('sources');
      } else if (kind === 'open_projects') {
        openSettings('projects');
      }
    },
  };

  const hasOutline = Boolean(map && (chapterGroups.length > 0 || liveChildren.length > 0));
  const outlineHeader = hasOutline && map ? (
    <OutlineHeader
      hasChapters={map.chapters.length > 0}
      canWeave={map.turns > 0}
      topics={topics}
      totalChapters={chapterGroups.length}
      selectedTopic={selectedTopic}
      onSelectTopic={setSelectedTopic}
      legendItems={allShown}
      reweave={reweaveCtrl}
      regroup={regroupCtrl}
      weaving={weavingCtrl}
      pinned={inAgentPanel}
    />
  ) : undefined;

  if (!inAgentPanel) {
    return (
      <View ref={externalPanelRef ? undefined : ownPanelRef} collapsable={false} style={{ flex: 1, minWidth: 0, minHeight: 0 }}>
        <Screen bar={<StandaloneHeader map={map} onOpen={onOpen} />}>
          <Loaded query={query}>{(value) => value === null
            ? <Empty title={emptyTitle} text={emptyText} />
            : <StandaloneMapBody key={value.session} map={value} topics={topics} selectedTopic={selectedTopic} onSelectTopic={setSelectedTopic} outlineHeader={outlineHeader} reweaveNote={reweaveNote} reweave={reweaveCtrl} weaving={weavingCtrl} chapterGroups={chapterGroups} liveChildren={liveChildren} jump={jump} regroupRevision={regroupRevision} />}</Loaded>
        </Screen>
        <JumpBanner jump={jump} />
      </View>
    );
  }

  return <View ref={externalPanelRef ? undefined : ownPanelRef} collapsable={false} style={{ flex: 1, minWidth: 0, minHeight: 0 }}>
    <Frame scrollTopOnPhone top={<Top map={map} />} subheader={outlineHeader}>
      <Loaded query={query}>{(value) => value === null
        ? <Empty title={emptyTitle} text={emptyText} />
        : <Roadmap key={value.session} map={value} topics={topics} selectedTopic={selectedTopic} onSelectTopic={setSelectedTopic} reweaveNote={reweaveNote} reweave={reweaveCtrl} weaving={weavingCtrl} chapterGroups={chapterGroups} liveChildren={liveChildren} jump={jump} regroupRevision={regroupRevision} />}</Loaded>
    </Frame>
    <JumpBanner jump={jump} />
  </View>;
}

/** Accent-bar uppercase eyebrow shared by Overview and Outline headers. */
function SectionEyebrow({ label, trailing }: { label: string; trailing?: ReactNode }): ReactElement {
  const { colors } = useBase().theme;
  return <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
    <View style={{ width: 2.5, height: 11, borderRadius: 1.5, backgroundColor: colors.accent }} />
    <Txt size="tiny" tone="muted" style={{ fontWeight: '700', letterSpacing: 0.9, textTransform: 'uppercase' }}>{label}</Txt>
    {trailing !== undefined && <><Spacer />{trailing}</>}
  </View>;
}

/** Shared Overview statement + optional active `/goal` callout used by both Explorer banner and Standalone rail. */
function SessionOverviewSection({
  header,
  activeGoal,
  showEmptyOverview = false,
  compact = false,
}: {
  header: SessionMap['header'] | undefined;
  activeGoal: string | null;
  showEmptyOverview?: boolean;
  compact?: boolean;
}): ReactElement {
  const { colors } = useBase().theme;
  const [isSourcesOpen, setSourcesOpen] = useState(false);
  const statement = header?.goal;

  useEffect(() => {
    setSourcesOpen(false);
  }, [statement?.text]);

  return <>
    {statement ? (
      <View style={{ gap: 4 }}>
        <SectionEyebrow
          label="Overview"
          trailing={statement.sources.length > 0
            ? <SourceChip count={statement.sources.length} isOpen={isSourcesOpen} onPress={() => setSourcesOpen(!isSourcesOpen)} />
            : undefined}
        />
        <Txt size="small" style={{ fontWeight: '500' }}>{statement.text}</Txt>
        {isSourcesOpen && <View style={{ marginTop: 2 }}>
          <SourceList addresses={statement.sources} label={addressLabel} />
        </View>}
      </View>
    ) : showEmptyOverview ? (
      <View style={{ gap: 4 }}>
        <SectionEyebrow label="Overview" />
        <Txt size="row" tone="muted">No overview summary generated yet for this session.</Txt>
      </View>
    ) : null}
    {activeGoal && (
      <View style={{
        paddingVertical: compact ? 7 : 8,
        paddingHorizontal: compact ? 10 : 11,
        borderRadius: 7,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface0,
        gap: 5,
      }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          <ToneChip label="/goal" tone="accent" />
          <Txt size="tiny" tone="muted" style={{ letterSpacing: 0.4 }}>Active goal</Txt>
        </View>
        <Txt size="row">{activeGoal}</Txt>
      </View>
    )}
  </>;
}

/** Unified full-width header bar when Session Map is opened as a standalone dashboard screen. */
function StandaloneHeader({ map, onOpen }: { map: SessionMap | undefined; onOpen: (() => void) | undefined }): ReactElement {
  const { host, openScreen } = useBase();
  const dock = useStewardDock(host.id);
  const openSteward = useOpenSteward();
  const project = map?.projects[0];
  const back = project
    ? { label: project.title, onPress: () => openScreen(projectRoute(project.id)) }
    : { label: 'Projects', onPress: () => openScreen({ screenId: SCREENS.home }) };
  const state = map && map.bucket !== 'done' ? (map.bucket as SessionState) : undefined;
  const meta = map && (
    <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
      <ToneChip label="Session Map" tone="accent" />
      {state && <SessionMark state={state} />}
      <Txt size="small" tone="muted">
        {map.turns} {map.turns === 1 ? 'turn' : 'turns'} · {map.chapters.length} {map.chapters.length === 1 ? 'chapter' : 'chapters'}
      </Txt>
    </View>
  );
  const rightActions = (!dock.open || onOpen) ? <>
    {!dock.open && (
      <Button
        kind="line"
        label={dock.activeAgentId ? 'Back to Steward' : 'Ask Steward'}
        onPress={() => openSteward()}
      />
    )}
    {onOpen && <Button kind="primary" label="Open in Paseo ›" onPress={onOpen} />}
  </> : undefined;
  return (
    <HeaderBar
      back={back}
      title={map?.title ?? 'Session map'}
      meta={meta}
      right={rightActions}
    />
  );
}

/** Standalone full-width workspace layout: Outline timeline in main column, Overview & session context in side rail. */
function StandaloneMapBody({ map, topics, selectedTopic, onSelectTopic, outlineHeader, reweaveNote, reweave, weaving, chapterGroups, liveChildren, jump, regroupRevision = 0 }: {
  map: SessionMap;
  topics: readonly ChapterTopic[];
  selectedTopic: string | null;
  onSelectTopic(key: string | null): void;
  outlineHeader: ReactNode;
  reweaveNote: ReweaveNote;
  reweave: ReweaveController;
  weaving: WeavingController;
  chapterGroups: ReadonlyArray<{ chapter: Chapter; children: readonly RoadmapChild[] }>;
  liveChildren: readonly RoadmapChild[];
  jump: JumpController;
  regroupRevision?: number;
}): ReactElement {
  const { openScreen, theme: { colors } } = useBase();
  const isDesktop = useLayout() === 'desktop';
  const state = map.bucket === 'done' ? undefined : (map.bucket as SessionState);

  const overviewCard = (
    <View style={{
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: 10,
      backgroundColor: colors.surface1,
      paddingHorizontal: isDesktop ? 18 : 14,
      paddingVertical: 14,
      gap: 12,
    }}>
      <SessionOverviewSection header={map.header} activeGoal={map.active_goal ?? null} showEmptyOverview />
      <View style={{
        flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8,
        paddingTop: 10, borderTopWidth: 1, borderColor: colors.border,
      }}>
        {state && <SessionMark state={state} />}
        <Txt size="small" tone="muted">
          {state ? SESSION_STATE_LABELS[state] : 'Done'} · {map.turns} {map.turns === 1 ? 'turn' : 'turns'} · {map.chapters.length} {map.chapters.length === 1 ? 'chapter' : 'chapters'}
        </Txt>
        {map.projects.length > 0 && (
          <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8, flexBasis: '100%' }}>
            <Txt size="small" tone="muted">Project</Txt>
            {map.projects.map((project) => (
              <LinkButton key={project.id} label={project.title} onPress={() => openScreen(projectRoute(project.id))} />
            ))}
          </View>
        )}
      </View>
    </View>
  );

  const roadmapCard = (
    <View style={{
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: 10,
      backgroundColor: colors.surface1,
      paddingHorizontal: isDesktop ? 18 : 14,
      paddingVertical: 14,
    }}>
      <Roadmap map={map} topics={topics} selectedTopic={selectedTopic} onSelectTopic={onSelectTopic} outlineHeader={outlineHeader} reweaveNote={reweaveNote} reweave={reweave} weaving={weaving} chapterGroups={chapterGroups} liveChildren={liveChildren} jump={jump} regroupRevision={regroupRevision} standalone />
    </View>
  );

  if (isDesktop) {
    return (
      <View style={{ width: '100%', flexDirection: 'row', alignItems: 'flex-start', gap: 16 }}>
        <View style={{ flex: 1.5, minWidth: 0 }}>{roadmapCard}</View>
        <View style={{ flex: 0.9, minWidth: 320, maxWidth: 460 }}>{overviewCard}</View>
      </View>
    );
  }

  return (
    <View style={{ width: '100%', gap: 12 }}>
      {overviewCard}
      {roadmapCard}
    </View>
  );
}

/** Top surface1 banner pinned above the Explorer Outline. */
function Top({ map }: { map: SessionMap | undefined }): ReactElement {
  const activeGoal = map?.active_goal ?? null;
  if (!map?.header && !activeGoal) {
    return <View />;
  }
  return <View style={{ paddingVertical: 11, gap: 8 }}>
    <SessionOverviewSection header={map?.header} activeGoal={activeGoal} compact />
  </View>;
}

function Empty({ title, text, action }: { title: string; text: string; action?: ReactElement }): ReactElement {
  return <View style={{ paddingTop: 16, gap: 6, alignItems: 'flex-start' }}>
    <Txt isBold>{title}</Txt>
    <Txt size="row" tone="muted">{text}</Txt>
    {action}
  </View>;
}

/** Crisp role icon for each Level-3 item anchor: prompt, output, tool, error, subagent, question, or fallback dot. */
function NodeMark({ kind, status }: { kind: RoadmapChildKind; status?: 'ok' | 'failed' }): ReactElement {
  const { colors } = useBase().theme;
  if (kind === 'summary') {
    return <View style={{ width: 12, height: 12, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
      <View style={{ width: 5, height: 5, borderRadius: 2.5, backgroundColor: colors.foregroundMuted }} />
    </View>;
  }
  const icon = kind === 'user'
    ? { name: 'MessageSquare' as const, color: colors.accent }
    : kind === 'output'
      ? { name: 'Sparkles' as const, color: colors.foreground }
      : kind === 'subagent'
        ? { name: 'GitBranch' as const, color: colors.accent }
        : kind === 'question'
          ? { name: 'MessageCircle' as const, color: colors.statusWarning }
          : status === 'failed'
            ? { name: 'CircleX' as const, color: colors.statusDanger }
            : { name: 'Terminal' as const, color: colors.statusSuccess };
  return <View style={{ width: 13, height: 13, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
    <Icon name={icon.name} size={12} color={icon.color} />
  </View>;
}

/** Compact turn-range jump button on a Level-1 chapter row, kept as a sibling of the chapter toggle. */
function JumpLink({ label, accessibilityLabel, isActive, onPress }: {
  label: string; accessibilityLabel: string; isActive?: boolean; onPress(): void;
}): ReactElement {
  const { colors } = useBase().theme;
  const [isHovered, setHovered] = useState(false);
  return <Pressable accessibilityRole="button" accessibilityLabel={accessibilityLabel} hitSlop={6} onPress={onPress}
    onHoverIn={() => setHovered(true)} onHoverOut={() => setHovered(false)}
    style={({ pressed }) => ({
      flexShrink: 0, paddingVertical: 1, paddingHorizontal: 5, borderRadius: 4,
      backgroundColor: isHovered || isActive ? colors.surface2 : 'transparent',
      opacity: pressed ? 0.7 : 1,
    })}>
    <Txt size="tiny" tone={isHovered || isActive ? 'accent' : 'muted'} lines={1}>{label}</Txt>
  </Pressable>;
}

/** Subtle pinned footer bar shown while paging older history or when a turn cannot be matched in chat. */
function JumpBanner({ jump }: { jump: JumpController }): ReactElement | null {
  const { openScreen, theme: { colors } } = useBase();
  if (jump.showLocatingBanner && jump.locatingTurn !== undefined) {
    return <View style={{
      flexDirection: 'row', alignItems: 'center', gap: 8,
      paddingVertical: 8, paddingHorizontal: 12, borderTopWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1,
    }}>
      <Txt size="small" tone="muted" style={{ flex: 1, minWidth: 0 }}>Locating turn {jump.locatingTurn} in Paseo chat…</Txt>
      <LinkButton label="Cancel" onPress={jump.cancel} />
    </View>;
  }
  if (!jump.notice) return null;
  const { turn, address, reason } = jump.notice;
  const message = reason === 'no_chat'
    ? `Keep the chat pane visible beside this map to jump directly to turn ${turn}.`
    : reason === 'no_record'
      ? `Turn ${turn} has no saved text to match in the chat.`
      : `Turn ${turn} is not in the messages currently loaded in this chat.`;
  const route = recordRoute(address);
  return <View style={{
    flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: 10, rowGap: 4,
    paddingVertical: 8, paddingHorizontal: 12, borderTopWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1,
  }}>
    <Txt size="small" tone="muted" style={{ flex: 1, minWidth: 140 }}>{message}</Txt>
    {route && <LinkButton label="View saved turn" onPress={() => { jump.dismissNotice(); openScreen(route); }} />}
    <Pressable accessibilityRole="button" accessibilityLabel="Dismiss notice" hitSlop={6} onPress={jump.dismissNotice}>
      <Txt size="small" tone="muted">×</Txt>
    </Pressable>
  </View>;
}

/**
 * Solid-color topic tag badge with crisp white text (no dot), using one unified compact scale across both
 * chapter headers and the Outline filter strip.
 */
function ChapterTagPill({
  label,
  color,
  count,
  isSelected = false,
  isDimmed = false,
  opacity = 1,
  onPress,
}: {
  label: string;
  color: string;
  count?: number;
  isSelected?: boolean;
  isDimmed?: boolean;
  opacity?: number;
  onPress?: () => void;
}): ReactElement {
  const { colors } = useBase().theme;
  const { base, fontFamily } = useUiFont();
  const [isHovered, setHovered] = useState(false);
  const textSize = Math.max(10, base - 3.5);
  const lineHeight = Math.round(textSize * 1.32);
  const resolvedOpacity = isDimmed ? (isHovered ? 0.85 : 0.45) : (isHovered ? 1 : opacity);
  const body = (
    <View style={{
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      flexShrink: 0,
      maxWidth: count !== undefined ? 144 : 112,
      paddingVertical: 1,
      paddingHorizontal: 6,
      borderRadius: 5,
      borderWidth: 1,
      borderColor: isSelected ? colors.foreground : 'transparent',
      backgroundColor: color,
      opacity: resolvedOpacity,
    }}>
      <Text numberOfLines={1} style={{
        fontSize: textSize,
        lineHeight,
        fontFamily,
        fontWeight: '600',
        color: '#ffffff',
        flexShrink: 1,
      }}>{label}</Text>
      {count !== undefined && (
        <Text numberOfLines={1} style={{
          fontSize: Math.max(9.5, textSize - 0.5),
          lineHeight,
          fontFamily,
          fontWeight: '500',
          color: 'rgba(255, 255, 255, 0.8)',
          fontVariant: ['tabular-nums'],
        }}>{count}</Text>
      )}
    </View>
  );
  if (!onPress) return body;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: isSelected }}
      accessibilityLabel={isSelected ? `Clear ${label} filter` : `Filter map by ${label}`}
      hitSlop={4}
      onPress={onPress}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      style={({ pressed }) => ({ flexShrink: 0, opacity: pressed ? 0.76 : 1 })}
    >
      {body}
    </Pressable>
  );
}

/** Session-wide topic overview & 1-click filter bar shown whenever a session spans 2 or more workstream topics. */
function TopicFilterStrip({
  topics,
  totalChapters,
  selectedKey,
  onSelect,
}: {
  topics: readonly ChapterTopic[];
  totalChapters: number;
  selectedKey: string | null;
  onSelect(key: string | null): void;
}): ReactElement | null {
  const { colors } = useBase().theme;
  const { base, fontFamily } = useUiFont();
  const [allHovered, setAllHovered] = useState(false);
  if (topics.length < 2) return null;
  const allSelected = selectedKey === null;
  const textSize = Math.max(10, base - 3.5);
  const lineHeight = Math.round(textSize * 1.32);

  return (
    <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 4.5 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ selected: allSelected }}
        accessibilityLabel={`Show all ${totalChapters} chapters`}
        hitSlop={4}
        onPress={() => onSelect(null)}
        onHoverIn={() => setAllHovered(true)}
        onHoverOut={() => setAllHovered(false)}
        style={({ pressed }) => ({
          flexDirection: 'row',
          alignItems: 'center',
          gap: 4,
          paddingVertical: 1,
          paddingHorizontal: 6,
          borderRadius: 5,
          borderWidth: 1,
          borderColor: allSelected ? colors.foreground : allHovered ? colors.foregroundMuted : colors.border,
          backgroundColor: allSelected ? colors.surface2 : 'transparent',
          opacity: pressed ? 0.72 : 1,
        })}
      >
        <Text numberOfLines={1} style={{
          fontSize: textSize,
          lineHeight,
          fontFamily,
          fontWeight: allSelected ? '600' : '500',
          color: allSelected ? colors.foreground : colors.foregroundMuted,
        }}>All</Text>
        <Text numberOfLines={1} style={{
          fontSize: Math.max(9.5, textSize - 0.5),
          lineHeight,
          fontFamily,
          color: colors.foregroundMuted,
          fontVariant: ['tabular-nums'],
        }}>{totalChapters}</Text>
      </Pressable>
      {topics.map((topic) => (
        <ChapterTagPill
          key={topic.key}
          label={topic.label}
          color={topic.color}
          count={topic.count}
          isSelected={selectedKey === topic.key}
          isDimmed={selectedKey !== null && selectedKey !== topic.key}
          onPress={() => onSelect(selectedKey === topic.key ? null : topic.key)}
        />
      ))}
    </View>
  );
}

/**
 * Header of the Outline section: `OUTLINE` eyebrow + `Regroup` (for long outlines) & `Re-weave` actions +
 * topic filter tags + item legend.
 * Pinned directly above the scrollable timeline in Explorer mode so topic filtering and legend stay together.
 */
function OutlineHeader({
  hasChapters,
  canWeave,
  topics,
  totalChapters,
  selectedTopic,
  onSelectTopic,
  legendItems,
  reweave,
  regroup,
  weaving,
  pinned,
}: {
  hasChapters: boolean;
  canWeave: boolean;
  topics: readonly ChapterTopic[];
  totalChapters: number;
  selectedTopic: string | null;
  onSelectTopic(key: string | null): void;
  legendItems: readonly RoadmapChild[];
  reweave: ReweaveController;
  regroup: RegroupController;
  weaving: WeavingController;
  pinned: boolean;
}): ReactElement {
  const { openSettings, theme: { colors } } = useBase();
  const [reweaveHover, setReweaveHover] = useState(false);
  const [regroupHover, setRegroupHover] = useState(false);
  const isBusy = reweave.isBusy || regroup.isBusy || weaving.isBusy;
  const actionLabel = reweave.isBusy && !regroup.isBusy ? 'Weaving…' : hasChapters ? 'Re-weave' : 'Weave now';
  const regroupLabel = regroup.isBusy ? 'Regrouping…' : 'Regroup';
  const actionError = regroup.error ?? reweave.error ?? weaving.error;
  const showRegroupBanner = regroup.state.status !== 'idle';
  const showLongHint = regroup.recommend && !showRegroupBanner && reweave.note === null && !weaving.notice && !isBusy;

  return (
    <View style={{ gap: 6, paddingTop: pinned ? 10 : 0, paddingBottom: pinned ? 9 : 10 }}>
      <SectionEyebrow
        label="Outline"
        trailing={canWeave ? (
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
            {regroup.canShow && (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Regroup ${totalChapters} outline chapters into fewer high-level headings`}
                disabled={isBusy}
                onPress={regroup.trigger}
                onHoverIn={() => setRegroupHover(true)}
                onHoverOut={() => setRegroupHover(false)}
                hitSlop={6}
                style={({ pressed }) => ({
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 4,
                  paddingVertical: 1.5,
                  paddingHorizontal: 6,
                  borderRadius: 5,
                  borderWidth: regroup.recommend && !isBusy ? 1 : 0,
                  borderColor: regroup.recommend && !isBusy ? colors.accent : 'transparent',
                  backgroundColor: regroupHover ? colors.surface2 : 'transparent',
                  opacity: isBusy ? 0.55 : pressed ? 0.72 : 1,
                })}
              >
                <Icon name="Layers" size={11} color={regroupHover || (regroup.recommend && !isBusy) ? colors.accent : colors.foregroundMuted} />
                <Txt size="label" tone={regroupHover || (regroup.recommend && !isBusy) ? 'accent' : 'muted'}>
                  {regroupLabel}
                </Txt>
              </Pressable>
            )}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={hasChapters ? 'Re-weave session map' : 'Weave session map'}
              disabled={isBusy}
              onPress={reweave.trigger}
              onHoverIn={() => setReweaveHover(true)}
              onHoverOut={() => setReweaveHover(false)}
              hitSlop={6}
              style={({ pressed }) => ({
                flexDirection: 'row',
                alignItems: 'center',
                gap: 4,
                paddingVertical: 1.5,
                paddingHorizontal: 6,
                borderRadius: 5,
                backgroundColor: reweaveHover ? colors.surface2 : 'transparent',
                opacity: isBusy ? 0.55 : pressed ? 0.72 : 1,
              })}
            >
              <Icon name="RefreshCw" size={11} color={reweaveHover ? colors.accent : colors.foregroundMuted} />
              <Txt size="label" tone={reweaveHover ? 'accent' : 'muted'}>
                {actionLabel}
              </Txt>
            </Pressable>
          </View>
        ) : undefined}
      />
      {regroup.state.status === 'regrouping' && (
        <Txt size="label" tone="accent">
          {`Regrouping ${regroup.state.baselineCount} chapters into higher-level headings…`}
        </Txt>
      )}
      {regroup.state.status === 'paused' && (
        <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
          <Txt size="label" tone="warning">Regroup paused — context weaving is paused.</Txt>
          <LinkButton label="Resume" onPress={() => weaving.run('resume')} />
        </View>
      )}
      {regroup.state.status === 'done' && (
        <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
          <Txt size="label" tone="accent">
            {`Regrouped ${regroup.state.fromCount} → ${regroup.state.toCount} chapters.`}
          </Txt>
          <Pressable accessibilityRole="button" accessibilityLabel="Dismiss regroup confirmation" hitSlop={6} onPress={regroup.dismiss}>
            <Txt size="label" tone="muted">×</Txt>
          </Pressable>
        </View>
      )}
      {!showRegroupBanner && reweave.note === 'paused' && (
        <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
          <Txt size="label" tone="warning">Queued — context weaving is paused.</Txt>
          <LinkButton label="Resume" onPress={() => weaving.run('resume')} />
        </View>
      )}
      {!showRegroupBanner && reweave.note === 'weaving' && (
        <Txt size="label" tone="accent">Weaving fresh chapters…</Txt>
      )}
      {!showRegroupBanner && reweave.note === null && weaving.notice && (
        <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', columnGap: 8, rowGap: 3 }}>
          <Txt size="label" tone={weaving.notice.tone} style={{ flexShrink: 1 }}>
            {weaving.notice.state === 'weaving' || weaving.notice.state === 'queued'
              ? `${weaving.notice.title} ${weaving.notice.detail}`
              : `${weaving.notice.title} — ${weaving.notice.detail}`}
          </Txt>
          {weaving.notice.action && (
            <LinkButton
              label={weaving.notice.action.label}
              onPress={() => {
                if (!weaving.isBusy) weaving.run(weaving.notice!.action!.kind);
              }}
            />
          )}
        </View>
      )}
      {showLongHint && (
        <View style={{
          flexDirection: 'row',
          alignItems: 'center',
          flexWrap: 'wrap',
          columnGap: 8,
          rowGap: 3,
          paddingVertical: 5,
          paddingHorizontal: 8,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: colors.border,
          backgroundColor: colors.surface1,
        }}>
          <Txt size="label" tone="muted" style={{ flex: 1, minWidth: 140 }}>
            {`Long outline (${totalChapters} chapters) — compress into coarser headings?`}
          </Txt>
          <LinkButton label="Regroup" onPress={regroup.trigger} />
          <Pressable accessibilityRole="button" accessibilityLabel="Dismiss long outline hint" hitSlop={6} onPress={regroup.dismiss}>
            <Txt size="label" tone="muted">×</Txt>
          </Pressable>
        </View>
      )}
      {actionError && (
        <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
          <Txt size="label" tone="warning">{actionError}</Txt>
          <LinkButton label="Open settings" onPress={() => openSettings('projects')} />
        </View>
      )}
      <TopicFilterStrip topics={topics} totalChapters={totalChapters} selectedKey={selectedTopic} onSelect={onSelectTopic} />
      <RoadmapLegend items={legendItems} />
    </View>
  );
}

/**
 * Outline section body: 3-level chronological timeline (chapters -> LLM turn headers -> item anchors).
 */
function Roadmap({ map, topics, selectedTopic, onSelectTopic, outlineHeader, reweaveNote, reweave, weaving, chapterGroups, liveChildren, jump, regroupRevision = 0, standalone = false }: {
  map: SessionMap;
  topics: readonly ChapterTopic[];
  selectedTopic: string | null;
  onSelectTopic(key: string | null): void;
  outlineHeader?: ReactNode;
  reweaveNote: ReweaveNote;
  reweave: ReweaveController;
  weaving: WeavingController;
  chapterGroups: ReadonlyArray<{ chapter: Chapter; children: readonly RoadmapChild[] }>;
  liveChildren: readonly RoadmapChild[];
  jump: JumpController;
  regroupRevision?: number;
  standalone?: boolean;
}): ReactElement {
  const { openSettings } = useBase();
  const [expandedChapters, setExpandedChapters] = useState<Record<string, boolean>>({});
  const [expandedTurns, setExpandedTurns] = useState<Record<string, boolean>>({});
  const canFilterTopics = topics.length >= 2;

  useEffect(() => {
    if (regroupRevision > 0) setExpandedChapters({});
  }, [regroupRevision]);

  const turnHeaders = map.turn_headers ?? EMPTY_TURN_HEADERS;
  const visibleChapterGroups = useMemo(
    () => filterChaptersByTopic(chapterGroups, selectedTopic),
    [chapterGroups, selectedTopic],
  );
  const chapterTurnGroups = useMemo(
    () => visibleChapterGroups.map(({ children }) => groupByTurn(children, turnHeaders)),
    [visibleChapterGroups, turnHeaders],
  );
  const liveTurnGroups = useMemo(
    () => groupByTurn(liveChildren, turnHeaders),
    [liveChildren, turnHeaders],
  );

  if (chapterGroups.length === 0 && liveChildren.length === 0) {
    if (reweaveNote === 'weaving') {
      return <Empty title="Weaving session map…" text="Building fresh chapters for this session. They appear here automatically as soon as weaving completes." />;
    }
    if (weaving.notice) {
      const { notice } = weaving;
      return <Empty
        title={notice.title}
        text={weaving.error ? `${notice.detail}\n${weaving.error}` : notice.detail}
        action={notice.action ? (
          <Button
            label={notice.action.label}
            kind={notice.action.kind === 'retry' || notice.action.kind === 'resume' || notice.action.kind === 'weave' ? 'primary' : 'line'}
            isDisabled={weaving.isBusy || reweave.isBusy}
            onPress={() => weaving.run(notice.action!.kind)}
          />
        ) : undefined}
      />;
    }
    return <Empty
      title="No map yet"
      text={`This session has ${map.turns} ${map.turns === 1 ? 'turn' : 'turns'}. Its map is written once they have been summarised; sessions from before maps existed are queued from settings.`}
      action={
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 4 }}>
          {map.turns > 0 && (
            <Button
              label={reweave.isBusy ? 'Weaving…' : 'Weave now'}
              kind="primary"
              isDisabled={reweave.isBusy || weaving.isBusy}
              onPress={reweave.trigger}
            />
          )}
          <Button label="Open settings" kind="line" onPress={() => openSettings('projects')} />
        </View>
      }
    />;
  }

  const isTopicFiltered = selectedTopic !== null;
  const hasLiveSection = liveChildren.length > 0 && !isTopicFiltered;
  const totalTimelineNodes = visibleChapterGroups.length + (hasLiveSection ? 1 : 0);
  const currentChapterKey = hasLiveSection
    ? 'live'
    : visibleChapterGroups.length > 0
      ? `chapter/${visibleChapterGroups[visibleChapterGroups.length - 1]!.chapter.position}`
      : '';

  const latestTurnGroups = hasLiveSection
    ? liveTurnGroups
    : chapterTurnGroups[chapterTurnGroups.length - 1] ?? EMPTY_TURN_GROUPS;
  const defaultOpenTurnKey = latestTurnGroups.length > 0
    ? `${currentChapterKey}/${latestTurnGroups[latestTurnGroups.length - 1]!.key}`
    : undefined;

  const isChapterOpen = (key: string): boolean => expandedChapters[key] ?? (key === currentChapterKey);
  const toggleChapter = (key: string): void => setExpandedChapters((prev) => ({ ...prev, [key]: !(prev[key] ?? (key === currentChapterKey)) }));

  const isTurnOpen = (fullKey: string): boolean => expandedTurns[fullKey] ?? (fullKey === defaultOpenTurnKey);
  const toggleTurn = (fullKey: string): void => setExpandedTurns((prev) => ({ ...prev, [fullKey]: !(prev[fullKey] ?? (fullKey === defaultOpenTurnKey)) }));
  const toggleTopic = (key: string): void => onSelectTopic(selectedTopic === key ? null : key);

  return <View style={{ paddingTop: standalone ? 0 : 4 }}>
    {outlineHeader}
    {visibleChapterGroups.map(({ chapter }, index) => {
      const chapterKey = `chapter/${chapter.position}`;
      const isLast = !hasLiveSection && index === visibleChapterGroups.length - 1;
      const isCurrentNode = chapterKey === currentChapterKey;
      const rawDotOpacity = railDotOpacity(index, totalTimelineNodes);
      const rawTitleOpacity = railTitleOpacity(index, totalTimelineNodes);
      const dotOpacity = isTopicFiltered ? Math.max(rawDotOpacity, FILTERED_MIN_DOT_OPACITY) : rawDotOpacity;
      const titleOpacity = isTopicFiltered ? Math.max(rawTitleOpacity, FILTERED_MIN_TITLE_OPACITY) : rawTitleOpacity;
      const topic = chapterTopicOf(chapter.tag, topics);
      const node = <ChapterNode key={chapter.position} chapter={chapter} topic={topic} canFilterTopics={canFilterTopics}
        isTopicSelected={topic !== undefined && selectedTopic === topic.key} onToggleTopic={toggleTopic}
        chapterKey={chapterKey}
        turnGroups={chapterTurnGroups[index] ?? EMPTY_TURN_GROUPS}
        isFirst={index === 0} isLast={isLast} isCurrent={isCurrentNode} dotOpacity={dotOpacity} titleOpacity={titleOpacity}
        isOpen={isChapterOpen(chapterKey)} onToggle={() => toggleChapter(chapterKey)}
        isTurnOpen={isTurnOpen} onToggleTurn={toggleTurn}
        jump={jump} standalone={standalone} />;
      return isLast ? <ScrollTarget key={chapter.position}>{node}</ScrollTarget> : node;
    })}
    {hasLiveSection && <ScrollTarget>
      <LiveChapterNode turnGroups={liveTurnGroups} isFirst={visibleChapterGroups.length === 0}
        isOpen={isChapterOpen('live')} onToggle={() => toggleChapter('live')}
        isTurnOpen={isTurnOpen} onToggleTurn={toggleTurn}
        jump={jump} standalone={standalone} />
    </ScrollTarget>}
  </View>;
}

/** Vertical timeline rail beside a Level-1 node with recency-faded historical dots and accented current dot. */
function Rail({ isFirst, isLast, isCurrent, dotOpacity, surfaceBg }: {
  isFirst: boolean; isLast: boolean; isCurrent: boolean; dotOpacity: number; surfaceBg: string;
}): ReactElement {
  const { colors } = useBase().theme;
  const dotTop = isCurrent ? 8 : 5;
  const dotCenter = isCurrent ? 13 : 9;
  return <View style={{ width: 14, flexShrink: 0 }}>
    <View style={{
      position: 'absolute', left: 5.75, width: 2.5, top: isFirst ? dotCenter : 0,
      backgroundColor: isCurrent ? colors.accent : colors.border,
      ...(isLast ? { height: isFirst ? 0 : dotCenter } : { bottom: 0 }),
    }} />
    {!isCurrent && <View style={{
      position: 'absolute', left: 3, top: dotTop, width: 8, height: 8, borderRadius: 4, backgroundColor: surfaceBg,
    }} />}
    <View style={isCurrent
      ? { position: 'absolute', left: 2, top: dotTop, width: 10, height: 10, borderRadius: 5, backgroundColor: colors.accent }
      : { position: 'absolute', left: 3, top: dotTop, width: 8, height: 8, borderRadius: 4, backgroundColor: colors.foreground, opacity: dotOpacity }} />
  </View>;
}

function childRoleLabel(child: RoadmapChild): string {
  if (child.kind === 'user') return 'prompt';
  if (child.kind === 'output') return 'output';
  if (child.kind === 'subagent') return 'subagent';
  if (child.kind === 'question') return 'question';
  if (child.kind === 'tool') return child.status === 'failed' ? 'error' : 'tool';
  return 'summary';
}

/** Level-3 item anchor inside an expanded turn: icon + concise summary + direct jump into Paseo chat. */
function RoadmapItem({ child, jump }: { child: RoadmapChild; jump: JumpController }): ReactElement {
  const { colors } = useBase().theme;
  const [isHovered, setHovered] = useState(false);
  const isLocating = jump.locatingKey === child.key;
  const isLocated = jump.locatedKey === child.key;
  const role = childRoleLabel(child);
  const marker = isLocating ? '…' : isLocated ? '✓' : '›';

  return <Pressable accessibilityRole="button" accessibilityLabel={`Jump to ${role}: ${child.text}, turn ${child.turn}`}
    onPress={() => jump.jump({
      key: child.key,
      address: child.address,
      turn: child.turn,
      kind: child.kind,
      matchTexts: child.matchTexts,
      fallbackSummary: child.text,
    })}
    onHoverIn={() => setHovered(true)} onHoverOut={() => setHovered(false)}
    style={({ pressed }) => ({
      flexDirection: 'row', alignItems: 'flex-start', gap: 7,
      paddingVertical: 4, paddingHorizontal: 6, marginHorizontal: -4, borderRadius: 6,
      backgroundColor: isHovered || isLocating || isLocated ? colors.surface2 : 'transparent',
      opacity: pressed ? 0.72 : 1,
    })}>
    <View style={{ marginTop: 2.5 }}><NodeMark kind={child.kind} status={child.status} /></View>
    <Txt size="label" lines={2} style={{ flex: 1, minWidth: 0 }}>{child.text}</Txt>
    <Txt size="tiny" tone={isHovered || isLocating || isLocated ? 'accent' : 'muted'} lines={1} style={{ flexShrink: 0, paddingTop: 1 }}>
      {marker}
    </Txt>
  </Pressable>;
}

/** Level-2 turn header inside a chapter: expands on press to reveal that turn's Level-3 item anchors. */
function TurnNode({ group, isOpen, onToggle, jump }: {
  group: TurnGroup;
  isOpen: boolean;
  onToggle(): void;
  jump: JumpController;
}): ReactElement {
  const { colors } = useBase().theme;
  const [isHovered, setHovered] = useState(false);

  return <View style={{ marginBottom: isOpen ? 3 : 1 }}>
    <Pressable accessibilityRole="button" accessibilityState={{ expanded: isOpen }}
      accessibilityLabel={`Turn ${group.turn}: ${group.title}`} onPress={onToggle}
      onHoverIn={() => setHovered(true)} onHoverOut={() => setHovered(false)}
      style={({ pressed }) => ({
        flexDirection: 'row', alignItems: 'center', gap: 6,
        paddingVertical: 4, paddingHorizontal: 6, marginHorizontal: -6, borderRadius: 6,
        backgroundColor: isHovered ? colors.surface2 : 'transparent',
        opacity: pressed ? 0.75 : 1,
      })}>
      <Txt size="tiny" tone="muted" style={{ width: 9 }}>{isOpen ? '▾' : '▸'}</Txt>
      <Txt size="tiny" tone={isOpen ? 'accent' : 'muted'} isBold={isOpen} style={{ flexShrink: 0 }}>t{group.turn}</Txt>
      <Txt size="label" lines={1} isBold={isOpen} style={{ flex: 1, minWidth: 0 }}>{group.title}</Txt>
      {!isOpen && <Txt size="tiny" tone="muted" style={{ flexShrink: 0 }}>{group.items.length}</Txt>}
    </Pressable>

    {isOpen && <View style={{
      marginLeft: 4, marginTop: 2, paddingLeft: 11, borderLeftWidth: 1, borderLeftColor: colors.border, gap: 1,
    }}>
      {group.items.map((child) => <RoadmapItem key={child.key} child={child} jump={jump} />)}
    </View>}
  </View>;
}

/**
 * Level-1 chapter node on the roadmap rail: single-row header with chapter number, optional solid-color topic
 * tag badge, full title on the same line, optional `open` chip, and right-aligned turn-span jump.
 */
function ChapterNode({
  chapter, topic, canFilterTopics, isTopicSelected, onToggleTopic, chapterKey, turnGroups, isFirst, isLast, isCurrent, dotOpacity, titleOpacity, isOpen, onToggle, isTurnOpen, onToggleTurn, jump, standalone = false,
}: {
  chapter: Chapter;
  topic: ChapterTopic | undefined;
  canFilterTopics: boolean;
  isTopicSelected: boolean;
  onToggleTopic(key: string): void;
  chapterKey: string;
  turnGroups: readonly TurnGroup[];
  isFirst: boolean;
  isLast: boolean;
  isCurrent: boolean;
  dotOpacity: number;
  titleOpacity: number;
  isOpen: boolean;
  onToggle(): void;
  isTurnOpen(fullKey: string): boolean;
  onToggleTurn(fullKey: string): void;
  jump: JumpController;
  standalone?: boolean;
}): ReactElement {
  const { colors } = useBase().theme;
  const [isHovered, setHovered] = useState(false);
  const turnsLabel = shortTurnSpan(chapter.first_turn, chapter.last_turn);
  const isLocating = jump.locatingKey === chapterKey;
  const isLocated = jump.locatedKey === chapterKey;
  const chapterSuffix = isLocating ? ' …' : isLocated ? ' ✓' : ' ›';
  const firstChild = turnGroups[0]?.items[0];
  const hasChildren = turnGroups.length > 0;
  const effectiveTitleOpacity = isCurrent ? 1 : (isOpen || isHovered) ? Math.max(titleOpacity, ACTIVE_MIN_TITLE_OPACITY) : titleOpacity;
  const positionOpacity = isCurrent ? 1 : Math.min(1, effectiveTitleOpacity + POSITION_OPACITY_BOOST);
  const tagOpacity = isCurrent || isOpen || isHovered || isTopicSelected ? 1 : Math.max(MIN_TAG_OPACITY, titleOpacity + TAG_OPACITY_BOOST);

  const jumpButton = (
    <JumpLink label={`${turnsLabel}${chapterSuffix}`}
      accessibilityLabel={`Jump to start of chapter ${chapter.position}`}
      isActive={isLocating || isLocated}
      onPress={() => jump.jump({
        key: chapterKey,
        address: firstChild?.address ?? chapter.first_turn,
        turn: turnOf(chapter.first_turn),
        kind: firstChild?.kind ?? 'user',
        matchTexts: firstChild?.matchTexts,
        fallbackSummary: chapter.asked.text || chapter.title,
      })} />
  );

  const titleContent = (
    <>
      <Txt size="small" isBold lines={2} style={{ flex: 1, minWidth: 0, opacity: effectiveTitleOpacity }}>{chapter.title}</Txt>
      {!chapter.closed && !(isCurrent && topic) && <ToneChip label="open" tone="accent" />}
    </>
  );

  return <View style={{ flexDirection: 'row', columnGap: 10 }}>
    <Rail isFirst={isFirst} isLast={isLast} isCurrent={isCurrent} dotOpacity={dotOpacity} surfaceBg={standalone ? colors.surface1 : colors.surface0} />
    <View style={[{ flex: 1, minWidth: 0, paddingBottom: isLast ? 4 : 10 }, isCurrent && {
      paddingTop: 7, paddingHorizontal: 10, paddingBottom: 7, marginTop: -3, marginBottom: 6,
      borderWidth: 1, borderColor: colors.accent, borderRadius: 8, backgroundColor: standalone ? colors.surface0 : colors.surface1,
    }]}>
      <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 6 }}>
        <Txt size="label" tone="muted" style={{ flexShrink: 0, marginTop: 1, opacity: positionOpacity }}>{chapter.position}</Txt>
        {topic && (
          <View style={{ marginTop: 0.5, flexShrink: 0 }}>
            <ChapterTagPill
              label={topic.label}
              color={topic.color}
              isSelected={isTopicSelected}
              opacity={tagOpacity}
              onPress={canFilterTopics ? () => onToggleTopic(topic.key) : undefined}
            />
          </View>
        )}
        {hasChildren ? <Pressable accessibilityRole="button" accessibilityState={{ expanded: isOpen }}
          accessibilityLabel={topic ? `Chapter ${chapter.position}, ${topic.label}: ${chapter.title}` : `Chapter ${chapter.position}: ${chapter.title}`}
          onPress={onToggle}
          onHoverIn={() => setHovered(true)} onHoverOut={() => setHovered(false)}
          style={({ pressed }) => ({
            flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'flex-start', gap: 6,
            paddingVertical: 1, paddingHorizontal: 4, marginHorizontal: -4, borderRadius: 5,
            backgroundColor: isHovered ? colors.surface2 : 'transparent',
            opacity: pressed ? 0.75 : 1,
          })}>
          {titleContent}
        </Pressable> : <View style={{ flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'flex-start', gap: 6 }}>
          {titleContent}
        </View>}
        {jumpButton}
      </View>

      {isOpen && hasChildren && <View style={{
        marginLeft: 14, marginTop: 5, gap: 2,
      }}>
        {turnGroups.map((group) => {
          const fullKey = `${chapterKey}/${group.key}`;
          return <TurnNode key={fullKey} group={group} isOpen={isTurnOpen(fullKey)} onToggle={() => onToggleTurn(fullKey)} jump={jump} />;
        })}
      </View>}
    </View>
  </View>;
}

/** Live unmapped turns arriving after the last closed chapter, immediately jumpable without waiting for summarisation. */
function LiveChapterNode({ turnGroups, isFirst, isOpen, onToggle, isTurnOpen, onToggleTurn, jump, standalone = false }: {
  turnGroups: readonly TurnGroup[];
  isFirst: boolean;
  isOpen: boolean;
  onToggle(): void;
  isTurnOpen(fullKey: string): boolean;
  onToggleTurn(fullKey: string): void;
  jump: JumpController;
  standalone?: boolean;
}): ReactElement {
  const { colors } = useBase().theme;
  const firstTurn = turnGroups[0]!.turn;
  const lastTurn = turnGroups[turnGroups.length - 1]!.turn;
  const span = firstTurn === lastTurn ? `t${firstTurn}` : `t${firstTurn}–${lastTurn}`;
  return <View style={{ flexDirection: 'row', columnGap: 10 }}>
    <Rail isFirst={isFirst} isLast isCurrent dotOpacity={1} surfaceBg={standalone ? colors.surface1 : colors.surface0} />
    <View style={{
      flex: 1, minWidth: 0, paddingTop: 8, paddingHorizontal: 10, paddingBottom: 8, marginTop: -3, marginBottom: 6,
      borderWidth: 1, borderColor: colors.accent, borderRadius: 8, backgroundColor: standalone ? colors.surface0 : colors.surface1,
    }}>
      <Pressable accessibilityRole="button" accessibilityState={{ expanded: isOpen }}
        accessibilityLabel="Latest turns" onPress={onToggle}
        style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
        <Txt size="small" isBold style={{ flex: 1, minWidth: 0 }}>Latest turns</Txt>
        <ToneChip label="live" tone="accent" />
        <Txt size="tiny" tone="muted">{span}</Txt>
      </Pressable>
      {isOpen && <View style={{ marginLeft: 10, marginTop: 5, gap: 2 }}>
        {turnGroups.map((group) => {
          const fullKey = `live/${group.key}`;
          return <TurnNode key={fullKey} group={group} isOpen={isTurnOpen(fullKey)} onToggle={() => onToggleTurn(fullKey)} jump={jump} />;
        })}
      </View>}
    </View>
  </View>;
}

/** Compact legend placed inside OutlineHeader alongside topic tags, showing only node kinds present in this session. */
function RoadmapLegend({ items }: { items: readonly RoadmapChild[] }): ReactElement | null {
  const present = new Set<LegendKey>();
  for (const item of items) {
    if (item.kind === 'user') present.add('user');
    else if (item.kind === 'output') present.add('output');
    else if (item.kind === 'subagent') present.add('subagent');
    else if (item.kind === 'question') present.add('question');
    else if (item.kind === 'tool') present.add(item.status === 'failed' ? 'tool_failed' : 'tool_ok');
  }
  const active = LEGEND_ORDER.filter((key) => present.has(key));
  if (active.length === 0) return null;
  return <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: 10, rowGap: 3 }}>
    {active.map((key) => {
      const meta = LEGEND_META[key];
      return <View key={key} style={{ flexDirection: 'row', alignItems: 'center', gap: 3.5 }}>
        <NodeMark kind={meta.kind} status={meta.status} />
        <Txt size="tiny" tone="muted">{meta.label}</Txt>
      </View>;
    })}
  </View>;
}
