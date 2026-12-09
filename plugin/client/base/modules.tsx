import { Children, useState, type ComponentType, type ReactElement, type ReactNode } from 'react';
import { Pressable, View, type ViewStyle } from 'react-native';

import { counted, daysUntil, monthDay, weekday, type ModuleId } from '../../../src/domain/modules/definition.ts';

import { useBase, useNow } from './data.ts';
import { ItemLine, ItemList, ListHeading, headlineOf, useCard, type Card, type Item, type List } from './items.tsx';
import { ago } from './layout.ts';
import { PathCard } from './path.tsx';
import { AlignedRow, ToneChip, Txt, useLayout, type Column } from './ui.tsx';

// The body of each module card that holds items. Every list is an `ItemList`; what differs is how a row reads and how
// the lists of a card are arranged. The words and numbers are the server's; dates are only put in words here.

type Tone = 'muted' | 'success' | 'danger' | 'warning' | 'accent';
const STATUS_TONES: Record<string, Tone> = { open: 'warning', supported: 'success', refuted: 'danger', dropped: 'muted' };
// Experiments: what leads the row, the change, the number and its distance from the baseline, the conclusion, the marks.
const RUN_COLUMNS: Column[] = [70, { flex: 1.1 }, 116, { flex: 1.4 }, 64];
const RUN_COLUMNS_NARROW: Column[] = [62, { flex: 1 }, 64];
// Readiness checks: pass or fail, the check, when it was verified, the marks.
const CHECK_COLUMNS: Column[] = [38, { flex: 1 }, 92, 64];
const CHECK_COLUMNS_NARROW: Column[] = [38, { flex: 1 }, 64];
const DATE_WIDTH = 46;

const listOf = (card: Card, id: string): List => card.slots.find((slot) => slot.id === id)!;
const text = (item: Item, field: string): string => String(item.content[field]);
const textRow = (item: Item, marks: ReactNode): ReactNode => <ItemLine text={text(item, 'text')} marks={marks} />;
const dateLead = (date: string): ReactNode => <Txt size="small" tone="muted" style={{ width: DATE_WIDTH, flexShrink: 0, marginTop: 1 }}>{monthDay(date.slice(0, 10), 'en')}</Txt>;
const marksCell = (marks: ReactNode): ReactNode => <View style={{ alignItems: 'flex-end' }}>{marks}</View>;

/** A calendar day put as a distance from today: "in 4 days", "yesterday". */
function fromToday(date: string, now: number): string {
  const days = daysUntil(date, new Date(now));
  if (days === 0) return 'today';
  if (days === 1) return 'tomorrow';
  if (days === -1) return 'yesterday';
  return days > 0 ? `in ${days} days` : `${-days} days ago`;
}

/** How long ago `at` was, as a phrase: "12m ago", "just now". */
export function agoPhrase(at: string, now: number): string {
  const age = ago(at, now);
  return age === 'now' ? 'just now' : age + ' ago';
}

/** Two lists beside each other on a desktop, one under the other otherwise. */
function Columns({ children }: { children: ReactNode }): ReactElement {
  const isNarrow = useLayout() !== 'desktop';
  return <View style={{ flexDirection: isNarrow ? 'column' : 'row', columnGap: 28 }}>
    {Children.map(children, (column, index) => <View style={isNarrow ? { marginTop: index === 0 ? 0 : 10 } : { flex: 1, minWidth: 0 }}>{column}</View>)}
  </View>;
}

/** A list under its own heading, its rows plain sentences. */
function TextList({ card, id, isFirst = false }: { card: Card; id: string; isFirst?: boolean }): ReactElement {
  const list = listOf(card, id);
  return <View><ListHeading isFirst={isFirst}>{list.label}</ListHeading><ItemList list={list} row={textRow} /></View>;
}

/**
 * A list that says nothing while it is empty but offers its "+ Add": Goal's Why and Not doing, which most projects'
 * conversations never state, so an empty one is no gap worth a line.
 */
