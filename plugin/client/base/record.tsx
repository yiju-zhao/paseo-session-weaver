import type { RpcOutput } from '@getpaseo/plugin';
import type { PluginScreenProps } from '@getpaseo/plugin/client';
import { Markdown } from '@getpaseo/plugin/client/ui';
import { useState, type ReactElement, type ReactNode } from 'react';
import { Pressable, View } from 'react-native';

import { chapterAddress } from '../../../src/context/address.ts';
import { baseRecord, baseSessionMap } from '../../shared/base.ts';
import { actorLabel, opLabel } from '../labels.ts';
import { useStewardDock } from '../steward-store.ts';
import { useOpenSteward } from '../steward.tsx';

import { projectRoute, recordRoute, SCREENS, sessionMapRoute } from './address.ts';
import { useBase, useBaseQuery, useNow } from './data.ts';
import { addressLabel, citedRange, sessionOf } from './record-model.ts';
import { stamp, timeSpan, turnOf, turnSpan, type Chapter, type MomentKind, type SessionMap } from './session-map-model.ts';
import {
  Button, HeaderBar, LinkButton, Loaded, Screen, ScrollTarget, SESSION_STATE_LABELS, SessionMark, SourceChip, SourceList, Spacer,
  ToneChip, Txt, useUiFont, type SessionState,
} from './ui.tsx';

// Record viewer screen for evidence addresses read through `base.record`. Refused text stays flagged in place.

type Evidence = NonNullable<Extract<RpcOutput<typeof baseRecord>, { value: unknown }>['value']>;
type Of<Kind extends Evidence['kind']> = Extract<Evidence, { kind: Kind }>;

const KIND_LABELS: Record<Evidence['kind'], string> = {
  turn: 'Turn', item: 'Item', chapter: 'Chapter', chunk: 'Source excerpt', digest: 'Session digest', event: 'Change', question: 'Question',
};
const MOMENT_LABELS: Record<MomentKind, string> = { decision: 'decision', result: 'result', failure: 'failure', pivot: 'turn of direction' };
const DIGEST_SECTIONS = { decisions: 'Decisions', progress: 'Progress', todos_added: 'Tasks added', todos_done: 'Tasks done', blockers: 'Blockers' } as const;
// Width of the "You" / "Agent" speaker column inside a turn.
const SPEAKER_WIDTH = 50;

/** The kind of a key moment as a mark: a diamond, a green dot, a red square, a corner turning. */
function MomentMark({ kind }: { kind: MomentKind }): ReactElement {
  const { colors } = useBase().theme;
  const box = { width: 9, height: 9, flexShrink: 0 } as const;
  if (kind === 'pivot') return <View style={box}>
    <View style={{ position: 'absolute', left: 1, top: 0, width: 2, height: 8, backgroundColor: colors.accent }} />
    <View style={{ position: 'absolute', left: 1, top: 0, width: 8, height: 2, backgroundColor: colors.accent }} />
  </View>;
  return <View style={[box, {
    decision: { width: 8, height: 8, borderRadius: 1, backgroundColor: colors.foreground, transform: [{ rotate: '45deg' }] },
    result: { borderRadius: 4.5, backgroundColor: colors.statusSuccess },
    failure: { borderRadius: 1, backgroundColor: colors.statusDanger },
  }[kind]]} />;
}

