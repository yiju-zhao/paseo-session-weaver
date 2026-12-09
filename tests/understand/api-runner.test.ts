import { expect, test, vi } from 'vitest';
import { z } from 'zod';
import { apiRunner, directAccess, ENDPOINTS, type DirectAccess } from '../../src/understand/api-runner.ts';
import type { LlmCall } from '../../src/understand/llm.ts';
import type { Providers, Settings } from '../../src/server/settings.ts';

// Every response here is scripted, so nothing in this file reaches a vendor.
type Sent = {
  model: string; max_tokens: number; system: string; system_instruction: unknown;
  messages: Array<Record<string, unknown>>; contents: Array<Record<string, unknown>>;
  tools: Array<{ function?: { name: string }; functionDeclarations?: Array<{ parameters: Record<string, unknown> }> }>;
};
const key = 'sk-test-key-0001';
const grant = (baseUrl: string = ENDPOINTS.openai) => (): DirectAccess => ({ key, baseUrl });

/** A run whose answers are `bodies`, in order, each answered with `status`. */
function api(bodies: unknown[], access: () => DirectAccess = grant(), status = 200) {
  const requests: Array<{ url: string; headers: Record<string, string>; body: Sent }> = [];
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    requests.push({ url: String(url), headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) as Sent });
    return new Response(JSON.stringify(bodies.shift() ?? {}), { status });
  });
  return { run: apiRunner(access, fetch as typeof globalThis.fetch), requests };
}

const tool = (handler = vi.fn(async () => ({ text: 'found' }))) => ({ name: 'lookup', description: 'Look a project up', input: { id: z.string() }, handler });
const schema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false };
const call = (over: Partial<LlmCall> = {}): LlmCall => ({ role: 'curate', model: 'openai/gpt-test', system: 'sys', prompt: 'find it', maxTurns: 4, outputSchema: schema, tools: [tool()], ...over });

const asked = (name: string, args: unknown, id = 'call_' + name) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const openAi = (message: Record<string, unknown>, usage: Record<string, unknown> = {}) => ({ choices: [{ message, finish_reason: 'tool_calls' }], usage });

test('OpenAI: a tool request goes back as a tool message, and submit_result ends the call with its arguments', async () => {
  const { run, requests } = api([
    openAi({ role: 'assistant', content: null, tool_calls: [asked('lookup', { id: 'p1' }, 'call_a')] }, { prompt_tokens: 20, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 3 } }),
    openAi({ role: 'assistant', content: null, tool_calls: [asked('submit_result', { ok: true })] }, { prompt_tokens: 30, completion_tokens: 4 }),
  ]);
  const result = await run(call());
  expect(result).toMatchObject({ ok: true, structured: { ok: true }, usage: { input_tokens: 50, output_tokens: 9, cache_read_tokens: 3 } });
  expect(requests[0]).toMatchObject({ url: 'https://api.openai.com/v1/chat/completions', headers: { authorization: 'Bearer sk-test-key-0001' } });
  expect(requests[0].body.tools.map(t => t.function?.name)).toEqual(['lookup', 'submit_result']);
  expect(requests[1].body.messages.slice(-2)).toEqual([
    { role: 'assistant', content: null, tool_calls: [asked('lookup', { id: 'p1' }, 'call_a')] },
    { role: 'tool', tool_call_id: 'call_a', content: 'found' },
  ]);
});

test('OpenAI: text is the result when no schema was asked for', async () => {
  const { run } = api([openAi({ role: 'assistant', content: 'hello' })]);
  expect(await run(call({ outputSchema: undefined, tools: undefined }))).toMatchObject({ ok: true, text: 'hello', structured: null });
});

test('OpenAI: prose that carries the JSON is taken as the structured result', async () => {
  const { run, requests } = api([openAi({ role: 'assistant', content: '```json\n{"ok": false}\n```' })]);
  expect(await run(call({ tools: undefined }))).toMatchObject({ ok: true, structured: { ok: false } });
  expect(requests).toHaveLength(1);
});

test('OpenAI: prose without JSON gets one request for the tool call, then the call is bad output', async () => {
  const { run, requests } = api([openAi({ role: 'assistant', content: 'Sure, here it is.' }), openAi({ role: 'assistant', content: 'still prose' })]);
  expect(await run(call({ tools: undefined }))).toMatchObject({ ok: false, kind: 'bad_output' });
  expect(requests[1].body.messages.at(-1)).toMatchObject({ role: 'user', content: /Call submit_result now/ });
});

