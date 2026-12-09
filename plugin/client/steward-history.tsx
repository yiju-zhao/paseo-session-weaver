import type { PaseoAgent } from '@getpaseo/client';
import { Icon } from '@getpaseo/plugin/client/ui';
import type { ReactElement } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';

import { useBase, useNow } from './base/data.ts';
import { ago } from './base/layout.ts';
import { StewardAction } from './steward-answer.tsx';
import {
  filterStewardSessions, stewardSessionProjectId, stewardSessionTitle, type StewardHistoryEntry,
} from './steward-model.ts';
import type { StewardHistoryFilter } from './steward-store.ts';

function statusDotColor(
  agent: Pick<PaseoAgent, 'status' | 'archivedAt' | 'pendingPermissions'>,
  colors: ReturnType<typeof useBase>['theme']['colors'],
): string {
  if (agent.archivedAt) return colors.foregroundMuted;
  if (agent.pendingPermissions && agent.pendingPermissions.length > 0) return colors.statusWarning;
  if (agent.status === 'running' || agent.status === 'initializing') return colors.accent;
  if (agent.status === 'error') return colors.statusDanger;
  return colors.statusSuccess;
}

function statusLabel(agent: Pick<PaseoAgent, 'status' | 'archivedAt' | 'pendingPermissions'>): string | null {
  if (agent.archivedAt) return 'Archived';
  if (agent.pendingPermissions && agent.pendingPermissions.length > 0) return 'Needs approval';
  if (agent.status === 'running' || agent.status === 'initializing') return 'Running';
  if (agent.status === 'error') return 'Error';
  return null;
}

function FilterPill({
  label,
  selected,
  onPress,
}: {
  label: string;
  selected: boolean;
  onPress(): void;
}): ReactElement {
  const { theme: { colors } } = useBase();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected }}
      onPress={onPress}
      style={({ pressed }) => ({
        paddingHorizontal: 8,
        paddingVertical: 4,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: selected ? colors.accent : colors.border,
        backgroundColor: selected ? colors.surface2 : 'transparent',
        opacity: pressed ? 0.75 : 1,
      })}
    >
      <Text style={{ fontSize: 12, fontWeight: selected ? '600' : '400', color: selected ? colors.foreground : colors.foregroundMuted }}>
        {label}
      </Text>
    </Pressable>
  );
}

