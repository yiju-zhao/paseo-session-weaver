import type { PaseoAgent, PaseoAgentListResult } from '@getpaseo/client';
import type { AgentPermissionRequest } from '@getpaseo/protocol/agent-types';

import { STEWARD_PROJECT_LABEL } from '../../src/shared/model-settings.ts';
import type { StewardHistoryFilter } from './steward-store.ts';

export type StewardHistoryEntry = PaseoAgentListResult['entries'][number];

export function stewardSessionProjectId(agent: Pick<PaseoAgent, 'labels'>): string | undefined {
  const id = agent.labels?.[STEWARD_PROJECT_LABEL]?.trim();
  return id ? id : undefined;
}

export function stewardSessionTitle(agent: Pick<PaseoAgent, 'title'>): string {
  const trimmed = agent.title?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : 'Steward';
}

export function filterStewardSessions(
  entries: readonly StewardHistoryEntry[],
  filter: StewardHistoryFilter,
  scopeProjectId?: string,
): StewardHistoryEntry[] {
  if (filter === 'project' && scopeProjectId) {
    return entries.filter((entry) => stewardSessionProjectId(entry.agent) === scopeProjectId);
  }
  return [...entries];
}

function truncate(value: string, max: number): string {
  const clean = value.replace(/\s+/g, ' ').trim();
  const chars = [...clean];
  return chars.length > max ? `${chars.slice(0, max - 1).join('').trimEnd()}…` : clean;
}

/** Builds a concise, human-readable summary of a Steward permission request's input/detail. */
export function permissionInputSummary(request: AgentPermissionRequest): string | null {
  const detail = request.detail;
  if (detail) {
    if (detail.type === 'shell' && detail.command) return detail.command;
    if ((detail.type === 'read' || detail.type === 'edit' || detail.type === 'write') && detail.filePath) return detail.filePath;
    if (detail.type === 'search' && detail.query) return detail.query;
    if (detail.type === 'fetch' && detail.url) return detail.url;
    if (detail.type === 'plain_text' && detail.text) return truncate(detail.text, 240);
  }
  const input = request.input;
  if (!input || typeof input !== 'object') return null;

  const lines: string[] = [];
  if (typeof input.agentId === 'string' && input.agentId.trim()) {
    lines.push(`agent: ${input.agentId.trim()}`);
  }
  if (typeof input.title === 'string' && input.title.trim()) {
    lines.push(`title: ${truncate(input.title, 80)}`);
  }
  if (typeof input.provider === 'string' && input.provider.trim()) {
    lines.push(`provider: ${input.provider.trim()}`);
  }
  const promptText = typeof input.prompt === 'string'
    ? input.prompt
    : typeof input.initialPrompt === 'string'
      ? input.initialPrompt
      : undefined;
  if (promptText && promptText.trim()) {
    lines.push(`prompt: ${truncate(promptText, 220)}`);
  }
  if (lines.length > 0) return lines.join('\n');

  const entries = Object.entries(input).filter(([, v]) => v !== undefined && v !== null);
  if (entries.length === 0) return null;
  try {
    return truncate(JSON.stringify(input), 240);
  } catch {
    return null;
  }
}

const TOOL_LABELS: Record<string, string> = {
  pm_briefing: 'Checking project briefing',
  pm_home: 'Reading project portfolio',
  pm_board: 'Reading project board',
  pm_get_project: 'Reading project details',
  pm_module: 'Inspecting project module',
  pm_list_sessions: 'Listing sessions',
  pm_get_session: 'Inspecting session map',
  pm_get_turn: 'Reading session turn',
  pm_get_source: 'Reading source excerpt',
  pm_search: 'Searching records',
  pm_report: 'Recording report',
  list_agents: 'Listing Paseo agents',
  get_agent_status: 'Checking agent status',
  get_agent_activity: 'Reading agent activity',
  send_agent_prompt: 'Messaging agent',
  create_agent: 'Starting agent',
};

export function humanToolName(rawName: string): string {
  const clean = rawName
    .replace(/^mcp__[^_]+__/, '')
    .replace(/^task-manager_/, '')
    .replace(/^paseo_/, '');
  return TOOL_LABELS[clean] ?? clean;
}
