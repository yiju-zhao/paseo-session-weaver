import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { PaseoAgentConfig, PaseoClient } from '@getpaseo/client';
import { defineAgentTool, type PluginSessionOpenRequest } from '@getpaseo/plugin/server';
import { z } from 'zod';

import { DEFAULT_LLM_TIMEOUT_MS } from '../../src/understand/agent-sdk.ts';
import type { LlmCall, LlmErrorKind, LlmRunner } from '../../src/understand/llm.ts';
import { ANALYSIS_ROLE_LABEL, formatPaseoModel, parsePaseoModel } from '../../src/shared/model-settings.ts';

type Job = { call: LlmCall; provider: string; submitName: string; workspaceId: string | null; created: boolean; submitted: boolean; value?: unknown };
const submit = 'submit_analysis';
const MIN_NUDGE_REMAINING_MS = 500;

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return '{' + entries.map(([k, v]) => JSON.stringify(k) + ':' + canonicalJson(v)).join(',') + '}';
  }
  return JSON.stringify(value);
}

/**
 * OpenCode's Paseo tool bridge scopes dynamic tool definitions by working directory and rejects concurrent
 * sessions in the same `cwd` that register the same tool name with different input schemas (e.g. a live
 * `digest` run alongside a Settings `Test` probe). Scoping `submit_analysis` by schema hash on OpenCode
 * keeps identical-schema calls sharing one definition while eliminating cross-schema bridge conflicts.
 */
export function submitToolName(provider: string, outputSchema: Record<string, unknown> | undefined): string {
  if (!outputSchema || provider !== 'opencode') return submit;
  const hash = createHash('sha256').update(canonicalJson(outputSchema)).digest('hex').slice(0, 8);
  return `${submit}_${hash}`;
}

/**
 * The name a provider exposes a Paseo agent tool under. Claude sees `mcp__paseo__<name>` and OpenCode's tool
 * bridge registers `paseo_<name>`, so every instruction that names a tool has to use the exposed name.
 */
export function exposedToolName(provider: string, name: string): string {
  if (provider === 'claude') return 'mcp__paseo__' + name;
  if (provider === 'opencode') return 'paseo_' + name;
  return name;
}

/** Extracts and schema-validates a JSON value from prose or fenced ```json blocks when a worker skips `submit_analysis`. */
export function extractStructuredOutput(
  text: string | null | undefined,
  validator: z.ZodType,
): { ok: true; value: unknown } | { ok: false } {
  const trimmed = (text ?? '').trim();
  if (!trimmed) return { ok: false };
  const candidates: string[] = [trimmed];
  for (const match of trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    const inner = match[1]?.trim();
    if (inner) candidates.push(inner);
  }
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }
  const seen = new Set<string>();
  for (const raw of candidates) {
    if (seen.has(raw)) continue;
    seen.add(raw);
    try {
      const parsed: unknown = JSON.parse(raw);
      const checked = validator.safeParse(parsed);
      if (checked.success) return { ok: true, value: checked.data };
    } catch { /* try next candidate */ }
  }
  return { ok: false };
}
function canonicalDir(dir: string): string {
  try { return realpathSync(dir); }
  catch { return resolve(dir); }
}
function failureKind(message: string): LlmErrorKind {
  if (/rate.limit|\b429\b/i.test(message)) return 'rate_limit';
  if (/overload|\b529\b/i.test(message)) return 'overloaded';
  if (/unauthori[sz]ed|authentication|\b40[13]\b/i.test(message)) return 'auth';
  if (/refus(al|ed)|content.filter/i.test(message)) return 'refused';
  return 'other';
}

type AnalysisClient = Pick<PaseoClient, 'connect' | 'agents'> & Partial<Pick<PaseoClient, 'providers' | 'workspaces'>>;

