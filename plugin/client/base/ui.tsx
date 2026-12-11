import type { PluginTheme } from '@getpaseo/plugin';
import type { UseQueryResult } from '@tanstack/react-query';
import { Children, createContext, useContext, useEffect, useRef, useState, type ReactElement, type ReactNode, type RefObject } from 'react';
import { Modal, Platform, Pressable, ScrollView, Text, View, type TextStyle, type ViewStyle } from 'react-native';

import { TEMPLATES, type TemplateId } from '../../../src/domain/modules/templates.ts';
import type { Priority } from '../../../src/shared/vocab.ts';

import { recordRoute } from './address.ts';
import { useBase } from './data.ts';
import {
  computeFloatingThumb, layoutFor, scrollTopForThumbDelta, scrollTopForTrackPress,
  type FloatingThumbGeometry, type Layout,
} from './layout.ts';

// Shared visual primitives and layout shell. Every standalone dashboard screen shares `Screen` + `HeaderBar`
// so header height, alignment, padding, and Paseo-scaled typography stay completely uniform across navigation.

const LayoutContext = createContext<Layout>('desktop');
const WidthContext = createContext<number>(1200);
const ScrollTargets = createContext<{ scroll: RefObject<ScrollView | null>; content: RefObject<View | null> } | null>(null);
const SCROLL_MARGIN = 48;
const FRAME_COLUMN_WIDTH = 760;
export const useLayout = (): Layout => useContext(LayoutContext);
export const useScreenWidth = (): number => useContext(WidthContext);

/** Scrolls its enclosing `Screen` or `Frame` to this element once when first laid out. */
export function ScrollTarget({ children }: { children: ReactNode }): ReactElement {
  const targets = useContext(ScrollTargets);
  const target = useRef<View>(null);
  const hasScrolled = useRef(false);
  return <View ref={target} collapsable={false} onLayout={() => {
    if (!targets || hasScrolled.current || !targets.content.current || !targets.scroll.current) return;
    hasScrolled.current = true;
    target.current!.measureLayout(targets.content.current, (_left, top) => targets.scroll.current?.scrollTo({ y: Math.max(0, top - SCROLL_MARGIN), animated: false }));
  }}>{children}</View>;
}

type ThemeWithTypography = PluginTheme & {
  typography?: { fontFamily?: { ui?: string; mono?: string }; fontSize?: { ui?: number; mono?: number } };
};
const DEFAULT_MONO = Platform.select({ ios: 'Menlo', android: 'monospace', default: 'ui-monospace, SFMono-Regular, Menlo, monospace' });

/** Reads Paseo's configured UI and mono font settings so every screen shares one consistent typography system. */
export function useUiFont(): { base: number; fontFamily?: string; monoBase: number; monoFontFamily?: string } {
  const theme = useBase().theme as ThemeWithTypography;
  const ui = theme.typography?.fontSize?.ui;
  const base = typeof ui === 'number' && Number.isFinite(ui) && ui > 0 ? ui : 14;
  const mono = theme.typography?.fontSize?.mono;
  const monoBase = typeof mono === 'number' && Number.isFinite(mono) && mono > 0 ? mono : Math.max(11, base - 1.5);
  const rawFamily = theme.typography?.fontFamily?.ui;
  const family = typeof rawFamily === 'string' && rawFamily.trim() !== '' ? rawFamily.trim() : undefined;
  // On web/Electron, leaving fontFamily undefined when Paseo omits it lets text inherit the exact host UI font.
  const fontFamily = Platform.OS === 'web'
    ? family
    : family && family !== 'system-ui' && !family.includes(',') ? family : undefined;
  const rawMono = theme.typography?.fontFamily?.mono;
  const monoFamily = typeof rawMono === 'string' && rawMono.trim() !== '' ? rawMono.trim() : undefined;
  const monoFontFamily = Platform.OS === 'web'
    ? monoFamily ?? DEFAULT_MONO
    : monoFamily && !monoFamily.includes(',') ? monoFamily : DEFAULT_MONO;
  return { base, fontFamily, monoBase, monoFontFamily };
}

type Tone = 'normal' | 'muted' | 'warning' | 'danger' | 'success' | 'accent' | 'onAccent';
function useToneColor(tone: Tone): string {
  const { colors } = useBase().theme;
  return {
    normal: colors.foreground, muted: colors.foregroundMuted, warning: colors.statusWarning, danger: colors.statusDanger,
    success: colors.statusSuccess, accent: colors.accent, onAccent: colors.accentForeground,
  }[tone];
}

// Relative offsets from Paseo's configured UI font size (default 14px).
const TEXT_SCALES = {
  title: { offset: 3, ratio: 1.32 },
  lead: { offset: 1.5, ratio: 1.38 },
  body: { offset: 0.5, ratio: 1.44 },
  row: { offset: 0, ratio: 1.46 },
  small: { offset: -1.5, ratio: 1.42 },
  label: { offset: -2, ratio: 1.4 },
  tiny: { offset: -2.5, ratio: 1.38 },
} as const;
type TextSize = keyof typeof TEXT_SCALES;

