import type { RpcOutput } from '@getpaseo/plugin';
import { useHosts, useSettings, type PluginSidebarItemProps } from '@getpaseo/plugin/client';
import { SidebarRow } from '@getpaseo/plugin/client/ui';
import { useDeferredValue, useEffect, useState, type ReactElement, type ReactNode } from 'react';
import { Image, Pressable, Text, TextInput, View } from 'react-native';

import { TEMPLATE_IDS, TEMPLATES, type TemplateId } from '../../../src/domain/modules/templates.ts';
import { PRIORITIES, type Priority } from '../../../src/shared/vocab.ts';
import { baseAreas, baseHome, baseSearch } from '../../shared/base.ts';
import { settings } from '../../shared/settings.ts';
import { categoryScreenId } from '../../shared/settings-nav.ts';
import { SESSION_WEAVER_ICON, SESSION_WEAVER_MARK_URI } from '../brand.ts';
import { useCenterStatus } from '../center-state.ts';
import { HomeEmptyPrompt, HomeQuickGuide, shouldShowSidebarRow, useGuideT } from '../guide.tsx';
import { FinishSetupLine, SetupGate, SetupOffer } from '../onboarding.tsx';
import { WhatsNewGate } from '../release-notes.tsx';
import { setupCoordinator, useOnboarding, useSetupLauncher } from '../setup-coordinator.ts';
import { useOpenSteward } from '../steward.tsx';

import { projectRoute, recordRoute, SCREENS } from './address.ts';
import { useBase, useBaseQuery, useNow, useOperate } from './data.ts';
import { collectHostCounts, HostBadges, HostFilterDropdown, matchesHostFilter, toggleHostSelection } from './hosts.tsx';
import { ago } from './layout.ts';
import {
  AlignedRow, Box, BoxRow, Button, CountChip, HeaderBar, HeaderDivider, HEALTH_LABELS, HealthBar, LinkButton, Loaded, PriorityTag, Screen, SectionHeader, Segments, SESSION_STATES,
  SessionMarks, Spacer, TemplateLabel, ToneChip, Txt, useLayout, useScreenWidth, useUiFont, type Column, type SessionState,
} from './ui.tsx';

type Home = Extract<RpcOutput<typeof baseHome>, { value: unknown }>['value'];
type Line = Home['lines'][number];
type Hit = Extract<RpcOutput<typeof baseSearch>, { value: unknown }>['value'][number];

// Positions are interface text, so they follow the interface; what they quote stays in the project's own language.
const LANGUAGE = 'en';
const CLOSED_COLUMNS: Column[] = [4, { flex: 1.2 }, 96, 150, 120, 56];
const ALL_AREAS = '';
const ENDINGS: Record<Home['closed'][number]['stage'], string> = { done: 'Done', abandoned: 'Abandoned', merged: 'Merged' };
const SOURCE_STATES: Record<NonNullable<Home['sources']['worst']>, string> = { never_reported: 'never reported', offline: 'offline', daemon_down: 'daemon down', ok: 'ok' };
const HIT_KINDS: Record<Hit['kind'], string> = { project: 'Project', module_item: 'Item', message: 'Message', digest: 'Digest' };

const waitingOf = (line: Line): number => line.sessions.needs_input + line.sessions.failed + line.sessions.review;

/** Distills a verbose position phrase (e.g. "3 of 6 outcomes done, working on ...") into a short pill when a full summary sentence is already shown. */
function compactPositionTag(position: string | null, sentence: string | null): string | null {
  if (!position || !sentence) return null;
  const head = position.split(/[,，]/)[0]?.trim() ?? '';
  if (!head || head === sentence.trim() || head.length > 34) return null;
  return head;
}

/** Balanced equal-width, equal-height card grid across the full viewport width. */
function CardGrid<Item>({ items, columns, gap = 14, keyOf, render }: {
  items: readonly Item[];
  columns: number;
  gap?: number;
  keyOf(item: Item): string;
  render(item: Item): ReactElement;
}): ReactElement {
  const rows: Array<Array<Item | null>> = [];
  for (let i = 0; i < items.length; i += columns) {
    const slice: Array<Item | null> = items.slice(i, i + columns);
    while (slice.length < columns) slice.push(null);
    rows.push(slice);
  }
  return (
    <View style={{ gap }}>
      {rows.map((row, rowIndex) => (
        <View key={rowIndex} style={{ flexDirection: 'row', gap, alignItems: 'stretch' }}>
          {row.map((item, colIndex) => (
            <View key={item ? keyOf(item) : `empty-${rowIndex}-${colIndex}`} style={{ flex: 1, minWidth: 0 }}>
              {item ? render(item) : null}
            </View>
          ))}
        </View>
      ))}
    </View>
  );
}

