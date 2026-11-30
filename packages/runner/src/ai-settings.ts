/**
 * The AI setup of this machine: which provider and models Settings chose, the key saved for each provider, how
 * each model has done so far, and which free models to keep or swap. One home for the two small files
 * (.qa-ai-models.json, .qa-ai-model-record.json) and the key lookup, so the check-up, the plan, the estimate, the
 * benchmark and the Settings routes all read the same answer.
 */
import { promises as fs } from 'fs';
import path from 'path';
import type { AIProviderType, AiKeySource } from '@qa/types';
import {
  DEFAULT_MODELS,
  fallbackModels,
  keepOrPickModels,
  pickGeminiModel,
  type GeminiModelPick,
  type KeyResolver,
  type ModelRecord,
  type OpenRouterClient,
} from '@qa/core';

/** The AI settings kept beside the key (not secret), so every browser gets the same setup. */
export interface AiModelSettings {
  provider?: AIProviderType;
  text?: string | null;
  vision?: string | null;
  /** The person picked the models in Settings: they're kept while available, even when they struggle. */
  chosenBy?: 'person';
  chosenAt?: string;
}

/** The AI services a key can be added for. OpenRouter's free models cost nothing; the others are paid. */
export const AI_PROVIDERS: Array<{ id: AIProviderType; name: string; free: boolean }> = [
  { id: 'openrouter', name: 'OpenRouter (free models)', free: true },
  { id: 'anthropic', name: 'Anthropic (Claude)', free: false },
  { id: 'openai', name: 'OpenAI', free: false },
  { id: 'gemini', name: 'Google Gemini', free: false },
];

export interface AiSettingsOptions {
  readonly aiModelsFile: string;
  readonly modelRecordFile: string;
  readonly keyResolver: KeyResolver;
  readonly openRouter: OpenRouterClient;
  /** A shared copy: the models file is shared by every tester, so a Check-up must not rewrite it. */
  readonly beta: boolean;
}

export class AiSettings {
  private readonly aiModelsFile: string;
  private readonly modelRecordFile: string;
  private readonly keyResolver: KeyResolver;
  private readonly openRouter: OpenRouterClient;
  private readonly beta: boolean;

  constructor(options: AiSettingsOptions) {
    this.aiModelsFile = options.aiModelsFile;
    this.modelRecordFile = options.modelRecordFile;
    this.keyResolver = options.keyResolver;
    this.openRouter = options.openRouter;
    this.beta = options.beta;
  }

  /** The key saved on this machine for a provider, if any. Never returned to clients. */
  async storedKey(provider: AIProviderType): Promise<string | undefined> {
    if (provider === 'mock') return 'mock-key';
    const resolved = await this.keyResolver.resolveKey(provider);
    return resolved?.provider === provider ? resolved.apiKey : undefined;
  }

  /** The OpenRouter key saved on this machine, if any. Never returned to clients. */
  async storedOpenRouterKey(): Promise<string | undefined> {
    return this.storedKey('openrouter');
  }

  /** The AI settings (not secret): the provider, the chosen models, and who chose them. */
  async read(): Promise<AiModelSettings> {
    try {
      return JSON.parse(await fs.readFile(this.aiModelsFile, 'utf8'));
    } catch {
      return {};
    }
  }

  async write(settings: AiModelSettings): Promise<void> {
    await fs.mkdir(path.dirname(this.aiModelsFile), { recursive: true });
    await fs.writeFile(
      this.aiModelsFile,
      JSON.stringify({ ...settings, chosenAt: new Date().toISOString() }, null, 2),
      'utf8'
    );
  }

  /** How each model has done on this machine: a model that keeps stopping before it answers is avoided. */
  async readRecord(): Promise<ModelRecord> {
    try {
      return JSON.parse(await fs.readFile(this.modelRecordFile, 'utf8'));
    } catch {
      return {};
    }
  }

  /** Adds a scan's per-model outcomes to the record. */
  async recordOutcomes(outcomes: ModelRecord | undefined): Promise<void> {
    if (!outcomes || Object.keys(outcomes).length === 0) return;
    const record = await this.readRecord();
    for (const [model, o] of Object.entries(outcomes)) {
      const r = (record[model] ??= { ok: 0, truncated: 0, failed: 0 });
      r.ok += o.ok;
      r.truncated += o.truncated;
      r.failed += o.failed;
    }
    await fs.mkdir(path.dirname(this.modelRecordFile), { recursive: true });
    await fs.writeFile(this.modelRecordFile, JSON.stringify(record, null, 2), 'utf8').catch(() => {});
  }

  /**
   * Keeps the chosen free models while they're still free (and, when chosen automatically, still
   * answering), replacing any that has gone. Returns the next best models too, to switch to when
   * the chosen one stops before answering.
   */
  async refresh(apiKey: string): Promise<{ text: string | null; vision: string | null; fallbacks: string[] }> {
    const [free, current, record] = await Promise.all([
      this.openRouter.listFreeModels(apiKey),
      this.read(),
      this.readRecord(),
    ]);
    const models = keepOrPickModels(free, current, record);
    const chosenBy = current.chosenBy === 'person' && current.text === models.text ? 'person' : undefined;
    // The models file is shared by everyone on a beta copy: a tester's Check-up must not rewrite it.
    if (!this.beta) {
      await this.write({
        ...current,
        provider: 'openrouter',
        text: models.text,
        vision: models.vision,
        chosenBy,
      });
    }
    return { ...models, fallbacks: fallbackModels(free, models.text, record) };
  }

  /** The provider, key and models the AI uses, as saved in Settings. */
  async setup(): Promise<{
    provider: AIProviderType;
    key?: string;
    text?: string;
    vision?: string;
    chosenBy?: 'person';
    keySource?: AiKeySource;
  }> {
    const settings = await this.read();
    const provider = settings.provider ?? 'openrouter';
    // One lookup gives both the key and where it is kept (a keychain read can start an OS process).
    let key: string | undefined;
    let keySource: AiKeySource | undefined;
    if (provider === 'mock') {
      key = 'mock-key';
    } else {
      const resolved = await this.keyResolver.resolveKey(provider);
      if (resolved?.provider === provider) {
        key = resolved.apiKey;
        keySource = key ? resolved.source : undefined;
      }
    }
    // Paid providers' models all read screenshots: the text model does the visual review too.
    const text =
      settings.text ??
      (provider === 'openrouter' ? undefined : DEFAULT_MODELS[provider as Exclude<AIProviderType, 'mock'>]);
    const vision = settings.vision ?? (provider === 'openrouter' ? undefined : text);
    return {
      provider,
      key,
      text: text ?? undefined,
      vision: vision ?? undefined,
      chosenBy: settings.chosenBy,
      keySource,
    };
  }

  /**
   * A Gemini model the AI Studio key can use: its model list, ranked, each tried once until one answers.
   * Null for Google sign-in (`adc` or a bearer token), which uses Vertex AI, not AI Studio. Settings waits for
   * it, so it gives up after 20 s.
   */
  async pickGemini(key: string): Promise<GeminiModelPick | null> {
    if (key === 'adc' || key.startsWith('ya29.')) return null;
    try {
      return await pickGeminiModel(key, { signal: AbortSignal.timeout(20_000) });
    } catch {
      return {
        ok: false,
        reason: 'network',
        detail: 'Google AI Studio took too long to answer. Try again in a minute.',
        tried: [],
      };
    }
  }
}
