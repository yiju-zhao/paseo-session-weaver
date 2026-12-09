import { describe, expect, test } from 'vitest';

import {
  filterStewardSessions, humanToolName, permissionInputSummary, stewardSessionProjectId, stewardSessionTitle,
  type StewardHistoryEntry,
} from '../client/steward-model.ts';
import { createStewardStore, stewardDraftKey } from '../client/steward-store.ts';

describe('stewardStore cross-screen persistence and handoff', () => {
  test('preserves active conversation, tab, scroll offset, and draft when navigating citations on desktop', () => {
    const store = createStewardStore();
    store.open('host-a', { scope: { projectId: 'p_1', projectTitle: 'Speculative Decoding' } });
    store.selectAgent('host-a', 'agent-steward-1', { projectId: 'p_1', projectTitle: 'Speculative Decoding' });
    store.setSelectedSection('host-a', 'agent-steward-1:12', 1);
    store.setScrollOffset('host-a', 'agent-steward-1', 420);
    store.setDraft('host-a', stewardDraftKey('agent-steward-1', 'p_1'), 'Follow-up draft');

    // Citation click while side panel is open on desktop keeps everything intact.
    const next = store.prepareForNavigation('host-a', { compact: false });
    expect(next.open).toBe(true);
    expect(next.layoutMode).toBe('side');
    expect(next.activeAgentId).toBe('agent-steward-1');
    expect(next.selectedSections['agent-steward-1:12']).toBe(1);
    expect(next.scrollOffsets['agent-steward-1']).toBe(420);
    expect(next.drafts['agent:agent-steward-1']).toBe('Follow-up draft');
  });

  test('docks workbench mode into a side panel when clicking a citation on desktop', () => {
    const store = createStewardStore();
    store.open('host-a', { layoutMode: 'workbench' });
    store.selectAgent('host-a', 'agent-steward-2');
    expect(store.get('host-a').layoutMode).toBe('workbench');

    const docked = store.prepareForNavigation('host-a', { compact: false });
    expect(docked.open).toBe(true);
    expect(docked.layoutMode).toBe('side');
    expect(docked.activeAgentId).toBe('agent-steward-2');
  });

  test('collapses on compact layouts during citation navigation while preserving conversation for instant return', () => {
    const store = createStewardStore();
    store.open('host-a');
    store.selectAgent('host-a', 'agent-steward-3');
    store.setSelectedSection('host-a', 'agent-steward-3:5', 2);
    store.setScrollOffset('host-a', 'agent-steward-3', 180);

    const collapsed = store.prepareForNavigation('host-a', { compact: true });
    expect(collapsed.open).toBe(false);
    expect(collapsed.activeAgentId).toBe('agent-steward-3');
    expect(collapsed.selectedSections['agent-steward-3:5']).toBe(2);
    expect(collapsed.scrollOffsets['agent-steward-3']).toBe(180);

    // Returning via Back to Steward restores exact active conversation & state.
    const restored = store.open('host-a');
    expect(restored.open).toBe(true);
    expect(restored.activeAgentId).toBe('agent-steward-3');
    expect(restored.selectedSections['agent-steward-3:5']).toBe(2);
    expect(restored.scrollOffsets['agent-steward-3']).toBe(180);
  });

  test('hands off an active workspace-panel Steward conversation into the main host dock', () => {
    const store = createStewardStore();
    store.open('host-a:ws:ws1', { scope: { projectId: 'p_9', projectTitle: 'Miles' } });
    store.selectAgent('host-a:ws:ws1', 'agent-ws-steward', { projectId: 'p_9', projectTitle: 'Miles' });
    store.setSelectedSection('host-a:ws:ws1', 'agent-ws-steward:3', 1);
    store.setScrollOffset('host-a:ws:ws1', 'agent-ws-steward', 260);

    const handed = store.handoff('host-a:ws:ws1', 'host-a', { compact: false });
    expect(handed.open).toBe(true);
    expect(handed.layoutMode).toBe('side');
    expect(handed.activeAgentId).toBe('agent-ws-steward');
    expect(handed.scope).toEqual({ projectId: 'p_9', projectTitle: 'Miles' });
    expect(handed.selectedSections['agent-ws-steward:3']).toBe(1);
    expect(handed.scrollOffsets['agent-ws-steward']).toBe(260);
  });

  test('deduplicates handled request keys and isolates namespaces across hosts', () => {
    const store = createStewardStore();
    store.open('host-a', { request: 'req-1' });
    expect(store.get('host-a').open).toBe(true);
    expect(store.get('host-b').open).toBe(false);

    store.close('host-a');
    expect(store.get('host-a').open).toBe(false);

    // Re-mounting with the same request key must not force-reopen after user closed Steward.
    store.open('host-a', { request: 'req-1' });
    expect(store.get('host-a').open).toBe(false);

    // A fresh request key opens Steward again.
    store.open('host-a', { request: 'req-2' });
    expect(store.get('host-a').open).toBe(true);
  });

  test('switching to a different project scope starts a fresh chat filtered to that project', () => {
    const store = createStewardStore();
    store.open('host-a', { scope: { projectId: 'p_1', projectTitle: 'Alpha' } });
    store.selectAgent('host-a', 'agent-alpha', { projectId: 'p_1', projectTitle: 'Alpha' });

    // Re-opening on same project preserves the active conversation.
    store.open('host-a', { scope: { projectId: 'p_1', projectTitle: 'Alpha' } });
    expect(store.get('host-a').activeAgentId).toBe('agent-alpha');

    // Opening Ask Steward from another project switches scope & starts a fresh chat.
    const next = store.open('host-a', { scope: { projectId: 'p_2', projectTitle: 'Beta' } });
    expect(next.activeAgentId).toBeNull();
    expect(next.scope).toEqual({ projectId: 'p_2', projectTitle: 'Beta' });
    expect(next.historyFilter).toBe('project');
  });
});