/** A key moment: its mark, what happened, and its kind and turn. */
function MomentRow({ moment, isOpen, onPress }: { moment: Chapter['key_moments'][number]; isOpen: boolean; onPress(): void }): ReactElement {
  const { colors } = useBase().theme;
  const [isHovered, setHovered] = useState(false);
  return <Pressable accessibilityRole="button" accessibilityState={{ expanded: isOpen }} accessibilityLabel={`${MOMENT_LABELS[moment.kind]}: ${moment.text}, turn ${turnOf(moment.turn)}`}
    onPress={onPress} onHoverIn={() => setHovered(true)} onHoverOut={() => setHovered(false)} style={{
      flexDirection: 'row', alignItems: 'center', gap: 7, paddingVertical: 3, paddingHorizontal: 6, marginTop: 2, marginLeft: -6, borderRadius: 5,
      backgroundColor: isOpen || isHovered ? colors.surface2 : 'transparent',
    }}>
    <MomentMark kind={moment.kind} />
    <Txt size="row" style={{ flex: 1, minWidth: 0 }}>{moment.text}</Txt>
    <Txt size="small" tone="muted" style={{ flexShrink: 0 }}>{MOMENT_LABELS[moment.kind]} · turn {turnOf(moment.turn)}</Txt>
  </Pressable>;
}

/** A label and its sentence, as a chapter states what was asked and how it ended. */
function Statement({ label, text, width, trailing }: { label: string; text: string; width: number; trailing?: ReactNode }): ReactElement {
  return <View style={{ flexDirection: 'row', alignItems: 'flex-start', columnGap: 8 }}>
    <Txt size="row" tone="muted" style={{ width, flexShrink: 0 }}>{label}</Txt>
    <Txt size="row" style={{ flex: 1, minWidth: 0 }}>{text}</Txt>
    {trailing}
  </View>;
}

/** A line set off from the record: a refusal's note, a missing excerpt. */
function Note({ children, tone = 'muted' }: { children: ReactNode; tone?: 'muted' | 'warning' }): ReactElement {
  const { colors } = useBase().theme;
  return <View style={{ marginVertical: 4, paddingVertical: 4, paddingHorizontal: 8, borderLeftWidth: 2, borderColor: tone === 'warning' ? colors.statusWarning : colors.border }}>
    <Txt size="small" tone={tone}>{children}</Txt>
  </View>;
}

/** A cited passage: set off in the accent colour, as the mockup marks it, and scrolled to. */
function Cited({ label, children }: { label: string; children: ReactNode }): ReactElement {
  const { colors } = useBase().theme;
  return <ScrollTarget><View style={{ marginTop: 2, marginBottom: 6, paddingVertical: 6, paddingHorizontal: 9, borderLeftWidth: 3, borderColor: colors.accent, borderTopRightRadius: 4, borderBottomRightRadius: 4, backgroundColor: colors.surface2 }}>
    <Txt size="tiny" tone="accent" style={{ marginBottom: 2 }}>{label}</Txt>
    {children}
  </View></ScrollTarget>;
}

/** The flag on text the summary model refused: the text stays as it was recorded. */
function Refused(): ReactElement {
  return <View style={{ flexDirection: 'row' }}><ToneChip label="refused" tone="warning" /></View>;
}

/** Text as recorded: prose renders as Markdown, while tool output, transcripts and status notes keep plain/mono text. */
function Recorded({ children, isMono = false, tone = 'normal' }: { children: string; isMono?: boolean; tone?: 'normal' | 'muted' | 'danger' }): ReactElement {
  const { monoBase, monoFontFamily } = useUiFont();
  if (!isMono && tone === 'normal') return <Markdown>{children}</Markdown>;
  const fontSize = Math.max(11, monoBase - 0.5);
  return <Txt size={isMono ? 'small' : 'body'} tone={tone} style={isMono ? { fontFamily: monoFontFamily, fontSize, lineHeight: Math.round(fontSize * 1.45) } : undefined}>{children}</Txt>;
}

/** One speaker's part of a turn: who in a narrow column, what beside it. Following parts of the same speaker leave `who` empty. */
function Part({ who, children }: { who: string; children: ReactNode }): ReactElement {
  return <View style={{ flexDirection: 'row', columnGap: 8, marginTop: who === '' ? 0 : 4 }}>
    <Txt size="small" tone="muted" style={{ width: SPEAKER_WIDTH, flexShrink: 0, paddingTop: 1 }}>{who}</Txt>
    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>{children}</View>
  </View>;
}