/** The sidebar's row: how many sessions of Focus projects need the user. Auto-hides on Remote Center hosts when the primary host is already in the app. */
export function HomeSidebarRow({ openScreen, currentScreen, theme, host }: PluginSidebarItemProps): ReactElement | null {
  const appHosts = useHosts();
  const prefs = useSettings(settings);
  const center = useCenterStatus(host.id);
  const home = useBaseQuery(baseHome, { language: LANGUAGE });
  const visible = shouldShowSidebarRow({
    mode: center.data?.mode,
    remoteServerId: center.data?.remoteServerId,
    showSidebarInRemote: prefs.status === 'ready' ? prefs.values.showSidebarInRemote : false,
    appHosts,
  });
  if (!visible) return null;
  const lines = home.data && 'value' in home.data ? home.data.value.lines : [];
  const waiting = lines.filter((line) => line.tier === 'focus').reduce((sum, line) => sum + waitingOf(line), 0);
  return <SidebarRow label="Session Weaver" icon={SESSION_WEAVER_ICON} active={!!currentScreen} onPress={() => openScreen({ screenId: SCREENS.home })}
    trailing={waiting > 0 ? <Text style={{ color: theme.colors.foregroundMuted }}>{waiting}</Text> : undefined} />;
}

/** Warning text shown only when collection has an issue. */
function sourceIssue({ total, not_ok, worst }: Home['sources']): string | null {
  if (total === 0) return 'No sources selected';
  if (not_ok === 0) return null;
  return `${not_ok}/${total} sources ${SOURCE_STATES[worst!]}`;
}

function Bar({ home, query, onQuery, onCreate, guideOpen, onToggleGuide }: {
  home: Home | undefined;
  query: string;
  onQuery(query: string): void;
  onCreate(): void;
  guideOpen: boolean;
  onToggleGuide(): void;
}): ReactElement {
  const { openScreen, openSettings, theme: { colors } } = useBase();
  const { base, fontFamily } = useUiFont();
  const openSteward = useOpenSteward();
  const t = useGuideT();
  const isNarrow = useLayout() !== 'desktop';
  const groups = home ? [...home.lines, ...(home.no_project ? [home.no_project] : [])] : [];
  const totals = Object.fromEntries(SESSION_STATES.map((state) => [state, groups.reduce((sum, group) => sum + group.sessions[state], 0)])) as Record<SessionState, number>;
  const issue = home ? sourceIssue(home.sources) : null;
  const status = home && (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, flexWrap: 'wrap', flexShrink: 1 }}>
      {!isNarrow && <HeaderDivider />}
      <SessionMarks counts={totals} showLabels hideEmpty />
      <Txt size="small" tone="muted">{home.lines.length} open</Txt>
      {issue && <Txt size="small" tone="warning">· {issue}</Txt>}
    </View>
  );
  const search = (
    <TextInput
      accessibilityLabel="Search projects and records"
      placeholder={isNarrow ? 'Search' : 'Search projects & sessions'}
      placeholderTextColor={colors.foregroundMuted}
      value={query}
      onChangeText={onQuery}
      style={{
        width: isNarrow ? undefined : 220,
        flex: isNarrow ? 1 : undefined,
        minWidth: isNarrow ? 140 : 0,
        paddingVertical: 5,
        paddingHorizontal: 10,
        borderWidth: 1,
        borderRadius: 7,
        borderColor: colors.border,
        backgroundColor: colors.surface0,
        color: colors.foreground,
        fontSize: Math.max(12, base - 0.5),
        fontFamily,
      }}
    />
  );
  const review = <Button label="Review" accessibilityLabel="Weekly review" kind="ghost" onPress={() => openScreen({ screenId: SCREENS.review })} />;
  const guide = <Button label={guideOpen ? t('guideClose') : t('guideBtn')} kind="ghost" onPress={onToggleGuide} />;
  const settingsBtn = <Button label="Settings" kind="ghost" onPress={() => openSettings('collection')} />;
  const create = <Button label="+ New" accessibilityLabel="New project" kind="line" onPress={onCreate} />;
  const steward = <Button label="Ask Steward" kind="primary" onPress={() => openSteward()} />;
  const logo = <Image accessibilityLabel="Session Weaver" source={{ uri: SESSION_WEAVER_MARK_URI }} style={{ width: 22, height: 22, borderRadius: 5 }} />;

  if (isNarrow) {
    return (
      <HeaderBar
        leading={logo}
        title="Session Weaver"
        meta={status}
        right={<>{create}{steward}</>}
        below={<>{search}{review}{guide}{settingsBtn}</>}
      />
    );
  }

  return (
    <HeaderBar
      leading={logo}
      title="Session Weaver"
      meta={status}
      right={<>
        {search}
        <HeaderDivider />
        {review}
        {guide}
        {settingsBtn}
        <HeaderDivider />
        {create}
        {steward}
      </>}
    />
  );
}

