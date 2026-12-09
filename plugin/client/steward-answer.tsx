import { Icon } from '@getpaseo/plugin/client/ui';
import { useRpc, type PluginClientContext } from '@getpaseo/plugin/client';
import { useQueries } from '@tanstack/react-query';
import { Fragment, useMemo, useState, type ReactElement, type ReactNode } from 'react';
import { Platform, Pressable, Text, View, type TextStyle } from 'react-native';

import { boardCitationLabels } from '../shared/base.ts';
import { useBase } from './base/data.ts';
import { queryKeys } from './center-state.ts';
import { answerSections, parseStewardAnswer, rawCitation, type AnswerBlock, type Inline } from './steward-answer-model.ts';
import type { Citation } from './steward-citations.ts';
import { StewardTable } from './steward-table.tsx';
import { StewardSources } from './steward-sources.tsx';

type OpenScreen = PluginClientContext['openScreen'];
const mono = Platform.OS === 'ios' ? 'Menlo' : 'monospace';

export function StewardAction({ label, onPress, selected = false, disabled = false, primary = false }: {
  primary?: boolean; disabled?: boolean; label: string; onPress(): void; selected?: boolean;
}): ReactElement {
  const { theme: { colors } } = useBase();
  return <Pressable accessibilityRole="button" accessibilityState={{ selected, disabled }} disabled={disabled} onPress={onPress}
    style={({ pressed }) => ({
      opacity: disabled ? 0.45 : pressed ? 0.75 : 1, maxWidth: '100%', alignSelf: 'flex-start', borderRadius: 6,
      paddingHorizontal: 10, paddingVertical: 9, backgroundColor: selected || primary ? colors.accent : colors.surface2,
    })}>
    <Text style={{ color: selected || primary ? colors.accentForeground : colors.foreground, fontSize: 14 }}>{label}</Text>
  </Pressable>;
}

function StewardCard({ children }: { children: ReactNode }): ReactElement {
  const { theme: { colors } } = useBase();
  return <View style={{ gap: 6, padding: 14, borderWidth: 1, borderColor: colors.border, borderRadius: 9, backgroundColor: colors.surface1 }}>{children}</View>;
}