function QuietList({ card, id, addLabel }: { card: Card; id: string; addLabel: string }): ReactElement {
  const list = listOf(card, id);
  const isEmpty = list.shown.length === 0 && list.below_line === 0;
  return <View>{!isEmpty && <ListHeading>{list.label}</ListHeading>}<ItemList list={list} row={textRow} empty={null} addLabel={addLabel} /></View>;
}

/** Cells side by side on a desktop (options, stages), one under the other when narrow. */
function useCells(gap: number): { wrap(rows: ReactNode[]): ReactNode; cell: ViewStyle | undefined } {
  const isNarrow = useLayout() !== 'desktop';
  return {
    // Wrapping lets an edited cell take a row of its own; a column of cells has nothing to wrap and must stretch them.
    wrap: (rows) => <View style={isNarrow ? { gap } : { flexDirection: 'row', flexWrap: 'wrap', gap }}>{rows}</View>,
    cell: isNarrow ? undefined : { flexGrow: 1, flexBasis: 0, minWidth: 0 },
  };
}

function NowNext({ card }: { card: Card }): ReactElement {
  return <Columns><TextList card={card} id="now" isFirst /><TextList card={card} id="next" isFirst /></Columns>;
}

function Goal({ card }: { card: Card }): ReactElement {
  const objective = listOf(card, 'objective');
  const criteria = listOf(card, 'done_criteria');
  const nonGoals = listOf(card, 'non_goals');
  const why = listOf(card, 'why');
  const detailCount = criteria.shown.length + criteria.below_line + nonGoals.shown.length + nonGoals.below_line + why.shown.length + why.below_line;
  const [detailsOpen, setDetailsOpen] = useState(objective.shown.length === 0);

  return <View style={{ gap: 6 }}>
    <TextList card={card} id="objective" isFirst />
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded: detailsOpen }}
      onPress={() => setDetailsOpen((open) => !open)}
      style={({ pressed }) => ({ flexDirection: 'row', alignItems: 'center', gap: 6, paddingTop: 4, opacity: pressed ? 0.7 : 1 })}
    >
      <Txt size="small" tone="muted">{detailsOpen ? '▾' : '▸'}</Txt>
      <Txt size="small" tone="muted">
        {detailsOpen ? 'Hide criteria, non-goals & why' : `Criteria, non-goals & why${detailCount > 0 ? ` (${detailCount})` : ''}`}
      </Txt>
    </Pressable>
    {detailsOpen && (
      <View style={{ gap: 6, paddingTop: 2 }}>
        <TextList card={card} id="done_criteria" isFirst />
        <QuietList card={card} id="non_goals" addLabel="Add what is not being done" />
        <QuietList card={card} id="why" addLabel="Add why" />
      </View>
    )}
  </View>;
}

function Decisions({ card }: { card: Card }): ReactElement {
  return <ItemList list={listOf(card, 'decisions')} row={(item, marks) => (
    <ItemLine
      lead={dateLead(text(item, 'decided_on'))}
      text={<Txt isBold={false}>{text(item, 'decision')}</Txt>}
      details={[<Txt key="r" size="small" tone="muted" lines={2} style={{ marginTop: 2 }}>{text(item, 'reason')}</Txt>]}
      marks={marks}
    />
  )} />;
}

function Hypotheses({ card }: { card: Card }): ReactElement {
  const isNarrow = useLayout() !== 'desktop';
  return <ItemList list={listOf(card, 'hypotheses')} row={(item, marks) => {
    const status = text(item, 'status');
    const lead = <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 0 }}>
      <Txt isBold style={{ width: 24 }}>H{item.seq}</Txt><ToneChip label={status} tone={STATUS_TONES[status]} />
    </View>;
    const evidence = item.content.strongest_evidence;
    const details = [`Metric · ${text(item, 'metric')}`, ...(evidence === null ? [] : [`Strongest evidence · ${String(evidence)}`])];
    if (isNarrow) return <ItemLine text={<View style={{ gap: 3 }}>{lead}<Txt>{text(item, 'statement')}</Txt></View>} details={details} marks={marks} />;
    return <ItemLine lead={<View style={{ width: 104 }}>{lead}</View>} text={text(item, 'statement')} details={details} marks={marks} />;
  }} />;
}

