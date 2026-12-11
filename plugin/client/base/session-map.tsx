import type { PluginCleanup } from '@getpaseo/plugin';
import {
  useRpc, useWorkspace,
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
import {
  ComposerFocusBridge, createWorkspaceAgentTracker, followAgents, useActiveWorkspaceAgent, useAgentPillAnchor, useChatJump,
  type HostViewHandle, type JumpController, type WorkspaceAgentTracker,
} from './session-chat-bridge.ts';
import {
  advanceRegroup, advanceReweave, buildKeyTimeline, buildThreadMinimap, buildTopicTree, chapterOutcomeAnchor,
  chaptersSignature, chapterTopicOf, collectChapterTopics, collectMomentCounts, collectResourceCounts,
  collectSessionAttention, defaultOpenKeyChapters, defaultOpenTopicBranches, filterChaptersByTopic,
  filterKeyTimelineBySearch, formatMapMetricsSummary, groupByTurn, IDLE_REGROUP_STATE, IDLE_REWEAVE_STATE,
  liveRoadmapChildren, MOMENT_KIND_ORDER, resolveOutlineViewMode, REWEAVE_POLL_INTERVAL_MS, reweaveNoteOf,
  roadmapChildren, shortTurnSpan, shouldHighlightRegroup, shouldShowRegroupButton, startRegroup, startReweave,
  summarizeSessionMapWeaving, turnOf, WEAVING_POLL_INTERVAL_MS,
  type Chapter, type ChapterTopic, type KeyChapterEntry, type KeyMomentItem, type MapPanelTab, type MomentCounts,
  type MomentKind, type OutlineViewMode, type RegroupState, type ResourceTopicFilter, type ReweaveNote,
  type ReweaveState, type RoadmapChild, type RoadmapChildKind, type RoutineGroupEntry, type SessionAttentionItem,
  type SessionMap, type SessionMapWeavingAction, type SessionMapWeavingNotice, type SessionNode, type SessionResource,
  type ThreadMinimapSegment, type TopicBranch, type TopicChapterGap, type TurnGroup, type TurnHeader,
} from './session-map-model.ts';
import { MapSearchBar, ResourcesCard } from './session-resources-panel.tsx';
import {
  Button, Frame, HeaderBar, LinkButton, Loaded, Screen, SESSION_STATE_LABELS, SessionMark,
  Spacer, ToneChip, Txt, useLayout, useUiFont, type SessionState,
} from './ui.tsx';

// Session map UI: Progress-inspired card & tab layout pairing an Overview + metrics header and optional Attention
// spotlight with a signal-first Topic Evolution Tree (`Topics | Timeline`) and passively extracted Resources.

const PANEL_ID = 'session-map';
const PILL_ID = 'session-map';
const EMPTY_CHAPTERS: readonly Chapter[] = [];
const EMPTY_NODES: readonly SessionNode[] = [];
const EMPTY_RESOURCES: readonly SessionResource[] = [];
const EMPTY_ATTENTION: readonly SessionAttentionItem[] = [];
const EMPTY_TURN_HEADERS: readonly TurnHeader[] = [];
const EMPTY_TURN_GROUPS: readonly TurnGroup[] = [];

const MOMENT_META: Record<MomentKind, { label: string; shortLabel: string; icon: 'Compass' | 'CheckCircle2' | 'CornerUpRight' | 'CircleX'; tone: 'accent' | 'success' | 'warning' | 'danger' }> = {
  decision: { label: 'Decision', shortLabel: 'Decision', icon: 'Compass', tone: 'accent' },
  result: { label: 'Result', shortLabel: 'Result', icon: 'CheckCircle2', tone: 'success' },
  pivot: { label: 'Pivot', shortLabel: 'Pivot', icon: 'CornerUpRight', tone: 'warning' },
  failure: { label: 'Failure', shortLabel: 'Failure', icon: 'CircleX', tone: 'danger' },
};

function momentToneColor(tone: 'accent' | 'success' | 'warning' | 'danger', colors: ReturnType<typeof useBase>['theme']['colors']): string {
  if (tone === 'success') return colors.statusSuccess;
  if (tone === 'warning') return colors.statusWarning;
  if (tone === 'danger') return colors.statusDanger;
  return colors.accent;
}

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
  const workspaceDirectory = useWorkspace(workspaceId, (workspace) => workspace.directory);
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
      ? <SessionMapPanel workspaceId={workspaceId} workspaceDirectory={workspaceDirectory} agentId={activeAgentId} serverId={serverId} panelRef={panelRef} agentAnchorElement={agentAnchorElement} />
      : <Frame top={<View />}><Empty title="No active session" text="Select or start an agent in this workspace to view its Session map." /></Frame>}
  </View>;
}

/** Map of the session running in one agent, sitting beside Paseo's conversation window. */
function SessionMapPanel({
  workspaceId,
  workspaceDirectory,
  agentId,
  serverId,
  panelRef,
  agentAnchorElement,
}: {
  workspaceId: string;
  workspaceDirectory: string | null;
  agentId: string;
  serverId: string;
  panelRef: RefObject<View | null>;
  agentAnchorElement: HostViewHandle;
}): ReactElement {
  const query = useBaseQuery(baseSessionMap, { agentId, serverId });
  const map = query.data && 'value' in query.data && query.data.value !== null ? query.data.value : undefined;
  return <SessionMapView map={map} query={query} inAgentPanel workspaceId={workspaceId} workspaceDirectory={workspaceDirectory}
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

function SessionMapView({ map, query, inAgentPanel, workspaceId, workspaceDirectory, panelRef: externalPanelRef, agentAnchorElement, onOpen, emptyTitle, emptyText }: {
  map: SessionMap | undefined;
  query: ReturnType<typeof useBaseQuery<typeof baseSessionMap.input, typeof baseSessionMap.output>>;
  inAgentPanel: boolean;
  workspaceId?: string;
  workspaceDirectory?: string | null;
  panelRef?: RefObject<View | null>;
  agentAnchorElement?: HostViewHandle;
  onOpen: (() => void) | undefined;
  emptyTitle: string;
  emptyText: string;
}): ReactElement {
  const { host, openSettings, theme: { colors } } = useBase();
  const cache = useQueryClient();
  const sessionMaps = useRpc(boardSessionMaps);
  const ownPanelRef = useRef<View>(null);
  const panelRef = externalPanelRef ?? ownPanelRef;
  const jump = useChatJump(map, panelRef, inAgentPanel, agentAnchorElement);
  const [activeTab, setActiveTab] = useState<MapPanelTab>('outline');
  const [scrollResetSeq, setScrollResetSeq] = useState(0);
  const handleSelectTab = useCallback((next: MapPanelTab) => {
    setActiveTab(next);
    setScrollResetSeq((n) => n + 1);
  }, []);
  const [viewModeOverride, setViewModeOverride] = useState<OutlineViewMode | null>(null);
  const [outlineSearch, setOutlineSearch] = useState('');
  const [selectedMomentKind, setSelectedMomentKind] = useState<MomentKind | null>(null);
  const [selectedTopic, setSelectedTopic] = useState<string | null>(null);
  const [resourceTopicFilter, setResourceTopicFilter] = useState<ResourceTopicFilter | null>(null);
  const [reweaveState, setReweaveState] = useState<ReweaveState>(IDLE_REWEAVE_STATE);
  const [regroupState, setRegroupState] = useState<RegroupState>(IDLE_REGROUP_STATE);
  const [regroupRevision, bumpRegroupRevision] = useState(0);
  const [longHintDismissed, setLongHintDismissed] = useState(false);

  const chapters = map?.chapters ?? EMPTY_CHAPTERS;
  const sessionNodes = map?.nodes ?? EMPTY_NODES;
  const resources = map?.resources ?? EMPTY_RESOURCES;
  const chapterGroups = useMemo(
    () => (map ? map.chapters.map((chapter) => ({ chapter, children: roadmapChildren(chapter, sessionNodes) })) : []),
    [map, sessionNodes],
  );
  const topics = useMemo(() => collectChapterTopics(chapters), [chapters]);
  const viewMode = resolveOutlineViewMode(viewModeOverride, topics.length);
  const handleViewModeChange = useCallback((next: OutlineViewMode) => {
    setViewModeOverride(next);
    if (next === 'topics') setSelectedTopic(null);
  }, []);
  const handleOpenTopicResources = useCallback((filter: ResourceTopicFilter) => {
    setResourceTopicFilter(filter);
    setActiveTab('resources');
    setScrollResetSeq((n) => n + 1);
  }, []);
  const handleClearResourceTopicFilter = useCallback(() => {
    setResourceTopicFilter(null);
  }, []);
  const topicFilteredChapters = useMemo(
    () => filterChaptersByTopic(chapterGroups, viewMode === 'timeline' ? selectedTopic : null).map((g) => g.chapter),
    [chapterGroups, viewMode, selectedTopic],
  );
  const allMomentCounts = useMemo(() => collectMomentCounts(chapters), [chapters]);
  const momentCounts = useMemo(() => collectMomentCounts(topicFilteredChapters), [topicFilteredChapters]);
  const resourceCounts = useMemo(() => collectResourceCounts(resources), [resources]);
  const attentionItems = useMemo(() => (map ? collectSessionAttention(map) : EMPTY_ATTENTION), [map]);
  const metricsLine = useMemo(
    () => formatMapMetricsSummary({ moments: allMomentCounts.total, resources: resourceCounts, turns: map?.turns ?? 0 }),
    [allMomentCounts.total, resourceCounts, map?.turns],
  );
  const liveChildren = useMemo(() => liveRoadmapChildren(sessionNodes), [sessionNodes]);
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
      setResourceTopicFilter(null);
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
      setResourceTopicFilter(null);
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
    setActiveTab('outline');
    setViewModeOverride(null);
    setOutlineSearch('');
    setSelectedTopic(null);
    setSelectedMomentKind(null);
    setResourceTopicFilter(null);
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
    if (selectedMomentKind !== null && momentCounts[selectedMomentKind] === 0) {
      setSelectedMomentKind(null);
    }
  }, [selectedMomentKind, momentCounts]);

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
  const outlineCount = allMomentCounts.total > 0 ? allMomentCounts.total : chapterGroups.length;
  const outlineHeader = hasOutline && map ? (
    <OutlineHeader
      hasChapters={map.chapters.length > 0}
      canWeave={map.turns > 0}
      viewMode={viewMode}
      onViewModeChange={handleViewModeChange}
      searchQuery={outlineSearch}
      onSearchChange={setOutlineSearch}
      momentCounts={momentCounts}
      selectedMomentKind={selectedMomentKind}
      onSelectMomentKind={setSelectedMomentKind}
      topics={topics}
      totalChapters={chapterGroups.length}
      selectedTopic={selectedTopic}
      onSelectTopic={setSelectedTopic}
      reweave={reweaveCtrl}
      regroup={regroupCtrl}
      weaving={weavingCtrl}
    />
  ) : undefined;

  const scrollResetKey = `${map?.session ?? ''}:${activeTab}:${scrollResetSeq}`;

  if (!inAgentPanel) {
    return (
      <View ref={externalPanelRef ? undefined : ownPanelRef} collapsable={false} style={{ flex: 1, minWidth: 0, minHeight: 0 }}>
        <Screen bar={<StandaloneHeader map={map} onOpen={onOpen} />} scrollResetKey={scrollResetKey}>
          <Loaded query={query}>{(value) => value === null
            ? <Empty title={emptyTitle} text={emptyText} />
            : <StandaloneMapBody
                key={value.session}
                map={value}
                metricsLine={metricsLine}
                attentionItems={attentionItems}
                resources={resources}
                resourceTopicFilter={resourceTopicFilter}
                onOpenTopicResources={handleOpenTopicResources}
                onClearResourceTopicFilter={handleClearResourceTopicFilter}
                outlineCount={outlineCount}
                activeTab={activeTab}
                onTabChange={handleSelectTab}
                viewMode={viewMode}
                searchQuery={outlineSearch}
                onSearchChange={setOutlineSearch}
                selectedMomentKind={selectedMomentKind}
                momentCounts={momentCounts}
                topics={topics}
                selectedTopic={selectedTopic}
                onSelectTopic={setSelectedTopic}
                outlineHeader={outlineHeader}
                reweaveNote={reweaveNote}
                reweave={reweaveCtrl}
                weaving={weavingCtrl}
                chapterGroups={chapterGroups}
                liveChildren={liveChildren}
                jump={jump}
                regroupRevision={regroupRevision}
              />}</Loaded>
        </Screen>
        <JumpBanner jump={jump} />
      </View>
    );
  }

  const explorerSubheader = map ? (
    <MapTabStrip
      activeTab={activeTab}
      onSelect={handleSelectTab}
      outlineCount={outlineCount}
      resourceCount={resourceCounts.total}
    />
  ) : undefined;

  return <View ref={externalPanelRef ? undefined : ownPanelRef} collapsable={false} style={{ flex: 1, minWidth: 0, minHeight: 0 }}>
    <Frame scrollTopOnPhone scrollResetKey={scrollResetKey} top={<Top map={map} metricsLine={metricsLine} attentionItems={attentionItems} jump={jump} />} subheader={explorerSubheader}>
      <Loaded query={query}>{(value) => value === null
        ? <Empty title={emptyTitle} text={emptyText} />
        : activeTab === 'resources'
          ? (
            <View style={{ paddingTop: 4 }}>
              <ResourcesCard
                sessionKey={value.session}
                resources={resources}
                topicFilter={resourceTopicFilter}
                onClearTopicFilter={handleClearResourceTopicFilter}
                workspaceId={workspaceId}
                workspaceDirectory={workspaceDirectory}
                jump={jump}
                showCardHeader={false}
              />
            </View>
          )
          : (
            <View style={{
              marginTop: 4,
              borderWidth: 1,
              borderColor: colors.border,
              borderRadius: 8,
              backgroundColor: colors.surface1,
              paddingHorizontal: 11,
              paddingVertical: 10,
            }}>
              <Roadmap
                key={value.session}
                map={value}
                resources={resources}
                onOpenTopicResources={handleOpenTopicResources}
                viewMode={viewMode}
                searchQuery={outlineSearch}
                onSearchChange={setOutlineSearch}
                selectedMomentKind={selectedMomentKind}
                momentCounts={momentCounts}
                topics={topics}
                selectedTopic={selectedTopic}
                onSelectTopic={setSelectedTopic}
                outlineHeader={outlineHeader}
                reweaveNote={reweaveNote}
                reweave={reweaveCtrl}
                weaving={weavingCtrl}
                chapterGroups={chapterGroups}
                liveChildren={liveChildren}
                jump={jump}
                regroupRevision={regroupRevision}
                standalone
              />
            </View>
          )}</Loaded>
    </Frame>
    <JumpBanner jump={jump} />
  </View>;
}