test('OpenAI: running out of turns is bad output while a schema is outstanding, other otherwise', async () => {
  const { run } = api([openAi({ role: 'assistant', content: null, tool_calls: [asked('lookup', { id: 'p1' })] })]);
  expect(await run(call({ maxTurns: 1 }))).toMatchObject({ ok: false, kind: 'bad_output' });
  const plain = api([openAi({ role: 'assistant', content: null, tool_calls: [asked('lookup', { id: 'p1' })] })]);
  expect(await plain.run(call({ maxTurns: 1, outputSchema: undefined }))).toMatchObject({ ok: false, kind: 'other' });
});

test('OpenAI: an unknown tool and invalid arguments go back to the model as failed tools instead of ending the run', async () => {
  const { run, requests } = api([
    openAi({ role: 'assistant', content: null, tool_calls: [asked('nope', {}), asked('lookup', { id: 7 })] }),
    openAi({ role: 'assistant', content: 'done' }),
  ]);
  const handler = vi.fn();
  expect(await run(call({ tools: [tool(handler)], outputSchema: undefined }))).toMatchObject({ ok: true, text: 'done' });
  expect(handler).not.toHaveBeenCalled();
  expect(requests[1].body.messages.slice(-2).map(m => m.content)).toEqual(['Error: There is no tool named nope.', expect.stringContaining('Invalid arguments for lookup')]);
});

test.each([
  [401, 'auth'], [403, 'auth'], [429, 'rate_limit'], [529, 'overloaded'], [500, 'other'],
])('OpenAI: HTTP %i is %s and carries the vendor explanation', async (status, kind) => {
  const { run } = api([{ error: { message: 'quota exhausted', type: 'insufficient_quota' } }], grant(), status);
  expect(await run(call())).toMatchObject({ ok: false, kind, message: 'quota exhausted' });
});

test('Anthropic: the system prompt sits at the top, and every tool use of an answer gets its result in one user turn', async () => {
  const { run, requests } = api([
    { content: [{ type: 'tool_use', id: 'toolu_1', name: 'lookup', input: { id: 'p1' } }, { type: 'text', text: 'looking' }], stop_reason: 'tool_use', usage: { input_tokens: 9, output_tokens: 2, cache_read_input_tokens: 4 } },
    { content: [{ type: 'tool_use', id: 'toolu_2', name: 'submit_result', input: { ok: true } }], stop_reason: 'tool_use' },
  ], grant(ENDPOINTS.anthropic));
  const handler = vi.fn(async () => ({ text: 'no such project', isError: true }));
  expect(await run(call({ model: 'anthropic/claude-test', tools: [tool(handler)] }))).toMatchObject({ ok: true, structured: { ok: true }, usage: { input_tokens: 9, output_tokens: 2, cache_read_tokens: 4 } });
  expect(requests[0]).toMatchObject({ url: 'https://api.anthropic.com/v1/messages', headers: { 'x-api-key': 'sk-test-key-0001' } });
  expect(requests[0].body).toMatchObject({ model: 'claude-test', max_tokens: 32_000, system: expect.stringMatching(/^sys\nWhen the work is done, call submit_result/),
    messages: [{ role: 'user', content: [{ type: 'text', text: 'find it' }] }], tools: [
      { name: 'lookup', description: 'Look a project up', input_schema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
      // The result schema without `additionalProperties`, which the test schema has and some APIs refuse.
      { name: 'submit_result', input_schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] } },
    ] });
  expect(requests[1].body.messages.slice(-2)).toEqual([
    { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'lookup', input: { id: 'p1' } }, { type: 'text', text: 'looking' }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'Error: no such project', is_error: true }] },
  ]);
  expect(handler).toHaveBeenCalledWith({ id: 'p1' });
});

test('Anthropic: legacy Claude 3.0 and 3.5 models cap max_tokens within their vendor output limit', async () => {
  const haiku3 = api([{ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: {} }], grant(ENDPOINTS.anthropic));
  expect(await haiku3.run(call({ model: 'anthropic/claude-3-haiku-20240307', tools: [], outputSchema: undefined }))).toMatchObject({ ok: true });
  expect(haiku3.requests[0].body.max_tokens).toBe(4_096);

  const haiku35 = api([{ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: {} }], grant(ENDPOINTS.anthropic));
  expect(await haiku35.run(call({ model: 'anthropic/claude-3-5-haiku-20241022', tools: [], outputSchema: undefined }))).toMatchObject({ ok: true });
  expect(haiku35.requests[0].body.max_tokens).toBe(8_192);

  const sonnet4 = api([{ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: {} }], grant(ENDPOINTS.anthropic));
  expect(await sonnet4.run(call({ model: 'anthropic/claude-sonnet-4-5', tools: [], outputSchema: undefined }))).toMatchObject({ ok: true });
  expect(sonnet4.requests[0].body.max_tokens).toBe(32_000);
});