function Experiments({ card }: { card: Card }): ReactElement {
  const { colors } = useBase().theme;
  const isNarrow = useLayout() !== 'desktop';
  // A run says how far it is from the baseline, unless it is the baseline or was measured another way.
  const row = (lead: (item: Item) => ReactNode, isMeasured: boolean, isRecent = false) => (item: Item, marks: ReactNode): ReactNode => {
    const unit = item.content.unit;
    const delta = isMeasured ? item.delta_from_baseline ?? null : null;
    // A percentage sits on its number; any other unit after a space.
    const value = <Txt isBold style={{ textAlign: isNarrow ? 'left' : 'right' }}>
      {String(item.content.value)}{unit === null ? '' : unit === '%' ? '%' : ' ' + String(unit)}
      {delta !== null && <Txt tone="muted"> ({delta >= 0 ? '+' : ''}{delta})</Txt>}
    </Txt>;
    const ranOn = typeof item.content.ran_on === 'string' ? item.content.ran_on : null;
    const change = <View>
      <Txt>{text(item, 'change')}</Txt>
      <Txt size="small" tone="muted">{text(item, 'metric')}{!isRecent && ranOn !== null ? ' · ' + monthDay(ranOn, 'en') : ''}</Txt>
    </View>;
    const conclusion = <Txt size="row" tone="muted">{text(item, 'conclusion')}</Txt>;
    return isNarrow
      ? <AlignedRow columns={RUN_COLUMNS_NARROW} gap={10} style={{ paddingVertical: 5 }}>{lead(item)}<View style={{ gap: 2 }}>{change}{value}{conclusion}</View>{marksCell(marks)}</AlignedRow>
      : <AlignedRow columns={RUN_COLUMNS} gap={12} style={{ paddingVertical: 5 }}>{lead(item)}{change}{value}{conclusion}{marksCell(marks)}</AlignedRow>;
  };
  // Rows of a table: a line between each, none above the first.
  const ruled = (isFirst: boolean) => (rows: ReactNode[]): ReactNode =>
    rows.map((each, index) => <View key={index} style={{ borderTopWidth: isFirst && index === 0 ? 0 : 1, borderColor: colors.border }}>{each}</View>);
  const tag = (label: string, tone: Tone) => (): ReactNode => <View style={{ alignItems: 'flex-start' }}><ToneChip label={label} tone={tone} /></View>;
  return <>
    <ItemList list={listOf(card, 'baseline')} row={row(tag('baseline', 'muted'), false)} wrap={ruled(true)} empty={null} addLabel="Add the baseline" />
    <ItemList list={listOf(card, 'best')} row={row(tag('best', 'success'), true)} wrap={ruled(false)} empty={null} addLabel="Add the best run" />
    <ItemList list={listOf(card, 'recent')} row={row((item) => dateLead(typeof item.content.ran_on === 'string' ? item.content.ran_on : item.created_at), true, true)} wrap={ruled(false)} empty={null} addLabel="Add a run" />
  </>;
}

