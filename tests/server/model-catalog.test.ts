import { expect, test, vi } from 'vitest';
import { ModelCatalog } from '../../src/server/model-catalog.ts';
import type { Providers, Settings } from '../../src/server/settings.ts';
import { normalizeEffortOptions } from '../../src/shared/model-settings.ts';
import { ENDPOINTS } from '../../src/understand/api-runner.ts';

const KEY = 'sk-test-key-0001';
const claude = [{ id: 'claude-opus-5-5', label: 'Opus 5.5' }];

function settings(over: Partial<Providers> = {}, secrets: Record<string, string | null> = {}): Pick<Settings, 'providers' | 'secret'> {
  return {
    providers: () => ({ paseo: { enabled: false }, anthropic: { enabled: true, account: 'login' }, openai: { enabled: false }, gemini: { enabled: false }, openrouter: { enabled: false }, custom: { enabled: false }, ...over }),
    secret: (slot) => secrets[slot] ?? null,
  };
}

/** A catalog whose vendor endpoints answer from `answers`, keyed by URL. A URL that is missing answers 404. */
function catalog(answers: Record<string, unknown> = {}, over: Partial<Providers> = {}, secrets: Record<string, string | null> = {}) {
  const requests: Array<{ url: string; headers: Record<string, string> }> = [];
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    requests.push({ url: String(url), headers: init.headers as Record<string, string> });
    const body = answers[String(url)];
    return new Response(JSON.stringify(body ?? { error: { message: 'not found' } }), { status: body === undefined ? 404 : 200 });
  });
  const claudeModels = vi.fn(async () => claude);
  const models = new ModelCatalog(settings(over, secrets), claudeModels, fetch as typeof globalThis.fetch);
  return { requests, claudeModels, list: (provider: Parameters<ModelCatalog['list']>[0], refresh = false) => models.list(provider, refresh) };
}

test('OpenAI: the model list comes from its endpoint with the key as a bearer token, without the families that cannot chat', async () => {
  const { list, requests } = catalog({
    [ENDPOINTS.openai + '/models']: {
      data: [
        { id: 'gpt-5.5' },
        { id: 'text-embedding-3-large' },
        { id: 'whisper-1' },
        { id: 'gpt-3.5-turbo-instruct' },
        { id: 'gpt-4o-audio-preview' },
        { id: 'gpt-4o-realtime-preview' },
        { id: 'gpt-4o-mini-tts' },
        { id: 'gpt-4o-transcribe' },
        { id: 'gpt-4o-search-preview' },
        { id: 'o3-deep-research' },
        { id: 'gpt-5.5-mini' },
      ],
    },
  }, {}, { openai: KEY });
  expect(await list('openai')).toMatchObject({ status: 'ready', models: [{ id: 'gpt-5.5', label: 'gpt-5.5' }, { id: 'gpt-5.5-mini', label: 'gpt-5.5-mini' }] });
  expect(requests[0]).toEqual({ url: 'https://api.openai.com/v1/models', headers: { authorization: 'Bearer ' + KEY } });
});

