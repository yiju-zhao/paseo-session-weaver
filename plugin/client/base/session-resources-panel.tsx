import { openExternalUrl } from '@getpaseo/plugin/client';
import { copyText, Icon, Markdown, useToast } from '@getpaseo/plugin/client/ui';
import { useEffect, useMemo, useRef, useState, type ReactElement, type RefObject } from 'react';
import { Platform, Pressable, Text, TextInput, View } from 'react-native';

import { useBase } from './data.ts';
import type { JumpController } from './session-chat-bridge.ts';
import {
  collectResourceCounts, filterResourcesByKind, filterResourcesBySearch, filterResourcesByTopic, localFileLinkTarget,
  RESOURCE_KIND_ORDER, RESOURCES_PAGE_SIZE, type ResourceTopicFilter, type SessionResource, type SessionResourceKind,
} from './session-map-model.ts';
import { LinkButton, Spacer, Txt, useUiFont } from './ui.tsx';

/** Compact inline search input shared by Outline and Resources cards. */
export function MapSearchBar({
  value,
  onChange,
  placeholder,
  matchCount,
}: {
  value: string;
  onChange(next: string): void;
  placeholder: string;
  matchCount?: number;
}): ReactElement {
  const { colors } = useBase().theme;
  const { base, fontFamily } = useUiFont();
  const [focused, setFocused] = useState(false);
  const inputSize = Math.max(11, base - 2.5);
  const hasQuery = value.trim().length > 0;

  return (
    <View style={{
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      height: 28,
      paddingHorizontal: 8,
      borderRadius: 6,
      borderWidth: 1,
      borderColor: focused ? colors.accent : colors.border,
      backgroundColor: colors.surface0,
    }}>
      <Icon name="Search" size={12} color={focused ? colors.accent : colors.foregroundMuted} />
      <TextInput
        accessibilityLabel={placeholder}
        placeholder={placeholder}
        placeholderTextColor={colors.foregroundMuted}
        value={value}
        onChangeText={onChange}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        autoCorrect={false}
        autoCapitalize="none"
        returnKeyType="search"
        style={{
          flex: 1,
          minWidth: 0,
          paddingVertical: 0,
          fontSize: inputSize,
          fontFamily,
          color: colors.foreground,
          ...(Platform.OS === 'web' ? ({ outlineStyle: 'none' } as object) : {}),
        }}
      />
      {hasQuery && matchCount !== undefined && (
        <Txt size="tiny" tone="muted" lines={1} style={{ flexShrink: 0 }}>{matchCount}</Txt>
      )}
      {hasQuery && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Clear search"
          hitSlop={6}
          onPress={() => onChange('')}
          style={({ pressed }) => ({ padding: 2, opacity: pressed ? 0.6 : 0.85 })}
        >
          <Icon name="X" size={12} color={colors.foregroundMuted} />
        </Pressable>
      )}
    </View>
  );
}

const RESOURCE_KIND_META: Record<SessionResourceKind, { label: string; icon: 'FileText' | 'FileCode' | 'GitPullRequest' | 'Globe' }> = {
  artifact: { label: 'Artifacts', icon: 'FileText' },
  file: { label: 'Files', icon: 'FileCode' },
  pr: { label: 'PRs', icon: 'GitPullRequest' },
  link: { label: 'Links', icon: 'Globe' },
};

const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|svg)$/i;
const VIDEO_EXT_RE = /\.(?:mp4|mov|webm|m4v)$/i;
const NATIVE_TAP_FILL = Array(80).fill('████').join(' ');

type DomLinkHost = { querySelector(selector: string): { click(): void } | null };
let triggeringNativeFileLink = false;

/**
 * Triggers Paseo's native file viewer/editor tab via a Paseo `<Markdown>` local file link.
 * Returns `true` if a native link was clicked (or handled natively on mobile), `false` if unavailable.
 */
function triggerNativeFileLink(linkRef: RefObject<View | null>): boolean {
  if (Platform.OS !== 'web') return true;
  if (triggeringNativeFileLink) return true;
  const target = (linkRef.current as unknown as DomLinkHost | null)?.querySelector('a, [role="link"]');
  if (!target) return false;
  triggeringNativeFileLink = true;
  try {
    target.click();
    return true;
  } finally {
    triggeringNativeFileLink = false;
  }
}