function Options({ card }: { card: Card }): ReactElement {
  const { colors } = useBase().theme;
  const now = useNow();
  const { wrap, cell } = useCells(10);
  const { stored } = useCard();
  const [choice] = listOf(card, 'choice').shown;
  const options = listOf(card, 'options');
  // The chosen option may sit below the line, where only the module's read has it.
  const chosen = choice && [...options.shown, ...(stored?.find((list) => list.id === 'options')?.active ?? [])].find((option) => option.id === choice.content.chosen);
  const reasons = (item: Item, field: 'pros' | 'cons'): ReactNode => (item.content[field] as string[]).map((reason) => <View key={field + reason} style={{ flexDirection: 'row', gap: 6, marginTop: 2 }}>
    <Txt size="row" tone={field === 'pros' ? 'success' : 'danger'} isBold style={{ width: 8 }}>{field === 'pros' ? '+' : '−'}</Txt><Txt size="row" style={{ flex: 1 }}>{reason}</Txt>
  </View>);
  return <>
    <ItemList list={listOf(card, 'deadline')} empty={null} addLabel="Add a date to decide by" row={(item, marks) => <ItemLine marks={marks}
      lead={<View style={{ marginTop: 1 }}><ToneChip label={choice ? 'decided' : 'undecided'} tone={choice ? 'success' : 'warning'} /></View>}
      text={`Decide by ${monthDay(text(item, 'due'), 'en')} · ${fromToday(text(item, 'due'), now)}`} />} />
    <ItemList list={listOf(card, 'choice')} empty={null} addLabel="Record the decision" row={(item, marks) => <ItemLine marks={marks}
      text={<Txt isBold>Chose {chosen ? headlineOf(card, 'options', chosen.content) : 'an option no longer shown'}</Txt>} details={[text(item, 'reason')]} />} />
    <View style={{ marginTop: 8 }}>
      <ItemList list={options} wrap={wrap} cell={cell} addLabel="Add an option" row={(item, marks) => {
        const isChosen = item.id === chosen?.id;
        return <View style={{ borderWidth: isChosen ? 2 : 1, borderColor: isChosen ? colors.accent : colors.border, borderRadius: 7, backgroundColor: colors.surface0, padding: isChosen ? 7 : 8, marginBottom: 2 }}>
          <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 6, marginBottom: 2 }}>
            <Txt isBold style={{ flex: 1 }}>{text(item, 'title')}</Txt>{marks}
          </View>
          {isChosen && <View style={{ alignItems: 'flex-start', marginBottom: 2 }}><ToneChip label="chosen" tone="accent" /></View>}
          {reasons(item, 'pros')}{reasons(item, 'cons')}
        </View>;
      }} />
    </View>
    <TextList card={card} id="criteria" />
  </>;
}

function Pipeline({ card }: { card: Card }): ReactElement {
  const { colors } = useBase().theme;
  const now = useNow();
  const isNarrow = useLayout() !== 'desktop';
  const { wrap, cell } = useCells(6);
  const stages = listOf(card, 'stages');
  // The bars compare the stages with one another, so they are scaled to the fullest.
  const most = Math.max(1, ...stages.shown.map((stage) => Number(stage.content.count)));
  return <>
    <ItemList list={stages} wrap={wrap} cell={cell} addLabel="Add a stage" row={(item, marks) => {
      const count = Number(item.content.count);
      const bar = <View style={{ height: 4, borderRadius: 2, backgroundColor: colors.border, overflow: 'hidden', flex: isNarrow ? 1 : undefined, marginTop: isNarrow ? 0 : 4 }}>
        <View style={{ width: `${Math.round((count / most) * 100)}%`, height: '100%', backgroundColor: colors.foregroundMuted }} />
      </View>;
      const name = <Txt size="small" tone="muted" lines={1} style={{ flex: 1 }}>{text(item, 'name')}</Txt>;
      // A stage where items end (won, lost) is drawn open: it is not part of what is in flight.
      const isEnd = item.content.terminal === true;
      if (isNarrow) return <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 3 }}>
        <View style={{ width: 96, flexDirection: 'row' }}>{name}</View><Txt isBold style={{ width: 28, textAlign: 'right' }}>{count}</Txt>{bar}{marks}
      </View>;
      return <View style={{ borderWidth: 1, borderStyle: isEnd ? 'dashed' : 'solid', borderColor: colors.border, borderRadius: 7, backgroundColor: isEnd ? 'transparent' : colors.surface0, paddingVertical: 7, paddingHorizontal: 9 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>{name}{marks}</View>
        <Txt size="title" isBold>{count}</Txt>{bar}
      </View>;
    }} />
    <ListHeading>{listOf(card, 'stuck').label}</ListHeading>
    <ItemList list={listOf(card, 'stuck')} row={(item, marks) => <ItemLine marks={marks} text={<View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: 6 }}>
      <Txt>{text(item, 'item')}</Txt><ToneChip label={text(item, 'stage')} /><Txt size="small" tone="warning">stopped {counted(-daysUntil(text(item, 'since'), new Date(now)), 'day', 'en')}</Txt>
    </View>} />} />
  </>;
}