test('Anthropic: a refusal is refused', async () => {
  const { run } = api([{ content: [], stop_reason: 'refusal', usage: {} }], grant(ENDPOINTS.anthropic));
  expect(await run(call({ model: 'anthropic/claude-test', tools: [] }))).toMatchObject({ ok: false, kind: 'refused' });
});

test('Gemini: the model is in the URL, tool results are function responses, and usage comes from usageMetadata', async () => {
  const { run, requests } = api([
    { candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'lookup', args: { id: 'p1' } } }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 3, cachedContentTokenCount: 2 } },
    { candidates: [{ content: { role: 'model', parts: [{ text: 'done' }] }, finishReason: 'STOP' }] },
  ], grant(ENDPOINTS.gemini));
  expect(await run(call({ model: 'gemini/gemini-test', outputSchema: undefined }))).toMatchObject({ ok: true, text: 'done', usage: { input_tokens: 12, output_tokens: 3, cache_read_tokens: 2 } });
  expect(requests[0]).toMatchObject({ url: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-test:generateContent', headers: { 'x-goog-api-key': 'sk-test-key-0001' },
    body: { system_instruction: { parts: [{ text: 'sys' }] }, contents: [{ role: 'user', parts: [{ text: 'find it' }] }] } });
  expect(requests[0].body.tools[0].functionDeclarations?.[0]?.parameters).not.toHaveProperty('additionalProperties');
  expect(requests[1].body.contents.slice(-2)).toEqual([
    { role: 'model', parts: [{ functionCall: { name: 'lookup', args: { id: 'p1' } } }] },
    { role: 'user', parts: [{ functionResponse: { name: 'lookup', response: { result: 'found' } } }] },
  ]);
});

test('Gemini: zero-argument tools omit parameters (as Gemini v1beta requires) and thought parts do not corrupt prose JSON', async () => {
  const zeroArgTool = { name: 'read_probe', description: 'Read token', input: {}, handler: vi.fn(async () => ({ text: 'tok-123' })) };
  const { run, requests } = api([
    { candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'read_probe', args: {} } }] }, finishReason: 'STOP' }] },
    { candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'submit_result', args: { ok: true } } }] }, finishReason: 'STOP' }] },
  ], grant(ENDPOINTS.gemini));
  expect(await run(call({ model: 'gemini/gemini-2.5-flash', tools: [zeroArgTool] }))).toMatchObject({ ok: true, structured: { ok: true } });
  const decls = requests[0].body.tools[0].functionDeclarations ?? [];
  expect(decls[0]).not.toHaveProperty('parameters');
  expect(decls[1]).toHaveProperty('parameters');
  expect(zeroArgTool.handler).toHaveBeenCalledTimes(1);

  const thinking = api([
    { candidates: [{ content: { role: 'model', parts: [{ thought: true, text: 'Thinking step by step...' }, { text: '{"ok": true}' }] }, finishReason: 'STOP' }] },
  ], grant(ENDPOINTS.gemini));
  expect(await thinking.run(call({ model: 'gemini/gemini-2.5-flash', tools: [] }))).toMatchObject({ ok: true, structured: { ok: true } });
});

test('Gemini: a blocked prompt is refused', async () => {
  const { run } = api([{ promptFeedback: { blockReason: 'SAFETY' } }], grant(ENDPOINTS.gemini));
  expect(await run(call({ model: 'gemini/gemini-test', tools: [] }))).toMatchObject({ ok: false, kind: 'refused' });
});

test('OpenRouter and a custom endpoint speak OpenAI format to their own base URL, and OpenRouter cost is kept', async () => {
  const router = api([openAi({ role: 'assistant', content: null, tool_calls: [asked('submit_result', { ok: true })] }, { prompt_tokens: 1, completion_tokens: 1, cost: 0.0012 })], grant(ENDPOINTS.openrouter));
  expect(await router.run(call({ model: 'openrouter/anthropic/claude-test', tools: [] }))).toMatchObject({ ok: true, costUsd: 0.0012 });
  expect(router.requests[0]).toMatchObject({ url: 'https://openrouter.ai/api/v1/chat/completions', body: { model: 'anthropic/claude-test' } });
  const custom = api([openAi({ role: 'assistant', content: 'fine' })], grant('https://api.example.com/coding/v4'));
  expect(await custom.run(call({ model: 'custom/glm-test', tools: [], outputSchema: undefined }))).toMatchObject({ ok: true, text: 'fine' });
  expect(custom.requests[0].url).toBe('https://api.example.com/coding/v4/chat/completions');
});