test('Anthropic on its API key account lists models by display name and includes effort capabilities only when declared', async () => {
  const { list, requests } = catalog({
    [ENDPOINTS.anthropic + '/models?limit=1000']: {
      data: [
        {
          id: 'claude-opus-5-5',
          display_name: 'Claude Opus 5.5',
          capabilities: {
            effort: {
              supported: true,
              low: { supported: true },
              medium: { supported: true },
              high: { supported: true },
              xhigh: { supported: false },
              max: { supported: true },
            },
          },
        },
        {
          id: 'claude-sonnet-5-5',
          display_name: 'Claude Sonnet 5.5',
        },
        {
          id: 'claude-haiku-4-5',
          display_name: 'Claude Haiku 4.5',
          capabilities: { effort: { supported: false } },
        },
      ],
    },
  }, { anthropic: { enabled: true, account: 'api_key' } }, { anthropic: KEY });
  expect(await list('anthropic')).toMatchObject({
    status: 'ready',
    models: [
      {
        id: 'claude-opus-5-5',
        label: 'Claude Opus 5.5',
        effortOptions: [
          { id: 'low', label: 'Low' },
          { id: 'medium', label: 'Medium' },
          { id: 'high', label: 'High' },
          { id: 'max', label: 'Max' },
        ],
      },
      { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
      { id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5' },
    ],
  });
  const ready = await list('anthropic');
  expect(ready.models[1]).not.toHaveProperty('effortOptions');
  expect(ready.models[2]).not.toHaveProperty('effortOptions');
  expect(requests[0].headers).toEqual({ 'x-api-key': KEY, 'anthropic-version': '2023-06-01' });
});

test('normalizeEffortOptions drops synthetic default placeholders and empty lists while preserving provider-reported defaults', () => {
  expect(normalizeEffortOptions(null, null)).toEqual({});
  expect(normalizeEffortOptions([], null)).toEqual({});
  expect(normalizeEffortOptions([{ id: 'default', label: 'Default', isDefault: true }], 'default')).toEqual({});
  expect(normalizeEffortOptions([
    { id: 'default', label: 'Default', isDefault: true },
    { id: 'low', label: 'low' },
    { id: 'high', label: 'high' },
    { id: 'low', label: 'duplicate' },
  ], 'default')).toEqual({
    effortOptions: [
      { id: 'low', label: 'low' },
      { id: 'high', label: 'high' },
    ],
  });
  expect(normalizeEffortOptions([
    { id: 'low', label: 'Low' },
    { id: 'medium', label: 'Medium', isDefault: true },
    { id: 'xhigh', label: 'Extra High', description: 'Deep reasoning' },
  ], 'medium')).toEqual({
    effortOptions: [
      { id: 'low', label: 'Low' },
      { id: 'medium', label: 'Medium', isDefault: true },
      { id: 'xhigh', label: 'Extra High', description: 'Deep reasoning' },
    ],
    defaultEffort: 'medium',
  });
});

test('Gemini: only chat models that generate content, named without the models/ prefix and without non-tool families', async () => {
  const { list, requests } = catalog({ [ENDPOINTS.gemini + '/models?pageSize=1000']: { models: [
    { name: 'models/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', supportedGenerationMethods: ['generateContent', 'countTokens'] },
    { name: 'models/gemini-2.5-flash-lite', displayName: 'Gemini 2.5 Flash-Lite', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/embedding-001', displayName: 'Embedding', supportedGenerationMethods: ['embedContent'] },
    { name: 'models/aqa', displayName: 'AQA', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemma-3-27b-it', displayName: 'Gemma 3 27B', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/imagen-3.0-generate-002', displayName: 'Imagen 3', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemini-2.5-flash-image', displayName: 'Gemini 2.5 Flash Image', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemini-2.5-flash-preview-tts', displayName: 'Gemini 2.5 Flash TTS', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemini-2.5-flash-native-audio-dialog', displayName: 'Gemini Native Audio', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemini-robotics-er-1.5-preview', displayName: 'Gemini Robotics', supportedGenerationMethods: ['generateContent'] },
  ] } }, {}, { gemini: KEY });
  expect(await list('gemini')).toMatchObject({
    status: 'ready',
    models: [
      { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' },
      { id: 'gemini-2.5-flash-lite', label: 'Gemini 2.5 Flash-Lite' },
    ],
  });
  expect(requests[0].headers).toEqual({ 'x-goog-api-key': KEY });
});

test('OpenRouter: keeps the models that take text and tool calls, named by their own name', async () => {
  const { list } = catalog({ [ENDPOINTS.openrouter + '/models']: { data: [
    { id: 'anthropic/claude-sonnet-4.5', name: 'Anthropic: Claude Sonnet 4.5', architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] }, supported_parameters: ['tools', 'reasoning'] },
    { id: 'openai/gpt-4o', name: 'OpenAI: GPT-4o', architecture: { input_modalities: ['text'], output_modalities: ['text'] }, supported_parameters: ['response_format'] },
    { id: 'stability/SDXL', name: 'Stability AI: SDXL', architecture: { input_modalities: ['text'], output_modalities: ['image'] }, supported_parameters: ['tools'] },
  ] } }, {}, { openrouter: KEY });
  expect(await list('openrouter')).toMatchObject({ status: 'ready', models: [{ id: 'anthropic/claude-sonnet-4.5', label: 'Anthropic: Claude Sonnet 4.5' }] });
});

test('A custom endpoint lists whatever its base URL serves', async () => {
  const { list, requests } = catalog({ 'https://api.example.com/coding/v4/models': { data: [{ id: 'glm-5.4' }, { id: 'embedding-3' }] } },
    { custom: { enabled: true, baseUrl: 'https://api.example.com/coding/v4' } }, { custom: KEY });
  expect(await list('custom')).toMatchObject({ status: 'ready', models: [{ id: 'glm-5.4', label: 'glm-5.4' }, { id: 'embedding-3', label: 'embedding-3' }] });
  expect(requests[0].url).toBe('https://api.example.com/coding/v4/models');
});

test('A provider without what it needs is unconfigured and is not asked', async () => {
  const missingKey = catalog({}, {}, {});
  expect(await missingKey.list('openai')).toEqual({ provider: 'openai', status: 'unconfigured', models: [], message: 'No OpenAI key is saved.' });
  const noUrl = catalog({}, { custom: { enabled: true } }, { custom: KEY });
  expect(await noUrl.list('custom')).toMatchObject({ status: 'unconfigured', message: 'The custom endpoint has no base URL.' });
  expect(missingKey.requests).toHaveLength(0);
});

test('Paseo and the Claude Code account share the Claude models the host reports by default', async () => {
  const { list, requests, claudeModels } = catalog();
  expect(await list('paseo')).toMatchObject({ status: 'ready', models: claude });
  expect(await list('anthropic')).toMatchObject({ status: 'ready', models: claude });
  expect(claudeModels).toHaveBeenCalledTimes(2);
  expect(requests).toHaveLength(0);
});

test('When Paseo provides its own multi-provider catalog, Anthropic stays Claude-only while Paseo lists every provider', async () => {
  const claudeModels = vi.fn(async () => claude);
  const paseoModels = vi.fn(async () => [
    { id: 'claude/claude-opus-5-5', label: 'Claude · Opus 5.5', group: 'Claude' },
    { id: 'codex/gpt-6.2-sol', label: 'Codex · GPT-6.2-Sol', group: 'Codex' },
    { id: 'opencode/zhipuai-coding-plan/glm-5.4', label: 'OpenCode · GLM-5.4', group: 'OpenCode' },
    { id: 'antigravity/gemini-4-neon', label: 'Antigravity · Gemini 4 Neon', group: 'Antigravity' },
  ]);
  const models = new ModelCatalog(settings(), claudeModels, fetch, paseoModels);
  expect(await models.list('anthropic')).toMatchObject({ status: 'ready', models: claude });
  expect(await models.list('paseo')).toMatchObject({
    status: 'ready',
    models: [
      { id: 'claude/claude-opus-5-5', group: 'Claude' },
      { id: 'codex/gpt-6.2-sol', group: 'Codex' },
      { id: 'opencode/zhipuai-coding-plan/glm-5.4', group: 'OpenCode' },
      { id: 'antigravity/gemini-4-neon', group: 'Antigravity' },
    ],
  });
  expect(claudeModels).toHaveBeenCalledTimes(1);
  expect(paseoModels).toHaveBeenCalledTimes(1);
});

test('A list is kept for ten minutes, dropped when the key changes, and fetched again on request', async () => {
  let body: unknown = { data: [{ id: 'gpt-5.5' }] };
  const requests: string[] = [];
  const fetch = vi.fn(async (request: string, init: RequestInit) => {
    requests.push(String((init.headers as Record<string, string>).authorization));
    return new Response(JSON.stringify(body), { status: 200 });
  });
  let key = 'sk-test-key-0001';
  const models = new ModelCatalog({ providers: () => settings().providers(), secret: () => key }, async () => claude, fetch as typeof globalThis.fetch);
  await models.list('openai');
  await models.list('openai');
  expect(requests).toHaveLength(1);
  key = 'sk-test-key-0002';
  await models.list('openai');
  expect(requests).toHaveLength(2);
  body = { data: [{ id: 'gpt-5.6' }] };
  await models.list('openai', true);
  expect(requests).toHaveLength(3);
  expect(await models.list('openai')).toMatchObject({ models: [{ id: 'gpt-5.6' }] });
});

test("A provider that refuses says why, and a later request asks it again", async () => {
  let status = 401;
  const fetch = vi.fn(async () => new Response(JSON.stringify({ error: { message: 'Incorrect API key provided' } }), { status }));
  const models = new ModelCatalog(settings({}, { openai: KEY }), async () => claude, fetch as typeof globalThis.fetch);
  expect(await models.list('openai')).toEqual({ provider: 'openai', status: 'error', models: [], message: 'Could not list models: Incorrect API key provided' });
  status = 200;
  expect(await models.list('openai')).toMatchObject({ status: 'error' });
  expect(await models.list('openai', true)).toMatchObject({ status: 'ready' });
});