/** An item's whole text, page by page as the server cuts it; boxed when it opens under a line, bare inside a cited passage. */
function ItemPages({ address, isMono, isBoxed = true }: { address: string; isMono: boolean; isBoxed?: boolean }): ReactElement {
  const { colors } = useBase().theme;
  // The offsets of the pages read so far, so Earlier goes back the way Later came.
  const [offsets, setOffsets] = useState([0]);
  const offset = offsets.at(-1)!;
  const page = useBaseQuery(baseRecord, offset === 0 ? { address } : { address, offset });
  return <View style={isBoxed ? { marginTop: 2, marginBottom: 5, paddingVertical: 6, paddingHorizontal: 8, borderWidth: 1, borderColor: colors.border, borderRadius: 5, backgroundColor: colors.surface1 } : undefined}>
    <Loaded query={page}>{(record) => {
      if (record?.kind !== 'item') return <Txt size="small" tone="muted">Nothing is recorded at {address} any more.</Txt>;
      return <>
        {record.refused && <Refused />}
        <Recorded isMono={isMono} tone={record.missing ? 'muted' : 'normal'}>{record.text}</Recorded>
        {(offset > 0 || record.next_offset !== null) && <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12, marginTop: 6 }}>
          <Txt size="small" tone="muted">{offset + 1}–{offset + Array.from(record.text).length} of {record.total} characters</Txt>
          <Spacer />
          {offsets.length > 1 && <LinkButton label="Earlier" onPress={() => setOffsets(offsets.slice(0, -1))} />}
          {record.next_offset !== null && <LinkButton label="Later" onPress={() => setOffsets([...offsets, record.next_offset!])} />}
        </View>}
      </>;
    }}</Loaded>
  </View>;
}

/** A tool call as one line: its name, its input, how it ended. Pressed, it shows what the tool was given and returned. */
function ToolLine({ item }: { item: Of<'turn'>['items'][number] }): ReactElement {
  const [isOpen, setOpen] = useState(false);
  const { monoBase, monoFontFamily } = useUiFont();
  const tool = item.tool!;
  const mono = { fontFamily: monoFontFamily, fontSize: monoBase, lineHeight: Math.round(monoBase * 1.45) };
  return <>
    <Pressable accessibilityRole="button" accessibilityState={{ expanded: isOpen }} accessibilityLabel={`${tool.name} ${tool.input}, ${tool.status}`} onPress={() => setOpen(!isOpen)}
      style={{ flexDirection: 'row', alignItems: 'baseline', gap: 8, paddingVertical: 1 }}>
      <Txt size="small" style={{ ...mono, flexShrink: 0 }}>{tool.name}</Txt>
      <Txt size="small" tone="muted" lines={1} style={{ ...mono, flex: 1, minWidth: 0 }}>{tool.input}</Txt>
      <Txt size="small" tone="muted" style={{ ...mono, flexShrink: 0 }}>{tool.status}{tool.exit_code === null ? '' : ' · exit ' + tool.exit_code}</Txt>
    </Pressable>
    {item.detail !== undefined && <Txt size="small" tone="muted">{item.detail}</Txt>}
    {isOpen && <ItemPages address={item.address} isMono />}
  </>;
}