test('a provider that is not ready stops the call as auth before any request', async () => {
  const { run, requests } = api([], () => ({ problem: 'No OpenAI key is saved.' }));
  expect(await run(call())).toMatchObject({ ok: false, kind: 'auth', message: 'No OpenAI key is saved.' });
  expect(requests).toHaveLength(0);
});

test('a model string without a known provider is other, never a throw', async () => {
  const { run } = api([]);
  expect(await run(call({ model: 'elsewhere/model' }))).toMatchObject({ ok: false, kind: 'other', message: expect.stringContaining('unknown model provider') });
  expect(await run(call({ model: 'paseo/claude-test' }))).toMatchObject({ ok: false, kind: 'other' });
});

test('a call that outlives its timeout is other', async () => {
  const fetch = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
    init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
  }));
  expect(await apiRunner(grant(), fetch as typeof globalThis.fetch)(call({ timeoutMs: 20 }))).toMatchObject({ ok: false, kind: 'other', message: 'the model call timed out after 20ms' });
});

function settings(over: Partial<Providers>, secrets: Record<string, string | null>): Pick<Settings, 'providers' | 'secret'> {
  return { providers: () => ({ paseo: { enabled: false }, anthropic: { enabled: true, account: 'login' }, openai: { enabled: false }, gemini: { enabled: false }, openrouter: { enabled: false }, custom: { enabled: false }, ...over }),
    secret: (slot) => secrets[slot] ?? null };
}

test('direct access needs the key, and a base URL for a custom endpoint', () => {
  expect(directAccess(settings({}, { openai: key }), 'openai')).toEqual({ key, baseUrl: 'https://api.openai.com/v1' });
  expect(directAccess(settings({}, {}), 'openai')).toEqual({ problem: 'No OpenAI key is saved.' });
  expect(directAccess(settings({}, { anthropic: key }), 'anthropic')).toEqual({ key, baseUrl: 'https://api.anthropic.com/v1' });
  expect(directAccess(settings({}, {}), 'anthropic')).toEqual({ problem: 'No Anthropic key is saved.' });
  expect(directAccess(settings({}, { custom: key }), 'custom')).toEqual({ problem: 'The custom endpoint has no base URL.' });
  expect(directAccess(settings({ custom: { enabled: true, baseUrl: 'https://api.example.com/v4/' } }, { custom: key }), 'custom')).toEqual({ key, baseUrl: 'https://api.example.com/v4/' });
});

test('Anthropic API runner forwards effort via output_config, enables adaptive thinking for xhigh/max, and disables thinking for off', async () => {
  const okAnswer = { content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1, output_tokens: 1 } };

  const defaultRun = api([okAnswer], grant(ENDPOINTS.anthropic));
  await defaultRun.run(call({ model: 'anthropic/claude-opus-5-5', tools: [], outputSchema: undefined }));
  expect(defaultRun.requests[0].body).not.toHaveProperty('output_config');
  expect(defaultRun.requests[0].body).not.toHaveProperty('thinking');

  const mediumRun = api([okAnswer], grant(ENDPOINTS.anthropic));
  await mediumRun.run(call({ model: 'anthropic/claude-opus-5-5', effort: 'medium', tools: [], outputSchema: undefined }));
  expect(mediumRun.requests[0].body).toMatchObject({ output_config: { effort: 'medium' } });
  expect(mediumRun.requests[0].body).not.toHaveProperty('thinking');

  const maxRun = api([okAnswer], grant(ENDPOINTS.anthropic));
  await maxRun.run(call({ model: 'anthropic/claude-opus-5-5', effort: 'max', tools: [], outputSchema: undefined }));
  expect(maxRun.requests[0].body).toMatchObject({ output_config: { effort: 'max' }, thinking: { type: 'adaptive' } });

  const offRun = api([okAnswer], grant(ENDPOINTS.anthropic));
  await offRun.run(call({ model: 'anthropic/claude-opus-5-5', effort: 'off', tools: [], outputSchema: undefined }));
  expect(offRun.requests[0].body).toMatchObject({ thinking: { type: 'disabled' } });
  expect(offRun.requests[0].body).not.toHaveProperty('output_config');
});
