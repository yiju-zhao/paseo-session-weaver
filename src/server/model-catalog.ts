import { normalizeEffortOptions, type CatalogModel, type ModelProvider, type ProviderCatalog } from '../shared/model-settings.ts';
import { directAccess, ENDPOINTS, httpFailureMessage } from '../understand/api-runner.ts';
import type { DirectProvider, Settings } from './settings.ts';

const TTL_MS = 10 * 60_000;
type Access = { key: string; baseUrl: string };
type Fetched = { signature: string; at: string; models: CatalogModel[]; error: string | null };
type Listing = (access: Access, fetchImpl: typeof fetch) => Promise<CatalogModel[]>;

/** OpenAI model families that cannot take `/chat/completions` with tool calls. */
const NOT_CHAT = /^(text-embedding|embedding|whisper|tts|dall-e|gpt-image|chatgpt-image|image|realtime|audio|transcribe|sora|moderation|omni-moderation|babbage|davinci|search|computer-use|gpt-realtime|gpt-audio)|-(instruct|audio|realtime|transcribe|tts|search-preview|search-api|diarize|deep-research)(?:-|$)/i;
/** Gemini model families that declare `generateContent` but do not support standard chat + function calling. */
const GEMINI_NOT_CHAT = /^(aqa|imagen|veo|embedding|text-embedding|learnlm|gemma)|(?:^|-)(image|tts|audio|native-audio|embedding|robotics|computer-use)(?:-|$)/i;

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}
function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}
function strings(value: unknown): string[] {
  return list(value).filter((item): item is string => typeof item === 'string');
}

async function getJson(url: string, headers: Record<string, string>, fetchImpl: typeof fetch): Promise<Record<string, unknown>> {
  const response = await fetchImpl(url, { headers, signal: AbortSignal.timeout(15_000) });
  const raw = await response.text();
  if (!response.ok) throw new Error(httpFailureMessage(response.status, raw));
  try {
    return record(JSON.parse(raw)) ?? {};
  } catch {
    throw new Error('the endpoint answered with something other than JSON');
  }
}

/** Every entry of a list the API marks with `id`. */
function listed(body: Record<string, unknown>, keep: (id: string) => boolean = () => true): CatalogModel[] {
  return list(body.data).flatMap((raw) => {
    const item = record(raw);
    const id = item?.id;
    return typeof id === 'string' && keep(id) ? [{ id, label: id }] : [];
  });
}
/** Every OpenAI-shaped `/models` entry, without the families that cannot chat. */
const openAiModels: Listing = async ({ baseUrl, key }, fetchImpl) =>
  listed(await getJson(baseUrl + '/models', { authorization: 'Bearer ' + key }, fetchImpl), (id) => !NOT_CHAT.test(id));
/** An endpoint of the user's choice: nothing is known about its names, so every entry stays. */
const customModels: Listing = async ({ baseUrl, key }, fetchImpl) =>
  listed(await getJson(baseUrl + '/models', { authorization: 'Bearer ' + key }, fetchImpl));
const ANTHROPIC_EFFORT_TIERS = [
  ['low', 'Low'],
  ['medium', 'Medium'],
  ['high', 'High'],
  ['xhigh', 'Extra High'],
  ['max', 'Max'],
] as const;

function anthropicEffortCatalog(model: Record<string, unknown>) {
  const effort = record(record(model.capabilities)?.effort);
  if (effort?.supported !== true) return {};
  const supported = ANTHROPIC_EFFORT_TIERS.flatMap(([id, label]) =>
    record(effort[id])?.supported === true ? [{ id, label }] : [],
  );
  return normalizeEffortOptions(supported);
}

const anthropicModels: Listing = async ({ key }, fetchImpl) =>
  list((await getJson(ENDPOINTS.anthropic + '/models?limit=1000', { 'x-api-key': key, 'anthropic-version': '2023-06-01' }, fetchImpl)).data).flatMap((raw) => {
    const model = record(raw);
    return typeof model?.id === 'string'
      ? [{ id: model.id, label: typeof model.display_name === 'string' ? model.display_name : model.id, ...anthropicEffortCatalog(model) }]
      : [];
  });