/**
 * Hidden Paseo `<Markdown>` local-file link that opens any workspace/local file directly in Paseo's native
 * file tab (with syntax highlighting, image viewer, or installed file panels like Doc Viewer).
 */
function NativeFileLink({ linkRef, target }: { linkRef: RefObject<View | null>; target: string }): ReactElement {
  if (Platform.OS === 'web') {
    return (
      <View ref={linkRef} style={{ display: 'none' }}>
        <Markdown>{`[open](${target})`}</Markdown>
      </View>
    );
  }
  return (
    <View style={{ position: 'absolute', top: 0, bottom: 0, left: 0, right: 0, overflow: 'hidden', opacity: 0.011 }}>
      <Markdown>{`[${NATIVE_TAP_FILL}](${target})`}</Markdown>
    </View>
  );
}

function resourceIconName(resource: SessionResource): string {
  if (resource.kind === 'pr') {
    if (resource.role === 'issue') return 'CircleDot';
    if (resource.role === 'release') return 'Tag';
    if (resource.role === 'commit') return 'GitCommitHorizontal';
    return 'GitPullRequest';
  }
  if (resource.kind === 'link') return 'Globe';
  if (resource.path && IMAGE_EXT_RE.test(resource.path)) return 'Image';
  if (resource.path && VIDEO_EXT_RE.test(resource.path)) return 'Film';
  return resource.kind === 'artifact' ? 'FileText' : 'FileCode';
}

function resourceRoleLabel(resource: SessionResource): string | null {
  if (resource.role === 'new') return 'new';
  if (resource.role === 'edited') return 'edited';
  if (resource.role === 'pr') return 'PR';
  if (resource.role === 'issue') return 'Issue';
  if (resource.role === 'release') return 'Release';
  if (resource.role === 'commit') return 'Commit';
  return null;
}