/** All text of the base screens. Scales with Paseo's UI font setting; numbers are tabular so columns align. */
export function Txt({ children, size = 'body', tone = 'normal', isBold = false, isStruck = false, lines, style }: {
  children: ReactNode; size?: TextSize; tone?: Tone; isBold?: boolean; isStruck?: boolean; lines?: number; style?: TextStyle;
}): ReactElement {
  const { base, fontFamily } = useUiFont();
  const scale = TEXT_SCALES[size];
  const fontSize = Math.max(10.5, base + scale.offset);
  const lineHeight = Math.round(fontSize * scale.ratio);
  return <Text numberOfLines={lines} style={[{
    color: useToneColor(tone), fontSize, lineHeight, fontFamily, fontWeight: isBold ? '600' : '400', fontVariant: ['tabular-nums'],
    textDecorationLine: isStruck ? 'line-through' : 'none',
  }, style]}>{children}</Text>;
}

const FLOATING_SCROLL_STYLE_ID = 'paseo-tm-floating-scroll-css';
const FLOATING_SCROLL_HIDE_DELAY_MS = 900;

type WebScrollHandle = ScrollView & {
  getScrollableNode?: () => HTMLElement | null;
  getInnerViewNode?: () => HTMLElement | null;
};

function ensureFloatingScrollCss(): void {
  if (Platform.OS !== 'web' || typeof document === 'undefined' || !document.head) return;
  if (document.getElementById(FLOATING_SCROLL_STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = FLOATING_SCROLL_STYLE_ID;
  style.textContent = [
    '[data-paseo-tm-scroll="1"] { scrollbar-width: none !important; -ms-overflow-style: none !important; }',
    '[data-paseo-tm-scroll="1"]::-webkit-scrollbar { display: none !important; width: 0 !important; height: 0 !important; }',
  ].join('\n');
  document.head.appendChild(style);
}

/**
 * ScrollView with a zero-gutter floating overlay scrollbar on web so appearing/disappearing scrollbars never
 * squeeze or reflow text, while remaining a standard native ScrollView on iOS/Android.
 */
export function FloatingScrollView({
  scrollRef,
  contentContainerStyle,
  children,
}: {
  scrollRef: RefObject<ScrollView | null>;
  contentContainerStyle?: ViewStyle;
  children: ReactNode;
}): ReactElement {
  const { colors } = useBase().theme;
  const trackRef = useRef<View>(null);
  const thumbRef = useRef<View>(null);
  const geometryRef = useRef<FloatingThumbGeometry | null>(null);
  const [hasOverflow, setHasOverflow] = useState(false);
  const [isScrolling, setScrolling] = useState(false);
  const [isHovered, setHovered] = useState(false);
  const [isDragging, setDragging] = useState(false);

  useEffect(() => {
    if (Platform.OS !== 'web' || typeof window === 'undefined') return;
    ensureFloatingScrollCss();

    const handle = scrollRef.current as unknown as WebScrollHandle | null;
    const scrollEl = handle?.getScrollableNode?.() ?? null;
    const innerEl = handle?.getInnerViewNode?.() ?? null;
    const trackEl = trackRef.current as unknown as HTMLElement | null;
    const thumbEl = thumbRef.current as unknown as HTMLElement | null;
    if (!scrollEl || !trackEl || !thumbEl) return;

    scrollEl.setAttribute('data-paseo-tm-scroll', '1');

    let hideTimer: ReturnType<typeof setTimeout> | null = null;
    let rafId: number | null = null;
    let dragState: { startY: number; startScrollTop: number } | null = null;

    const applyThumb = (): void => {
      const geom = computeFloatingThumb(scrollEl.clientHeight, scrollEl.scrollHeight, scrollEl.scrollTop);
      geometryRef.current = geom;
      if (geom) {
        thumbEl.style.height = `${geom.height}px`;
        thumbEl.style.transform = `translateY(${geom.top}px)`;
      } else {
        thumbEl.style.height = '0px';
        thumbEl.style.transform = 'translateY(0px)';
      }
      const nextOverflow = geom !== null;
      setHasOverflow((prev) => (prev === nextOverflow ? prev : nextOverflow));
    };

    const scheduleSync = (): void => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        applyThumb();
      });
    };

    const bumpScrollActivity = (): void => {
      if (!geometryRef.current) return;
      setScrolling(true);
      if (hideTimer !== null) clearTimeout(hideTimer);
      hideTimer = setTimeout(() => {
        hideTimer = null;
        setScrolling(false);
      }, FLOATING_SCROLL_HIDE_DELAY_MS);
    };

    const onScroll = (): void => {
      applyThumb();
      bumpScrollActivity();
    };

    const onPointerEnter = (): void => {
      applyThumb();
      setHovered(true);
    };
    const onPointerLeave = (): void => {
      setHovered(false);
    };

    const onPointerMove = (e: PointerEvent): void => {
      if (!dragState) return;
      const geom = geometryRef.current;
      if (!geom) return;
      scrollEl.scrollTop = scrollTopForThumbDelta(
        dragState.startScrollTop,
        e.clientY - dragState.startY,
        geom.maxScroll,
        geom.maxThumbTop,
      );
      applyThumb();
    };

    const endDrag = (): void => {
      if (!dragState) return;
      dragState = null;
      setDragging(false);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', endDrag);
      window.removeEventListener('pointercancel', endDrag);
    };

    const onPointerDown = (e: PointerEvent): void => {
      if (e.button !== 0) return;
      applyThumb();
      const geom = geometryRef.current;
      if (!geom) return;
      e.preventDefault();
      const rect = trackEl.getBoundingClientRect();
      const trackY = e.clientY - rect.top;
      const hitThumb = trackY >= geom.top && trackY <= geom.top + geom.height;
      if (!hitThumb) {
        scrollEl.scrollTop = scrollTopForTrackPress(trackY, geom);
        applyThumb();
      }
      dragState = { startY: e.clientY, startScrollTop: scrollEl.scrollTop };
      setDragging(true);
      window.addEventListener('pointermove', onPointerMove);
      window.addEventListener('pointerup', endDrag);
      window.addEventListener('pointercancel', endDrag);
    };

    const onTrackWheel = (e: WheelEvent): void => {
      if (!geometryRef.current) return;
      if (e.deltaY !== 0) {
        scrollEl.scrollTop += e.deltaY;
        e.preventDefault();
      }
    };

    applyThumb();
    scrollEl.addEventListener('scroll', onScroll, { passive: true });
    trackEl.addEventListener('pointerenter', onPointerEnter);
    trackEl.addEventListener('pointerleave', onPointerLeave);
    trackEl.addEventListener('pointerdown', onPointerDown);
    trackEl.addEventListener('wheel', onTrackWheel, { passive: false });

    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(scheduleSync) : null;
    observer?.observe(scrollEl);
    if (innerEl) observer?.observe(innerEl);

    return () => {
      endDrag();
      if (hideTimer !== null) clearTimeout(hideTimer);
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      scrollEl.removeEventListener('scroll', onScroll);
      trackEl.removeEventListener('pointerenter', onPointerEnter);
      trackEl.removeEventListener('pointerleave', onPointerLeave);
      trackEl.removeEventListener('pointerdown', onPointerDown);
      trackEl.removeEventListener('wheel', onTrackWheel);
      observer?.disconnect();
    };
  }, [scrollRef]);

  if (Platform.OS !== 'web') {
    return (
      <ScrollView ref={scrollRef} style={{ flex: 1 }} contentContainerStyle={contentContainerStyle}>
        {children}
      </ScrollView>
    );
  }

  const visible = hasOverflow && (isScrolling || isHovered || isDragging);
  const expanded = isHovered || isDragging;
  const thumbOpacity = !visible ? 0 : isDragging ? 0.78 : isHovered ? 0.56 : 0.36;

  return (
    <View style={{ flex: 1, minWidth: 0, minHeight: 0, position: 'relative' }}>
      <ScrollView
        ref={scrollRef}
        showsVerticalScrollIndicator={false}
        style={{ flex: 1, minWidth: 0, minHeight: 0 }}
        contentContainerStyle={contentContainerStyle}
      >
        {children}
      </ScrollView>
      <View
        ref={trackRef}
        style={{
          position: 'absolute',
          top: 0,
          right: 0,
          bottom: 0,
          width: 11,
          zIndex: 20,
          pointerEvents: hasOverflow ? 'auto' : 'none',
          ...({ cursor: isDragging ? 'grabbing' : 'default', userSelect: 'none' } as object),
        }}
      >
        <View
          ref={thumbRef}
          style={{
            position: 'absolute',
            top: 0,
            right: expanded ? 2 : 3,
            width: expanded ? 6 : 4,
            borderRadius: expanded ? 3 : 2,
            backgroundColor: colors.foregroundMuted,
            opacity: thumbOpacity,
            pointerEvents: 'none',
            ...({
              transition: isDragging
                ? 'width 120ms ease, right 120ms ease, opacity 120ms ease'
                : 'opacity 220ms ease, width 140ms ease, right 140ms ease',
              willChange: 'transform, opacity',
            } as object),
          }}
        />
      </View>
    </View>
  );
}