function isAllowedAnalysisTool(
  req: { kind?: string; name?: string; description?: string; detail?: unknown; metadata?: Record<string, unknown> },
  toolNames: ReadonlySet<string>,
): boolean {
  if (req.kind !== 'tool') return false;
  const detail = req.detail && typeof req.detail === 'object' ? (req.detail as Record<string, unknown>) : undefined;
  const meta = req.metadata && typeof req.metadata === 'object' ? req.metadata : undefined;
  const declaredServer = (detail?.type === 'mcp' ? detail.server : undefined) ?? meta?.serverName ?? meta?.server ?? meta?.mcpServer;
  if (typeof declaredServer === 'string' && declaredServer !== 'paseo') return false;

  const candidates = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (!trimmed) return;
    for (const prefix of ['paseo.', 'paseo/', 'paseo_', 'mcp__paseo__', 'mcp_paseo_']) {
      if (trimmed.startsWith(prefix)) {
        candidates.add(trimmed.slice(prefix.length));
        return;
      }
    }
    if (!trimmed.includes('.') && !trimmed.includes('/') && !trimmed.startsWith('mcp_')) {
      candidates.add(trimmed);
    }
  };
  if (req.name === 'CodexMcpElicitation') {
    if (declaredServer !== 'paseo' || typeof req.description !== 'string') return false;
    const match = req.description.match(/^Allow the paseo MCP server to run tool "([a-z][a-z0-9_]*)"\??$/);
    if (match) candidates.add(match[1]!);
  } else {
    add(req.name);
  }
  if (declaredServer === 'paseo') {
    add(detail?.tool);
    add(meta?.tool ?? meta?.toolName);
  }
  for (const name of candidates) {
    if (toolNames.has(name)) return true;
  }
  return false;
}

async function buildWorkerConfig(
  client: AnalysisClient,
  target: { provider: string; model: string },
  call: LlmCall,
  toolNames: string[],
  expectsStructured: boolean,
  submitName: string,
): Promise<PaseoAgentConfig> {
  const providerSpec = formatPaseoModel(target.provider, target.model);
  if (target.provider === 'claude') {
    const names = toolNames.map(n => 'mcp__paseo__' + n);
    const profile = 'task-manager-analysis';
    const systemPrompt = expectsStructured
      ? call.system + `\nAfter finishing the requested work, call mcp__paseo__${submitName} with the result, then end your turn.`
      : call.system;
    return {
      provider: providerSpec,
      modeId: 'default',
      systemPrompt,
      options: {
        allowedTools: names,
        extraArgs: {
          agent: profile,
          agents: JSON.stringify({ [profile]: { description: 'Isolated project analysis worker', prompt: '', tools: names } }),
          'max-turns': String(call.maxTurns + 1),
        },
      },
    };
  }

  const scopeHint = '\nYou are a background analysis worker. Do not run shell commands, inspect or modify files, or use unrelated tools; only use the provided analysis tools.';
  const submitHint = expectsStructured
    ? `\nAfter finishing the requested work, call the ${exposedToolName(target.provider, submitName)} tool with the result, then end your turn.`
    : '';
  const systemPrompt = call.system + scopeHint + submitHint;

  if (target.provider === 'codex') {
    return {
      provider: providerSpec,
      modeId: 'auto',
      systemPrompt,
      options: {
        approval_policy: 'on-request',
        sandbox_mode: 'read-only',
        web_search: 'disabled',
      },
    };
  }

  if (target.provider === 'opencode') {
    return {
      provider: providerSpec,
      modeId: 'build',
      systemPrompt,
      options: {
        permission: {
          read: 'deny',
          edit: 'deny',
          bash: 'deny',
          glob: 'deny',
          grep: 'deny',
          list: 'deny',
          task: 'deny',
          webfetch: 'deny',
          websearch: 'deny',
          codesearch: 'deny',
          external_directory: 'deny',
          question: 'deny',
          todowrite: 'deny',
        },
      },
    };
  }

  if (target.provider === 'antigravity') {
    return {
      provider: providerSpec,
      modeId: 'full-access',
      systemPrompt,
    };
  }

  let modeId: string | undefined;
  try {
    const listed = await client.providers?.listModes(target.provider);
    modeId = listed?.modes?.find((mode) => (mode as { isUnattended?: boolean }).isUnattended === true)?.id;
  } catch { /* fall back to provider default mode */ }

  return {
    provider: providerSpec,
    ...(modeId ? { modeId } : {}),
    systemPrompt,
  };
}