describe('Steward history, permission, and tool label helpers', () => {
  test('filters Steward history entries by project label and resolves fallback titles', () => {
    const entries = [
      { agent: { id: 'a1', title: 'Speculative decoding smoke?', labels: { 'task-manager/role': 'steward', 'task-manager/project': 'p_1' } } },
      { agent: { id: 'a2', title: '   ', labels: { 'task-manager/role': 'steward', 'task-manager/project': 'p_2' } } },
      { agent: { id: 'a3', title: null, labels: { 'task-manager/role': 'steward' } } },
    ] as unknown as StewardHistoryEntry[];

    expect(stewardSessionTitle(entries[0].agent)).toBe('Speculative decoding smoke?');
    expect(stewardSessionTitle(entries[1].agent)).toBe('Steward');
    expect(stewardSessionTitle(entries[2].agent)).toBe('Steward');
    expect(stewardSessionProjectId(entries[0].agent)).toBe('p_1');
    expect(stewardSessionProjectId(entries[2].agent)).toBeUndefined();

    expect(filterStewardSessions(entries, 'all', 'p_1').map((e) => e.agent.id)).toEqual(['a1', 'a2', 'a3']);
    expect(filterStewardSessions(entries, 'project', 'p_1').map((e) => e.agent.id)).toEqual(['a1']);
    expect(filterStewardSessions(entries, 'project', undefined).map((e) => e.agent.id)).toEqual(['a1', 'a2', 'a3']);
  });

  test('formats concise permission summaries for coordination and tool calls', () => {
    expect(permissionInputSummary({
      id: 'perm-1',
      provider: 'claude',
      name: 'mcp__paseo__send_agent_prompt',
      kind: 'tool',
      input: { agentId: 'worker-42', prompt: 'Please re-run the NPU rollout smoke test with ROLLOUT_TOP_P=1.' },
    })).toBe('agent: worker-42\nprompt: Please re-run the NPU rollout smoke test with ROLLOUT_TOP_P=1.');

    expect(permissionInputSummary({
      id: 'perm-2',
      provider: 'claude',
      name: 'Bash',
      kind: 'tool',
      detail: { type: 'shell', command: 'git status' },
    })).toBe('git status');
  });

  test('humanizes board and Paseo MCP tool names across providers', () => {
    expect(humanToolName('mcp__paseo__pm_briefing')).toBe('Checking project briefing');
    expect(humanToolName('mcp__agent-pm__pm_get_turn')).toBe('Reading session turn');
    expect(humanToolName('paseo_pm_get_source')).toBe('Reading source excerpt');
    expect(humanToolName('mcp__paseo__send_agent_prompt')).toBe('Messaging agent');
    expect(humanToolName('custom_tool')).toBe('custom_tool');
  });
});