function NewProject({ onClose }: { onClose(): void }): ReactElement {
  const { openScreen, theme: { colors } } = useBase();
  const { base, fontFamily } = useUiFont();
  const { run, isRunning, error } = useOperate();
  const [title, setTitle] = useState('');
  const [priority, setPriority] = useState<Priority | null>(null);
  async function create(): Promise<void> {
    const created = await run({ op: 'create_project', args: { title: title.trim(), priority } });
    if (created) openScreen(projectRoute(created.id!));
  }
  return <View style={{ marginBottom: 16 }}><Box>
    <View style={{ gap: 10, padding: 14 }}>
      <Txt size="lead" isBold>New project</Txt>
      <TextInput autoFocus accessibilityLabel="Project title" placeholder="What is it called?" placeholderTextColor={colors.foregroundMuted} value={title} onChangeText={setTitle}
        onSubmitEditing={() => void create()} style={{
          paddingVertical: 7, paddingHorizontal: 11, borderWidth: 1, borderRadius: 7, borderColor: colors.border, backgroundColor: colors.surface0, color: colors.foreground, fontSize: base, fontFamily,
        }} />
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
        <Txt size="small" tone="muted">Priority</Txt>
        {PRIORITIES.map((choice) => <Button key={choice} label={choice} size="small" kind={priority === choice ? 'primary' : 'line'}
          onPress={() => setPriority(priority === choice ? null : choice)} />)}
        <Txt size="small" tone="muted">Template is picked automatically from early sessions.</Txt>
      </View>
      {error !== '' && <Txt size="small" tone="warning">{error}</Txt>}
      <View style={{ flexDirection: 'row', gap: 8 }}>
        <Button label={isRunning ? 'Creating…' : 'Create'} kind="primary" isDisabled={isRunning || title.trim() === ''} onPress={() => void create()} />
        <Button label="Cancel" kind="line" onPress={onClose} />
      </View>
    </View>
  </Box></View>;
}

/**
 * Rich Focus / Attention card: balanced typographic measure across multi-column full-width grid.
 * Highlights status & urgency on the left edge, puts clear summary in the middle, and Next step at the bottom.
 * Badges inside the card stay non-interactive so the entire card surface reliably opens the project.
 */