/** Progress-inspired underline tab strip separating Outline and Resources with count pills. */
function MapTabStrip({
  activeTab,
  onSelect,
  outlineCount,
  resourceCount,
}: {
  activeTab: MapPanelTab;
  onSelect(tab: MapPanelTab): void;
  outlineCount: number;
  resourceCount: number;
}): ReactElement {
  const { colors } = useBase().theme;
  const { base, fontFamily } = useUiFont();
  const labelSize = Math.max(11.5, base - 2);
  const labelLine = Math.round(labelSize * 1.35);
  const badgeSize = Math.max(9.5, base - 4);
  const badgeLine = Math.round(badgeSize * 1.3);

  const tabs: ReadonlyArray<{ id: MapPanelTab; label: string; icon: 'ListTree' | 'FolderOpen'; count: number }> = [
    { id: 'outline', label: 'Outline', icon: 'ListTree', count: outlineCount },
    { id: 'resources', label: 'Resources', icon: 'FolderOpen', count: resourceCount },
  ];

  return (
    <View accessibilityRole="tablist" style={{ flexDirection: 'row', alignItems: 'center', gap: 14 }}>
      {tabs.map((tab) => {
        const isActive = activeTab === tab.id;
        return (
          <Pressable
            key={tab.id}
            accessibilityRole="tab"
            accessibilityState={{ selected: isActive }}
            accessibilityLabel={`${tab.label} (${tab.count})`}
            onPress={() => onSelect(tab.id)}
            style={({ pressed }) => ({
              flexDirection: 'row',
              alignItems: 'center',
              gap: 5,
              paddingTop: 8,
              paddingBottom: 7,
              borderBottomWidth: 2,
              borderBottomColor: isActive ? colors.accent : 'transparent',
              opacity: pressed ? 0.72 : 1,
            })}
          >
            <Icon name={tab.icon} size={13} color={isActive ? colors.accent : colors.foregroundMuted} />
            <Text numberOfLines={1} style={{
              fontSize: labelSize,
              lineHeight: labelLine,
              fontFamily,
              fontWeight: isActive ? '600' : '500',
              color: isActive ? colors.foreground : colors.foregroundMuted,
            }}>{tab.label}</Text>
            <View style={{
              paddingHorizontal: 5,
              paddingVertical: 0.5,
              borderRadius: 9,
              backgroundColor: isActive ? colors.surface2 : colors.surface1,
            }}>
              <Text numberOfLines={1} style={{
                fontSize: badgeSize,
                lineHeight: badgeLine,
                fontFamily,
                fontWeight: '500',
                color: isActive ? colors.foreground : colors.foregroundMuted,
                fontVariant: ['tabular-nums'],
              }}>{tab.count}</Text>
            </View>
          </Pressable>
        );
      })}
    </View>
  );
}

/** Progress-inspired top spotlight card for active `/goal`, waiting question, or blocked failure (hidden when empty). */
function AttentionCard({
  items,
  jump,
  surface = 'surface0',
}: {
  items: readonly SessionAttentionItem[];
  jump: JumpController;
  surface?: 'surface0' | 'surface1';
}): ReactElement | null {
  const { colors } = useBase().theme;
  if (items.length === 0) return null;
  const hasFailed = items.some((item) => item.kind === 'failed');
  const borderColor = hasFailed ? colors.statusDanger : colors.accent;

  return (
    <View style={{
      borderWidth: 1,
      borderColor,
      borderRadius: 8,
      backgroundColor: surface === 'surface0' ? colors.surface0 : colors.surface1,
      overflow: 'hidden',
    }}>
      {items.map((item, idx) => {
        const iconName = item.kind === 'failed' ? 'AlertCircle' : item.kind === 'needs_input' ? 'HelpCircle' : 'Target';
        const toneColor = item.kind === 'failed' ? colors.statusDanger : colors.accent;
        const canJump = Boolean(item.turn && item.address);
        return (
          <View
            key={item.key}
            style={{
              paddingVertical: 7,
              paddingHorizontal: 9,
              borderTopWidth: idx > 0 ? 1 : 0,
              borderTopColor: colors.border,
              gap: 3,
            }}
          >
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5 }}>
              <Icon name={iconName} size={12} color={toneColor} />
              <ToneChip label={item.badge} tone={item.kind === 'failed' ? 'danger' : 'accent'} />
              <Spacer />
              {canJump && (
                <JumpLink
                  label={`t${item.turn} ›`}
                  accessibilityLabel={`Jump to ${item.badge} at turn ${item.turn}`}
                  isActive={jump.locatingKey === item.key || jump.locatedKey === item.key}
                  onPress={() => jump.jump({
                    key: item.key,
                    address: item.address!,
                    turn: item.turn!,
                    kind: 'output',
                    matchTexts: item.matchTexts,
                    fallbackSummary: item.text,
                  })}
                />
              )}
            </View>
            <Txt size="label" lines={3}>{item.text}</Txt>
          </View>
        );
      })}
    </View>
  );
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

