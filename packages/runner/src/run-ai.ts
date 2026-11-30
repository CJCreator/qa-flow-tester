/**
 * The AI a run uses: which provider, key and models a check-up starts with (and the errors when there is none),
 * what the key has left of today's requests and how to pace them, the text model for turning a sentence into a
 * test, and the model that writes a benchmark's improvement ideas. One home, so the check-up, the plan review, the
 * visual review, the estimate and the benchmark ask the same questions of the same settings.
 */
import { OpenRouterAuthError, knownPrice, pacingFor, type AIProvider, type OpenRouterClient } from '@qa/core';
import type { AIProviderType, ProviderLimits, RunCap, RunStartBody } from '@qa/types';
import { AI_PROVIDERS, type AiSettings } from './ai-settings.js';
import type { StoredPlanRecord } from './session/checkup-session.js';

/** AI requests the visual review of a finished run may use: part of the AI Request Budget estimate. */
export const VISUAL_REVIEW_CALLS = 20;

export interface RunAiOptions {
  readonly ai: AiSettings;
  readonly openRouter: OpenRouterClient;
  /** A shared copy: the test AI is refused there. */
  readonly beta: boolean;
  readonly make: (provider: AIProviderType, apiKey: string, model?: string) => AIProvider;
}

export class RunAi {
  private readonly ai: AiSettings;
  private readonly openRouter: OpenRouterClient;
  private readonly beta: boolean;
  /** Builds the AI client for a provider, key and model. */
  readonly make: RunAiOptions['make'];

  constructor(options: RunAiOptions) {
    this.ai = options.ai;
    this.openRouter = options.openRouter;
    this.beta = options.beta;
    this.make = options.make;
  }

  /**
   * The text model for a run. Without a key or a free model there's no run: the plan is written by
   * the AI (ADR 0009). `key` is the key used, for reading its AI Request Budget; it isn't saved.
   */
  async prepare(body: RunStartBody): Promise<{
    provider?: AIProvider;
    models?: { text?: string; vision?: string };
    settings?: StoredPlanRecord['context']['ai'];
    key?: string;
    fallbacks?: string[];
  }> {
    if (!body.useAI) return {};
    const saved = await this.ai.setup();
    // The wizard names the provider saved in Settings; a caller that names none gets OpenRouter, the
    // one the key check before a run assumes. The mock AI writes made-up journeys, so it is only
    // for tests and a computer of your own: never on a shared copy, where it would reach other people.
    const providerType: AIProviderType = body.aiProvider || 'openrouter';
    if (providerType === 'mock' && this.beta) {
      throw Object.assign(new Error('The test AI is not available here. Add a real AI key in Settings.'), {
        code: 'ERR_NO_AI_KEY',
      });
    }
    let apiKey = body.apiKey;
    if (!apiKey && providerType !== 'mock') {
      apiKey = await this.ai.storedKey(providerType);
      if (!apiKey) {
        const name = AI_PROVIDERS.find((p) => p.id === providerType)?.name ?? providerType;
        throw Object.assign(new Error(`No ${name} key is saved. Add one in Settings, then start the check-up again.`), {
          code: 'ERR_NO_AI_KEY',
        });
      }
    }
    // One fixed model per role (text, vision), so every run of a site is planned by the same model
    // and the report can say which. OpenRouter's free ones are chosen by the runner unless the
    // person chose them in Settings.
    let model = body.aiModel;
    let visionModel: string | null | undefined;
    let fallbacks: string[] | undefined;
    if (providerType === 'openrouter') {
      const chosen = await this.ai.refresh(apiKey!).catch(async (err: unknown) => {
        // A rejected key is not a reason to carry on with older model names: say so.
        if (err instanceof OpenRouterAuthError) {
          throw Object.assign(new Error('The key was not recognised. Check it in Settings, then start again.'), {
            code: 'ERR_NO_AI_KEY',
          });
        }
        return { ...(await this.ai.read()), fallbacks: [] as string[] };
      });
      model ??= chosen.text ?? undefined;
      visionModel = chosen.vision;
      fallbacks = chosen.fallbacks;
      if (!model) {
        throw Object.assign(new Error('No free AI models are available right now — please try again later.'), {
          code: 'ERR_NO_FREE_MODELS',
        });
      }
    } else if (providerType !== 'mock' && saved.provider === providerType) {
      model ??= saved.text;
      visionModel = saved.vision;
    }
    return {
      provider: this.make(providerType, apiKey || 'mock-key', model),
      models: model ? { text: model, vision: visionModel ?? undefined } : undefined,
      settings: { provider: providerType, model, apiKey: body.apiKey },
      key: apiKey,
      fallbacks,
    };
  }

  /** What the key has left of today's free AI requests, when OpenRouter says (ADR 0009's AI Request Budget). */
  async budgetFor(
    settings: StoredPlanRecord['context']['ai'],
    key?: string,
    cap?: RunCap
  ): Promise<{
    left?: number;
    limit?: number;
    visualReview: number;
    /** How to pace the AI: from what the provider reports, with the person's cap and the model's price. */
    pacing: { gapMs: number; concurrency: number; cap?: RunCap; price?: { prompt: number; completion: number } };
    limits: ProviderLimits | null;
  }> {
    const openrouter = settings?.provider === 'openrouter';
    const apiKey = openrouter ? (key ?? (await this.ai.storedOpenRouterKey())) : undefined;
    const today = openrouter ? await this.openRouter.freeRequestsToday(apiKey) : null;
    let limits: ProviderLimits | null = null;
    let price: { prompt: number; completion: number } | null = null;
    if (openrouter) {
      try {
        limits = await this.openRouter.keyLimits(apiKey);
        // The price matters only for a dollar cap.
        if (cap?.dollars !== undefined && settings?.model) price = await this.openRouter.modelPrice(settings.model);
      } catch {
        // nothing reported: today's pacing
      }
    } else if (settings) {
      // The standard price of the paid provider's model, or none when it is not in the table.
      price = knownPrice(settings.provider, settings.model) ?? null;
    }
    const reported: ProviderLimits | null =
      limits || today ? { ...(limits ?? {}), remainingRequests: limits?.remainingRequests ?? today?.remaining } : null;
    const { gapMs, concurrency } = pacingFor(reported, settings?.provider ?? 'openrouter');
    return {
      left: today?.remaining,
      limit: today?.limit,
      visualReview: VISUAL_REVIEW_CALLS,
      pacing: { gapMs, concurrency, cap, price: price ?? undefined },
      limits: reported,
    };
  }

  /** The text model again, for turning a sentence into a test during the review. */
  async forPlan(context: StoredPlanRecord['context']): Promise<AIProvider | undefined> {
    const settings = context.ai;
    if (!settings) return undefined;
    const apiKey = settings.apiKey || (await this.ai.storedKey(settings.provider));
    if (!apiKey) return undefined;
    return this.make(settings.provider, apiKey, settings.model);
  }

  /** The AI for the improvement ideas: the one saved in Settings, or none (fixed rules write them then). */
  async forImprovementIdeas(): Promise<AIProvider | undefined> {
    const settings = await this.ai.read();
    const provider = settings.provider ?? 'openrouter';
    if (provider === 'mock') return undefined;
    const key = await this.ai.storedKey(provider);
    return key ? this.make(provider, key, settings.text ?? undefined) : undefined;
  }
}