/** A turn: what the user said, what the agent did and said, in order; with its heading, the way to the turns beside it. */
function TurnView({ record, hasHeading }: { record: Of<'turn'>; hasHeading: boolean }): ReactElement {
  const { openScreen } = useBase();
  const now = useNow();
  const isUser = (index: number): boolean => record.items[index].kind === 'user';
  return <View>
    {hasHeading && <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'baseline', columnGap: 8, rowGap: 2, marginBottom: 4 }}>
      <Txt size="row" isBold>Turn {turnOf(record.address)}</Txt>
      {record.ts_start !== null && <Txt size="small" tone="muted">{stamp(record.ts_start, now)}</Txt>}
      <Spacer />
      {record.previous !== null && <LinkButton label="‹ Earlier turn" onPress={() => openScreen(recordRoute(record.previous!)!)} />}
      {record.next !== null && <LinkButton label="Later turn ›" onPress={() => openScreen(recordRoute(record.next!)!)} />}
    </View>}
    {record.refusal_note !== null && <Note tone="warning">{record.refusal_note}</Note>}
    {record.items.map((item, index) => <Part key={item.address} who={index > 0 && isUser(index - 1) === isUser(index) ? '' : isUser(index) ? 'You' : 'Agent'}>
      {item.refused && <Refused />}
      {item.tool ? <ToolLine item={item} /> : <Recorded tone={item.kind === 'error' ? 'danger' : item.kind === 'notice' ? 'muted' : 'normal'}>{item.text}</Recorded>}
    </Part>)}
    {record.items.length === 0 && <Txt size="small" tone="muted">Nothing was recorded in this turn.</Txt>}
  </View>;
}

/** One turn read on its own, shown in place under an item or chapter turn outline. */
function TurnRecord({ address, hasHeading = true }: { address: string; hasHeading?: boolean }): ReactElement {
  const turn = useBaseQuery(baseRecord, { address });
  return <Loaded query={turn}>{(record) => record?.kind === 'turn'
    ? <TurnView record={record} hasHeading={hasHeading} />
    : <Txt size="small" tone="muted">Nothing is recorded at {address} any more.</Txt>}</Loaded>;
}

/** One item of a turn: its whole text as the cited passage, and the turn around it on request. */
function ItemView({ record }: { record: Of<'item'> }): ReactElement {
  const [hasTurn, setTurn] = useState(false);
  // `s:<short>#<turn>.<item>`; a host in the short id may hold a dot, the item number never does.
  const turnAddress = record.address.slice(0, record.address.lastIndexOf('.'));
  return <View style={{ paddingTop: 10 }}>
    <Txt size="row" isBold style={{ marginBottom: 4 }}>Turn {turnOf(record.address)} · item {record.address.slice(record.address.lastIndexOf('.') + 1)}</Txt>
    <Cited label="Cited passage"><ItemPages address={record.address} isMono={record.item_kind === 'tool'} isBoxed={false} /></Cited>
    <LinkButton label={hasTurn ? 'Hide the turn' : 'Show the whole turn'} onPress={() => setTurn(!hasTurn)} />
    {hasTurn && <View style={{ marginTop: 8 }}><TurnRecord address={turnAddress} /></View>}
  </View>;
}

/** A chapter's title, when it ran, what was asked and how it ended, and its key moments. */
function ChapterHeading({ chapter, onMoment }: { chapter: Chapter; onMoment(turn: string): void }): ReactElement {
  const now = useNow();
  const span = timeSpan(chapter.started_at, chapter.ended_at, !chapter.closed, now);
  return <View style={{ gap: 3 }}>
    <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
      <Txt tone="muted">{chapter.position}</Txt>
      {chapter.tag && <ToneChip label={chapter.tag} tone="accent" />}
      <Txt isBold style={{ flex: 1, minWidth: 0 }}>{chapter.title}</Txt>
      {!chapter.closed && <ToneChip label="open" tone="accent" />}
    </View>
    <Txt size="small" tone="muted">{[span, turnSpan(chapter.first_turn, chapter.last_turn)].filter((part) => part !== null).join(' · ')}</Txt>
    <Statement label="Asked" text={chapter.asked.text} width={44} />
    <Statement label={chapter.closed ? 'Ended' : 'So far'} text={chapter.outcome.text} width={44} />
    {chapter.key_moments.map((moment, index) => <MomentRow key={index} moment={moment} isOpen={false} onPress={() => onMoment(moment.turn)} />)}
  </View>;
}