/**
 * The unified frame for every standalone dashboard screen: a consistent full-width header bar on top and a
 * left-aligned scrolling body under it. Measures itself and provides `useLayout`, `useScreenWidth`, and `ScrollTarget`.
 */
export function Screen({ bar, scrollResetKey, children }: { bar: ReactNode; scrollResetKey?: string | number; children: ReactNode }): ReactElement {
  const { theme: { colors }, layout: host } = useBase();
  const [width, setWidth] = useState<number>();
  const scroll = useRef<ScrollView>(null);
  const content = useRef<View>(null);
  const layout = width === undefined ? undefined : layoutFor(width, host.compact);
  const isNarrow = layout !== 'desktop';

  useEffect(() => {
    if (scrollResetKey === undefined) return;
    scroll.current?.scrollTo({ y: 0, animated: false });
  }, [scrollResetKey]);

  return <View
    onLayout={(event) => {
      const next = Math.round(event.nativeEvent.layout.width);
      setWidth((prev) => (prev === next ? prev : next));
    }}
    style={{ flex: 1, minWidth: 0, minHeight: 0, alignSelf: 'stretch', backgroundColor: colors.surface0 }}
  >
    {layout && width !== undefined && <LayoutContext.Provider value={layout}><WidthContext.Provider value={width}><ScrollTargets.Provider value={{ scroll, content }}>
      <View style={{
        flexDirection: 'row', alignItems: 'center', flexWrap: isNarrow ? 'wrap' : 'nowrap', columnGap: isNarrow ? 8 : 10, rowGap: 8,
        minHeight: isNarrow ? 48 : 56, paddingVertical: isNarrow ? 9 : 10, paddingHorizontal: isNarrow ? 14 : 24,
        backgroundColor: colors.surface1, borderBottomWidth: 1, borderColor: colors.border,
      }}>{bar}</View>
      <FloatingScrollView scrollRef={scroll} contentContainerStyle={{ paddingTop: isNarrow ? 14 : 20, paddingHorizontal: isNarrow ? 14 : 24, paddingBottom: isNarrow ? 24 : 36 }}>
        <View ref={content} collapsable={false}>{children}</View>
      </FloatingScrollView>
    </ScrollTargets.Provider></WidthContext.Provider></LayoutContext.Provider>}
  </View>;
}