/** Shared Overview statement + optional metrics summary used by both Explorer header and Standalone rail. */
function SessionOverviewSection({
  header,
  metricsLine,
  showEmptyOverview = false,
}: {
  header: SessionMap['header'] | undefined;
  metricsLine?: string;
  showEmptyOverview?: boolean;
}): ReactElement {
  const statement = header?.goal;

  return <>
    {statement ? (
      <View style={{ gap: 4 }}>
        <SectionEyebrow label="Overview" />
        <Txt size="small" style={{ fontWeight: '500' }}>{statement.text}</Txt>
      </View>
    ) : showEmptyOverview ? (
      <View style={{ gap: 4 }}>
        <SectionEyebrow label="Overview" />
        <Txt size="row" tone="muted">No overview summary generated yet for this session.</Txt>
      </View>
    ) : null}
    {Boolean(metricsLine) && (
      <Txt size="tiny" tone="muted" lines={1}>{metricsLine}</Txt>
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

/** Standalone full-width workspace layout: Outline card in main column, Overview + Resources cards in side rail. */
function StandaloneMapBody({
  map,
  metricsLine,
  attentionItems,
  resources,
  resourceTopicFilter,
  onOpenTopicResources,
  onClearResourceTopicFilter,
  outlineCount,
  activeTab,
  onTabChange,
  viewMode,
  searchQuery,
  onSearchChange,
  selectedMomentKind,
  momentCounts,
  topics,
  selectedTopic,
  onSelectTopic,
  outlineHeader,
  reweaveNote,
  reweave,
  weaving,
  chapterGroups,
  liveChildren,
  jump,
  regroupRevision = 0,
}: {
  map: SessionMap;
  metricsLine: string;
  attentionItems: readonly SessionAttentionItem[];
  resources: readonly SessionResource[];
  resourceTopicFilter: ResourceTopicFilter | null;
  onOpenTopicResources(filter: ResourceTopicFilter): void;
  onClearResourceTopicFilter(): void;
  outlineCount: number;
  activeTab: MapPanelTab;
  onTabChange(tab: MapPanelTab): void;
  viewMode: OutlineViewMode;
  searchQuery: string;
  onSearchChange(next: string): void;
  selectedMomentKind: MomentKind | null;
  momentCounts: MomentCounts;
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
      paddingHorizontal: isDesktop ? 16 : 14,
      paddingVertical: 13,
      gap: 10,
    }}>
      <SessionOverviewSection header={map.header} metricsLine={metricsLine} showEmptyOverview />
      <AttentionCard items={attentionItems} jump={jump} surface="surface0" />
      <View style={{
        flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8,
        paddingTop: 9, borderTopWidth: 1, borderColor: colors.border,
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
      paddingHorizontal: isDesktop ? 16 : 14,
      paddingVertical: 13,
    }}>
      <Roadmap
        map={map}
        resources={resources}
        onOpenTopicResources={onOpenTopicResources}
        viewMode={viewMode}
        searchQuery={searchQuery}
        onSearchChange={onSearchChange}
        selectedMomentKind={selectedMomentKind}
        momentCounts={momentCounts}
        topics={topics}
        selectedTopic={selectedTopic}
        onSelectTopic={onSelectTopic}
        outlineHeader={outlineHeader}
        reweaveNote={reweaveNote}
        reweave={reweave}
        weaving={weaving}
        chapterGroups={chapterGroups}
        liveChildren={liveChildren}
        jump={jump}
        regroupRevision={regroupRevision}
        standalone
      />
    </View>
  );

  const resourcesCard = (
    <ResourcesCard
      sessionKey={map.session}
      resources={resources}
      topicFilter={resourceTopicFilter}
      onClearTopicFilter={onClearResourceTopicFilter}
      jump={jump}
    />
  );

  if (isDesktop) {
    return (
      <View style={{ width: '100%', flexDirection: 'row', alignItems: 'flex-start', gap: 16 }}>
        <View style={{ flex: 1.45, minWidth: 0 }}>{roadmapCard}</View>
        <View style={{ flex: 0.95, minWidth: 320, maxWidth: 460, gap: 12 }}>
          {overviewCard}
          {resourcesCard}
        </View>
      </View>
    );
  }

  return (
    <View style={{ width: '100%', gap: 10 }}>
      {overviewCard}
      <View style={{ borderBottomWidth: 1, borderBottomColor: colors.border }}>
        <MapTabStrip activeTab={activeTab} onSelect={onTabChange} outlineCount={outlineCount} resourceCount={resources.length} />
      </View>
      {activeTab === 'resources' ? resourcesCard : roadmapCard}
    </View>
  );
}

/** Compact Progress-style header pinned above the Explorer Outline | Resources tab strip. */
function Top({
  map,
  metricsLine,
  attentionItems,
  jump,
}: {
  map: SessionMap | undefined;
  metricsLine: string;
  attentionItems: readonly SessionAttentionItem[];
  jump: JumpController;
}): ReactElement {
  if (!map?.header && !metricsLine && attentionItems.length === 0) {
    return <View />;
  }
  return <View style={{ paddingVertical: 10, gap: 7 }}>
    <SessionOverviewSection header={map?.header} metricsLine={metricsLine} />
    <AttentionCard items={attentionItems} jump={jump} surface="surface0" />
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

/** Session-wide topic overview & 1-click toggle filter bar (none selected = all). */
function TopicFilterStrip({
  topics,
  selectedKey,
  onSelect,
}: {
  topics: readonly ChapterTopic[];
  selectedKey: string | null;
  onSelect(key: string | null): void;
}): ReactElement | null {
  if (topics.length < 2) return null;

  return (
    <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 4.5 }}>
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

/** Compact segmented switch letting multi-topic sessions flip between Topic Evolution Tree (`Topics`) and chronological `Timeline`. */
function OutlineModeSwitch({
  value,
  onChange,
}: {
  value: OutlineViewMode;
  onChange(next: OutlineViewMode): void;
}): ReactElement {
  const { colors } = useBase().theme;
  const { base, fontFamily } = useUiFont();
  const textSize = Math.max(10, base - 3.5);
  const lineHeight = Math.round(textSize * 1.32);
  const options: ReadonlyArray<{ id: OutlineViewMode; label: string; icon: 'GitBranch' | 'Clock' }> = [
    { id: 'topics', label: 'Topics', icon: 'GitBranch' },
    { id: 'timeline', label: 'Timeline', icon: 'Clock' },
  ];
  return (
    <View
      accessibilityRole="tablist"
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        borderRadius: 5,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface0,
        padding: 1,
      }}
    >
      {options.map((opt) => {
        const active = value === opt.id;
        return (
          <Pressable
            key={opt.id}
            accessibilityRole="tab"
            accessibilityState={{ selected: active }}
            accessibilityLabel={opt.id === 'topics' ? 'Group outline by topic threads' : 'Show chronological outline timeline'}
            onPress={() => onChange(opt.id)}
            hitSlop={4}
            style={({ pressed }) => ({
              flexDirection: 'row',
              alignItems: 'center',
              gap: 3.5,
              paddingVertical: 1.5,
              paddingHorizontal: 6,
              borderRadius: 4,
              backgroundColor: active ? colors.surface2 : 'transparent',
              opacity: pressed ? 0.72 : 1,
            })}
          >
            <Icon name={opt.icon} size={10} color={active ? colors.accent : colors.foregroundMuted} />
            <Text numberOfLines={1} style={{
              fontSize: textSize,
              lineHeight,
              fontFamily,
              fontWeight: active ? '600' : '500',
              color: active ? colors.foreground : colors.foregroundMuted,
            }}>{opt.label}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

/** Semantic signal toggle filter chips for `Key` mode (`Decision`, `Result`, `Pivot`, `Failure`; none selected = all). */
function MomentKindFilterStrip({
  counts,
  selectedKind,
  onSelect,
}: {
  counts: MomentCounts;
  selectedKind: MomentKind | null;
  onSelect(kind: MomentKind | null): void;
}): ReactElement | null {
  const { colors } = useBase().theme;
  const { base, fontFamily } = useUiFont();
  if (counts.total === 0) return null;
  const activeKinds = MOMENT_KIND_ORDER.filter((kind) => counts[kind] > 0);
  if (activeKinds.length === 0) return null;
  const textSize = Math.max(10, base - 3.5);
  const lineHeight = Math.round(textSize * 1.32);

  return (
    <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 4.5 }}>
      {activeKinds.map((kind) => {
        const meta = MOMENT_META[kind];
        const color = momentToneColor(meta.tone, colors);
        const isSelected = selectedKind === kind;
        const isDimmed = selectedKind !== null && !isSelected;
        return (
          <Pressable
            key={kind}
            accessibilityRole="button"
            accessibilityState={{ selected: isSelected }}
            accessibilityLabel={isSelected ? `Clear ${meta.label} filter` : `Filter by ${meta.label}`}
            hitSlop={4}
            onPress={() => onSelect(isSelected ? null : kind)}
            style={({ pressed }) => ({
              flexDirection: 'row',
              alignItems: 'center',
              gap: 4,
              paddingVertical: 1.5,
              paddingHorizontal: 6,
              borderRadius: 5,
              borderWidth: 1,
              borderColor: isSelected ? color : colors.border,
              backgroundColor: isSelected ? colors.surface2 : 'transparent',
              opacity: isDimmed ? 0.52 : pressed ? 0.74 : 1,
            })}
          >
            <Icon name={meta.icon} size={10.5} color={color} />
            <Text numberOfLines={1} style={{
              fontSize: textSize,
              lineHeight,
              fontFamily,
              fontWeight: isSelected ? '600' : '500',
              color: isSelected ? colors.foreground : colors.foregroundMuted,
            }}>{meta.label}</Text>
            <Text numberOfLines={1} style={{
              fontSize: Math.max(9.5, textSize - 0.5),
              lineHeight,
              fontFamily,
              color: colors.foregroundMuted,
              fontVariant: ['tabular-nums'],
            }}>{counts[kind]}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

/**
 * Header of the Outline section: `Outline` title + `Topics | Timeline` switch (when multi-topic) + `Regroup` &
 * `Re-weave` actions + inline search + semantic moment-kind filters (and topic filter strip in `Timeline` mode).
 */
function OutlineHeader({
  hasChapters,
  canWeave,
  viewMode,
  onViewModeChange,
  searchQuery,
  onSearchChange,
  momentCounts,
  selectedMomentKind,
  onSelectMomentKind,
  topics,
  totalChapters,
  selectedTopic,
  onSelectTopic,
  reweave,
  regroup,
  weaving,
}: {
  hasChapters: boolean;
  canWeave: boolean;
  viewMode: OutlineViewMode;
  onViewModeChange(next: OutlineViewMode): void;
  searchQuery: string;
  onSearchChange(next: string): void;
  momentCounts: MomentCounts;
  selectedMomentKind: MomentKind | null;
  onSelectMomentKind(kind: MomentKind | null): void;
  topics: readonly ChapterTopic[];
  totalChapters: number;
  selectedTopic: string | null;
  onSelectTopic(key: string | null): void;
  reweave: ReweaveController;
  regroup: RegroupController;
  weaving: WeavingController;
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
    <View style={{
      gap: 7,
      paddingBottom: 10,
      marginBottom: 8,
      borderBottomWidth: 1,
      borderBottomColor: colors.border,
    }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
        <Icon name="ListTree" size={13.5} color={colors.foregroundMuted} />
        <Txt size="small" isBold>Outline</Txt>
        <Spacer />
        {(hasChapters || canWeave) && (
          <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', justifyContent: 'flex-end', gap: 4 }}>
            {hasChapters && topics.length >= 2 && <OutlineModeSwitch value={viewMode} onChange={onViewModeChange} />}
            {canWeave && regroup.canShow && (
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
            {canWeave && (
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
            )}
          </View>
        )}
      </View>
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
      {hasChapters && (
        <MapSearchBar
          value={searchQuery}
          onChange={onSearchChange}
          placeholder={viewMode === 'topics' ? 'Search topics, decisions, chapters…' : 'Search decisions, chapters, turns…'}
        />
      )}
      {hasChapters && (
        <MomentKindFilterStrip counts={momentCounts} selectedKind={selectedMomentKind} onSelect={onSelectMomentKind} />
      )}
      {viewMode === 'timeline' && (
        <TopicFilterStrip topics={topics} selectedKey={selectedTopic} onSelect={onSelectTopic} />
      )}
    </View>
  );
}

/**
 * Outline section body:
 * - `Topics` mode (default when a session spans 2+ topics): horizontal interleaved `ThreadMinimap` + per-topic
 *   evolution branches (`TopicBranchCard`), each tracing its phases chronologically with interleaved resume connectors,
 *   routine folding, inline `Show N turns` drill-down, and 1-click topic-scoped `Resources` jump.
 * - `Timeline` mode: chronological signal-first timeline surfacing curated Decisions, Results, Pivots, and Failures
 *   at full contrast, folding routine zero-moment chapters quietly, with inline `Show N turns` drill-down.
 */
function Roadmap({
  map,
  resources,
  onOpenTopicResources,
  viewMode,
  searchQuery,
  onSearchChange,
  selectedMomentKind,
  momentCounts,
  topics,
  selectedTopic,
  onSelectTopic,
  outlineHeader,
  reweaveNote,
  reweave,
  weaving,
  chapterGroups,
  liveChildren,
  jump,
  regroupRevision = 0,
  standalone = false,
}: {
  map: SessionMap;
  resources: readonly SessionResource[];
  onOpenTopicResources(filter: ResourceTopicFilter): void;
  viewMode: OutlineViewMode;
  searchQuery: string;
  onSearchChange(next: string): void;
  selectedMomentKind: MomentKind | null;
  momentCounts: MomentCounts;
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
  const [expandedBranches, setExpandedBranches] = useState<Record<string, boolean>>({});
  const [focusedTopicKey, setFocusedTopicKey] = useState<string | null>(null);
  const [expandedLive, setExpandedLive] = useState(true);
  const [expandedKeyChapters, setExpandedKeyChapters] = useState<Record<string, boolean>>({});
  const [expandedRoutineGroups, setExpandedRoutineGroups] = useState<Record<string, boolean>>({});
  const [expandedChapterTurns, setExpandedChapterTurns] = useState<Record<string, boolean>>({});
  const [expandedTurns, setExpandedTurns] = useState<Record<string, boolean>>({});
  const canFilterTopics = topics.length >= 2;
  const hasSearch = searchQuery.trim().length > 0;

  useEffect(() => {
    if (regroupRevision > 0) {
      setExpandedBranches({});
      setFocusedTopicKey(null);
      setExpandedKeyChapters({});
      setExpandedRoutineGroups({});
      setExpandedChapterTurns({});
    }
  }, [regroupRevision]);

  useEffect(() => {
    setExpandedBranches({});
    setExpandedKeyChapters({});
    setExpandedRoutineGroups({});
  }, [selectedMomentKind, selectedTopic, searchQuery]);

  const turnHeaders = map.turn_headers ?? EMPTY_TURN_HEADERS;
  const chapterTurnGroupsByPos = useMemo(() => {
    const byPos = new Map<number, TurnGroup[]>();
    for (const group of chapterGroups) {
      byPos.set(group.chapter.position, groupByTurn(group.children, turnHeaders));
    }
    return byPos;
  }, [chapterGroups, turnHeaders]);

  const minimapSegments = useMemo(
    () => buildThreadMinimap(map.chapters, topics),
    [map.chapters, topics],
  );
  const topicBranches = useMemo(
    () => buildTopicTree(chapterGroups, topics, resources, selectedMomentKind, searchQuery, turnHeaders),
    [chapterGroups, topics, resources, selectedMomentKind, searchQuery, turnHeaders],
  );
  const hasTopicFilter = selectedMomentKind !== null || hasSearch;
  const defaultBranchesOpen = useMemo(
    () => defaultOpenTopicBranches(topicBranches, hasTopicFilter),
    [topicBranches, hasTopicFilter],
  );

  useEffect(() => {
    if (focusedTopicKey !== null && !topicBranches.some((branch) => branch.key === focusedTopicKey)) {
      setFocusedTopicKey(null);
    }
  }, [focusedTopicKey, topicBranches]);

  const visibleTimelineGroups = useMemo(
    () => filterChaptersByTopic(chapterGroups, selectedTopic),
    [chapterGroups, selectedTopic],
  );
  const keyEntries = useMemo(
    () => filterKeyTimelineBySearch(buildKeyTimeline(visibleTimelineGroups, selectedMomentKind), searchQuery, turnHeaders),
    [visibleTimelineGroups, selectedMomentKind, searchQuery, turnHeaders],
  );
  const defaultKeyOpen = useMemo(
    () => defaultOpenKeyChapters(keyEntries, momentCounts.total, selectedMomentKind !== null || selectedTopic !== null || hasSearch),
    [keyEntries, momentCounts.total, selectedMomentKind, selectedTopic, hasSearch],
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

  const isTimelineFiltered = (viewMode === 'timeline' && selectedTopic !== null) || selectedMomentKind !== null || hasSearch;
  const hasLiveSection = liveChildren.length > 0 && !isTimelineFiltered;
  const defaultLiveTurnKey = hasLiveSection && liveTurnGroups.length > 0
    ? `live/${liveTurnGroups[liveTurnGroups.length - 1]!.key}`
    : undefined;

  const isRoutineOpen = (key: string): boolean => expandedRoutineGroups[key] ?? hasSearch;
  const toggleRoutineOpen = (key: string): void => setExpandedRoutineGroups((prev) => ({ ...prev, [key]: !(prev[key] ?? hasSearch) }));
  const isTurnsOpen = (key: string): boolean => Boolean(expandedChapterTurns[key]);
  const toggleTurnsOpen = (key: string): void => setExpandedChapterTurns((prev) => ({ ...prev, [key]: !prev[key] }));
  const isTurnOpen = (fullKey: string): boolean => expandedTurns[fullKey] ?? (fullKey === defaultLiveTurnKey);
  const toggleTurn = (fullKey: string): void => setExpandedTurns((prev) => ({ ...prev, [fullKey]: !(prev[fullKey] ?? (fullKey === defaultLiveTurnKey)) }));

  if (viewMode === 'topics' && chapterGroups.length > 0) {
    const visibleBranches = focusedTopicKey
      ? topicBranches.filter((branch) => branch.key === focusedTopicKey)
      : topicBranches;

    const handleMinimapSelect = (topicKey: string): void => {
      setFocusedTopicKey((prev) => {
        const next = prev === topicKey ? null : topicKey;
        if (next !== null) {
          setExpandedBranches((openPrev) => ({ ...openPrev, [next]: true }));
        }
        return next;
      });
    };

    const isBranchOpen = (branchKey: string): boolean =>
      focusedTopicKey === branchKey || (expandedBranches[branchKey] ?? defaultBranchesOpen.has(branchKey));
    const toggleBranchOpen = (branchKey: string): void => {
      if (focusedTopicKey === branchKey) {
        setFocusedTopicKey(null);
        return;
      }
      setExpandedBranches((prev) => ({ ...prev, [branchKey]: !(prev[branchKey] ?? defaultBranchesOpen.has(branchKey)) }));
    };

    return (
      <View style={{ paddingTop: standalone ? 0 : 4 }}>
        {outlineHeader}
        <ThreadMinimap
          segments={minimapSegments}
          topicCount={topicBranches.length}
          focusedTopicKey={focusedTopicKey}
          onSelectTopic={handleMinimapSelect}
        />
        {hasLiveSection && !focusedTopicKey && (
          <View style={{ marginBottom: 8 }}>
            <LiveChapterNode
              turnGroups={liveTurnGroups}
              isFirst
              showRail={false}
              isOpen={expandedLive}
              onToggle={() => setExpandedLive((prev) => !prev)}
              isTurnOpen={isTurnOpen}
              onToggleTurn={toggleTurn}
              jump={jump}
              standalone={standalone}
            />
          </View>
        )}
        {visibleBranches.length === 0 ? (
          <View style={{ paddingVertical: 12, flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
            <Txt size="label" tone="muted">
              {hasSearch ? `No outline items match “${searchQuery.trim()}”.` : 'No topic branches match the current filter.'}
            </Txt>
            {hasSearch && <LinkButton label="Clear search" onPress={() => onSearchChange('')} />}
            {focusedTopicKey && <LinkButton label="Show all topics" onPress={() => setFocusedTopicKey(null)} />}
          </View>
        ) : (
          <View style={{ gap: 8 }}>
            {visibleBranches.map((branch) => (
              <TopicBranchCard
                key={branch.key}
                branch={branch}
                isOpen={isBranchOpen(branch.key)}
                isFocused={focusedTopicKey === branch.key}
                hasActiveFilter={hasTopicFilter || focusedTopicKey === branch.key}
                onToggle={() => toggleBranchOpen(branch.key)}
                onOpenResources={onOpenTopicResources}
                chapterTurnGroupsByPos={chapterTurnGroupsByPos}
                expandedKeyChapters={expandedKeyChapters}
                onToggleKeyChapter={(key, defaultVal) => setExpandedKeyChapters((prev) => ({ ...prev, [key]: !(prev[key] ?? defaultVal) }))}
                isRoutineOpen={isRoutineOpen}
                onToggleRoutine={toggleRoutineOpen}
                isTurnsOpen={isTurnsOpen}
                onToggleTurns={toggleTurnsOpen}
                isTurnOpen={isTurnOpen}
                onToggleTurn={toggleTurn}
                jump={jump}
              />
            ))}
          </View>
        )}
      </View>
    );
  }

  const toggleTopic = (key: string): void => onSelectTopic(selectedTopic === key ? null : key);
  const lastKeyChapter = [...keyEntries].reverse().find((entry) => entry.kind === 'chapter');
  const currentKeyId = hasLiveSection ? 'live' : (lastKeyChapter?.key ?? '');
  const isKeyOpen = (key: string): boolean => expandedKeyChapters[key] ?? defaultKeyOpen.has(key);
  const toggleKeyOpen = (key: string): void => setExpandedKeyChapters((prev) => ({ ...prev, [key]: !(prev[key] ?? defaultKeyOpen.has(key)) }));

  return <View style={{ paddingTop: standalone ? 0 : 4 }}>
    {outlineHeader}
    {keyEntries.length === 0 && hasSearch && (
      <View style={{ paddingVertical: 12, flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
        <Txt size="label" tone="muted">{`No outline items match “${searchQuery.trim()}”.`}</Txt>
        <LinkButton label="Clear search" onPress={() => onSearchChange('')} />
      </View>
    )}
    {keyEntries.map((entry, index) => {
      const isFirst = index === 0;
      const isLast = !hasLiveSection && index === keyEntries.length - 1;

      if (entry.kind === 'routine_group') {
        return <RoutineGroupNode
          key={entry.key}
          entry={entry}
          isFirst={isFirst}
          isLast={isLast}
          isOpen={isRoutineOpen(entry.key)}
          onToggle={() => toggleRoutineOpen(entry.key)}
          jump={jump}
          standalone={standalone}
        />;
      }

      const { chapter } = entry.group;
      const isCurrentNode = entry.key === currentKeyId;
      const topic = chapterTopicOf(chapter.tag, topics);
      const turnGroups = chapterTurnGroupsByPos.get(chapter.position) ?? EMPTY_TURN_GROUPS;
      return <KeyChapterNode
        key={entry.key}
        entry={entry}
        topic={topic}
        canFilterTopics={canFilterTopics}
        isTopicSelected={topic !== undefined && selectedTopic === topic.key}
        onToggleTopic={toggleTopic}
        turnGroups={turnGroups}
        isFirst={isFirst}
        isLast={isLast}
        isCurrent={isCurrentNode}
        isOpen={isKeyOpen(entry.key)}
        onToggle={() => toggleKeyOpen(entry.key)}
        areTurnsOpen={isTurnsOpen(entry.key)}
        onToggleTurns={() => toggleTurnsOpen(entry.key)}
        isTurnOpen={isTurnOpen}
        onToggleTurn={toggleTurn}
        jump={jump}
        standalone={standalone}
      />;
    })}
    {hasLiveSection && <LiveChapterNode turnGroups={liveTurnGroups} isFirst={keyEntries.length === 0}
      isOpen={expandedLive} onToggle={() => setExpandedLive((prev) => !prev)}
      isTurnOpen={isTurnOpen} onToggleTurn={toggleTurn}
      jump={jump} standalone={standalone} />}
  </View>;
}

/**
 * Compact horizontal execution strip at the top of `Topics` view showing how sub-topics interleaved over time.
 * Hovering previews any segment's span; clicking focuses that topic across all its appearances.
 */
function ThreadMinimap({
  segments,
  topicCount,
  focusedTopicKey,
  onSelectTopic,
}: {
  segments: readonly ThreadMinimapSegment[];
  topicCount: number;
  focusedTopicKey: string | null;
  onSelectTopic(topicKey: string): void;
}): ReactElement | null {
  const { colors } = useBase().theme;
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  if (segments.length < 2) return null;

  const hovered = hoveredKey ? segments.find((seg) => seg.key === hoveredKey) : undefined;
  const focusedSegments = focusedTopicKey ? segments.filter((seg) => seg.topicKey === focusedTopicKey) : [];
  const focusedLead = focusedSegments[0];
  const switches = Math.max(0, segments.length - 1);
  const fullSpan = shortTurnSpan(segments[0]!.firstTurn, segments[segments.length - 1]!.lastTurn);

  return (
    <View style={{ marginBottom: 10, gap: 5 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 16 }}>
        {hovered ? (
          <>
            <View style={{ width: 7, height: 7, borderRadius: 3.5, backgroundColor: hovered.color, flexShrink: 0 }} />
            <Txt size="tiny" isBold lines={1} style={{ flexShrink: 1 }}>{hovered.label}</Txt>
            <Txt size="tiny" tone="muted" lines={1} style={{ flexShrink: 0 }}>
              {`${shortTurnSpan(hovered.firstTurn, hovered.lastTurn)} · ${hovered.chapterPositions.length} ch`}
            </Txt>
          </>
        ) : focusedLead ? (
          <>
            <View style={{ width: 7, height: 7, borderRadius: 3.5, backgroundColor: focusedLead.color, flexShrink: 0 }} />
            <Txt size="tiny" isBold lines={1} style={{ flexShrink: 1 }}>{focusedLead.label}</Txt>
            <Txt size="tiny" tone="muted" lines={1} style={{ flexShrink: 0 }}>
              {`${focusedSegments.length} ${focusedSegments.length === 1 ? 'span' : 'spans'}`}
            </Txt>
            <Spacer />
            <LinkButton label="Show all" onPress={() => onSelectTopic(focusedLead.topicKey)} />
          </>
        ) : (
          <>
            <Txt size="tiny" tone="muted" lines={1} style={{ flex: 1, minWidth: 0 }}>
              {`${topicCount} topics · ${switches} ${switches === 1 ? 'switch' : 'switches'}`}
            </Txt>
            <Txt size="tiny" tone="muted" lines={1} style={{ flexShrink: 0 }}>{fullSpan}</Txt>
          </>
        )}
      </View>

      <View style={{
        flexDirection: 'row',
        alignItems: 'center',
        gap: 2,
        height: 10,
        paddingHorizontal: 1,
        borderRadius: 4,
        backgroundColor: colors.surface0,
      }}>
        {segments.map((seg) => {
          const isFocused = focusedTopicKey === seg.topicKey;
          const isDimmed = focusedTopicKey !== null && !isFocused;
          const isHovered = hoveredKey === seg.key;
          const span = shortTurnSpan(seg.firstTurn, seg.lastTurn);
          return (
            <Pressable
              key={seg.key}
              accessibilityRole="button"
              accessibilityState={{ selected: isFocused }}
              accessibilityLabel={`${seg.label}, ${span}, ${seg.chapterPositions.length} ${seg.chapterPositions.length === 1 ? 'chapter' : 'chapters'}`}
              onPress={() => onSelectTopic(seg.topicKey)}
              onHoverIn={() => setHoveredKey(seg.key)}
              onHoverOut={() => setHoveredKey((prev) => (prev === seg.key ? null : prev))}
              style={({ pressed }) => ({
                flex: seg.turnCount,
                minWidth: 10,
                height: isFocused || isHovered ? 10 : 8,
                borderRadius: 2.5,
                backgroundColor: seg.color,
                opacity: isDimmed ? 0.25 : pressed ? 0.72 : isHovered || isFocused ? 1 : 0.88,
              })}
            />
          );
        })}
      </View>
    </View>
  );
}

/** Inline spine marker rendered inside a TopicBranchCard whenever other topics interleaved between two chapters. */
function TopicResumeConnector({
  gap,
  turn,
  railColor,
}: {
  gap: TopicChapterGap;
  turn: number;
  railColor: string;
}): ReactElement {
  const afterSummary = gap.interleavedTopics.length === 0
    ? `${gap.interleavedChapters} ${gap.interleavedChapters === 1 ? 'chapter' : 'chapters'}`
    : gap.interleavedTopics.length <= 2
      ? gap.interleavedTopics.join(', ')
      : `${gap.interleavedTopics.slice(0, 2).join(', ')} +${gap.interleavedTopics.length - 2}`;

  return (
    <View style={{ flexDirection: 'row', columnGap: 10 }}>
      <View style={{ width: 14, flexShrink: 0 }}>
        <View style={{
          position: 'absolute',
          left: 5.75,
          top: 0,
          bottom: 0,
          width: 2.5,
          backgroundColor: railColor,
          opacity: 0.42,
        }} />
      </View>
      <View style={{
        flex: 1,
        minWidth: 0,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
        paddingTop: 1,
        paddingBottom: 6,
      }}>
        <Icon name="CornerDownRight" size={10} color={railColor} />
        <Txt size="tiny" tone="muted" lines={1} style={{ flex: 1, minWidth: 0 }}>
          {`resumed at t${turn} · after ${afterSummary}`}
        </Txt>
      </View>
    </View>
  );
}

/** Expandable topic evolution card grouping one sub-topic's interleaved chapters on a continuous colored spine. */
function TopicBranchCard({
  branch,
  isOpen,
  isFocused,
  hasActiveFilter,
  onToggle,
  onOpenResources,
  chapterTurnGroupsByPos,
  expandedKeyChapters,
  onToggleKeyChapter,
  isRoutineOpen,
  onToggleRoutine,
  isTurnsOpen,
  onToggleTurns,
  isTurnOpen,
  onToggleTurn,
  jump,
}: {
  branch: TopicBranch<{ chapter: Chapter; children: readonly RoadmapChild[] }>;
  isOpen: boolean;
  isFocused: boolean;
  hasActiveFilter: boolean;
  onToggle(): void;
  onOpenResources(filter: ResourceTopicFilter): void;
  chapterTurnGroupsByPos: ReadonlyMap<number, TurnGroup[]>;
  expandedKeyChapters: Record<string, boolean>;
  onToggleKeyChapter(key: string, defaultOpen: boolean): void;
  isRoutineOpen(key: string): boolean;
  onToggleRoutine(key: string): void;
  isTurnsOpen(key: string): boolean;
  onToggleTurns(key: string): void;
  isTurnOpen(fullKey: string): boolean;
  onToggleTurn(fullKey: string): void;
  jump: JumpController;
}): ReactElement {
  const { colors } = useBase().theme;
  const [headerHovered, setHeaderHovered] = useState(false);
  const [resHovered, setResHovered] = useState(false);

  const rawEntries = useMemo(
    () => branch.entries.map((item) => item.entry),
    [branch.entries],
  );
  const defaultOpenChapters = useMemo(
    () => defaultOpenKeyChapters(rawEntries, branch.momentCount, hasActiveFilter),
    [rawEntries, branch.momentCount, hasActiveFilter],
  );

  const span = shortTurnSpan(branch.firstTurn, branch.lastTurn);
  const summaryParts = [
    `${branch.chapterCount} ${branch.chapterCount === 1 ? 'chapter' : 'chapters'}`,
    ...(branch.momentCount > 0 ? [`${branch.momentCount} ${branch.momentCount === 1 ? 'moment' : 'moments'}`] : []),
  ].join(' · ');

  return (
    <View style={{
      borderWidth: 1,
      borderColor: isFocused ? branch.color : colors.border,
      borderRadius: 8,
      backgroundColor: colors.surface0,
      overflow: 'hidden',
    }}>
      <View style={{
        paddingHorizontal: 10,
        paddingVertical: 8,
        gap: 3,
        backgroundColor: headerHovered ? colors.surface2 : 'transparent',
      }}>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: isOpen }}
          accessibilityLabel={`${branch.label} topic branch, ${summaryParts}, ${span}`}
          onPress={onToggle}
          onHoverIn={() => setHeaderHovered(true)}
          onHoverOut={() => setHeaderHovered(false)}
          style={({ pressed }) => ({
            flexDirection: 'row',
            alignItems: 'center',
            gap: 7,
            opacity: pressed ? 0.74 : 1,
          })}
        >
          <View style={{ width: 9, height: 9, borderRadius: 4.5, backgroundColor: branch.color, flexShrink: 0 }} />
          <Txt size="small" isBold lines={1} style={{ flex: 1, minWidth: 0 }}>{branch.label}</Txt>
          {branch.hasOpenChapter && <ToneChip label="open" tone="accent" />}
          <Txt size="tiny" tone="muted" lines={1} style={{ flexShrink: 0 }}>{span}</Txt>
          <Txt size="tiny" tone="muted" style={{ width: 10, textAlign: 'right', flexShrink: 0 }}>{isOpen ? '▾' : '▸'}</Txt>
        </Pressable>

        <View style={{ marginLeft: 16, flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', columnGap: 8, rowGap: 2 }}>
          <Txt size="tiny" tone="muted" lines={1}>{summaryParts}</Txt>
          {branch.resourceCount > 0 && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`View ${branch.resourceCount} resources in ${branch.label}`}
              hitSlop={4}
              onPress={() => onOpenResources({
                key: branch.key,
                label: branch.label,
                color: branch.color,
                chapterPositions: branch.chapterPositions,
              })}
              onHoverIn={() => setResHovered(true)}
              onHoverOut={() => setResHovered(false)}
              style={({ pressed }) => ({
                flexDirection: 'row',
                alignItems: 'center',
                gap: 3.5,
                paddingVertical: 1,
                paddingHorizontal: 5,
                borderRadius: 4,
                backgroundColor: resHovered ? colors.surface1 : 'transparent',
                opacity: pressed ? 0.7 : 1,
              })}
            >
              <Icon name="FolderOpen" size={10.5} color={resHovered ? colors.accent : colors.foregroundMuted} />
              <Txt size="tiny" tone={resHovered ? 'accent' : 'muted'} lines={1}>
                {`${branch.resourceCount} ${branch.resourceCount === 1 ? 'resource' : 'resources'} ›`}
              </Txt>
            </Pressable>
          )}
        </View>
      </View>

      {isOpen && (
        <View style={{
          borderTopWidth: 1,
          borderTopColor: colors.border,
          paddingHorizontal: 10,
          paddingTop: 9,
          paddingBottom: 5,
        }}>
          {branch.entries.map((item, index) => {
            const isFirst = index === 0;
            const isLast = index === branch.entries.length - 1;
            const firstTurnNum = item.kind === 'chapter'
              ? turnOf(item.entry.group.chapter.first_turn)
              : turnOf(item.entry.firstTurn);

            return (
              <View key={item.entry.key}>
                {item.gapFromPrevious !== null && (
                  <TopicResumeConnector
                    gap={item.gapFromPrevious}
                    turn={firstTurnNum}
                    railColor={branch.color}
                  />
                )}
                {item.kind === 'routine_group' ? (
                  <RoutineGroupNode
                    entry={item.entry}
                    isFirst={isFirst}
                    isLast={isLast}
                    isOpen={isRoutineOpen(item.entry.key)}
                    onToggle={() => onToggleRoutine(item.entry.key)}
                    jump={jump}
                    railColor={branch.color}
                    surfaceBg={colors.surface0}
                  />
                ) : (
                  <KeyChapterNode
                    entry={item.entry}
                    topic={undefined}
                    canFilterTopics={false}
                    isTopicSelected={false}
                    onToggleTopic={() => {}}
                    turnGroups={chapterTurnGroupsByPos.get(item.entry.group.chapter.position) ?? EMPTY_TURN_GROUPS}
                    isFirst={isFirst}
                    isLast={isLast}
                    isCurrent={!item.entry.group.chapter.closed}
                    isOpen={expandedKeyChapters[item.entry.key] ?? defaultOpenChapters.has(item.entry.key)}
                    onToggle={() => onToggleKeyChapter(item.entry.key, defaultOpenChapters.has(item.entry.key))}
                    areTurnsOpen={isTurnsOpen(item.entry.key)}
                    onToggleTurns={() => onToggleTurns(item.entry.key)}
                    isTurnOpen={isTurnOpen}
                    onToggleTurn={onToggleTurn}
                    jump={jump}
                    railColor={branch.color}
                    surfaceBg={colors.surface0}
                    inBranch
                  />
                )}
              </View>
            );
          })}
        </View>
      )}
    </View>
  );
}

/** Vertical timeline or topic-branch rail with optional topic-colored spine and crisp current dot. */
function Rail({ isFirst, isLast, isCurrent, dotOpacity, surfaceBg, railColor, boxedCurrent = isCurrent }: {
  isFirst: boolean; isLast: boolean; isCurrent: boolean; dotOpacity: number; surfaceBg: string; railColor?: string; boxedCurrent?: boolean;
}): ReactElement {
  const { colors } = useBase().theme;
  const dotTop = isCurrent ? (boxedCurrent ? 8 : 4) : 5;
  const dotCenter = isCurrent ? dotTop + 5 : 9;
  const lineColor = railColor ?? (isCurrent ? colors.accent : colors.border);
  const lineOpacity = railColor ? 0.42 : 1;
  const activeDotColor = railColor ?? colors.accent;
  const nodeDotColor = railColor ?? colors.foreground;

  return <View style={{ width: 14, flexShrink: 0 }}>
    <View style={{
      position: 'absolute', left: 5.75, width: 2.5, top: isFirst ? dotCenter : 0,
      backgroundColor: lineColor,
      opacity: lineOpacity,
      ...(isLast ? { height: isFirst ? 0 : dotCenter } : { bottom: 0 }),
    }} />
    {!isCurrent && <View style={{
      position: 'absolute', left: 3, top: dotTop, width: 8, height: 8, borderRadius: 4, backgroundColor: surfaceBg,
    }} />}
    <View style={isCurrent
      ? { position: 'absolute', left: 2, top: dotTop, width: 10, height: 10, borderRadius: 5, backgroundColor: activeDotColor }
      : { position: 'absolute', left: 3, top: dotTop, width: 8, height: 8, borderRadius: 4, backgroundColor: nodeDotColor, opacity: dotOpacity }} />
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

/** Curated key-moment card inside a signal-first chapter: semantic stripe + badge + distilled point + direct jump to the model's answer. */
function KeyMomentRow({ moment, jump }: { moment: KeyMomentItem; jump: JumpController }): ReactElement {
  const { colors } = useBase().theme;
  const { base, fontFamily } = useUiFont();
  const [isHovered, setHovered] = useState(false);
  const meta = MOMENT_META[moment.kind];
  const toneColor = momentToneColor(meta.tone, colors);
  const isLocating = jump.locatingKey === moment.key;
  const isLocated = jump.locatedKey === moment.key;
  const isActive = isHovered || isLocating || isLocated;
  const marker = isLocating ? '…' : isLocated ? '✓' : '›';
  const kindSize = Math.max(10, base - 3.5);
  const kindLineHeight = Math.round(kindSize * 1.3);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Jump to ${meta.label.toLowerCase()} answer at turn ${moment.turn}: ${moment.text}`}
      onPress={() => jump.jump({
        key: moment.key,
        address: moment.address,
        turn: moment.turn,
        kind: 'output',
        matchTexts: moment.matchTexts,
        fallbackSummary: moment.text,
      })}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      style={({ pressed }) => ({
        flexDirection: 'row',
        alignItems: 'stretch',
        gap: 7,
        paddingVertical: 5,
        paddingHorizontal: 7,
        marginHorizontal: -5,
        borderRadius: 6,
        backgroundColor: isActive ? colors.surface2 : 'transparent',
        opacity: pressed ? 0.72 : 1,
      })}
    >
      <View style={{
        width: 2.5,
        borderRadius: 1.5,
        marginVertical: 2,
        backgroundColor: toneColor,
        opacity: isActive ? 1 : 0.78,
        flexShrink: 0,
      }} />
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5 }}>
          <Icon name={meta.icon} size={11} color={toneColor} />
          <Text numberOfLines={1} style={{
            fontSize: kindSize,
            lineHeight: kindLineHeight,
            fontFamily,
            fontWeight: '600',
            color: toneColor,
          }}>{meta.label}</Text>
          <Spacer />
          <Txt size="tiny" tone={isActive ? 'accent' : 'muted'} lines={1} style={{ flexShrink: 0 }}>
            {`t${moment.turn} ${marker}`}
          </Txt>
        </View>
        <Txt size="label" lines={3}>{moment.text}</Txt>
      </View>
    </Pressable>
  );
}

/** Fallback clickable chapter outcome row shown in `Key` mode when a chapter has no individual key moments. */
function KeyOutcomeRow({
  jumpKey,
  text,
  turn,
  address,
  matchTexts,
  jump,
}: {
  jumpKey: string;
  text: string;
  turn: number;
  address: string;
  matchTexts: readonly string[];
  jump: JumpController;
}): ReactElement {
  const { colors } = useBase().theme;
  const { base, fontFamily } = useUiFont();
  const [isHovered, setHovered] = useState(false);
  const isLocating = jump.locatingKey === jumpKey;
  const isLocated = jump.locatedKey === jumpKey;
  const isActive = isHovered || isLocating || isLocated;
  const marker = isLocating ? '…' : isLocated ? '✓' : '›';
  const kindSize = Math.max(10, base - 3.5);
  const kindLineHeight = Math.round(kindSize * 1.3);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Jump to chapter outcome answer at turn ${turn}: ${text}`}
      onPress={() => jump.jump({
        key: jumpKey,
        address,
        turn,
        kind: 'output',
        matchTexts,
        fallbackSummary: text,
      })}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      style={({ pressed }) => ({
        flexDirection: 'row',
        alignItems: 'stretch',
        gap: 7,
        paddingVertical: 5,
        paddingHorizontal: 7,
        marginHorizontal: -5,
        borderRadius: 6,
        backgroundColor: isActive ? colors.surface2 : 'transparent',
        opacity: pressed ? 0.72 : 1,
      })}
    >
      <View style={{
        width: 2.5,
        borderRadius: 1.5,
        marginVertical: 2,
        backgroundColor: isActive ? colors.accent : colors.border,
        flexShrink: 0,
      }} />
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5 }}>
          <Text numberOfLines={1} style={{
            fontSize: kindSize,
            lineHeight: kindLineHeight,
            fontFamily,
            fontWeight: '600',
            color: colors.foregroundMuted,
          }}>Outcome</Text>
          <Spacer />
          <Txt size="tiny" tone={isActive ? 'accent' : 'muted'} lines={1} style={{ flexShrink: 0 }}>
            {`t${turn} ${marker}`}
          </Txt>
        </View>
        <Txt size="label" lines={3}>{text}</Txt>
      </View>
    </Pressable>
  );
}

/**
 * Signal-first Level-1 chapter node used in both `Topics` branches and `Timeline`: surfaces curated Decisions,
 * Results, Pivots, and Failures directly beneath the chapter header (each clicking straight to the model's answer),
 * with optional inline drill-down into raw turns.
 */
function KeyChapterNode({
  entry,
  topic,
  canFilterTopics,
  isTopicSelected,
  onToggleTopic,
  turnGroups,
  isFirst,
  isLast,
  isCurrent,
  isOpen,
  onToggle,
  areTurnsOpen,
  onToggleTurns,
  isTurnOpen,
  onToggleTurn,
  jump,
  standalone = false,
  railColor,
  surfaceBg,
  inBranch = false,
}: {
  entry: KeyChapterEntry<{ chapter: Chapter; children: readonly RoadmapChild[] }>;
  topic: ChapterTopic | undefined;
  canFilterTopics: boolean;
  isTopicSelected: boolean;
  onToggleTopic(key: string): void;
  turnGroups: readonly TurnGroup[];
  isFirst: boolean;
  isLast: boolean;
  isCurrent: boolean;
  isOpen: boolean;
  onToggle(): void;
  areTurnsOpen: boolean;
  onToggleTurns(): void;
  isTurnOpen(fullKey: string): boolean;
  onToggleTurn(fullKey: string): void;
  jump: JumpController;
  standalone?: boolean;
  railColor?: string;
  surfaceBg?: string;
  inBranch?: boolean;
}): ReactElement {
  const { colors } = useBase().theme;
  const { base, fontFamily } = useUiFont();
  const [isHovered, setHovered] = useState(false);
  const [turnsHover, setTurnsHover] = useState(false);
  const { chapter } = entry.group;
  const outcomeText = chapter.outcome.text.trim();
  const turnsLabel = shortTurnSpan(chapter.first_turn, chapter.last_turn);
  const chapterKey = entry.key;
  const isLocating = jump.locatingKey === chapterKey;
  const isLocated = jump.locatedKey === chapterKey;
  const chapterSuffix = isLocating ? ' …' : isLocated ? ' ✓' : ' ›';
  const hasBody = entry.moments.length > 0 || outcomeText !== '' || turnGroups.length > 0;
  const summarySize = Math.max(10, base - 3.5);
  const summaryLineHeight = Math.round(summarySize * 1.3);
  const highlightBox = isCurrent && !inBranch;
  const resolvedSurfaceBg = surfaceBg ?? (standalone ? colors.surface1 : colors.surface0);

  const momentSummary = useMemo(() => {
    const byKind: Partial<Record<MomentKind, number>> = {};
    for (const m of entry.moments) byKind[m.kind] = (byKind[m.kind] ?? 0) + 1;
    return MOMENT_KIND_ORDER.filter((kind) => (byKind[kind] ?? 0) > 0).map((kind) => ({
      kind,
      count: byKind[kind]!,
    }));
  }, [entry.moments]);

  const jumpButton = (
    <JumpLink
      label={`${turnsLabel}${chapterSuffix}`}
      accessibilityLabel={`Jump to concluding answer of chapter ${chapter.position}`}
      isActive={isLocating || isLocated}
      onPress={() => jump.jump({
        key: chapterKey,
        address: entry.outcomeAnchor.address,
        turn: entry.outcomeAnchor.turn,
        kind: 'output',
        matchTexts: entry.outcomeAnchor.matchTexts,
        fallbackSummary: outcomeText || chapter.title,
      })}
    />
  );

  const titleContent = (
    <>
      <Txt size="small" isBold lines={2} style={{ flex: 1, minWidth: 0 }}>{chapter.title}</Txt>
      {!chapter.closed && !(highlightBox && topic) && <ToneChip label="open" tone="accent" />}
    </>
  );

  return <View style={{ flexDirection: 'row', columnGap: 10 }}>
    <Rail
      isFirst={isFirst}
      isLast={isLast}
      isCurrent={isCurrent}
      boxedCurrent={highlightBox}
      dotOpacity={1}
      surfaceBg={resolvedSurfaceBg}
      railColor={railColor}
    />
    <View style={[{ flex: 1, minWidth: 0, paddingBottom: isLast ? 4 : 11 }, highlightBox && {
      paddingTop: 7, paddingHorizontal: 10, paddingBottom: 8, marginTop: -3, marginBottom: 6,
      borderWidth: 1, borderColor: colors.accent, borderRadius: 8, backgroundColor: standalone ? colors.surface0 : colors.surface1,
    }]}>
      <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 6 }}>
        <Txt size="label" tone="muted" style={{ flexShrink: 0, marginTop: 1 }}>{chapter.position}</Txt>
        {topic && (
          <View style={{ marginTop: 0.5, flexShrink: 0 }}>
            <ChapterTagPill
              label={topic.label}
              color={topic.color}
              isSelected={isTopicSelected}
              onPress={canFilterTopics ? () => onToggleTopic(topic.key) : undefined}
            />
          </View>
        )}
        {hasBody ? <Pressable accessibilityRole="button" accessibilityState={{ expanded: isOpen }}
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

      {!isOpen && momentSummary.length > 0 && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Expand ${entry.moments.length} key moments in chapter ${chapter.position}`}
          onPress={onToggle}
          style={({ pressed }) => ({
            flexDirection: 'row',
            flexWrap: 'wrap',
            alignItems: 'center',
            columnGap: 9,
            rowGap: 3,
            marginLeft: 14,
            marginTop: 3,
            opacity: pressed ? 0.7 : 0.9,
          })}
        >
          {momentSummary.map(({ kind, count }) => {
            const meta = MOMENT_META[kind];
            const color = momentToneColor(meta.tone, colors);
            return (
              <View key={kind} style={{ flexDirection: 'row', alignItems: 'center', gap: 3.5 }}>
                <Icon name={meta.icon} size={10.5} color={color} />
                <Text numberOfLines={1} style={{
                  fontSize: summarySize,
                  lineHeight: summaryLineHeight,
                  fontFamily,
                  color: colors.foregroundMuted,
                  fontVariant: ['tabular-nums'],
                }}>{count > 1 ? `${meta.shortLabel} ×${count}` : meta.shortLabel}</Text>
              </View>
            );
          })}
        </Pressable>
      )}

      {!isOpen && momentSummary.length === 0 && outcomeText !== '' && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Expand chapter ${chapter.position} outcome`}
          onPress={onToggle}
          style={({ pressed }) => ({ marginLeft: 14, marginTop: 2, opacity: pressed ? 0.7 : 0.85 })}
        >
          <Txt size="tiny" tone="muted" lines={1}>{outcomeText}</Txt>
        </Pressable>
      )}

      {isOpen && hasBody && (
        <View style={{ marginLeft: 10, marginTop: 5, gap: 4 }}>
          {entry.moments.length > 0
            ? entry.moments.map((moment) => <KeyMomentRow key={moment.key} moment={moment} jump={jump} />)
            : outcomeText !== ''
              ? <KeyOutcomeRow
                  jumpKey={`${chapterKey}/outcome`}
                  text={outcomeText}
                  turn={entry.outcomeAnchor.turn}
                  address={entry.outcomeAnchor.address}
                  matchTexts={entry.outcomeAnchor.matchTexts}
                  jump={jump}
                />
              : null}

          {turnGroups.length > 0 && (
            <View style={{ marginTop: 1 }}>
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded: areTurnsOpen }}
                accessibilityLabel={areTurnsOpen ? `Hide ${turnGroups.length} turns in chapter ${chapter.position}` : `Show ${turnGroups.length} turns in chapter ${chapter.position}`}
                onPress={onToggleTurns}
                onHoverIn={() => setTurnsHover(true)}
                onHoverOut={() => setTurnsHover(false)}
                hitSlop={4}
                style={({ pressed }) => ({
                  alignSelf: 'flex-start',
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 4,
                  paddingVertical: 2,
                  paddingHorizontal: 5,
                  marginHorizontal: -5,
                  borderRadius: 4,
                  backgroundColor: turnsHover ? colors.surface2 : 'transparent',
                  opacity: pressed ? 0.72 : 1,
                })}
              >
                <Txt size="tiny" tone={turnsHover ? 'accent' : 'muted'}>
                  {areTurnsOpen
                    ? `▾ Hide ${turnGroups.length} ${turnGroups.length === 1 ? 'turn' : 'turns'}`
                    : `▸ Show ${turnGroups.length} ${turnGroups.length === 1 ? 'turn' : 'turns'}`}
                </Txt>
              </Pressable>
              {areTurnsOpen && (
                <View style={{ marginLeft: 4, marginTop: 4, gap: 2 }}>
                  {turnGroups.map((group) => {
                    const fullKey = `${chapterKey}/${group.key}`;
                    return <TurnNode key={fullKey} group={group} isOpen={isTurnOpen(fullKey)} onToggle={() => onToggleTurn(fullKey)} jump={jump} />;
                  })}
                </View>
              )}
            </View>
          )}
        </View>
      )}
    </View>
  </View>;
}

/** One routine chapter inside an expanded `RoutineGroupNode`, jumping straight to that chapter's concluding answer. */
function RoutineChapterRow({
  chapter,
  childrenNodes,
  jump,
}: {
  chapter: Chapter;
  childrenNodes: readonly RoadmapChild[];
  jump: JumpController;
}): ReactElement {
  const { colors } = useBase().theme;
  const [isHovered, setHovered] = useState(false);
  const anchor = useMemo(() => chapterOutcomeAnchor(chapter, childrenNodes), [chapter, childrenNodes]);
  const jumpKey = `routine/chapter/${chapter.position}`;
  const isLocating = jump.locatingKey === jumpKey;
  const isLocated = jump.locatedKey === jumpKey;
  const isActive = isHovered || isLocating || isLocated;
  const marker = isLocating ? '…' : isLocated ? '✓' : '›';
  const span = shortTurnSpan(chapter.first_turn, chapter.last_turn);
  const outcomeText = chapter.outcome.text.trim();

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Jump to routine chapter ${chapter.position}: ${chapter.title}`}
      onPress={() => jump.jump({
        key: jumpKey,
        address: anchor.address,
        turn: anchor.turn,
        kind: 'output',
        matchTexts: anchor.matchTexts,
        fallbackSummary: outcomeText || chapter.title,
      })}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      style={({ pressed }) => ({
        paddingVertical: 4,
        paddingHorizontal: 6,
        marginHorizontal: -4,
        borderRadius: 5,
        backgroundColor: isActive ? colors.surface2 : 'transparent',
        opacity: pressed ? 0.72 : 1,
        gap: 2,
      })}
    >
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
        <Txt size="tiny" tone="muted" style={{ flexShrink: 0 }}>{chapter.position}</Txt>
        <Txt size="label" lines={1} style={{ flex: 1, minWidth: 0 }}>{chapter.title}</Txt>
        <Txt size="tiny" tone={isActive ? 'accent' : 'muted'} lines={1} style={{ flexShrink: 0 }}>
          {`${span} ${marker}`}
        </Txt>
      </View>
      {outcomeText !== '' && (
        <Txt size="tiny" tone="muted" lines={2} style={{ marginLeft: 14 }}>{outcomeText}</Txt>
      )}
    </Pressable>
  );
}

/** Quiet collapsible cluster folding consecutive zero-moment closed chapters. */
function RoutineGroupNode({
  entry,
  isFirst,
  isLast,
  isOpen,
  onToggle,
  jump,
  standalone = false,
  railColor,
  surfaceBg,
}: {
  entry: RoutineGroupEntry<{ chapter: Chapter; children: readonly RoadmapChild[] }>;
  isFirst: boolean;
  isLast: boolean;
  isOpen: boolean;
  onToggle(): void;
  jump: JumpController;
  standalone?: boolean;
  railColor?: string;
  surfaceBg?: string;
}): ReactElement {
  const { colors } = useBase().theme;
  const [isHovered, setHovered] = useState(false);
  const count = entry.groups.length;
  const span = shortTurnSpan(entry.firstTurn, entry.lastTurn);
  const summaryLabel = count === 1
    ? `1 routine chapter · ${entry.groups[0]!.chapter.title}`
    : `${count} routine chapters`;

  return <View style={{ flexDirection: 'row', columnGap: 10 }}>
    <Rail
      isFirst={isFirst}
      isLast={isLast}
      isCurrent={false}
      dotOpacity={railColor ? 0.42 : 0.22}
      surfaceBg={surfaceBg ?? (standalone ? colors.surface1 : colors.surface0)}
      railColor={railColor}
    />
    <View style={{ flex: 1, minWidth: 0, paddingBottom: isLast ? 4 : 8 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: isOpen }}
        accessibilityLabel={`${isOpen ? 'Collapse' : 'Expand'} ${summaryLabel} (${span})`}
        onPress={onToggle}
        onHoverIn={() => setHovered(true)}
        onHoverOut={() => setHovered(false)}
        style={({ pressed }) => ({
          flexDirection: 'row',
          alignItems: 'center',
          gap: 6,
          paddingVertical: 2,
          paddingHorizontal: 5,
          marginHorizontal: -5,
          borderRadius: 5,
          backgroundColor: isHovered ? colors.surface2 : 'transparent',
          opacity: pressed ? 0.72 : 1,
        })}
      >
        <Txt size="tiny" tone="muted" style={{ width: 9 }}>{isOpen ? '▾' : '▸'}</Txt>
        <Txt size="label" tone="muted" lines={1} style={{ flex: 1, minWidth: 0 }}>{summaryLabel}</Txt>
        <Txt size="tiny" tone="muted" lines={1} style={{ flexShrink: 0 }}>{span}</Txt>
      </Pressable>
      {isOpen && (
        <View style={{
          marginLeft: 4,
          marginTop: 4,
          paddingLeft: 10,
          borderLeftWidth: 1,
          borderLeftColor: colors.border,
          gap: 4,
        }}>
          {entry.groups.map(({ chapter, children }) => (
            <RoutineChapterRow key={chapter.position} chapter={chapter} childrenNodes={children} jump={jump} />
          ))}
        </View>
      )}
    </View>
  </View>;
}

/** Live unmapped turns arriving after the last closed chapter, immediately jumpable without waiting for summarisation. */
function LiveChapterNode({ turnGroups, isFirst, showRail = true, isOpen, onToggle, isTurnOpen, onToggleTurn, jump, standalone = false }: {
  turnGroups: readonly TurnGroup[];
  isFirst: boolean;
  showRail?: boolean;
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
  const card = (
    <View style={{
      flex: 1,
      minWidth: 0,
      paddingTop: 8,
      paddingHorizontal: 10,
      paddingBottom: 8,
      ...(showRail ? { marginTop: -3, marginBottom: 6 } : {}),
      borderWidth: 1,
      borderColor: colors.accent,
      borderRadius: 8,
      backgroundColor: standalone ? colors.surface0 : colors.surface1,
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
  );

  if (!showRail) return card;

  return <View style={{ flexDirection: 'row', columnGap: 10 }}>
    <Rail isFirst={isFirst} isLast isCurrent dotOpacity={1} surfaceBg={standalone ? colors.surface1 : colors.surface0} />
    {card}
  </View>;
}