/** A chapter's turns as an outline, oldest first; each opens in place. */
function TurnOutline({ record }: { record: Of<'chapter'> }): ReactElement {
  const { openScreen, theme: { colors } } = useBase();
  const now = useNow();
  const [open, setOpen] = useState<string>();
  return <View>
    {record.earlier > 0 && <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8, paddingVertical: 6 }}>
      <Txt size="small" tone="muted">{record.earlier} earlier {record.earlier === 1 ? 'turn' : 'turns'} of this chapter are not listed.</Txt>
      <LinkButton label={'Open turn ' + turnOf(record.chapter.first_turn)} onPress={() => openScreen(recordRoute(record.chapter.first_turn)!)} />
    </View>}
    {record.turns.map((turn, index) => {
      const isOpen = open === turn.address;
      return <View key={turn.address} style={{ borderTopWidth: index === 0 && record.earlier === 0 ? 0 : 1, borderColor: colors.border, paddingVertical: 7 }}>
        <Pressable accessibilityRole="button" accessibilityState={{ expanded: isOpen }} accessibilityLabel={`Turn ${turn.n}`} onPress={() => setOpen(isOpen ? undefined : turn.address)}
          style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'baseline', columnGap: 8, rowGap: 2 }}>
          <Txt size="row" isBold>{isOpen ? '▾' : '▸'} Turn {turn.n}</Txt>
          {turn.ts_start !== null && <Txt size="small" tone="muted">{stamp(turn.ts_start, now)}</Txt>}
          {turn.in_progress && <ToneChip label="in progress" tone="accent" />}
          {turn.refused && <ToneChip label="refused" tone="warning" />}
          <Spacer />
          {turn.tool_calls > 0 && <Txt size="small" tone="muted">{turn.tool_calls} tool {turn.tool_calls === 1 ? 'call' : 'calls'}{turn.tool_failures > 0 ? ` · ${turn.tool_failures} failed` : ''}</Txt>}
        </Pressable>
        {isOpen ? <View style={{ marginTop: 4 }}>
          <TurnRecord address={turn.address} hasHeading={false} />
          <LinkButton label="Open in viewer" onPress={() => openScreen(recordRoute(turn.address)!)} />
        </View> : <>
          {turn.user !== '' && <Part who="You"><Txt size="row" lines={2}>{turn.user}</Txt></Part>}
          {turn.assistant !== '' && <Part who="Agent"><Txt size="row" lines={2}>{turn.assistant}</Txt></Part>}
        </>}
      </View>;
    })}
    {record.turns.length === 0 && <Txt size="small" tone="muted">No turn of this chapter is recorded.</Txt>}
  </View>;
}

function ChapterView({ record }: { record: Of<'chapter'> }): ReactElement {
  const { openScreen } = useBase();
  return <View style={{ paddingTop: 10, gap: 10 }}>
    <ChapterHeading chapter={record.chapter} onMoment={(turn) => openScreen(recordRoute(turn)!)} />
    <TurnOutline record={record} />
  </View>;
}

/** A recorded excerpt: its lines, with those the address cites set off and scrolled to. */
function ChunkText({ chunk, address, citedLines }: { chunk: Of<'chunk' | 'digest'>['chunks'][number]; address: string | null; citedLines: string | null }): ReactElement {
  const lines = chunk.text.split('\n');
  const range = address === null ? undefined : citedRange(address, lines.length);
  // `#L14-L16` as "Cited lines 14–16".
  const label = address === null ? '' : 'Cited lines ' + address.slice(address.indexOf('#') + 1).replaceAll('L', '').replace('-', '–');
  return <View style={{ gap: 4 }}>
    {range === null && (citedLines === null
      ? <Note>The cited lines are not in the recorded excerpt.</Note>
      : <Cited label={label}><Recorded isMono>{citedLines}</Recorded></Cited>)}
    {range ? <>
      {range.first > 1 && <Recorded isMono>{lines.slice(0, range.first - 1).join('\n')}</Recorded>}
      <Cited label={label}><Recorded isMono>{lines.slice(range.first - 1, range.last).join('\n')}</Recorded></Cited>
      {range.last < lines.length && <Recorded isMono>{lines.slice(range.last).join('\n')}</Recorded>}
    </> : <Recorded isMono>{chunk.text === '' ? 'No text is recorded for this excerpt.' : chunk.text}</Recorded>}
    {chunk.truncated && <Note>The excerpt is cut here.</Note>}
  </View>;
}