function ProjectCard({ line, variant, filter, selectedHosts }: {
  line: Line;
  variant: 'attention' | 'focus';
  filter: TemplateId | undefined;
  selectedHosts: readonly string[];
}): ReactElement {
  const { openScreen, theme: { colors } } = useBase();
  const now = useNow();
  const [hovered, setHovered] = useState(false);
  const isAttention = variant === 'attention';
  const isQuiet = line.health === 'quiet';
  const tone = isQuiet ? 'muted' : 'normal';
  const summary = line.sentence ?? line.position;
  const showNext = !isQuiet && line.next_step !== null && line.next_step !== summary;
  // While the progress module is empty the position stands in with the Next item, which the card's Next line already says.
  const progressTag = showNext && line.position?.endsWith(line.next_step!) ? null : compactPositionTag(line.position, line.sentence);
  const accentEdge = isAttention ? colors.statusWarning : line.health === 'moving' ? colors.accent : undefined;

  return (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={`${line.title}, ${HEALTH_LABELS[line.health]}`}
      onPress={() => openScreen(projectRoute(line.project_id))}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      style={({ pressed }) => ({
        flexGrow: 1,
        width: '100%',
        flexDirection: 'row',
        overflow: 'hidden',
        borderWidth: 1,
        borderColor: hovered ? colors.foregroundMuted : colors.border,
        borderRadius: 10,
        backgroundColor: hovered ? colors.surface2 : colors.surface1,
        opacity: pressed ? 0.8 : 1,
      })}
    >
      {accentEdge !== undefined && <View style={{ width: 4, backgroundColor: accentEdge }} />}
      <View style={{
        flex: 1,
        minWidth: 0,
        paddingHorizontal: 16,
        paddingVertical: 14,
        gap: 10,
        justifyContent: 'space-between',
      }}>
        <View style={{ gap: 8 }}>
          <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 8 }}>
            <Txt size="lead" tone={tone} isBold lines={2} style={{ flex: 1, minWidth: 0 }}>{line.title}</Txt>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 0, paddingTop: 2 }}>
              {line.priority && <PriorityTag priority={line.priority} />}
              <Txt size="small" tone="muted">{ago(line.last_activity_at, now)}</Txt>
            </View>
          </View>

          <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
            <SessionMarks counts={line.sessions} showLabels hideEmpty />
            <HostBadges hosts={line.hosts} selected={selectedHosts} max={2} />
            {line.template && <TemplateLabel template={line.template} isSelected={filter === line.template} />}
            {progressTag && <ToneChip label={progressTag} tone={isAttention ? 'warning' : 'muted'} />}
          </View>

          {summary && (
            <Txt size="row" tone={tone} lines={isQuiet ? 2 : 3}>{summary}</Txt>
          )}
        </View>

        {showNext && (
          <View style={{
            flexDirection: 'row',
            alignItems: 'flex-start',
            gap: 7,
            paddingTop: 9,
            borderTopWidth: 1,
            borderColor: colors.border,
          }}>
            <Txt size="small" tone="accent" isBold style={{ flexShrink: 0 }}>Next →</Txt>
            <Txt size="small" tone="muted" lines={2} style={{ flex: 1 }}>{line.next_step}</Txt>
          </View>
        )}
      </View>
    </Pressable>
  );
}

/** Compact card for Later projects: keeps full-width layout balanced without heavy visual weight. */
function LaterCard({ line, filter, selectedHosts }: {
  line: Line;
  filter: TemplateId | undefined;
  selectedHosts: readonly string[];
}): ReactElement {
  const { openScreen, theme: { colors } } = useBase();
  const now = useNow();
  const [hovered, setHovered] = useState(false);
  const isQuiet = line.health === 'quiet';
  const tone = isQuiet ? 'muted' : 'normal';
  const summary = line.position ?? line.sentence;

  return (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={`${line.title}, ${HEALTH_LABELS[line.health]}`}
      onPress={() => openScreen(projectRoute(line.project_id))}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      style={({ pressed }) => ({
        flexGrow: 1,
        width: '100%',
        borderWidth: 1,
        borderColor: hovered ? colors.foregroundMuted : colors.border,
        borderRadius: 9,
        backgroundColor: hovered ? colors.surface2 : colors.surface1,
        paddingHorizontal: 14,
        paddingVertical: 11,
        gap: 6,
        justifyContent: 'space-between',
        opacity: pressed ? 0.8 : 1,
      })}
    >
      <View style={{ gap: 5 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 7 }}>
          <HealthBar health={line.health} />
          <Txt size="body" tone={tone} isBold={!isQuiet} lines={1} style={{ flex: 1, minWidth: 0 }}>{line.title}</Txt>
          <Txt size="small" tone="muted" style={{ flexShrink: 0 }}>{ago(line.last_activity_at, now)}</Txt>
        </View>
        {summary && <Txt size="small" tone="muted" lines={2} style={{ marginLeft: 11 }}>{summary}</Txt>}
      </View>
      <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6, marginLeft: 11 }}>
        <HostBadges hosts={line.hosts} selected={selectedHosts} max={2} />
        {line.template && <TemplateLabel template={line.template} isSelected={filter === line.template} />}
        <Spacer />
        <SessionMarks counts={line.sessions} hideEmpty />
      </View>
    </Pressable>
  );
}

