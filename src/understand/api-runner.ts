import { z } from 'zod';
import { parseModelRef, type ModelSelection } from '../shared/model-settings.ts';
import type { DirectProvider, Settings } from '../server/settings.ts';
import { DEFAULT_LLM_TIMEOUT_MS } from './agent-sdk.ts';
import type { LlmCall, LlmErrorKind, LlmResult, LlmRunner } from './llm.ts';
import type { ToolDef, ToolOutput } from './tool-def.ts';

/** Where each vendor's API lives. A custom provider brings its own base URL and speaks OpenAI's format. */
export const ENDPOINTS = {
  anthropic: 'https://api.anthropic.com/v1',
  openai: 'https://api.openai.com/v1',
  gemini: 'https://generativelanguage.googleapis.com/v1beta',
  openrouter: 'https://openrouter.ai/api/v1',
} as const;

const PROVIDER_NAMES: Record<DirectProvider, string> = {
  anthropic: 'Anthropic', openai: 'OpenAI', gemini: 'Gemini', openrouter: 'OpenRouter', custom: 'custom endpoint',
};

/** What one direct call needs, or why it cannot run. */
export type DirectAccess = { key: string; baseUrl: string } | { problem: string };

/** The key of `provider`, and its endpoint: the vendor's own, or the one a custom endpoint was given. */
export function directAccess(settings: Pick<Settings, 'providers' | 'secret'>, provider: DirectProvider): DirectAccess {
  const baseUrl = provider === 'custom' ? settings.providers().custom.baseUrl : ENDPOINTS[provider];
  if (!baseUrl) return { problem: 'The custom endpoint has no base URL.' };
  const key = settings.secret(provider);
  if (key === null) return { problem: `No ${PROVIDER_NAMES[provider]} key is saved.` };
  return { key, baseUrl };
}

type Usage = { input_tokens: number; output_tokens: number; cache_read_tokens: number };
type ToolCall = { id: string; name: string; args: unknown };
type ToolResult = { call: ToolCall; output: ToolOutput };
/** One model answer: its text, the tools it asks for, and what the request cost. */
type Step = { text: string; calls: ToolCall[]; refused: boolean; usage: Usage; costUsd: number | null };
type ToolSpec = { name: string; description: string; parameters: Record<string, unknown> };
type Turn = { system: string; model: string; effort?: string; tools: ToolSpec[] };

/** Speaks one API shape: builds requests, reads answers, and extends the conversation with them. */
type Vendor = {
  url(baseUrl: string, turn: Turn): string;
  headers(key: string): Record<string, string>;
  start(prompt: string): unknown[];
  request(conversation: unknown[], turn: Turn): unknown;
  read(body: Record<string, unknown>): Step;
  /** The answer that asked for tools, so the API sees its own tool requests again. */
  answer(conversation: unknown[], body: Record<string, unknown>): void;
  results(conversation: unknown[], results: ToolResult[]): void;
  /** A plain note from us, for a model that answers in prose where a tool call was asked for. */
  note(conversation: unknown[], text: string): void;
};