export function StewardHistoryList({
  entries,
  loading,
  error,
  activeAgentId,
  scopeProjectId,
  filter,
  showArchived,
  projectTitles,
  archivingId,
  sidebar = false,
  onSelect,
  onArchive,
  onNewChat,
  onFilterChange,
  onToggleArchived,
  onRetry,
}: {
  entries: readonly StewardHistoryEntry[];
  loading: boolean;
  error?: string;
  activeAgentId: string | null;
  scopeProjectId?: string;
  filter: StewardHistoryFilter;
  showArchived: boolean;
  projectTitles: Readonly<Record<string, string>>;
  archivingId: string | null;
  sidebar?: boolean;
  onSelect(agent: PaseoAgent): void;
  onArchive(agentId: string): void;
  onNewChat(): void;
  onFilterChange(filter: StewardHistoryFilter): void;
  onToggleArchived(): void;
  onRetry(): void;
}): ReactElement {
  const { theme: { colors } } = useBase();
  const now = useNow();
  const visible = filterStewardSessions(entries, filter, scopeProjectId);

  return (
    <View
      style={sidebar
        ? {
          width: 272,
          minHeight: 0,
          borderRightWidth: 1,
          borderColor: colors.border,
          backgroundColor: colors.surface0,
        }
        : {
          maxHeight: 280,
          borderBottomWidth: 1,
          borderColor: colors.border,
          backgroundColor: colors.surface0,
        }}
    >
      <View style={{
        paddingHorizontal: 12,
        paddingVertical: 10,
        gap: 8,
        borderBottomWidth: 1,
        borderColor: colors.border,
      }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          <Icon name="History" size={14} color={colors.foregroundMuted} />
          <Text style={{ flex: 1, color: colors.foreground, fontSize: 13, fontWeight: '600' }}>
            History ({visible.length})
          </Text>
          {sidebar && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="New Steward conversation"
              onPress={onNewChat}
              style={({ pressed }) => ({
                flexDirection: 'row',
                alignItems: 'center',
                gap: 4,
                paddingHorizontal: 7,
                paddingVertical: 4,
                borderRadius: 6,
                backgroundColor: pressed ? colors.surface2 : colors.surface1,
                borderWidth: 1,
                borderColor: colors.border,
              })}
            >
              <Icon name="Plus" size={12} color={colors.foreground} />
              <Text style={{ color: colors.foreground, fontSize: 12, fontWeight: '500' }}>New</Text>
            </Pressable>
          )}
        </View>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
          {scopeProjectId && (
            <>
              <FilterPill label="This project" selected={filter === 'project'} onPress={() => onFilterChange('project')} />
              <FilterPill label="All" selected={filter === 'all'} onPress={() => onFilterChange('all')} />
            </>
          )}
          <FilterPill label={showArchived ? 'Showing archived' : 'Show archived'} selected={showArchived} onPress={onToggleArchived} />
        </View>
      </View>

      <ScrollView
        style={{ flex: sidebar ? 1 : undefined }}
        contentContainerStyle={{ padding: 8, gap: 4 }}
        keyboardShouldPersistTaps="handled"
        nestedScrollEnabled
      >
        {loading && entries.length === 0 ? (
          <Text style={{ padding: 8, color: colors.foregroundMuted, fontSize: 13 }}>Loading conversations…</Text>
        ) : error ? (
          <View style={{ padding: 8, gap: 8 }}>
            <Text style={{ color: colors.statusWarning, fontSize: 13 }}>{error}</Text>
            <StewardAction label="Retry" onPress={onRetry} />
          </View>
        ) : visible.length === 0 ? (
          <View style={{ padding: 10, gap: 8 }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: 13, lineHeight: 19 }}>
              {filter === 'project' && scopeProjectId
                ? 'No Steward conversations for this project yet.'
                : 'No Steward conversations yet.'}
            </Text>
          </View>
        ) : visible.map(({ agent }) => {
          const selected = agent.id === activeAgentId;
          const projectId = stewardSessionProjectId(agent);
          const projectLabel = projectId ? (projectTitles[projectId] ?? projectId) : 'All projects';
          const badge = statusLabel(agent);
          const isArchiving = archivingId === agent.id;
          const timeLabel = agent.updatedAt ? ago(agent.updatedAt, now) : '';
          return (
            <View
              key={agent.id}
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                gap: 6,
                borderRadius: 7,
                borderWidth: 1,
                borderColor: selected ? colors.accent : 'transparent',
                backgroundColor: selected ? colors.surface2 : 'transparent',
              }}
            >
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ selected }}
                accessibilityLabel={stewardSessionTitle(agent)}
                onPress={() => onSelect(agent)}
                style={({ pressed }) => ({
                  flex: 1,
                  minWidth: 0,
                  paddingHorizontal: 9,
                  paddingVertical: 8,
                  gap: 3,
                  opacity: pressed ? 0.78 : 1,
                })}
              >
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                  <View style={{
                    width: 7,
                    height: 7,
                    borderRadius: 3.5,
                    backgroundColor: statusDotColor(agent, colors),
                    flexShrink: 0,
                  }} />
                  <Text
                    numberOfLines={1}
                    style={{
                      flex: 1,
                      minWidth: 0,
                      color: colors.foreground,
                      fontSize: 13,
                      fontWeight: selected ? '600' : '500',
                    }}
                  >
                    {stewardSessionTitle(agent)}
                  </Text>
                  {timeLabel !== '' && (
                    <Text style={{ color: colors.foregroundMuted, fontSize: 11, flexShrink: 0 }}>{timeLabel}</Text>
                  )}
                </View>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, paddingLeft: 13 }}>
                  <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foregroundMuted, fontSize: 11.5 }}>
                    {projectLabel}
                  </Text>
                  {badge && (
                    <Text style={{
                      color: badge === 'Needs approval' ? colors.statusWarning
                        : badge === 'Error' ? colors.statusDanger
                          : badge === 'Running' ? colors.accent
                            : colors.foregroundMuted,
                      fontSize: 11,
                      fontWeight: '500',
                      flexShrink: 0,
                    }}>
                      {badge}
                    </Text>
                  )}
                </View>
              </Pressable>
              {!agent.archivedAt && (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Archive ${stewardSessionTitle(agent)}`}
                  disabled={isArchiving}
                  onPress={() => onArchive(agent.id)}
                  style={({ pressed }) => ({
                    padding: 8,
                    opacity: isArchiving ? 0.4 : pressed ? 0.7 : 0.85,
                  })}
                >
                  <Icon name="Archive" size={14} color={colors.foregroundMuted} />
                </Pressable>
              )}
            </View>
          );
        })}
      </ScrollView>
    </View>
  );
}