export function analysisAgents(client: AnalysisClient, stateRoot: string) {
  const jobs = new Map<string, Job>();
  const shutdown = new AbortController();
  const cwd = join(stateRoot, 'analysis');
  function open(request: PluginSessionOpenRequest) {
    if (request.labels[ANALYSIS_ROLE_LABEL] !== 'analysis' || request.purpose !== 'interactive') return;
    const job = jobs.get(request.agentId);
    if (!job || !request.background || request.provider !== job.provider || canonicalDir(request.cwd) !== canonicalDir(cwd)) {
      throw new Error('No active Task Manager analysis job for this worker.');
    }
    if (request.workspaceId) job.workspaceId = request.workspaceId;
    const expectsStructured = job.call.outputSchema !== undefined;
    const active = (id: string) => jobs.get(id) === job && !shutdown.signal.aborted && (!expectsStructured || !job.submitted);
    const tools = (job.call.tools ?? []).map(tool => defineAgentTool({
      name: tool.name,
      description: tool.description,
      input: z.strictObject(tool.input),
      execute: async (args, ctx) => {
        if (!active(ctx.agent.id)) throw new Error('Analysis job closed.');
        return tool.handler(args);
      },
    }));
    if (expectsStructured) {
      tools.push(defineAgentTool({
        name: job.submitName,
        description: 'Submit the completed analysis exactly once, then finish the turn.',
        input: z.fromJSONSchema(job.call.outputSchema!),
        execute: (value, ctx) => {
          if (!active(ctx.agent.id)) throw new Error('Analysis job closed.');
          job.value = value;
          job.submitted = true;
          return { text: 'Analysis accepted.' };
        },
      }));
    }
    const env = request.provider === 'claude' ? { ...request.env, ENABLE_TOOL_SEARCH: 'false' } : request.env;
    const submitTool = exposedToolName(request.provider, job.submitName);
    const appendSystemPrompt = expectsStructured
      ? [
          ...(request.appendSystemPrompt ?? []),
          `When finished, call ${submitTool} with the JSON result matching its schema, then end your turn.`,
        ]
      : request.appendSystemPrompt;
    return { ...request, ...(appendSystemPrompt ? { appendSystemPrompt } : {}), tools, env };
  }
  const run: LlmRunner = async call => {
    const started = Date.now();
    const id = randomUUID();
    const target = parsePaseoModel(call.model);
    const submitName = submitToolName(target.provider, call.outputSchema);
    const job: Job = { call, provider: target.provider, submitName, workspaceId: null, created: false, submitted: false };
    const expectsStructured = call.outputSchema !== undefined;
    const outputValidator = expectsStructured ? z.fromJSONSchema(call.outputSchema!) : undefined;
    const submitTool = exposedToolName(target.provider, submitName);
    const timeout = call.timeoutMs ?? DEFAULT_LLM_TIMEOUT_MS;
    const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(timeout)]);
    const toolNames = [...(call.tools ?? []).map(t => t.name), ...(expectsStructured ? [submitName] : [])];
    const createAndRun = async () => {
      await mkdir(cwd, { recursive: true, mode: 0o700 });
      await client.connect();
      signal.throwIfAborted();
      const workerConfig = await buildWorkerConfig(client, target, call, toolNames, expectsStructured, submitName);
      const handle = await client.agents.create({
        agentId: id,
        cwd,
        background: true,
        title: 'Task Manager · ' + call.role,
        labels: { [ANALYSIS_ROLE_LABEL]: 'analysis' },
        config: workerConfig,
      });
      job.created = true;
      if (handle.workspaceId) job.workspaceId = handle.workspaceId;
      if (signal.aborted) {
        await handle.archive();
        signal.throwIfAborted();
      }
      const allowedToolSet = new Set(toolNames);
      const maxPermissions = Math.max(10, (call.maxTurns + 2) * 4);
      let handledPermissions = 0;
      const runTurn = async (prompt: string) => {
        let turnResult = await handle.run(prompt, { timeoutMs: Math.max(1, timeout - (Date.now() - started)) });
        while (turnResult.status === 'permission' && handledPermissions < maxPermissions) {
          const pending = turnResult.final?.pendingPermissions ?? handle.pendingPermissions ?? [];
          if (pending.length === 0 || signal.aborted) break;
          for (const req of pending) {
            handledPermissions += 1;
            const allowed = isAllowedAnalysisTool(req, allowedToolSet);
            const allowAction = req.actions?.find(a => a.behavior === 'allow')?.id;
            const denyAction = req.actions?.find(a => a.behavior === 'deny')?.id;
            await handle.respondToPermission({
              requestId: req.id,
              response: allowed
                ? { behavior: 'allow', ...(allowAction ? { selectedActionId: allowAction } : {}) }
                : {
                    behavior: 'deny',
                    ...(denyAction ? { selectedActionId: denyAction } : {}),
                    message: 'Analysis workers may only call their attached analysis tools.',
                  },
            });
          }
          const remaining = timeout - (Date.now() - started);
          if (remaining <= 0 || signal.aborted) break;
          turnResult = await handle.waitForFinish(Math.max(1, remaining));
        }
        return turnResult;
      };

      let result = await runTurn(call.prompt);
      if (result.status !== 'idle') {
        const message = result.error || 'Paseo analysis ended with status ' + result.status;
        return { ok: false, kind: failureKind(message), message, durationMs: Date.now() - started } as const;
      }

      if (expectsStructured && !job.submitted && outputValidator) {
        const prose = extractStructuredOutput(result.lastMessage, outputValidator);
        if (prose.ok) {
          job.value = prose.value;
          job.submitted = true;
        } else if (!signal.aborted && timeout - (Date.now() - started) > MIN_NUDGE_REMAINING_MS) {
          // Give the worker one concise nudge when it answered in plain text instead of calling `submit_analysis`.
          result = await runTurn(`Do not answer in plain text. Call ${submitTool} now with the finished JSON result matching its schema.`);
          if (result.status !== 'idle') {
            const message = result.error || 'Paseo analysis ended with status ' + result.status;
            return { ok: false, kind: failureKind(message), message, durationMs: Date.now() - started } as const;
          }
          if (!job.submitted) {
            const retryProse = extractStructuredOutput(result.lastMessage, outputValidator);
            if (retryProse.ok) {
              job.value = retryProse.value;
              job.submitted = true;
            }
          }
        }
      }

      const durationMs = Date.now() - started;
      if (expectsStructured && !job.submitted) return { ok: false, kind: 'bad_output', message: 'Worker ended without submitting its analysis.', durationMs } as const;
      const usage = result.final?.lastUsage;
      return { ok: true, text: result.lastMessage ?? '', structured: expectsStructured ? job.value : undefined, durationMs, costUsd: usage?.totalCostUsd ?? null,
        usage: { input_tokens: usage?.inputTokens ?? null, output_tokens: usage?.outputTokens ?? null, cache_read_tokens: usage?.cachedInputTokens ?? null } } as const;
    };
    if (signal.aborted) return { ok: false, kind: 'other', message: 'Analysis is shutting down.', durationMs: 0 };
    jobs.set(id, job);
    const aborted = Promise.withResolvers<never>();
    const abort = () => aborted.reject(new Error('Paseo analysis timed out or was stopped.'));
    signal.addEventListener('abort', abort, { once: true });
    try { return await Promise.race([createAndRun(), aborted.promise]); }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, kind: failureKind(message), message, durationMs: Date.now() - started };
    } finally {
      jobs.delete(id);
      signal.removeEventListener('abort', abort);
      if (job.created) {
        const ref = client.agents.ref(id);
        if (!job.workspaceId && typeof ref.refresh === 'function') {
          try {
            const snapshot = await ref.refresh();
            if (snapshot?.agent?.workspaceId) job.workspaceId = snapshot.agent.workspaceId;
          } catch { /* ignore lookup failure during cleanup */ }
        }
        try { await ref.archive(); }
        catch (error) { console.warn('Could not archive analysis worker', id, String(error)); }
      }
      if (job.workspaceId && client.workspaces) {
        try { await client.workspaces.archive(job.workspaceId); }
        catch (error) { console.warn('Could not archive analysis workspace', job.workspaceId, String(error)); }
      }
    }
  };
  /** Archives any orphaned background analysis workspaces left behind by earlier runs or crashes. */
  async function sweepOrphanWorkspaces(): Promise<number> {
    if (!client.workspaces || shutdown.signal.aborted) return 0;
    await client.connect();
    const targetDir = canonicalDir(cwd);
    const activeWorkspaceIds = new Set<string>();
    for (const job of jobs.values()) {
      if (job.workspaceId) activeWorkspaceIds.add(job.workspaceId);
    }
    let archived = 0;
    let cursor: string | undefined;
    for (let pageIndex = 0; pageIndex < 20; pageIndex += 1) {
      if (shutdown.signal.aborted) break;
      const page = await client.workspaces.list({
        filter: { includeBackground: true },
        page: { limit: 100, ...(cursor ? { cursor } : {}) },
      });
      for (const ws of page.entries) {
        if (ws.background !== true || ws.archivingAt) continue;
        if (activeWorkspaceIds.has(ws.id)) continue;
        const dir = ws.workspaceDirectory ?? ws.projectRootPath;
        if (!dir || canonicalDir(dir) !== targetDir) continue;
        try {
          await client.workspaces.archive(ws.id);
          archived += 1;
        } catch (error) {
          console.warn('Could not archive orphaned analysis workspace', ws.id, String(error));
        }
      }
      cursor = page.pageInfo?.hasMore ? (page.pageInfo.nextCursor ?? undefined) : undefined;
      if (!cursor) break;
    }
    return archived;
  }
  return { open, run, sweepOrphanWorkspaces, stop: () => shutdown.abort() };
}