/**
 * Compact side-panel frame used when a view sits beside Paseo's chat in the Explorer: `top` stays pinned
 * (or scrolls with the body on a phone when `scrollTopOnPhone` is set), the body scrolls, and `ScrollTarget`
 * scrolls into view once laid out. Standalone dashboard screens use `Screen` + `HeaderBar` instead.
 */
export function Frame({ top, subheader, scrollTopOnPhone = false, scrollResetKey, children }: {
  top: ReactNode;
  subheader?: ReactNode;
  scrollTopOnPhone?: boolean;
  scrollResetKey?: string | number;
  children: ReactNode;
}): ReactElement {
  const { theme: { colors }, layout: host } = useBase();
  const [width, setWidth] = useState<number>();
  const scroll = useRef<ScrollView>(null);
  const content = useRef<View>(null);
  const layout = width === undefined ? undefined : layoutFor(width, host.compact);
  const column = { width: '100%', maxWidth: FRAME_COLUMN_WIDTH, alignSelf: 'center', paddingHorizontal: layout === 'desktop' ? 16 : 12 } as const;
  const isScrollingTop = scrollTopOnPhone && layout === 'phone';

  useEffect(() => {
    if (scrollResetKey === undefined) return;
    scroll.current?.scrollTo({ y: 0, animated: false });
  }, [scrollResetKey]);

  const header = <View style={{ backgroundColor: colors.surface1, borderBottomWidth: 1, borderColor: colors.border }}><View style={column}>{top}</View></View>;
  const pinnedSubheader = subheader ? <View style={{ backgroundColor: colors.surface0, borderBottomWidth: 1, borderColor: colors.border }}><View style={column}>{subheader}</View></View> : null;
  return <View onLayout={(event) => {
    const next = Math.round(event.nativeEvent.layout.width);
    setWidth((prev) => (prev === next ? prev : next));
  }} style={{ flex: 1, minWidth: 0, minHeight: 0, alignSelf: 'stretch', backgroundColor: colors.surface0 }}>
    {layout && width !== undefined && <LayoutContext.Provider value={layout}><WidthContext.Provider value={width}><ScrollTargets.Provider value={{ scroll, content }}>
      {!isScrollingTop && header}
      {!isScrollingTop && pinnedSubheader}
      <FloatingScrollView scrollRef={scroll} contentContainerStyle={{ paddingTop: isScrollingTop ? 0 : 8, paddingBottom: 20 }}>
        <View ref={content} collapsable={false}>
          {isScrollingTop && header}
          {isScrollingTop && pinnedSubheader}
          <View style={column}>{children}</View>
        </View>
      </FloatingScrollView>
    </ScrollTargets.Provider></WidthContext.Provider></LayoutContext.Provider>}
  </View>;
}

/** Subtle vertical hairline separator inside the unified dashboard header bar. */
export function HeaderDivider(): ReactElement {
  const { colors } = useBase().theme;
  return <View style={{ width: 1, height: 16, backgroundColor: colors.border, flexShrink: 0 }} />;
}

/**
 * Unified top header bar shared across Home, Project, Unassigned, standalone Session Map, Record, and Weekly Review.
 * Keeps navigation back button, title typography (`size="title"`), inline metadata, and right-hand actions aligned
 * on the exact same baseline and left edge so screens never jump when navigating.
 */
export function HeaderBar({ back, leading, title, meta, right, below }: {
  back?: { label: string; onPress(): void };
  leading?: ReactNode;
  title: ReactNode;
  meta?: ReactNode;
  right?: ReactNode;
  below?: ReactNode;
}): ReactElement {
  const isNarrow = useLayout() !== 'desktop';
  const backButton = back && (
    <View style={{ marginLeft: -9, flexShrink: 0 }}>
      <Button
        kind="ghost"
        size="medium"
        label={`‹ ${back.label}`}
        accessibilityLabel={`Back to ${back.label}`}
        onPress={back.onPress}
      />
    </View>
  );
  const titleNode = typeof title === 'string'
    ? <Txt size="title" isBold lines={1} style={{ flexShrink: 1, minWidth: 0, letterSpacing: -0.2 }}>{title}</Txt>
    : title;

  if (isNarrow) {
    return <>
      {backButton ? backButton : <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexShrink: 1, minWidth: 0 }}>{leading}{titleNode}</View>}
      <Spacer />
      {right && <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 0 }}>{right}</View>}
      {backButton && (
        <View style={{ flexBasis: '100%', flexDirection: 'row', alignItems: 'center', gap: 8, minWidth: 0 }}>
          {leading}
          {titleNode}
        </View>
      )}
      {meta && <View style={{ flexBasis: '100%', flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>{meta}</View>}
      {below && <View style={{ flexBasis: '100%', flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>{below}</View>}
    </>;
  }

  return <>
    {backButton}
    {backButton && <HeaderDivider />}
    {leading}
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, flexShrink: 1, minWidth: 0 }}>
      {titleNode}
      {meta}
    </View>
    <Spacer />
    {right && <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 0 }}>{right}</View>}
  </>;
}