function ExcerptView({ record }: { record: Of<'chunk' | 'digest'> }): ReactElement {
  const { openScreen, theme: { colors } } = useBase();
  const now = useNow();
  const turnAddress = (turn: number): string | null => record.session && `s:${record.session.short_id}#${turn}`;
  const digest = record.digest;
  const sections = digest ? (Object.keys(DIGEST_SECTIONS) as Array<keyof typeof DIGEST_SECTIONS>).filter((key) => (digest[key]?.length ?? 0) > 0) : [];
  return <View style={{ paddingTop: 10, gap: 10 }}>
    <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'baseline', columnGap: 8 }}>
      <Txt size="row" isBold>{KIND_LABELS[record.kind]}</Txt>
      {record.ts_start !== null && <Txt size="small" tone="muted">{timeSpan(record.ts_start, record.ts_end, false, now)}</Txt>}
    </View>
    {digest?.topics?.map((topic, index) => <View key={index} style={{ gap: 2 }}><Txt size="row" isBold>{topic.label}</Txt><Txt size="row">{topic.summary}</Txt></View>)}
    {sections.map((key) => <View key={key} style={{ gap: 3 }}>
      <Txt size="small" tone="muted">{DIGEST_SECTIONS[key]}</Txt>
      {digest![key]!.map((point, index) => {
        const sources = typeof point === 'string' ? [] : [...(point.turns ?? []).map(turnAddress).filter((address) => address !== null), ...(point.quote_ref ? [point.quote_ref] : [])];
        return <View key={index} style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'baseline', columnGap: 8 }}>
          <Txt size="row">{typeof point === 'string' ? point : point.text}</Txt>
          {sources.map((address) => {
            const route = recordRoute(address);
            return route ? <LinkButton key={address} label={address.includes('#') && address.startsWith('s:') ? 'turn ' + turnOf(address) : address} onPress={() => openScreen(route)} />
              : <Txt key={address} size="small" tone="muted">{address}</Txt>;
          })}
        </View>;
      })}
    </View>)}
    {record.chunks.map((chunk) => <View key={chunk.id} style={{ gap: 4, paddingTop: 8, borderTopWidth: 1, borderColor: colors.border }}>
      {record.kind === 'digest' && <LinkButton label={'Source excerpt ' + chunk.id} onPress={() => openScreen(recordRoute('chunk:' + chunk.id)!)} />}
      <ChunkText chunk={chunk} address={record.kind === 'chunk' ? record.address : null} citedLines={record.cited_lines} />
    </View>)}
    {record.chunks.length === 0 && !digest && <Txt size="small" tone="muted">No source text is recorded.</Txt>}
  </View>;
}