function NoProjectRow({ sessions, selectedHosts }: {
  sessions: NonNullable<Home['no_project']>;
  selectedHosts: readonly string[];
}): ReactElement {
  const { openScreen, theme: { colors } } = useBase();
  const now = useNow();
  const [hovered, setHovered] = useState(false);
  const active = SESSION_STATES.reduce((sum, state) => sum + sessions.sessions[state], 0);
  const updated = sessions.last_activity_at === null ? '—' : ago(sessions.last_activity_at, now);

  return (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel="Sessions linked to no project"
      onPress={() => openScreen(projectRoute(null))}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      style={({ pressed }) => ({
        paddingVertical: 11,
        paddingHorizontal: 15,
        backgroundColor: hovered ? colors.surface2 : 'transparent',
        opacity: pressed ? 0.78 : 1,
      })}
    >
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 9, flexWrap: 'wrap' }}>
        <HealthBar health={sessions.health} />
        <Txt size="body" isBold>Unassigned sessions</Txt>
        <Txt size="small" tone="muted">{active} active · view sessions & open Maps</Txt>
        <HostBadges hosts={sessions.hosts} selected={selectedHosts} max={3} />
        <Spacer />
        <SessionMarks counts={sessions.sessions} showLabels hideEmpty />
        <Txt size="small" tone="muted">{updated}</Txt>
      </View>
    </Pressable>
  );
}

/** A project that ended, under the fold of Closed. */
function ClosedRow({ line, selectedHosts }: {
  line: Home['closed'][number];
  selectedHosts: readonly string[];
}): ReactElement {
  const { openScreen } = useBase();
  const now = useNow();
  const isNarrow = useLayout() !== 'desktop';
  const title = <Txt size="row" lines={1} style={{ flexShrink: 1 }}>{line.title}</Txt>;
  const template = line.template && <TemplateLabel template={line.template} />;
  const ended = <Txt size="small" tone="muted" lines={1}>{ENDINGS[line.stage]}{line.area === null ? '' : ' · ' + line.area}</Txt>;
  const when = <Txt size="small" tone="muted" style={{ textAlign: 'right' }}>{ago(line.ended_at, now)}</Txt>;
  return <Pressable accessibilityRole="link" accessibilityLabel={line.title + ', ' + ENDINGS[line.stage]} onPress={() => openScreen(projectRoute(line.project_id))}
    style={({ pressed }) => ({ opacity: pressed ? 0.75 : 1 })}>
    {isNarrow
      ? <BoxRow>{title}{template}<Spacer />{ended}{when}</BoxRow>
      : <AlignedRow columns={CLOSED_COLUMNS} align="center" style={{ paddingVertical: 8, paddingHorizontal: 14 }}>
        <View />{title}<View style={{ alignItems: 'flex-start' }}>{template}</View>
        <HostBadges hosts={line.hosts} selected={selectedHosts} max={1} />
        {ended}{when}
      </AlignedRow>}
  </Pressable>;
}

/** One search hit: what it is, the matching text, and where it is; pressing it opens the project or the record. */
function SearchRow({ hit }: { hit: Hit }): ReactElement {
  const { openScreen } = useBase();
  const now = useNow();
  let where: string;
  let route: { screenId: string; params: Record<string, string> };
  if (hit.kind === 'project') {
    where = '';
    route = projectRoute(hit.project_id);
  } else if (hit.kind === 'module_item') {
    where = `${hit.project_title} · ${hit.list}`;
    route = projectRoute(hit.project_id);
  } else {
    where = [hit.session_title ?? hit.address, hit.project_title, hit.at && ago(hit.at, now)].filter(Boolean).join(' · ');
    route = recordRoute(hit.address)!;
  }
  return <Pressable accessibilityRole="link" onPress={() => openScreen(route)} style={({ pressed }) => ({ opacity: pressed ? 0.75 : 1 })}>
    <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 10, paddingVertical: 9, paddingHorizontal: 14 }}>
      <View style={{ width: 68, alignItems: 'flex-start', paddingTop: 2 }}><ToneChip label={HIT_KINDS[hit.kind]} /></View>
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Txt size="row" isBold={hit.kind === 'project'} lines={2}>{hit.kind === 'project' ? hit.title : hit.snippet}</Txt>
        {where !== '' && <Txt size="small" tone="muted" lines={1}>{where}</Txt>}
      </View>
    </View>
  </Pressable>;
}

/** What the search finds, in place of the tiers while there is a query. */
function SearchResults({ query, area, onClear }: { query: string; area: string | undefined; onClear(): void }): ReactElement {
  const search = useBaseQuery(baseSearch, { query, area });
  return <Loaded query={search}>{(hits) => <>
    <SectionHeader isFirst title="Search" count={hits.length} note={area === undefined ? 'projects & sessions' : `in ${area}`}
      trailing={<LinkButton label="Clear" onPress={onClear} />} />
    <Box>
      {hits.map((hit, index) => <SearchRow key={index} hit={hit} />)}
      {hits.length === 0 && <BoxRow><Txt size="row" tone="muted">Nothing matches “{query}”.</Txt></BoxRow>}
    </Box>
  </>}</Loaded>;
}