/** Pushes what follows it to the far end of a row. */
export function Spacer(): ReactElement {
  return <View style={{ flex: 1 }} />;
}

/** A read's value, or why there is none: still loading, the call failed, or the center is not running. */
export function Loaded<Value>({ query, children }: { query: UseQueryResult<{ value: Value } | { reason: string }>; children(value: Value): ReactNode }): ReactElement {
  const { openSettings } = useBase();
  if (query.isError) return <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
    <Txt tone="warning">{query.error.message}</Txt><LinkButton label="Retry" onPress={() => void query.refetch()} />
  </View>;
  if (!query.data) return <Txt tone="muted">Loading…</Txt>;
  if ('reason' in query.data) return <View style={{ gap: 6, alignItems: 'flex-start' }}>
    <Txt isBold>Center unavailable</Txt><Txt tone="muted">{query.data.reason}</Txt>
    <Button label="Open settings" kind="line" onPress={() => openSettings('collection')} />
  </View>;
  return <>{children(query.data.value)}</>;
}

export function Button({ label, onPress, kind = 'plain', size = 'medium', isDisabled = false, accessibilityLabel }: {
  label: string; onPress(): void; kind?: 'plain' | 'primary' | 'line' | 'ghost'; size?: 'small' | 'medium' | 'large'; isDisabled?: boolean; accessibilityLabel?: string;
}): ReactElement {
  const { colors } = useBase().theme;
  const [hovered, setHovered] = useState(false);
  const [paddingVertical, paddingHorizontal, text] = ({ small: [3, 8, 'small'], medium: [5, 11, 'row'], large: [7, 16, 'body'] } as const)[size];
  const borderColor = kind === 'primary'
    ? colors.accent
    : kind === 'ghost'
      ? 'transparent'
      : kind === 'line'
        ? (hovered ? colors.foregroundMuted : colors.border)
        : (hovered ? colors.border : colors.surface2);
  const backgroundColor = kind === 'primary'
    ? colors.accent
    : kind === 'ghost'
      ? (hovered ? colors.surface2 : 'transparent')
      : kind === 'line'
        ? (hovered ? colors.surface2 : 'transparent')
        : colors.surface2;
  const tone: Tone = kind === 'primary' ? 'onAccent' : kind === 'ghost' && !hovered ? 'muted' : 'normal';

  return <Pressable
    accessibilityRole="button"
    accessibilityLabel={accessibilityLabel}
    accessibilityState={{ disabled: isDisabled }}
    disabled={isDisabled}
    onPress={onPress}
    onHoverIn={() => setHovered(true)}
    onHoverOut={() => setHovered(false)}
    style={({ pressed }) => ({
      flexShrink: 0,
      borderRadius: 7,
      borderWidth: 1,
      paddingVertical: paddingVertical - 1,
      paddingHorizontal: paddingHorizontal - 1,
      opacity: isDisabled ? 0.45 : pressed ? 0.78 : 1,
      borderColor,
      backgroundColor,
    })}
  >
    <Txt size={text} tone={tone} isBold={kind === 'primary'} lines={1}>{label}</Txt>
  </Pressable>;
}

/** An action inside a line of text: Undo, Clear, Open project. */
export function LinkButton({ label, onPress, isDisabled = false, isUnderlined = true }: { label: string; onPress(): void; isDisabled?: boolean; isUnderlined?: boolean }): ReactElement {
  const [isHovered, setHovered] = useState(false);
  return <Pressable accessibilityRole="button" accessibilityState={{ disabled: isDisabled }} disabled={isDisabled} hitSlop={6} onPress={onPress}
    onHoverIn={() => setHovered(true)} onHoverOut={() => setHovered(false)} style={{ flexShrink: 0, opacity: isDisabled ? 0.45 : 1 }}>
    <Txt size="small" tone={isHovered ? 'normal' : 'muted'} style={{ textDecorationLine: isUnderlined ? 'underline' : 'none' }}>{label}</Txt>
  </Pressable>;
}

/** The title of a section or tier, with how many it holds and a word on what they are: "Focus 10 P0 and P1". */
export function SectionHeader({ title, count, note, trailing, isFirst = false }: { title: string; count?: number; note?: string; trailing?: ReactNode; isFirst?: boolean }): ReactElement {
  return <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', columnGap: 8, marginTop: isFirst ? 0 : 20, marginBottom: 8 }}>
    <Txt isBold>{title}</Txt>
    {count !== undefined && <Txt tone="muted">{count}</Txt>}
    {note !== undefined && <Txt size="small" tone="muted">{note}</Txt>}
    {trailing !== undefined && <><Spacer />{trailing}</>}
  </View>;
}