/** One row inside the Progress-style Resources card: opens local files natively in Paseo, opens URLs in browser, plus Copy & `tN ›` jump. */
function ResourceRow({
  resource,
  index,
  workspaceId,
  workspaceDirectory,
  jump,
}: {
  resource: SessionResource;
  index: number;
  workspaceId?: string;
  workspaceDirectory?: string | null;
  jump: JumpController;
}): ReactElement {
  const { navigation, theme: { colors } } = useBase();
  const { base, fontFamily } = useUiFont();
  const toast = useToast();
  const nativeLinkRef = useRef<View>(null);
  const [rowHovered, setRowHovered] = useState(false);
  const [copyHovered, setCopyHovered] = useState(false);
  const [jumpHovered, setJumpHovered] = useState(false);

  const jumpKey = `res/${resource.key}`;
  const isLocating = jump.locatingKey === jumpKey;
  const isLocated = jump.locatedKey === jumpKey;
  const isJumpActive = jumpHovered || isLocating || isLocated;
  const marker = isLocating ? '…' : isLocated ? '✓' : '›';
  const roleTag = resourceRoleLabel(resource);
  const iconName = resourceIconName(resource);
  const iconColor = resource.kind === 'pr'
    ? colors.accent
    : resource.kind === 'artifact'
      ? colors.statusSuccess
      : colors.foregroundMuted;
  const badgeSize = Math.max(9.5, base - 4);
  const badgeLine = Math.round(badgeSize * 1.3);
  const nativeFileTarget = useMemo(
    () => (!resource.url && resource.path ? localFileLinkTarget(resource.path, workspaceDirectory) : null),
    [resource.url, resource.path, workspaceDirectory],
  );

  const metaLine = [
    resource.subtitle,
    resource.chapter !== null ? `Ch.${resource.chapter}` : null,
    resource.mentions > 1 ? `×${resource.mentions}` : null,
  ].filter(Boolean).join(' · ');

  const handleCopy = async (): Promise<void> => {
    const target = resource.url ?? resource.path ?? resource.subtitle;
    try {
      await copyText(target);
      toast.show(resource.url ? 'Link copied' : 'Path copied', { variant: 'success' });
    } catch {
      toast.error('Could not copy');
    }
  };

  const handleOpen = async (): Promise<void> => {
    if (resource.url) {
      try {
        if (navigation?.openBrowser && workspaceId) {
          navigation.openBrowser({ url: resource.url, workspaceId });
        } else {
          await openExternalUrl(resource.url);
        }
      } catch {
        toast.error('Could not open link');
      }
      return;
    }
    if (nativeFileTarget && triggerNativeFileLink(nativeLinkRef)) {
      return;
    }
    await handleCopy();
  };

  const handleJump = (): void => {
    jump.jump({
      key: jumpKey,
      address: resource.address,
      turn: resource.turn,
      kind: 'output',
      matchTexts: resource.match_texts,
      fallbackSummary: resource.title,
    });
  };

  return (
    <View style={{
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: 6,
      paddingHorizontal: 10,
      paddingVertical: 8,
      borderTopWidth: index > 0 ? 1 : 0,
      borderTopColor: colors.border,
      backgroundColor: rowHovered ? colors.surface2 : 'transparent',
    }}>
      <Pressable
        accessibilityRole={resource.url ? 'link' : 'button'}
        accessibilityLabel={resource.url ? `Open link ${resource.title}` : `Open ${resource.title} in Paseo`}
        onPress={() => void handleOpen()}
        onHoverIn={() => setRowHovered(true)}
        onHoverOut={() => setRowHovered(false)}
        style={({ pressed }) => ({
          flex: 1,
          minWidth: 0,
          flexDirection: 'row',
          alignItems: 'flex-start',
          gap: 8,
          opacity: pressed ? 0.72 : 1,
        })}
      >
        <View style={{ paddingTop: 2.5, flexShrink: 0 }}>
          <Icon name={iconName} size={14} color={iconColor} />
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5 }}>
            <Txt size="small" isBold lines={1} style={{ flexShrink: 1, minWidth: 0 }}>{resource.title}</Txt>
            {roleTag && (
              <View style={{
                paddingHorizontal: 4.5,
                paddingVertical: 0.5,
                borderRadius: 4,
                borderWidth: 1,
                borderColor: resource.role === 'new' || resource.role === 'pr' ? colors.accent : colors.border,
                backgroundColor: colors.surface0,
                flexShrink: 0,
              }}>
                <Text numberOfLines={1} style={{
                  fontSize: badgeSize,
                  lineHeight: badgeLine,
                  fontFamily,
                  fontWeight: '600',
                  color: resource.role === 'new' || resource.role === 'pr' ? colors.accent : colors.foregroundMuted,
                }}>{roleTag}</Text>
              </View>
            )}
          </View>
          <Txt size="tiny" tone="muted" lines={1}>{metaLine}</Txt>
        </View>
        {nativeFileTarget && <NativeFileLink linkRef={nativeLinkRef} target={nativeFileTarget} />}
      </Pressable>

      {/* Right actions: Copy + Jump straight to conversation turn */}
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 2, flexShrink: 0 }}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={resource.url ? `Copy link for ${resource.title}` : `Copy path for ${resource.title}`}
          hitSlop={4}
          onPress={() => void handleCopy()}
          onHoverIn={() => setCopyHovered(true)}
          onHoverOut={() => setCopyHovered(false)}
          style={({ pressed }) => ({
            padding: 4,
            borderRadius: 4,
            backgroundColor: copyHovered ? colors.surface0 : 'transparent',
            opacity: pressed ? 0.65 : 1,
          })}
        >
          <Icon name="Copy" size={12.5} color={copyHovered ? colors.foreground : colors.foregroundMuted} />
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Jump to turn ${resource.turn} mentioning ${resource.title}`}
          hitSlop={4}
          onPress={handleJump}
          onHoverIn={() => setJumpHovered(true)}
          onHoverOut={() => setJumpHovered(false)}
          style={({ pressed }) => ({
            paddingVertical: 2,
            paddingHorizontal: 5,
            borderRadius: 4,
            backgroundColor: isJumpActive ? colors.surface0 : 'transparent',
            opacity: pressed ? 0.65 : 1,
          })}
        >
          <Txt size="tiny" tone={isJumpActive ? 'accent' : 'muted'} lines={1}>
            {`t${resource.turn} ${marker}`}
          </Txt>
        </Pressable>
      </View>
    </View>
  );
}

/**
 * Progress-inspired bordered card listing deduplicated high-signal Artifacts, Files, PRs & Issues, and Links
 * passively extracted from the session, opening local files directly in Paseo's native viewer tab.
 */
export function ResourcesCard({
  sessionKey,
  resources,
  topicFilter = null,
  onClearTopicFilter,
  workspaceId,
  workspaceDirectory,
  jump,
  showCardHeader = true,
}: {
  sessionKey?: string;
  resources: readonly SessionResource[];
  topicFilter?: ResourceTopicFilter | null;
  onClearTopicFilter?: () => void;
  workspaceId?: string;
  workspaceDirectory?: string | null;
  jump: JumpController;
  showCardHeader?: boolean;
}): ReactElement {
  const { colors } = useBase().theme;
  const { base, fontFamily } = useUiFont();
  const [selectedKind, setSelectedKind] = useState<SessionResourceKind | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [limit, setLimit] = useState(RESOURCES_PAGE_SIZE);

  useEffect(() => {
    setSelectedKind(null);
    setSearchQuery('');
    setLimit(RESOURCES_PAGE_SIZE);
  }, [sessionKey]);

  const topicScopedResources = useMemo(
    () => filterResourcesByTopic(resources, topicFilter),
    [resources, topicFilter],
  );
  const counts = useMemo(() => collectResourceCounts(topicScopedResources), [topicScopedResources]);
  const activeKinds = useMemo(
    () => RESOURCE_KIND_ORDER.filter((kind) => counts[kind] > 0),
    [counts],
  );

  useEffect(() => {
    if (selectedKind !== null && counts[selectedKind] === 0) {
      setSelectedKind(null);
    }
  }, [selectedKind, counts]);

  useEffect(() => {
    setLimit(RESOURCES_PAGE_SIZE);
  }, [selectedKind, searchQuery, topicFilter?.key, topicScopedResources.length]);

  const filtered = useMemo(
    () => filterResourcesBySearch(filterResourcesByKind(topicScopedResources, selectedKind), searchQuery),
    [topicScopedResources, selectedKind, searchQuery],
  );
  const hasSearch = searchQuery.trim().length > 0;
  const shown = filtered.slice(0, limit);
  const remaining = filtered.length - shown.length;
  const chipSize = Math.max(10, base - 3.5);
  const chipLine = Math.round(chipSize * 1.32);

  const topicScopePill = topicFilter ? (
    <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
      <Txt size="tiny" tone="muted">Topic</Txt>
      <View style={{
        flexDirection: 'row',
        alignItems: 'center',
        gap: 5,
        paddingVertical: 1.5,
        paddingLeft: 7,
        paddingRight: onClearTopicFilter ? 4 : 7,
        borderRadius: 5,
        borderWidth: 1,
        borderColor: topicFilter.color,
        backgroundColor: colors.surface0,
      }}>
        <View style={{ width: 6.5, height: 6.5, borderRadius: 3.25, backgroundColor: topicFilter.color }} />
        <Text numberOfLines={1} style={{
          fontSize: chipSize,
          lineHeight: chipLine,
          fontFamily,
          fontWeight: '600',
          color: colors.foreground,
          maxWidth: 160,
        }}>{topicFilter.label}</Text>
        <Text numberOfLines={1} style={{
          fontSize: Math.max(9.5, chipSize - 0.5),
          lineHeight: chipLine,
          fontFamily,
          color: colors.foregroundMuted,
          fontVariant: ['tabular-nums'],
        }}>{counts.total}</Text>
        {onClearTopicFilter && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Clear ${topicFilter.label} resource filter`}
            hitSlop={6}
            onPress={onClearTopicFilter}
            style={({ pressed }) => ({ padding: 2, opacity: pressed ? 0.6 : 0.85 })}
          >
            <Icon name="X" size={11} color={colors.foregroundMuted} />
          </Pressable>
        )}
      </View>
    </View>
  ) : null;

  return (
    <View style={{
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: 8,
      backgroundColor: colors.surface1,
      overflow: 'hidden',
    }}>
      {showCardHeader && (
        <View style={{
          flexDirection: 'row',
          alignItems: 'center',
          gap: 6,
          paddingHorizontal: 10,
          paddingVertical: 8,
          borderBottomWidth: resources.length > 0 || topicFilter ? 1 : 0,
          borderBottomColor: colors.border,
        }}>
          <Icon name="FolderOpen" size={13.5} color={colors.foregroundMuted} />
          <Txt size="small" isBold>Resources</Txt>
          {counts.total > 0 && (
            <View style={{
              paddingHorizontal: 5.5,
              paddingVertical: 0.5,
              borderRadius: 9,
              backgroundColor: colors.surface2,
            }}>
              <Txt size="tiny" tone="muted">{counts.total}</Txt>
            </View>
          )}
          <Spacer />
        </View>
      )}

      {counts.total === 0 ? (
        topicFilter ? (
          <View style={{ paddingHorizontal: 12, paddingVertical: 14, gap: 8 }}>
            {topicScopePill}
            <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
              <Txt size="label" tone="muted">{`No resources captured under “${topicFilter.label}”.`}</Txt>
              {onClearTopicFilter && <LinkButton label="Show all resources" onPress={onClearTopicFilter} />}
            </View>
          </View>
        ) : (
          <View style={{ paddingHorizontal: 12, paddingVertical: 14, gap: 4 }}>
            <Txt size="small" tone="muted">No files, artifacts, or links captured yet</Txt>
            <Txt size="tiny" tone="muted">
              Edited files, generated docs or images, PRs, and referenced URLs appear here automatically as you work.
            </Txt>
          </View>
        )
      ) : (
        <>
          <View style={{
            gap: 6,
            paddingHorizontal: 10,
            paddingVertical: 8,
            borderBottomWidth: 1,
            borderBottomColor: colors.border,
          }}>
            {topicScopePill}
            <MapSearchBar
              value={searchQuery}
              onChange={setSearchQuery}
              placeholder="Search files, artifacts, PRs, links…"
              matchCount={hasSearch ? filtered.length : undefined}
            />
            {activeKinds.length >= 2 && (
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 4.5 }}>
                {activeKinds.map((kind) => {
                  const meta = RESOURCE_KIND_META[kind];
                  const isSelected = selectedKind === kind;
                  const isDimmed = selectedKind !== null && !isSelected;
                  return (
                    <Pressable
                      key={kind}
                      accessibilityRole="button"
                      accessibilityState={{ selected: isSelected }}
                      onPress={() => setSelectedKind(isSelected ? null : kind)}
                      hitSlop={4}
                      style={({ pressed }) => ({
                        flexDirection: 'row',
                        alignItems: 'center',
                        gap: 4,
                        paddingVertical: 1.5,
                        paddingHorizontal: 6,
                        borderRadius: 5,
                        borderWidth: 1,
                        borderColor: isSelected ? colors.accent : colors.border,
                        backgroundColor: isSelected ? colors.surface2 : 'transparent',
                        opacity: isDimmed ? 0.54 : pressed ? 0.72 : 1,
                      })}
                    >
                      <Icon name={meta.icon} size={10.5} color={isSelected ? colors.accent : colors.foregroundMuted} />
                      <Text numberOfLines={1} style={{
                        fontSize: chipSize,
                        lineHeight: chipLine,
                        fontFamily,
                        fontWeight: isSelected ? '600' : '500',
                        color: isSelected ? colors.foreground : colors.foregroundMuted,
                      }}>{meta.label}</Text>
                      <Text numberOfLines={1} style={{
                        fontSize: Math.max(9.5, chipSize - 0.5),
                        lineHeight: chipLine,
                        fontFamily,
                        color: colors.foregroundMuted,
                        fontVariant: ['tabular-nums'],
                      }}>{counts[kind]}</Text>
                    </Pressable>
                  );
                })}
              </View>
            )}
          </View>

          {filtered.length === 0 ? (
            <View style={{ paddingHorizontal: 12, paddingVertical: 14, flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
              <Txt size="label" tone="muted">{`No resources match “${searchQuery.trim()}”.`}</Txt>
              <LinkButton label="Clear search" onPress={() => setSearchQuery('')} />
            </View>
          ) : (
            <View>
              {shown.map((resource, index) => (
                <ResourceRow
                  key={resource.key}
                  resource={resource}
                  index={index}
                  workspaceId={workspaceId}
                  workspaceDirectory={workspaceDirectory}
                  jump={jump}
                />
              ))}
            </View>
          )}

          {remaining > 0 && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Show ${Math.min(remaining, RESOURCES_PAGE_SIZE)} more resources`}
              onPress={() => setLimit((prev) => prev + RESOURCES_PAGE_SIZE)}
              style={({ pressed }) => ({
                paddingVertical: 8,
                paddingHorizontal: 10,
                borderTopWidth: 1,
                borderTopColor: colors.border,
                alignItems: 'center',
                opacity: pressed ? 0.7 : 1,
              })}
            >
              <Txt size="tiny" tone="accent">
                {`Show more (${remaining} remaining)`}
              </Txt>
            </Pressable>
          )}
        </>
      )}
    </View>
  );
}