const SUBMIT = 'submit_result';
/** Anthropic requires an output limit; newer Claude 3.7 / 4+ models allow >= 32K, while legacy 3.5 / 3.0 models cap lower. */
function anthropicMaxOutputTokens(model: string): number {
  if (/^claude-3-5-/i.test(model)) return 8_192;
  if (/^claude-3-(?!7)/i.test(model)) return 4_096;
  return 32_000;
}
/** Gemini ends a safety-blocked answer with one of these finish reasons. */
const GEMINI_SAFETY = new Set(['SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII']);
/** JSON Schema keys some APIs reject. */
const UNSCHEMA = new Set(['$schema', '$id', '$defs', 'additionalProperties', 'unevaluatedProperties', 'examples', 'deprecated', 'readOnly', 'writeOnly']);

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}
function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}
function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}
function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}
/** Tool output marked as an error where the API has no flag for it. */
function marked(output: ToolOutput): string {
  return output.isError ? 'Error: ' + output.text : output.text;
}
/** The object in a JSON string, also when the model wrapped it in a code fence. */
function jsonObject(value: string): Record<string, unknown> | null {
  try {
    return record(JSON.parse(value.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')));
  } catch {
    return null;
  }
}
/** The same schema without the keys some APIs refuse. */
function portable(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(portable);
  const object = record(schema);
  if (!object) return schema;
  return Object.fromEntries(Object.entries(object).filter(([key]) => !UNSCHEMA.has(key)).map(([key, value]) => [key, portable(value)]));
}
/** Builds a Gemini function declaration, omitting `parameters` for zero-arg tools which Gemini v1beta rejects with 400. */
function geminiFunctionDeclaration({ name, description, parameters }: ToolSpec): Record<string, unknown> {
  const cleaned = record(portable(parameters));
  const props = cleaned ? record(cleaned.properties) : null;
  const isEmptyObject = cleaned?.type === 'object' && props !== null && Object.keys(props).length === 0;
  return isEmptyObject ? { name, description } : { name, description, parameters: cleaned ?? portable(parameters) };
}
/** Every tool call of one answer. APIs without call ids get the call's position as its id. */
function callsOf(items: unknown[], read: (item: Record<string, unknown>, id: string) => ToolCall | null): ToolCall[] {
  return items.flatMap((raw, index) => {
    const item = record(raw);
    if (!item) return [];
    const call = read(item, 'call_' + index);
    return call ? [call] : [];
  });
}

const openAi: Vendor = {
  url: (baseUrl) => baseUrl + '/chat/completions',
  headers: (key) => ({ authorization: 'Bearer ' + key }),
  start: (prompt) => [{ role: 'user', content: prompt }],
  request: (conversation, { system, model, tools }) => ({ model, messages: [{ role: 'system', content: system }, ...conversation], ...(tools.length > 0 ? { tools: tools.map((tool) => ({ type: 'function', function: tool })) } : {}) }),
  read: (body) => {
    const choice = record(list(body.choices)[0]) ?? {};
    const message = record(choice.message) ?? {};
    const usage = record(body.usage);
    return {
      text: text(message.content),
      calls: callsOf(list(message.tool_calls), (call, id) => {
        const fn = record(call.function);
        return fn && { id: text(call.id) || id, name: text(fn.name), args: jsonObject(text(fn.arguments)) ?? {} };
      }),
      refused: text(message.refusal) !== '' || choice.finish_reason === 'content_filter',
      usage: { input_tokens: num(usage?.prompt_tokens), output_tokens: num(usage?.completion_tokens), cache_read_tokens: num(record(usage?.prompt_tokens_details)?.cached_tokens) },
      costUsd: num(usage?.cost) || null,
    };
  },
  answer: (conversation, body) => {
    const message = record(list(body.choices)[0])?.message;
    if (message) conversation.push(message);
  },
  results: (conversation, results) => {
    for (const { call, output } of results) conversation.push({ role: 'tool', tool_call_id: call.id, content: marked(output) });
  },
  note: (conversation, note) => { conversation.push({ role: 'user', content: note }); },
};

const anthropic: Vendor = {
  url: (baseUrl) => baseUrl + '/messages',
  headers: (key) => ({ 'x-api-key': key, 'anthropic-version': '2023-06-01' }),
  start: (prompt) => [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
  request: (conversation, { system, model, effort, tools }) => ({ model, max_tokens: anthropicMaxOutputTokens(model), system, messages: conversation,
    ...(effort === 'off'
      ? { thinking: { type: 'disabled' } }
      : effort
        ? {
            output_config: { effort },
            ...(effort === 'xhigh' || effort === 'max' ? { thinking: { type: 'adaptive' } } : {}),
          }
        : {}),
    ...(tools.length > 0 ? { tools: tools.map(({ name, description, parameters }) => ({ name, description, input_schema: parameters })) } : {}) }),
  read: (body) => {
    const blocks = list(body.content);
    const usage = record(body.usage) ?? {};
    return {
      text: blocks.flatMap((raw) => { const block = record(raw); return block?.type === 'text' ? [text(block.text)] : []; }).join('\n'),
      calls: callsOf(blocks, (block, id) => (block.type === 'tool_use' ? { id: text(block.id) || id, name: text(block.name), args: block.input ?? {} } : null)),
      refused: body.stop_reason === 'refusal',
      usage: { input_tokens: num(usage.input_tokens), output_tokens: num(usage.output_tokens), cache_read_tokens: num(usage.cache_read_input_tokens) },
      costUsd: null,
    };
  },
  answer: (conversation, body) => { conversation.push({ role: 'assistant', content: body.content }); },
  // Every tool use of one answer gets its result in the same user turn, as the API requires.
  results: (conversation, results) => {
    conversation.push({ role: 'user', content: results.map(({ call, output }) => ({ type: 'tool_result', tool_use_id: call.id, content: marked(output), ...(output.isError ? { is_error: true } : {}) })) });
  },
  note: (conversation, note) => { conversation.push({ role: 'user', content: [{ type: 'text', text: note }] }); },
};

const gemini: Vendor = {
  url: (baseUrl, { model }) => baseUrl + '/models/' + encodeURIComponent(model) + ':generateContent',
  headers: (key) => ({ 'x-goog-api-key': key }),
  start: (prompt) => [{ role: 'user', parts: [{ text: prompt }] }],
  request: (conversation, { system, tools }) => ({
    ...(system ? { system_instruction: { parts: [{ text: system }] } } : {}), contents: conversation,
    ...(tools.length > 0 ? { tools: [{ functionDeclarations: tools.map(geminiFunctionDeclaration) }] } : {}),
  }),
  read: (body) => {
    const candidate = record(list(body.candidates)[0]) ?? {};
    const parts = list(record(candidate.content)?.parts);
    const usage = record(body.usageMetadata) ?? {};
    const reason = record(body.promptFeedback)?.blockReason;
    return {
      text: parts.flatMap((raw) => { const part = record(raw); return part && typeof part.text === 'string' && part.thought !== true ? [part.text] : []; }).join('\n'),
      calls: callsOf(parts, (part, id) => {
        const call = record(part.functionCall);
        return call ? { id, name: text(call.name), args: call.args ?? {} } : null;
      }),
      refused: text(reason) !== '' || GEMINI_SAFETY.has(text(candidate.finishReason)),
      usage: { input_tokens: num(usage.promptTokenCount), output_tokens: num(usage.candidatesTokenCount), cache_read_tokens: num(usage.cachedContentTokenCount) },
      costUsd: null,
    };
  },
  answer: (conversation, body) => {
    const content = record(list(body.candidates)[0])?.content;
    if (content) conversation.push(content);
  },
  // Tool results are `user` turns, all of one answer in one turn, so user and model keep alternating.
  results: (conversation, results) => {
    conversation.push({ role: 'user', parts: results.map(({ call, output }) => ({ functionResponse: { name: call.name, response: { result: marked(output) } } })) });
  },
  note: (conversation, note) => { conversation.push({ role: 'user', parts: [{ text: note }] }); },
};

const VENDORS: Record<DirectProvider, Vendor> = { openai: openAi, openrouter: openAi, custom: openAi, anthropic, gemini };

function failureKind(status: number): LlmErrorKind {
  if (status === 429) return 'rate_limit';
  if (status === 529) return 'overloaded';
  if (status === 401 || status === 403) return 'auth';
  return 'other';
}
/** The vendor's own explanation of a refused request. */
export function httpFailureMessage(status: number, body: string): string {
  try {
    const error = record(record(JSON.parse(body))?.error);
    return text(error?.message) || text(error?.type) || `${status} ${body.slice(0, 200)}`;
  } catch {
    return `${status} ${body.slice(0, 200)}`;
  }
}

/** Validates the arguments the model sent, as the Claude Agent SDK does, and keeps a throwing handler from ending the run. */
async function run(tool: ToolDef, asked: ToolCall): Promise<ToolOutput> {
  const parsed = z.object(tool.input).safeParse(asked.args);
  if (!parsed.success) {
    return { text: `Invalid arguments for ${tool.name}: ${parsed.error.issues.map((issue) => issue.path.join('.') + ' ' + issue.message).join('; ')}`, isError: true };
  }
  try {
    return await tool.handler(parsed.data);
  } catch (error) {
    return { text: `tool ${tool.name} failed: ${error instanceof Error ? error.message : String(error)}`, isError: true };
  }
}

/**
 * Runs calls by talking to a vendor API directly with that vendor's key. Tools go through the API's function calling,
 * and a call with an output schema ends when the model calls `submit_result` with the result, the way the Paseo worker
 * does. `access` is read at every call, so a key saved while the center runs is used from the next call on.
 */
export function apiRunner(access: (provider: DirectProvider) => DirectAccess, fetchImpl: typeof fetch = fetch): LlmRunner {
  return async (call) => {
    const started = Date.now();
    const fail = (kind: LlmErrorKind, message: string): LlmResult => ({ ok: false, kind, message, durationMs: Date.now() - started });
    let selection: ModelSelection;
    try {
      selection = parseModelRef(call.model);
    } catch (error) {
      return fail('other', (error as Error).message);
    }
    if (selection.provider === 'paseo') return fail('other', 'Paseo does not take direct API calls');
    const vendor = VENDORS[selection.provider];
    const target = access(selection.provider);
    if ('problem' in target) return fail('auth', target.problem);

    const tools = new Map<string, ToolDef>((call.tools ?? []).map((tool) => [tool.name, tool]));
    const turn: Turn = { model: selection.model, ...(call.effort ? { effort: call.effort } : {}), system: call.system,
      tools: [...tools.values()].map((tool) => ({ name: tool.name, description: tool.description, parameters: portable(z.toJSONSchema(z.object(tool.input))) as Record<string, unknown> })) };
    if (call.outputSchema) {
      // A structured result comes back as the arguments of one last tool call, which every API checks is JSON.
      turn.tools.push({ name: SUBMIT, description: 'Submit the finished result, then stop.', parameters: portable(call.outputSchema) as Record<string, unknown> });
      turn.system += `\nWhen the work is done, call ${SUBMIT} with the result as its arguments, then stop.`;
    }
    const conversation = vendor.start(call.prompt);
    const timeoutMs = call.timeoutMs ?? DEFAULT_LLM_TIMEOUT_MS;
    const usage: Usage = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0 };
    let costUsd: number | null = null;
    /** The result of a call that asked for a schema: `submit_result` arguments, or JSON found in a prose answer. */
    let structured: unknown = null;
    let nudged = false;

    for (let turns = 0; ; turns++) {
      if (turns >= call.maxTurns) return fail(call.outputSchema ? 'bad_output' : 'other', `the model run used up its ${call.maxTurns} turns`);
      let response: Response;
      try {
        response = await fetchImpl(vendor.url(target.baseUrl, turn), {
          method: 'POST', headers: { 'content-type': 'application/json', ...vendor.headers(target.key) },
          body: JSON.stringify(vendor.request(conversation, turn)), signal: AbortSignal.timeout(Math.max(1, timeoutMs - (Date.now() - started))),
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return fail('other', error instanceof Error && error.name === 'TimeoutError' ? `the model call timed out after ${timeoutMs}ms` : message);
      }
      const raw = await response.text();
      if (!response.ok) return fail(failureKind(response.status), httpFailureMessage(response.status, raw));
      let body: Record<string, unknown> | null;
      try {
        body = record(JSON.parse(raw));
      } catch {
        body = null;
      }
      if (!body) return fail('bad_output', 'the model API answered with something other than a JSON object');
      const step = vendor.read(body);
      usage.input_tokens += step.usage.input_tokens;
      usage.output_tokens += step.usage.output_tokens;
      usage.cache_read_tokens += step.usage.cache_read_tokens;
      if (step.costUsd !== null) costUsd = (costUsd ?? 0) + step.costUsd;
      if (step.refused) return fail('refused', step.text || 'provider declined to process this request');

      const results: ToolResult[] = [];
      for (const asked of step.calls) {
        if (call.outputSchema && asked.name === SUBMIT) structured = asked.args;
        else {
          const tool = tools.get(asked.name);
          results.push({ call: asked, output: tool ? await run(tool, asked) : { text: `There is no tool named ${asked.name}.`, isError: true } });
        }
      }
      const finish = (): LlmResult => ({ ok: true, text: step.text, structured, usage, costUsd, durationMs: Date.now() - started });
      if (structured !== null) return finish();
      if (results.length > 0) {
        vendor.answer(conversation, body);
        vendor.results(conversation, results);
      } else if (!call.outputSchema) return finish();
      // A schema was asked for but answered in prose: take the JSON when it is there, else ask once for the tool call.
      else {
        const prose = jsonObject(step.text);
        if (prose !== null) {
          structured = prose;
          return finish();
        }
        if (nudged) return fail('bad_output', 'the model returned no structured output');
        nudged = true;
        vendor.answer(conversation, body);
        vendor.note(conversation, `Do not answer in text. Call ${SUBMIT} now with the finished result as its arguments.`);
      }
    }
  };
}