const geminiModels: Listing = async ({ key }, fetchImpl) =>
  list((await getJson(ENDPOINTS.gemini + '/models?pageSize=1000', { 'x-goog-api-key': key }, fetchImpl)).models).flatMap((raw) => {
    const model = record(raw);
    if (!model || typeof model.name !== 'string') return [];
    const id = model.name.replace(/^models\//, '');
    return id && !GEMINI_NOT_CHAT.test(id) && strings(model.supportedGenerationMethods).includes('generateContent')
      ? [{ id, label: typeof model.displayName === 'string' ? model.displayName : id }] : [];
  });
/** OpenRouter lists image, embedding and other models next to the chat ones; keep those that take text and tool calls. */
const openRouterModels: Listing = async ({ key }, fetchImpl) =>
  list((await getJson(ENDPOINTS.openrouter + '/models', { authorization: 'Bearer ' + key }, fetchImpl)).data).flatMap((raw) => {
    const model = record(raw);
    const architecture = record(model?.architecture);
    const chat = architecture && strings(architecture.input_modalities).includes('text') && strings(architecture.output_modalities).includes('text');
    return typeof model?.id === 'string' && chat && strings(model.supported_parameters).includes('tools')
      ? [{ id: model.id, label: typeof model.name === 'string' ? model.name : model.id }] : [];
  });
const LISTINGS: Record<DirectProvider, Listing> = { anthropic: anthropicModels, openai: openAiModels, openrouter: openRouterModels, gemini: geminiModels, custom: customModels };

/**
 * Lists the models each provider offers, so the UI can offer them without a hand-kept list. A provider's list is kept
 * for ten minutes and dropped as soon as its key or endpoint changes. The Claude Code account uses `claudeModels`
 * while Paseo uses `paseoModels` (which defaults to `claudeModels` outside Paseo).
 */
export class ModelCatalog {
  private readonly fetched = new Map<ModelProvider, Fetched>();
  private readonly settings: Pick<Settings, 'providers' | 'secret'>;
  private readonly claudeModels: () => Promise<CatalogModel[]>;
  private readonly paseoModels: () => Promise<CatalogModel[]>;
  private readonly fetchImpl: typeof fetch;

  constructor(
    settings: Pick<Settings, 'providers' | 'secret'>,
    claudeModels: () => Promise<CatalogModel[]>,
    fetchImpl: typeof fetch = fetch,
    paseoModels?: () => Promise<CatalogModel[]>,
  ) {
    this.settings = settings;
    this.claudeModels = claudeModels;
    this.paseoModels = paseoModels ?? claudeModels;
    this.fetchImpl = fetchImpl;
  }

  /** What listing `provider` takes: its key, endpoint and API shape. `null` for Paseo or the Claude Code account. */
  private direct(provider: ModelProvider): { access: Access; list: Listing } | { problem: string } | null {
    if (provider === 'anthropic' && this.settings.providers().anthropic.account !== 'api_key') return null;
    switch (provider) {
      case 'anthropic':
      case 'openai':
      case 'gemini':
      case 'openrouter':
      case 'custom': {
        const access = directAccess(this.settings, provider);
        return 'problem' in access ? access : { access, list: LISTINGS[provider] };
      }
      default:
        return null;
    }
  }

  /** One provider's models, fetched again when `refresh` is set. */
  async list(provider: ModelProvider, refresh = false): Promise<ProviderCatalog> {
    const direct = this.direct(provider);
    if (direct && 'problem' in direct) return { provider, status: 'unconfigured', models: [], message: direct.problem };
    const signature = direct ? direct.access.key + '@' + direct.access.baseUrl : provider === 'paseo' ? 'paseo' : 'claude';
    const cached = this.fetched.get(provider);
    if (!refresh && cached?.signature === signature && Date.parse(cached.at) + TTL_MS > Date.now()) return entry(provider, cached);
    const fetched: Fetched = { signature, at: new Date().toISOString(), models: [], error: null };
    try {
      fetched.models = direct
        ? await direct.list(direct.access, this.fetchImpl)
        : provider === 'paseo'
          ? await this.paseoModels()
          : await this.claudeModels();
    } catch (error) {
      fetched.error = error instanceof Error ? error.message : String(error);
    }
    this.fetched.set(provider, fetched);
    return entry(provider, fetched);
  }
}

function entry(provider: ModelProvider, fetched: Fetched): ProviderCatalog {
  return fetched.error === null
    ? { provider, status: 'ready', models: fetched.models, at: fetched.at }
    : { provider, status: 'error', models: [], message: 'Could not list models: ' + fetched.error };
}