/** Balanced responsive Overview body: Attention spotlight, full-width multi-column Focus & Later grids, Host multi-select. */
function HomeBody({ home, area, setArea, areaNames, template, toggleTemplate, selectedHosts, toggleHost, clearHosts, searched, clearSearch, isLaterExpanded, setLaterExpanded, isClosedOpen, setClosedOpen, showEmptySetupPrompt, onOpenSetup, onOpenSettings }: {
  home: Home;
  area: string;
  setArea(area: string): void;
  areaNames: readonly string[];
  template: TemplateId | undefined;
  toggleTemplate(template: TemplateId): void;
  selectedHosts: readonly string[];
  toggleHost(host: string): void;
  clearHosts(): void;
  searched: string;
  clearSearch(): void;
  isLaterExpanded: boolean;
  setLaterExpanded(expanded: boolean): void;
  isClosedOpen: boolean;
  setClosedOpen(open: boolean): void;
  showEmptySetupPrompt: boolean;
  onOpenSetup(): void;
  onOpenSettings(): void;
}): ReactElement {
  const { theme: { colors } } = useBase();
  const isDesktop = useLayout() === 'desktop';
  const screenWidth = useScreenWidth();
  const columns = screenWidth >= 1480 ? 3 : screenWidth >= 820 ? 2 : 1;

  const inArea = home.lines.filter((line) => area === ALL_AREAS || line.area === area);
  const hostOptions = collectHostCounts([
    ...inArea,
    ...(home.no_project && area === ALL_AREAS ? [home.no_project] : []),
  ]);
  const availableHostSet = new Set(hostOptions.map((h) => h.host));
  const activeSelectedHosts = selectedHosts.filter((h) => availableHostSet.has(h));
  const inHosts = inArea.filter((line) => matchesHostFilter(line.hosts, activeSelectedHosts));
  const activeTemplates = TEMPLATE_IDS
    .map((id) => ({ id, count: inHosts.filter((line) => line.template === id).length }))
    .filter((t) => t.count > 0 || template === t.id);
  const lines = inHosts.filter((line) => template === undefined || line.template === template);

  // Focal hierarchy: projects that need your action surface right at the top.
  const attentionLines = lines.filter((line) => line.health === 'needs_you');
  const attentionIds = new Set(attentionLines.map((line) => line.project_id));
  const focusLines = lines.filter((line) => line.tier === 'focus' && !attentionIds.has(line.project_id));
  const laterLines = lines.filter((line) => line.tier === 'later' && !attentionIds.has(line.project_id));

  const hasFilter = activeSelectedHosts.length > 0 || template !== undefined || area !== ALL_AREAS;
  const laterPreviewCount = Math.max(6, columns * 3);
  const visibleLater = isLaterExpanded || hasFilter ? laterLines : laterLines.slice(0, laterPreviewCount);
  const hiddenLater = laterLines.length - visibleLater.length;
  const closed = home.closed.filter((line) =>
    (area === ALL_AREAS || line.area === area)
    && matchesHostFilter(line.hosts, activeSelectedHosts)
    && (template === undefined || line.template === template));
  const showNoProject = home.no_project !== null
    && area === ALL_AREAS
    && template === undefined
    && matchesHostFilter(home.no_project.hosts, activeSelectedHosts);
  const needsOnboarding = searched === '' && (home.sources.total === 0 || (home.lines.length === 0 && !home.no_project));

  const hasAreas = areaNames.length > 0;
  const hasHosts = searched === '' && hostOptions.length > 0;
  const hasTemplates = searched === '' && activeTemplates.length > 0;
  const hasFilterRow = hasAreas || hasHosts || hasTemplates;

  return <>
    {needsOnboarding && showEmptySetupPrompt && (
      <HomeEmptyPrompt colors={colors} onOpenSetup={onOpenSetup} onOpenSettings={onOpenSettings} />
    )}

    {hasFilterRow && (
      <View style={{
        flexDirection: 'row',
        flexWrap: 'wrap',
        alignItems: 'center',
        justifyContent: hasAreas || hasHosts ? 'space-between' : 'flex-start',
        columnGap: 14,
        rowGap: 8,
        marginBottom: 18,
      }}>
        {hasAreas && (
          <Segments value={area} onChange={setArea} options={[
            { value: ALL_AREAS, label: 'All', count: home.lines.length },
            ...areaNames.map((name) => ({ value: name, label: name, count: home.lines.filter((line) => line.area === name).length })),
          ]} />
        )}
        {hasHosts && (
          <View style={isDesktop && hasAreas && hasTemplates
            ? { flex: 1, flexDirection: 'row', justifyContent: 'center', alignItems: 'center', minWidth: 140 }
            : { flexDirection: 'row', alignItems: 'center' }}
          >
            <HostFilterDropdown hosts={hostOptions} selected={activeSelectedHosts} onToggle={toggleHost} onClear={clearHosts} />
          </View>
        )}
        {hasTemplates && (
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, flexShrink: 1 }}>
            {activeTemplates.map(({ id, count }) => (
              <CountChip key={id} label={TEMPLATES[id].label} count={count} isSelected={template === id} onPress={() => toggleTemplate(id)} />
            ))}
          </View>
        )}
      </View>
    )}

    {searched !== '' ? <SearchResults query={searched} area={area === ALL_AREAS ? undefined : area} onClear={clearSearch} /> : <>
      {attentionLines.length > 0 && (
        <View style={{ marginBottom: 6 }}>
          <SectionHeader isFirst title="Needs your attention" count={attentionLines.length} note="Waiting for input, failed, or ready to review" />
          <CardGrid
            items={attentionLines}
            columns={Math.min(columns, Math.max(1, attentionLines.length))}
            keyOf={(line) => line.project_id}
            render={(line) => (
              <ProjectCard line={line} variant="attention" filter={template} selectedHosts={activeSelectedHosts} />
            )}
          />
        </View>
      )}

      <SectionHeader isFirst={attentionLines.length === 0} title="Focus" count={focusLines.length} note="P0 & P1 priorities" />
      {focusLines.length > 0 ? (
        <CardGrid
          items={focusLines}
          columns={columns}
          keyOf={(line) => line.project_id}
          render={(line) => (
            <ProjectCard line={line} variant="focus" filter={template} selectedHosts={activeSelectedHosts} />
          )}
        />
      ) : (
        <Box><BoxRow><Txt size="row" tone="muted">
          {attentionLines.length > 0 ? 'All Focus projects that need you are highlighted above.' : hasFilter ? 'No Focus project matches the current filter.' : 'No Focus project yet.'}
        </Txt></BoxRow></Box>
      )}

      <SectionHeader title="Later" count={laterLines.length} note="P2, P3 & parked" />
      {laterLines.length > 0 ? (
        <View style={{ gap: 10 }}>
          <CardGrid
            items={visibleLater}
            columns={columns}
            gap={12}
            keyOf={(line) => line.project_id}
            render={(line) => (
              <LaterCard line={line} filter={template} selectedHosts={activeSelectedHosts} />
            )}
          />
          {hiddenLater > 0 && (
            <Pressable accessibilityRole="button" onPress={() => setLaterExpanded(true)} style={{ alignSelf: 'flex-start', paddingVertical: 4 }}>
              <Txt size="small" tone="muted">▸ Show {hiddenLater} more projects</Txt>
            </Pressable>
          )}
          {isLaterExpanded && !hasFilter && laterLines.length > laterPreviewCount && (
            <Pressable accessibilityRole="button" onPress={() => setLaterExpanded(false)} style={{ alignSelf: 'flex-start', paddingVertical: 4 }}>
              <Txt size="small" tone="muted">▾ Show fewer</Txt>
            </Pressable>
          )}
        </View>
      ) : (
        <Box><BoxRow><Txt size="row" tone="muted">{hasFilter ? 'No Later project matches the current filter.' : 'No Later project yet.'}</Txt></BoxRow></Box>
      )}

      {showNoProject && (
        <>
          <SectionHeader title="Unassigned" note="Sessions not linked to a project" />
          <Box><NoProjectRow sessions={home.no_project!} selectedHosts={activeSelectedHosts} /></Box>
        </>
      )}

      {closed.length > 0 && (
        <>
          <Pressable accessibilityRole="button" accessibilityState={{ expanded: isClosedOpen }} onPress={() => setClosedOpen(!isClosedOpen)}
            style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 22, marginBottom: 8, alignSelf: 'flex-start' }}>
            <Txt tone="muted">{isClosedOpen ? '▾' : '▸'}</Txt><Txt isBold>Closed</Txt><Txt tone="muted">{closed.length}</Txt>
          </Pressable>
          {isClosedOpen && <Box>{closed.map((line) => <ClosedRow key={line.project_id} line={line} selectedHosts={activeSelectedHosts} />)}</Box>}
        </>
      )}
    </>}
  </>;
}