function EventView({ record }: { record: Of<'event' | 'question'> }): ReactElement {
  const { openScreen } = useBase();
  const now = useNow();
  const [hasSources, setSources] = useState(true);
  return <View style={{ paddingTop: 10, gap: 6 }}>
    <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: 8 }}>
      <Txt size="row" isBold>{KIND_LABELS[record.kind]}</Txt>
      <Txt size="small" tone="muted">{stamp(record.at, now)} · {actorLabel(record.actor)}</Txt>
      {record.status !== null && <ToneChip label={record.status} />}
    </View>
    <Txt size="lead">{record.kind === 'event' ? opLabel(record.text, record.text) : record.text}</Txt>
    {record.detail !== null && <Txt>{record.detail}</Txt>}
    {record.project_id !== null && <View style={{ flexDirection: 'row', gap: 8, alignItems: 'baseline' }}>
      <Txt size="small" tone="muted">Project</Txt>
      <LinkButton label={record.project_title ?? record.project_id} onPress={() => openScreen(projectRoute(record.project_id))} />
    </View>}
    {record.evidence.length > 0 && <View style={{ gap: 4 }}>
      <View style={{ flexDirection: 'row', gap: 8, alignItems: 'center' }}>
        <Txt size="small" tone="muted">Rests on</Txt>
        <SourceChip count={record.evidence.length} isOpen={hasSources} onPress={() => setSources(!hasSources)} />
      </View>
      {hasSources && <SourceList addresses={record.evidence} label={addressLabel} />}
    </View>}
  </View>;
}

/** The record at `address`, drawn by its kind. */
function RecordBody({ address }: { address: string }): ReactElement {
  const query = useBaseQuery(baseRecord, { address });
  return <Loaded query={query}>{(record) => {
    if (record === null) return <View style={{ paddingTop: 10 }}><Txt tone="muted">Nothing is recorded at {address} any more.</Txt></View>;
    switch (record.kind) {
      case 'turn': return <View style={{ paddingTop: 10 }}><TurnView record={record} hasHeading /></View>;
      case 'item': return <ItemView record={record} />;
      case 'chapter': return <ChapterView record={record} />;
      case 'chunk': case 'digest': return <ExcerptView record={record} />;
      case 'event': case 'question': return <EventView record={record} />;
    }
  }}</Loaded>;
}

/** Where the record sits: project › session › chapter › the record itself, as far as each is known. */
function Breadcrumb({ address, record, map }: { address: string; record: Evidence | undefined; map: SessionMap | undefined }): ReactElement {
  const { openScreen } = useBase();
  const crumbs: ReactNode[] = [];
  const project = record && (record.kind === 'event' || record.kind === 'question') && record.project_id !== null
    ? { id: record.project_id, title: record.project_title ?? record.project_id } : map?.projects[0];
  if (project) crumbs.push(<LinkButton key="project" label={project.title} isUnderlined={false} onPress={() => openScreen(projectRoute(project.id))} />);
  const recordedTitle = !record || record.kind === 'item' ? undefined : record.kind === 'chapter' ? record.session_title : record.session?.title;
  const sessionTitle = map?.title ?? recordedTitle;
  if (sessionTitle !== undefined) crumbs.push(<Txt key="session" size="small" tone="muted" lines={1} style={{ flexShrink: 1 }}>{sessionTitle}</Txt>);
  // A turn or an item lies in the chapter that covers its number.
  const turn = address.startsWith('s:') && record?.kind !== 'chapter' ? turnOf(address) : undefined;
  const chapter = turn === undefined ? undefined : map?.chapters.find((each) => turnOf(each.first_turn) <= turn && turn <= turnOf(each.last_turn));
  if (chapter) {
    crumbs.push(<LinkButton key="chapter" label={`${chapter.position} ${chapter.title}`} isUnderlined={false}
      onPress={() => openScreen(recordRoute(chapterAddress(address.slice(2).split('#')[0], chapter.position))!)} />);
  }
  let here = address;
  if (record?.kind === 'chapter') here = `Chapter ${record.chapter.position}`;
  else if (record?.kind === 'item') here = `Turn ${turn} · item ${address.slice(address.lastIndexOf('.') + 1)}`;
  else if (record?.kind === 'turn') here = `Turn ${turn}`;
  else if (record) here = `${KIND_LABELS[record.kind]} ${address.slice(address.indexOf(':') + 1).split('#')[0]}`;
  return <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', columnGap: 6, rowGap: 2, flex: 1, minWidth: 0 }}>
    {crumbs.map((crumb, index) => <View key={index} style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 1, minWidth: 0 }}>{crumb}<Txt size="small" tone="muted">›</Txt></View>)}
    <Txt size="small" isBold lines={1}>{here}</Txt>
  </View>;
}