/** A bordered list: each child is one row, with a line between rows. */
export function Box({ children }: { children: ReactNode }): ReactElement {
  const { colors } = useBase().theme;
  return <View style={{ borderWidth: 1, borderColor: colors.border, borderRadius: 8, backgroundColor: colors.surface1, overflow: 'hidden' }}>
    {Children.toArray(children).map((row, index) => <View key={index} style={{ borderTopWidth: index === 0 ? 0 : 1, borderColor: colors.border }}>{row}</View>)}
  </View>;
}

/** The plain row of a `Box`: its children on one line. */
export function BoxRow({ children }: { children: ReactNode }): ReactElement {
  return <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 6, paddingHorizontal: 10, minHeight: 30 }}>{children}</View>;
}

/** A column of `AlignedRow`: a fixed width in points, or a share of what the fixed ones leave. */
export type Column = number | { flex: number };

/**
 * One row of a table: the nth child sits in the nth column, so rows given the same columns line up without a grid.
 * `align` is how cells sit across the row: text rows start at the top, one-line rows are centred.
 */
export function AlignedRow({ columns, children, gap = 14, align = 'flex-start', style }: {
  columns: readonly Column[]; children: ReactNode; gap?: number; align?: 'flex-start' | 'center' | 'baseline'; style?: ViewStyle;
}): ReactElement {
  return <View style={[{ flexDirection: 'row', alignItems: align, columnGap: gap }, style]}>
    {Children.map(children, (cell, index) => {
      const column = columns[index];
      return <View style={typeof column === 'number' ? { width: column, flexShrink: 0 } : { flex: column.flex, minWidth: 0 }}>{cell}</View>;
    })}
  </View>;
}

export type Health = 'needs_you' | 'moving' | 'quiet';
export const HEALTH_LABELS: Record<Health, string> = { needs_you: 'Needs you', moving: 'Moving', quiet: 'Quiet' };

/** The health of a project as a bar; the server computes which of the three it is. */
export function HealthBar({ health }: { health: Health }): ReactElement {
  const { colors } = useBase().theme;
  return <View accessibilityLabel={HEALTH_LABELS[health]} style={{
    width: 4, height: 14, borderRadius: 2, flexShrink: 0, backgroundColor: { needs_you: colors.statusWarning, moving: colors.accent, quiet: colors.border }[health],
  }} />;
}

/** The states of a session that are worth a mark, in Paseo's own order. A finished, seen session has none. */
export const SESSION_STATES = ['needs_input', 'failed', 'review', 'running'] as const;
export type SessionState = (typeof SESSION_STATES)[number];
export const SESSION_STATE_LABELS: Record<SessionState, string> = { needs_input: 'Needs input', failed: 'Failed', review: 'To review', running: 'Running' };
const SESSION_SHORT_LABELS: Record<SessionState, string> = { needs_input: 'input', failed: 'failed', review: 'review', running: 'running' };

/** A session state in the host's status-mark language: hollow amber ring, red dot, green dot, open blue ring. */
export function SessionMark({ state, count, showLabel = false }: { state: SessionState; count?: number; showLabel?: boolean }): ReactElement {
  const { colors } = useBase().theme;
  const mark: ViewStyle = {
    needs_input: { borderWidth: 2, borderColor: colors.statusWarning },
    failed: { backgroundColor: colors.statusDanger },
    review: { backgroundColor: colors.statusSuccess },
    running: { borderWidth: 2, borderColor: colors.accent, borderRightColor: colors.surface2 },
  }[state];
  const tone: Tone = ({ needs_input: 'warning', failed: 'danger', review: 'success', running: 'accent' } as const)[state];
  return <View accessibilityLabel={(count === undefined ? '' : count + ' ') + SESSION_STATE_LABELS[state].toLowerCase()} style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
    <View style={[{ width: 8, height: 8, borderRadius: 4 }, mark]} />
    {count !== undefined && <Txt size="small" tone={showLabel ? tone : 'normal'}>{showLabel ? `${count} ${SESSION_SHORT_LABELS[state]}` : count}</Txt>}
  </View>;
}

/** Session counts by state; a state with none is not drawn, and a dash stands for no session at all. */
export function SessionMarks({ counts, showLabels = false, hideEmpty = false }: { counts: Record<SessionState, number>; showLabels?: boolean; hideEmpty?: boolean }): ReactElement | null {
  const present = SESSION_STATES.filter((state) => counts[state] > 0);
  if (present.length === 0) return hideEmpty ? null : <Txt size="small" tone="muted">—</Txt>;
  return <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: showLabels ? 10 : 8 }}>
    {present.map((state) => <SessionMark key={state} state={state} count={counts[state]} showLabel={showLabels} />)}
  </View>;
}

/** The kind of a project. With `onPress` it filters by that kind, and `isSelected` marks the filter as on. */
export function TemplateLabel({ template, isSelected = false, onPress }: { template: TemplateId; isSelected?: boolean; onPress?(): void }): ReactElement {
  const { colors } = useBase().theme;
  const [isHovered, setHovered] = useState(false);
  const isLit = isSelected || isHovered;
  const label = <Txt size="tiny" tone={isLit ? 'normal' : 'muted'} lines={1}>{TEMPLATES[template].label}</Txt>;
  const box: ViewStyle = { flexShrink: 0, paddingHorizontal: 5, borderRadius: 4, borderWidth: 1, borderColor: isLit ? colors.foregroundMuted : colors.border };
  if (!onPress) return <View style={box}>{label}</View>;
  return <Pressable accessibilityRole="button" accessibilityLabel={'Filter by ' + TEMPLATES[template].label} accessibilityState={{ selected: isSelected }} hitSlop={4}
    onPress={onPress} onHoverIn={() => setHovered(true)} onHoverOut={() => setHovered(false)} style={box}>{label}</Pressable>;
}