export function StewardAnswer({ text, openScreen, selectedSection, onSelectSection }: {
  text: string;
  openScreen: OpenScreen;
  selectedSection?: number;
  onSelectSection?(index: number): void;
}) {
  const { host, theme: { colors } } = useBase();
  const [original, setOriginal] = useState(false);
  const model = useMemo(() => parseStewardAnswer(text), [text]);
  const document = useMemo(() => answerSections(model.blocks), [model]);
  const [localSelected, setLocalSelected] = useState(0);
  const selected = selectedSection ?? localSelected;
  const select = (index: number) => {
    setLocalSelected(index);
    onSelectSection?.(index);
  };
  const [wide, setWide] = useState(false);
  const read = useRpc(boardCitationLabels);
  const titles = useQueries({ queries: model.batches.map(refs => ({
    queryKey: queryKeys.base(host.id, 'citation.labels', { refs }),
    queryFn: () => read({ refs }), staleTime: 60_000, retry: false, enabled: !original,
  })) });
  const labels: Record<string, string> = { ...model.namedLabels };
  for (const { data } of titles) if (data && 'value' in data) Object.assign(labels, data.value);

  const body: TextStyle = { color: colors.foreground, fontSize: 15, lineHeight: 22 };
  const caption: TextStyle = { color: colors.foregroundMuted, fontSize: 12, lineHeight: 18, fontWeight: '500' };
  const sourceLabel = (citation: Citation) => rawCitation(citation) ? labels[citation.address] || citation.text : citation.text;
  const rich = (parts: Inline, style?: TextStyle, header = false, lines?: number) =>
    <Text numberOfLines={lines} accessibilityRole={header ? 'header' : undefined} style={[body, style]}>{parts.map((part, i) => {
      const font: TextStyle | undefined = part.style === 'strong' ? { fontWeight: '700' }
        : part.style === 'italic' ? { fontStyle: 'italic' }
          : part.style === 'code' ? { fontFamily: mono }
            : undefined;
      if (!part.citation) return font ? <Text key={i} style={font}>{part.text}</Text> : part.text;
      const citation = part.citation;
      const label = sourceLabel(citation);
      // Old answers often repeat an entire task description inside a parenthetical citation.
      const display = rawCitation(citation) && label.length > 54 ? [...label].slice(0, 51).join('').trimEnd() + '…' : label;
      return <Text key={i} accessibilityRole="link" accessibilityLabel={label} accessibilityHint={citation.address}
        style={[font, { color: colors.accent, textDecorationLine: 'underline' }]} onPress={() => openScreen(citation.route)}>{display}</Text>;
    })}</Text>;

  function blockView(block: AnswerBlock) {
    switch (block.kind) {
      case 'heading': return rich(block.text, { fontWeight: '600', fontSize: block.depth <= 2 ? 18 : 16, lineHeight: 25, marginTop: 4 }, true);
      case 'paragraph': return rich(block.text);
      case 'list': return <View style={{ flexDirection: 'row', gap: 8, paddingLeft: Math.min(28, block.indent * 4) }}>
        <Text style={body}>{block.marker}</Text><View style={{ flex: 1, minWidth: 0 }}>{rich(block.text)}</View>
      </View>;
      case 'divider': return <View style={{ height: 1, backgroundColor: colors.border }} />;
      case 'code': return <View style={{ backgroundColor: colors.surface2, padding: 10, borderRadius: 6, gap: 3 }}>
        {!!block.language && <Text style={caption}>{block.language}</Text>}
        <Text selectable style={[body, { fontFamily: mono, fontSize: 13 }]}>{block.text}</Text>
      </View>;
      case 'table': return <StewardTable table={block} wide={wide} rich={rich} sourceLabel={sourceLabel} open={c => openScreen(c.route)} />;
      case 'flow': {
        const horizontal = wide && block.steps.length <= 4;
        return <View style={{ flexDirection: horizontal ? 'row' : 'column', alignItems: horizontal ? 'center' : 'stretch', gap: 4 }}>
          {block.steps.map((step, i) => <Fragment key={i}>
            {i > 0 && <View style={{ alignSelf: 'center' }}><Icon name={horizontal ? 'ArrowRight' : 'ArrowDown'} size={16} color={colors.foregroundMuted} /></View>}
            <Pressable accessibilityRole="link" accessibilityLabel={sourceLabel(step)} accessibilityHint={step.address}
              onPress={() => openScreen(step.route)} style={({ pressed }) => ({ flex: horizontal ? 1 : undefined, minWidth: 0, flexDirection: 'row',
                alignItems: 'center', gap: 10, paddingHorizontal: 14, minHeight: 48, paddingVertical: 8, borderRadius: 9,
                borderWidth: 1, borderColor: colors.border, backgroundColor: pressed ? colors.surface2 : colors.surface1 })}>
              <Icon name="GitBranch" size={16} color={colors.accent} />
              <Text style={[body, { flex: 1, color: colors.foreground, fontWeight: '600' }]}>{sourceLabel(step)}</Text>
              <Icon name="ChevronRight" size={14} color={colors.foregroundMuted} />
            </Pressable>
          </Fragment>)}
        </View>;
      }
      case 'chart': {
        const largest = block.bars.reduce((max, bar) => Math.max(max, bar.count), 0);
        const scale = largest > 0 ? largest : 1;
        return <StewardCard>{block.bars.map(({ source, count, display }, i) => {
          const shown = display ?? String(count);
          return <Pressable key={i} accessibilityRole="link" accessibilityLabel={sourceLabel(source) + ', ' + shown} accessibilityHint={source.address}
            onPress={() => openScreen(source.route)} style={({ pressed }) => ({ gap: 5, paddingVertical: 6, opacity: pressed ? 0.75 : 1 })}>
            <View style={{ flexDirection: 'row', gap: 12, justifyContent: 'space-between' }}>
              <Text style={[body, { color: colors.accent, flexShrink: 1 }]}>{sourceLabel(source)}</Text>
              <Text style={[body, { fontVariant: ['tabular-nums'], fontWeight: '600' }]}>{shown}</Text>
            </View>
            <View style={{ height: 5, borderRadius: 3, backgroundColor: colors.surface2, overflow: 'hidden' }}>
              <View style={{ height: '100%', width: `${100 * count / scale}%`, backgroundColor: colors.accent }} />
            </View>
          </Pressable>;
        })}</StewardCard>;
      }
    }
  }

  const formatted = model.references.length > 0 || model.blocks.some(block => block.kind !== 'paragraph' || block.text.some(span => span.style));
  const sources = <StewardSources references={model.references} labels={labels} openScreen={openScreen} />;
  const renderBlocks = (blocks: AnswerBlock[]) => blocks.map((block, i) => <Fragment key={i}>{blockView(block)}</Fragment>);
  const current = document && Math.min(selected, document.sections.length - 1);
  return <View onLayout={e => setWide(e.nativeEvent.layout.width >= 760)} style={{ gap: 12, minWidth: 0, width: '100%', maxWidth: 1120 }}>
    {original ? <Text selectable style={[body, { fontFamily: mono, fontSize: 13 }]}>{text}</Text>
      : document && current !== undefined ? <>
        {document.intro.length > 0 && <View style={{ borderLeftWidth: 3, borderLeftColor: colors.accent,
          paddingLeft: 14, paddingVertical: 3, gap: 8 }}>{renderBlocks(document.intro)}</View>}
        {sources}
        <View accessibilityRole="tablist" style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 3,
          alignSelf: 'flex-start', maxWidth: '100%', padding: 3, borderRadius: 9, backgroundColor: colors.surface2 }}>
          {document.sections.map((section, i) => <Pressable key={i} accessibilityRole="tab" accessibilityLabel={section.title}
            accessibilityState={{ selected: i === current }} onPress={() => select(i)}
            style={({ pressed }) => ({ maxWidth: '100%', minHeight: 36, paddingHorizontal: wide ? 13 : 9, paddingVertical: 6,
              justifyContent: 'center', borderRadius: 6, backgroundColor: i === current || pressed ? colors.surface1 : colors.surface2 })}>
            <Text style={{ fontSize: wide ? 14 : 13, fontWeight: i === current ? '600' : '400',
              color: i === current ? colors.foreground : colors.foregroundMuted }}>{section.title}</Text>
          </Pressable>)}
        </View>
        <View key={current} style={{ gap: 10 }}>{renderBlocks(document.sections[current].blocks)}</View>
      </> : model.blocks.map((block, i) => <Fragment key={i}>
        {i === 0 && block.kind !== 'paragraph' && sources}{blockView(block)}{i === 0 && block.kind === 'paragraph' && sources}
      </Fragment>)}
    {formatted && <StewardAction label={original ? 'Show formatted answer' : 'Show original text'} onPress={() => setOriginal(!original)} />}
  </View>;
}