/** The session a record belongs to, in one line: its state, its size, its projects. */
function SessionLine({ map }: { map: SessionMap }): ReactElement {
  const state = map.bucket === 'done' ? undefined : (map.bucket as SessionState);
  return <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: 6, paddingBottom: 8 }}>
    {state && <SessionMark state={state} />}
    <Txt size="small" tone="muted">
      Session · {state ? SESSION_STATE_LABELS[state] : 'Done'} · {map.turns} {map.turns === 1 ? 'turn' : 'turns'} · {map.chapters.length} {map.chapters.length === 1 ? 'chapter' : 'chapters'}
      {map.projects.length === 0 ? ' · No project' : ''}
    </Txt>
  </View>;
}

function recordTitle(address: string, record: Evidence | undefined): string {
  const turn = address.startsWith('s:') && record?.kind !== 'chapter' ? turnOf(address) : undefined;
  if (record?.kind === 'chapter') return `Chapter ${record.chapter.position}: ${record.chapter.title}`;
  if (record?.kind === 'item') return `Turn ${turn} · item ${address.slice(address.lastIndexOf('.') + 1)}`;
  if (record?.kind === 'turn') return `Turn ${turn}`;
  if (record) return `${KIND_LABELS[record.kind]} ${address.slice(address.indexOf(':') + 1).split('#')[0]}`;
  return address;
}

/** The record viewer, the screen every evidence address opens on (`recordRoute`). */
export function RecordScreen({ params }: Pick<PluginScreenProps, 'params'>): ReactElement {
  const { host, navigation, openScreen, theme: { colors } } = useBase();
  const dock = useStewardDock(host.id);
  const openSteward = useOpenSteward();
  const address = params.address;
  const query = useBaseQuery(baseRecord, { address });
  const record = query.data && 'value' in query.data && query.data.value !== null ? query.data.value : undefined;
  const session = record && sessionOf(address, 'session' in record ? record.session : null);
  // The session's map names its project, its chapters and the agent Paseo opens it in.
  const mapQuery = useBaseQuery(baseSessionMap, { session: session! }, !!session);
  const map = mapQuery.data && 'value' in mapQuery.data && mapQuery.data.value !== null ? mapQuery.data.value : undefined;
  const project = record && (record.kind === 'event' || record.kind === 'question') && record.project_id !== null
    ? { id: record.project_id, title: record.project_title ?? record.project_id }
    : map?.projects[0];
  const mapTarget = session ? sessionMapRoute(session) : undefined;
  const back = mapTarget
    ? { label: map?.title ? 'Session Map' : 'Map', onPress: () => openScreen(mapTarget) }
    : project
      ? { label: project.title, onPress: () => openScreen(projectRoute(project.id)) }
      : { label: 'Projects', onPress: () => openScreen({ screenId: SCREENS.home }) };
  const onOpen = map?.agent && navigation ? () => navigation.openAgent(map.agent!) : undefined;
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
    <Screen
      bar={
        <HeaderBar
          back={back}
          title={recordTitle(address, record)}
          meta={record && <ToneChip label={KIND_LABELS[record.kind]} />}
          right={rightActions}
        />
      }
    >
      <View style={{ width: '100%', maxWidth: 980, gap: 12 }}>
        <View style={{
          borderWidth: 1,
          borderColor: colors.border,
          borderRadius: 10,
          backgroundColor: colors.surface1,
          paddingHorizontal: 18,
          paddingVertical: 14,
          gap: 8,
        }}>
          <Breadcrumb address={address} record={record} map={map} />
          {map && <SessionLine map={map} />}
          <View style={{ borderTopWidth: 1, borderColor: colors.border, paddingTop: 4 }}>
            <RecordBody address={address} />
          </View>
        </View>
      </View>
    </Screen>
  );
}
