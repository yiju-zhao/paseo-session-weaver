import { icons } from 'lucide-react';
import type { ReactElement, ReactNode } from 'react';
import { Modal as NativeModal, Pressable, Text, View } from 'react-native';

// Stands in for `@getpaseo/plugin/client/ui`, which the host provides at run time: just enough of each component for a
// screen to render in a browser. Its few colours are fixed neutrals: these parts are the host's to draw, not the plugin's.

export { ScrollView, TextInput, FlatList } from 'react-native';

export function Icon({ name, size = 16, color }: { name: string; size?: number; color?: string }): ReactElement | null {
  const Glyph = icons[name as keyof typeof icons];
  return Glyph ? <Glyph size={size} color={color} /> : null;
}

const MONO = 'ui-monospace, SFMono-Regular, Menlo, monospace';
const INLINE_RE = /(`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|\[[^\]\n]+\]\([^)\n]+\)|\*[^*\n]+\*)/g;

function renderInline(text: string): ReactNode[] {
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const match of text.matchAll(INLINE_RE)) {
    const start = match.index!;
    if (start > cursor) parts.push(text.slice(cursor, start));
    const token = match[0];
    if (token.startsWith('`')) {
      parts.push(<Text key={start} style={{ fontFamily: MONO, fontSize: 12, backgroundColor: '#8882', borderRadius: 3 }}>{token.slice(1, -1)}</Text>);
    } else if (token.startsWith('**') || token.startsWith('__')) {
      parts.push(<Text key={start} style={{ fontWeight: '600' }}>{token.slice(2, -2)}</Text>);
    } else if (token.startsWith('*')) {
      parts.push(<Text key={start} style={{ fontStyle: 'italic' }}>{token.slice(1, -1)}</Text>);
    } else if (token.startsWith('[')) {
      const split = token.indexOf('](');
      parts.push(<Text key={start} style={{ textDecorationLine: 'underline' }}>{token.slice(1, split)}</Text>);
    }
    cursor = start + token.length;
  }
  if (cursor < text.length) parts.push(text.slice(cursor));
  return parts;
}

export function Markdown({ children }: { children: string }): ReactElement {
  const blocks: ReactNode[] = [];
  const lines = children.replace(/\r\n/g, '\n').split('\n');
  let i = 0;
  const bodyStyle = { color: 'inherit', fontSize: 13.5, lineHeight: 20 } as const;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.trim() === '') {
      i += 1;
      continue;
    }
    if (line.trimStart().startsWith('```')) {
      const code: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i]!.trimStart().startsWith('```')) {
        code.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push(<View key={blocks.length} style={{ paddingVertical: 6, paddingHorizontal: 8, borderRadius: 5, backgroundColor: '#8882' }}>
        <Text style={{ color: 'inherit', fontFamily: MONO, fontSize: 11.5, lineHeight: 16 }}>{code.join('\n')}</Text>
      </View>);
      continue;
    }
    if (/^\s*[-*_]{3,}\s*$/.test(line)) {
      blocks.push(<View key={blocks.length} style={{ borderTopWidth: 1, borderColor: '#8884', marginVertical: 4 }} />);
      i += 1;
      continue;
    }
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) {
      const level = heading[1]!.length;
      blocks.push(<Text key={blocks.length} style={{ color: 'inherit', fontWeight: '700', fontSize: Math.max(13.5, 18 - level), lineHeight: 22 }}>{renderInline(heading[2]!)}</Text>);
      i += 1;
      continue;
    }
    if (/^\s*(?:[-*+]|\d+\.)\s+/.test(line)) {
      const items: ReactNode[] = [];
      while (i < lines.length && /^\s*(?:[-*+]|\d+\.)\s+/.test(lines[i]!)) {
        const listMatch = /^\s*([-*+]|\d+\.)\s+(.*)$/.exec(lines[i]!)!;
        const marker = /^\d+\./.test(listMatch[1]!) ? listMatch[1]! : '•';
        items.push(<View key={items.length} style={{ flexDirection: 'row', gap: 6, paddingLeft: 4 }}>
          <Text style={bodyStyle}>{marker}</Text>
          <Text style={[bodyStyle, { flex: 1 }]}>{renderInline(listMatch[2]!)}</Text>
        </View>);
        i += 1;
      }
      blocks.push(<View key={blocks.length} style={{ gap: 2 }}>{items}</View>);
      continue;
    }
    const paragraph: string[] = [line];
    i += 1;
    while (i < lines.length && lines[i]!.trim() !== '' && !lines[i]!.trimStart().startsWith('```') && !/^(?:#{1,6}\s+|[-*_]{3,}\s*$|\s*(?:[-*+]|\d+\.)\s+)/.test(lines[i]!)) {
      paragraph.push(lines[i]!);
      i += 1;
    }
    blocks.push(<Text key={blocks.length} style={bodyStyle}>{renderInline(paragraph.join('\n'))}</Text>);
  }
  return <View style={{ gap: 6 }}>{blocks}</View>;
}

export function SidebarRow({ label, icon, onPress, active, trailing }: { label?: string; icon?: string; onPress(): void; active?: boolean; trailing?: ReactNode }): ReactElement {
  return <Pressable accessibilityRole="button" onPress={onPress} style={{
    flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 6, paddingHorizontal: 10, borderRadius: 6, backgroundColor: active ? '#8884' : 'transparent',
  }}>
    {icon && <Icon name={icon} color="#999" />}
    <Text style={{ flex: 1, color: '#8a8a94', fontSize: 13 }}>{label}</Text>
    {trailing}
  </Pressable>;
}

export function Modal({ title, open, onOpenChange, children }: { title: string; icon?: ReactNode; open: boolean; onOpenChange(open: boolean): void; children: ReactNode }): ReactElement {
  return <NativeModal transparent visible={open} onRequestClose={() => onOpenChange(false)}>
    <Pressable onPress={() => onOpenChange(false)} style={{ flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: '#0008' }}>
      <View style={{ width: 480, maxWidth: '90%', maxHeight: '80%', borderRadius: 10, backgroundColor: '#1a1a1e' }}>
        <Text style={{ padding: 16, color: '#ededf0', fontSize: 15, fontWeight: '600' }}>{title}</Text>
        {children}
      </View>
    </Pressable>
  </NativeModal>;
}
Modal.Content = function Content({ children }: { children: ReactNode; scrollable?: boolean; style?: unknown }): ReactElement {
  return <View style={{ padding: 24, gap: 16 }}>{children}</View>;
};

export async function copyText(text: string): Promise<void> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
  }
}

export function useToast(): { show(message: string, options?: unknown): void; error(message: string): void } {
  return { show() {}, error() {} };
}