export function PriorityTag({ priority }: { priority: Priority }): ReactElement {
  const { colors } = useBase().theme;
  return <View style={{ flexShrink: 0, paddingHorizontal: 5, borderRadius: 4, backgroundColor: colors.surface2 }}>
    <Txt size="label" tone={priority === 'P0' ? 'danger' : 'muted'} isBold>{priority}</Txt>
  </View>;
}

/** A status word in a small outlined chip: pass, fail, undecided, active. */
export function ToneChip({ label, tone = 'muted' }: { label: string; tone?: 'muted' | 'success' | 'danger' | 'warning' | 'accent' }): ReactElement {
  const { colors } = useBase().theme;
  const color = useToneColor(tone);
  return <View style={{ flexShrink: 0, paddingHorizontal: 5, borderRadius: 4, borderWidth: 1, borderColor: tone === 'muted' ? colors.border : color }}>
    <Txt size="tiny" tone={tone} lines={1}>{label}</Txt>
  </View>;
}

/** A filter that says how many it would leave: "Build 9". */
export function CountChip({ label, count, isSelected, onPress }: { label: string; count: number; isSelected: boolean; onPress(): void }): ReactElement {
  const { colors } = useBase().theme;
  return <Pressable accessibilityRole="button" accessibilityState={{ selected: isSelected }} onPress={onPress} style={{
    flexDirection: 'row', gap: 5, paddingVertical: 4, paddingHorizontal: 10, borderRadius: 6, borderWidth: 1,
    borderColor: isSelected ? colors.foregroundMuted : colors.border, backgroundColor: isSelected ? colors.surface2 : 'transparent',
  }}>
    <Txt size="small" tone={isSelected ? 'normal' : 'muted'} isBold={isSelected}>{label}</Txt>
    <Txt size="small" tone={isSelected ? 'normal' : 'muted'}>{count}</Txt>
  </Pressable>;
}

/** One choice out of a few, each with its count: the area switch. */
export function Segments<Value extends string>({ options, value, onChange }: {
  options: ReadonlyArray<{ value: Value; label: string; count: number }>; value: Value; onChange(value: Value): void;
}): ReactElement {
  const { colors } = useBase().theme;
  return <View accessibilityRole="tablist" style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 2, padding: 3, borderRadius: 8, backgroundColor: colors.surface2, maxWidth: '100%' }}>
    {options.map((option) => {
      const isSelected = option.value === value;
      return <Pressable key={option.value} accessibilityRole="tab" accessibilityState={{ selected: isSelected }} onPress={() => onChange(option.value)}
        style={{ flexDirection: 'row', gap: 5, paddingVertical: 4, paddingHorizontal: 11, borderRadius: 6, backgroundColor: isSelected ? colors.surface0 : 'transparent' }}>
        <Txt size="small" tone={isSelected ? 'normal' : 'muted'} isBold={isSelected} lines={1}>{option.label}</Txt>
        <Txt size="small" tone="muted">{option.count}</Txt>
      </Pressable>;
    })}
  </View>;
}

/** The user edited this field, so the model will not overwrite it. */
export function LockMark(): ReactElement {
  const { colors } = useBase().theme;
  return <View accessibilityLabel="Edited by you. The model will not overwrite it." style={{ width: 9, height: 11, flexShrink: 0 }}>
    <View style={{ position: 'absolute', left: 1.5, top: 0, width: 6, height: 6, borderWidth: 1.5, borderBottomWidth: 0, borderColor: colors.foregroundMuted, borderTopLeftRadius: 3, borderTopRightRadius: 3 }} />
    <View style={{ position: 'absolute', left: 0, top: 5, width: 9, height: 6, borderRadius: 1.5, backgroundColor: colors.foregroundMuted }} />
  </View>;
}

/** How many sources an item rests on. Pressing it opens the list (`SourceList`) under the item. */
export function SourceChip({ count, isOpen, onPress }: { count: number; isOpen: boolean; onPress(): void }): ReactElement {
  const { colors } = useBase().theme;
  const [isHovered, setHovered] = useState(false);
  const isLit = isOpen || isHovered;
  return <Pressable accessibilityRole="button" accessibilityLabel={count === 1 ? '1 source' : count + ' sources'} accessibilityState={{ expanded: isOpen }} hitSlop={6}
    onPress={onPress} onHoverIn={() => setHovered(true)} onHoverOut={() => setHovered(false)}
    style={{ flexShrink: 0, minWidth: 18, alignItems: 'center', paddingHorizontal: 5, borderRadius: 4, borderWidth: 1, borderColor: isLit ? colors.foregroundMuted : colors.border }}>
    <Txt size="tiny" tone={isLit ? 'normal' : 'muted'}>{count}</Txt>
  </Pressable>;
}