function HomeGuideDrawer({ onClose, onOpenSetup, onOpenSettings }: { onClose(): void; onOpenSetup(): void; onOpenSettings(): void }): ReactElement {
  const { theme: { colors } } = useBase();
  const isNarrow = useLayout() !== 'desktop';
  return <HomeQuickGuide colors={colors} narrow={isNarrow} onClose={onClose} onOpenSetup={onOpenSetup} onOpenSettings={onOpenSettings} />;
}

/** The home page: attention spotlight, balanced full-width multi-column Focus & Later grids, and multi-select Host filtering. */
export function Home({ params }: { params?: Record<string, string> } = {}): ReactElement {
  const { openSettings, openScreen, host, theme: { colors }, layout } = useBase();
  const onboarding = useOnboarding(host.id);
  const launcher = useSetupLauncher(host.id);
  const { refetch: refetchOnboarding } = onboarding;

  useEffect(() => {
    if (params?.setup) {
      setupCoordinator.reopen();
      void refetchOnboarding();
    }
  }, [params?.setup, refetchOnboarding]);

  const startSetup = () => launcher.restart();

  const [area, setArea] = useState(ALL_AREAS);
  const [template, setTemplate] = useState<TemplateId>();
  const [selectedHosts, setSelectedHosts] = useState<string[]>([]);
  const [isCreating, setCreating] = useState(false);
  const [isLaterExpanded, setLaterExpanded] = useState(false);
  const [isClosedOpen, setClosedOpen] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);
  const [query, setQuery] = useState('');
  const searched = useDeferredValue(query.trim());
  const areas = useBaseQuery(baseAreas, {});
  const everything = useBaseQuery(baseHome, { language: LANGUAGE });
  const areaNames = areas.data && 'value' in areas.data ? areas.data.value : [];
  const toggleTemplate = (chosen: TemplateId): void => setTemplate(template === chosen ? undefined : chosen);
  const toggleHost = (name: string): void => setSelectedHosts((prev) => toggleHostSelection(prev, name));
  const bar = <Bar home={everything.data && 'value' in everything.data ? everything.data.value : undefined} query={query} onQuery={setQuery}
    onCreate={() => setCreating(true)} guideOpen={guideOpen} onToggleGuide={() => setGuideOpen(open => !open)} />;

  return <Screen bar={bar}>
    <View style={{ width: '100%' }}>
      <FinishSetupLine colors={colors} compact={layout.compact} view={onboarding.data} />
      <SetupOffer colors={colors} compact={layout.compact} hostId={host.id} view={onboarding.data} />
      {guideOpen && (
        <HomeGuideDrawer
          onClose={() => setGuideOpen(false)}
          onOpenSetup={() => { setGuideOpen(false); startSetup(); }}
          onOpenSettings={() => openSettings('collection')}
        />
      )}
      {isCreating && <NewProject onClose={() => setCreating(false)} />}
      <Loaded query={everything}>{(home) => (
        <HomeBody
          home={home}
          area={area}
          setArea={setArea}
          areaNames={areaNames}
          template={template}
          toggleTemplate={toggleTemplate}
          selectedHosts={selectedHosts}
          toggleHost={toggleHost}
          clearHosts={() => setSelectedHosts([])}
          searched={searched}
          clearSearch={() => setQuery('')}
          isLaterExpanded={isLaterExpanded}
          setLaterExpanded={setLaterExpanded}
          isClosedOpen={isClosedOpen}
          setClosedOpen={setClosedOpen}
          showEmptySetupPrompt={!onboarding.data?.show}
          onOpenSetup={startSetup}
          onOpenSettings={() => openSettings('collection')}
        />
      )}</Loaded>
    </View>
    <SetupGate
      surface="home"
      hostId={host.id}
      colors={colors}
      compact={layout.compact}
      autoOpen
      openSettings={(cat) => openSettings(cat ? categoryScreenId(cat) : 'collection')}
      openHome={() => openScreen({ screenId: SCREENS.home })}
    />
    <WhatsNewGate
      surface="home"
      hostId={host.id}
      colors={colors}
      compact={layout.compact}
    />
  </Screen>;
}
