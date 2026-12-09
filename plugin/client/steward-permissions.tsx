import type { PaseoAgentPermissionResponse } from '@getpaseo/client';
import { Icon } from '@getpaseo/plugin/client/ui';
import type { AgentPermissionRequest } from '@getpaseo/protocol/agent-types';
import type { ReactElement } from 'react';
import { Platform, Text, View } from 'react-native';

import { useBase } from './base/data.ts';
import { StewardAction } from './steward-answer.tsx';
import { permissionInputSummary } from './steward-model.ts';

const mono = Platform.OS === 'ios' ? 'Menlo' : 'monospace';

export function StewardPermissions({
  requests,
  busyId,
  error,
  onRespond,
}: {
  requests: readonly AgentPermissionRequest[];
  busyId: string | null;
  error?: string;
  onRespond(request: AgentPermissionRequest, response: PaseoAgentPermissionResponse): void;
}): ReactElement | null {
  const { theme: { colors } } = useBase();
  if (requests.length === 0) return null;

  return (
    <View style={{ gap: 10 }}>
      {requests.map((req) => {
        const isBusy = busyId === req.id;
        const summary = permissionInputSummary(req);
        const title = req.title?.trim() || req.name;
        const actions = req.actions && req.actions.length > 0 ? req.actions : null;

        return (
          <View
            key={req.id}
            style={{
              gap: 8,
              padding: 12,
              borderRadius: 9,
              borderWidth: 1,
              borderColor: colors.statusWarning,
              backgroundColor: colors.surface0,
            }}
          >
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 7 }}>
              <Icon name="ShieldAlert" size={16} color={colors.statusWarning} />
              <Text style={{ flex: 1, color: colors.foreground, fontSize: 14, fontWeight: '600' }}>
                Approval required: {title}
              </Text>
            </View>
            {req.description && (
              <Text style={{ color: colors.foregroundMuted, fontSize: 13, lineHeight: 19 }}>
                {req.description}
              </Text>
            )}
            {summary && (
              <View style={{
                padding: 8,
                borderRadius: 6,
                backgroundColor: colors.surface2,
              }}>
                <Text selectable style={{ color: colors.foreground, fontFamily: mono, fontSize: 12, lineHeight: 18 }}>
                  {summary}
                </Text>
              </View>
            )}
            {error && (
              <Text style={{ color: colors.statusWarning, fontSize: 13 }}>{error}</Text>
            )}
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
              {actions ? actions.map((action) => (
                <StewardAction
                  key={action.id}
                  primary={action.variant === 'primary' || action.behavior === 'allow'}
                  disabled={isBusy}
                  label={isBusy ? 'Submitting…' : action.label}
                  onPress={() => onRespond(req, action.behavior === 'allow'
                    ? { behavior: 'allow', selectedActionId: action.id }
                    : { behavior: 'deny', selectedActionId: action.id, message: 'Denied by user in Session Weaver' })}
                />
              )) : (
                <>
                  <StewardAction
                    primary
                    disabled={isBusy}
                    label={isBusy ? 'Submitting…' : 'Allow'}
                    onPress={() => onRespond(req, { behavior: 'allow' })}
                  />
                  <StewardAction
                    disabled={isBusy}
                    label="Deny"
                    onPress={() => onRespond(req, { behavior: 'deny', message: 'Denied by user in Session Weaver' })}
                  />
                </>
              )}
            </View>
          </View>
        );
      })}
    </View>
  );
}