/**
 * Every source of an item, one per line; each opens in the record viewer. `label` is what to call an address; without
 * one the address itself is shown, as is an address that opens nowhere.
 */
export function SourceList({ addresses, label = (address) => address }: { addresses: readonly string[]; label?(address: string): string }): ReactElement {
  const { openScreen, theme: { colors } } = useBase();
  return <View style={{ alignItems: 'flex-start', marginBottom: 6, paddingVertical: 5, paddingHorizontal: 10, borderLeftWidth: 2, borderColor: colors.border }}>
    {addresses.map((address) => {
      const route = recordRoute(address);
      return route ? <LinkButton key={address} label={label(address)} onPress={() => openScreen(route)} /> : <Txt key={address} size="small" tone="muted">{label(address)}</Txt>;
    })}
  </View>;
}

/** The fold line of a list: how many items sit below it, and what can be done to them. */
export function Fold({ count, isOpen, onToggle, trailing }: { count: number; isOpen: boolean; onToggle(): void; trailing?: ReactNode }): ReactElement {
  const { colors } = useBase().theme;
  return <View style={{ marginTop: 6 }}>
    <View style={{ height: 0, borderTopWidth: 1, borderStyle: 'dashed', borderColor: colors.border }} />
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, paddingTop: 6 }}>
      <Pressable accessibilityRole="button" accessibilityState={{ expanded: isOpen }} hitSlop={6} onPress={onToggle}>
        <Txt size="small" tone="muted">{isOpen ? '▾' : '▸'} {count} more</Txt>
      </Pressable>
      <Spacer />
      {trailing}
    </View>
  </View>;
}

/** What just happened, where it happened, with the way back. */
export function UndoNotice({ text, onUndo, isDisabled = false }: { text: string; onUndo(): void; isDisabled?: boolean }): ReactElement {
  return <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8, paddingVertical: 4 }}>
    <Txt size="small" tone="muted">{text}</Txt>
    <LinkButton label="Undo" onPress={onUndo} isDisabled={isDisabled} />
  </View>;
}

export type MenuItem = { label: string; onPress(): void; isDestructive?: boolean };
const MENU_WIDTH = 180;

/**
 * A list of actions over the page. `at` is the window point its top right corner goes to (`undefined`: closed); on a
 * phone it is a sheet at the bottom whatever the point, since a long press has no corner to hang from.
 */
export function Menu({ at, items, onClose }: { at: { x: number; y: number } | undefined; items: readonly MenuItem[]; onClose(): void }): ReactElement {
  const { colors } = useBase().theme;
  const isSheet = useLayout() === 'phone';
  return <Modal transparent visible={at !== undefined} animationType={isSheet ? 'slide' : 'none'} onRequestClose={onClose}>
    <Pressable accessibilityLabel="Close menu" onPress={onClose} style={{ flex: 1 }}>
      {isSheet && <View style={{ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, backgroundColor: colors.surface0, opacity: 0.6 }} />}
      {at && <View accessibilityRole="menu" style={[
        { position: 'absolute', padding: 4, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 },
        isSheet ? { left: 0, right: 0, bottom: 0, borderTopLeftRadius: 12, borderTopRightRadius: 12, paddingBottom: 20 } : { top: at.y, left: Math.max(4, at.x - MENU_WIDTH), width: MENU_WIDTH, borderRadius: 8 },
      ]}>
        {items.map((item) => <Pressable key={item.label} accessibilityRole="menuitem" onPress={() => { onClose(); item.onPress(); }}
          style={({ pressed }) => ({ paddingVertical: isSheet ? 12 : 6, paddingHorizontal: 10, borderRadius: 5, backgroundColor: pressed ? colors.surface2 : 'transparent' })}>
          <Txt tone={item.isDestructive ? 'danger' : 'normal'}>{item.label}</Txt>
        </Pressable>)}
      </View>}
    </Pressable>
  </Modal>;
}

/** A button that opens a `Menu` under itself. */
export function MenuButton({ label, accessibilityLabel, items }: { label: string; accessibilityLabel?: string; items: readonly MenuItem[] }): ReactElement {
  const trigger = useRef<View>(null);
  const [at, setAt] = useState<{ x: number; y: number }>();
  return <View ref={trigger} collapsable={false}>
    <Button label={label} accessibilityLabel={accessibilityLabel} onPress={() => trigger.current!.measureInWindow((x, y, width, height) => setAt({ x: x + width, y: y + height + 4 }))} />
    <Menu at={at} items={items} onClose={() => setAt(undefined)} />
  </View>;
}

/**
 * A row whose secondary actions stay out of sight until it is pointed at: `children` is told whether it is. Where
 * there is no pointer, give `onLongPress` and open a `Menu` with the same actions.
 */
export function HoverRow({ children, onPress, onLongPress, style }: {
  children(isHovered: boolean): ReactNode; onPress?(): void; onLongPress?(point: { x: number; y: number }): void; style?: ViewStyle;
}): ReactElement {
  const [isHovered, setHovered] = useState(false);
  return <Pressable onPress={onPress} onHoverIn={() => setHovered(true)} onHoverOut={() => setHovered(false)}
    onLongPress={onLongPress && ((event) => onLongPress({ x: event.nativeEvent.pageX, y: event.nativeEvent.pageY }))} style={style}>
    {children(isHovered)}
  </Pressable>;
}