function Readiness({ card }: { card: Card }): ReactElement {
  const now = useNow();
  const isNarrow = useLayout() !== 'desktop';
  return <>
    <ItemList list={listOf(card, 'checks')} addLabel="Add a check" row={(item, marks) => {
      const chip = <View style={{ alignItems: 'flex-start', marginTop: 1 }}><ToneChip label={item.content.passing === true ? 'pass' : 'fail'} tone={item.content.passing === true ? 'success' : 'danger'} /></View>;
      const verified = <Txt size="small" tone="muted" style={{ textAlign: isNarrow ? 'left' : 'right' }}>verified {agoPhrase(text(item, 'verified_at'), now)}</Txt>;
      return isNarrow
        ? <AlignedRow columns={CHECK_COLUMNS_NARROW} gap={10} style={{ paddingVertical: 4 }}>{chip}<View><Txt>{text(item, 'name')}</Txt>{verified}</View>{marksCell(marks)}</AlignedRow>
        : <AlignedRow columns={CHECK_COLUMNS} gap={10} style={{ paddingVertical: 4 }}>{chip}<Txt>{text(item, 'name')}</Txt>{verified}{marksCell(marks)}</AlignedRow>;
    }} />
    <ListHeading>{listOf(card, 'incidents').label}</ListHeading>
    <ItemList list={listOf(card, 'incidents')} row={(item, marks) => <ItemLine lead={dateLead(text(item, 'on'))} text={text(item, 'summary')} marks={marks} />} />
  </>;
}

function Cadence({ card }: { card: Card }): ReactElement {
  const now = useNow();
  const fact = (label: string, value: ReactNode): ReactNode => <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 2 }}>
    <Txt tone="muted" style={{ width: 96 }}>{label}</Txt><View style={{ flex: 1, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>{value}</View>
  </View>;
  const day = (date: string): string => `${weekday(date, 'en').slice(0, 3)} ${monthDay(date, 'en')}`;
  const checklist = listOf(card, 'checklist');
  return <>
    <ItemList list={listOf(card, 'schedule')} addLabel="Add the schedule" row={(item, marks) => <ItemLine marks={marks} text={<View>
      {fact('Period', <Txt>{text(item, 'period')}</Txt>)}
      {fact('Next due', <Txt>{day(text(item, 'next_due'))} · {fromToday(text(item, 'next_due'), now)}</Txt>)}
    </View>} />} />
    <ItemList list={listOf(card, 'last_delivery')} empty={null} addLabel="Add the last delivery" row={(item, marks) => <ItemLine marks={marks} details={item.content.note === null ? [] : [String(item.content.note)]}
      text={fact('Last delivery', <><Txt>{day(text(item, 'delivered_on'))}</Txt><ToneChip label={item.content.on_time === true ? 'on time' : 'late'} tone={item.content.on_time === true ? 'success' : 'danger'} /></>)} />} />
    <ListHeading>{checklist.label}</ListHeading>
    <ItemList list={checklist} row={textRow} />
    {checklist.done > 0 && <Txt size="small" tone="muted" style={{ marginTop: 4 }}>{checklist.done} done, in History.</Txt>}
  </>;
}

/** The card body of each module that holds items; Status and Sessions are drawn by the page. */
export const MODULE_BODIES: Partial<Record<ModuleId, ComponentType<{ card: Card }>>> = {
  now_next: NowNext, goal: Goal, decisions: Decisions, hypotheses: Hypotheses, experiments: Experiments, options: Options, pipeline: Pipeline, readiness: Readiness,
  cadence: Cadence, path: PathCard,
};
