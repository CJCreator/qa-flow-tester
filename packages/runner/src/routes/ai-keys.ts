/**
 * Settings for the AI: which services a key can be added for, the saved provider and models, the key checks, the
 * "test this model" call, and the OpenRouter helpers (validate, list free models, save a key). Answered inline,
 * behind the access-key gate. The key itself is never sent back to a client.
 */
import type http from 'http';
import {
  OpenRouterAuthError,
  byTrackRecord,
  completeWith,
  DEFAULT_MODELS,
  explainGeminiListError,
  hasGoogleAdc,
  listGeminiModels,
  pickRecommendedModel,
  pickVisionModel,
  rankGeminiModels,
  unreliable,
  type AIProvider,
  type GeminiModelPick,
  type KeyResolver,
  type OpenRouterClient,
} from '@qa/core';
import type { AIProviderType } from '@qa/types';
import { AI_PROVIDERS, type AiSettings } from '../ai-settings.js';
import { readJsonBody, refuseBadBody, sendJson } from './body.js';
import type { InlineHandler } from './inline-common.js';

const OPENROUTER_KEY_REFUSED = 'OpenRouter did not accept that key. Check it and try again.';

export interface AiKeyRouteDeps {
  readonly settings: AiSettings;
  readonly openRouter: OpenRouterClient;
  readonly keyResolver: KeyResolver;
  readonly beta: boolean;
  /** This computer is the only one that reaches the runner (Google sign-in with ADC is allowed there). */
  readonly localRun: boolean;
  makeAIProvider(provider: AIProviderType, apiKey: string, model?: string): AIProvider;
  redactedMessage(err: unknown): string;
}

export function createAiKeyRoutes(deps: AiKeyRouteDeps): InlineHandler {
  const store = deps.settings;
  async function handleAiModelSettings(
    route: string,
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<boolean> {
    // GET gemini/models: the Gemini models the saved key can use, best first; the first is recommended.
    if (route === 'gemini/models' && req.method === 'GET') {
      const key = await store.storedKey('gemini');
      if (!key) {
        sendJson(res, 400, { error: 'Add a Google Gemini key first.' });
        return true;
      }
      const settings = await store.read();
      const isGemini = settings.provider === 'gemini';
      const current = isGemini ? (settings.text ?? null) : null;
      const chosenBy = isGemini && settings.chosenBy === 'person' ? 'person' : 'auto';
      let ids: string[];
      if (key === 'adc' || key.startsWith('ya29.')) {
        // Google sign-in uses Vertex AI, which has no per-key list: the default model.
        ids = [DEFAULT_MODELS.gemini];
      } else {
        try {
          ids = rankGeminiModels(await listGeminiModels(key, { signal: AbortSignal.timeout(15_000) }));
        } catch (err) {
          const why = explainGeminiListError(err);
          sendJson(res, why.reason === 'key-invalid' ? 400 : 502, { error: why.detail });
          return true;
        }
      }
      sendJson(res, 200, {
        models: ids.map((id, i) => ({ id, recommended: i === 0 })),
        current,
        chosenBy,
      });
      return true;
    }

    // GET settings: answered from this machine alone, so Settings shows at once.
    if (route === 'settings' && req.method === 'GET') {
      const setup = await store.setup();
      // Google sign-in (ADC) stands in for a key on the owner's own computer (ADR 0042): the Website Audit AI
      // steps work with it, so Settings and the Improved version buttons must not say "not configured" (T-431).
      const signedIn = !setup.key && deps.localRun && (await hasGoogleAdc());
      sendJson(res, 200, {
        provider: setup.provider,
        configured: !!setup.key || signedIn,
        ...(signedIn ? { googleSignIn: true } : {}),
        model: setup.text ?? null,
        visionModel: setup.vision ?? null,
        chosenBy: setup.chosenBy ?? 'auto',
        providers: AI_PROVIDERS,
        ...(setup.keySource ? { keySource: setup.keySource } : {}),
      });
      return true;
    }

    // GET usage: today's free requests, one call to OpenRouter (slow): loaded after the settings.
    if (route === 'usage' && req.method === 'GET') {
      const setup = await store.setup();
      const today =
        setup.provider === 'openrouter' && setup.key
          ? await deps.openRouter.freeRequestsToday(setup.key).catch(() => null)
          : null;
      sendJson(res, 200, {
        requestsLeft: today?.remaining ?? null,
        requestsLimit: today?.limit ?? null,
        used: today?.used ?? null,
      });
      return true;
    }

    // POST settings: { provider, apiKey?, model?, visionModel? }. A key is checked before it's saved;
    // a model named here was chosen by the person and is kept while it's available.
    if (route === 'settings' && req.method === 'POST') {
      let body: { provider?: AIProviderType; apiKey?: string; model?: string | null; visionModel?: string | null };
      try {
        body = await readJsonBody(req);
      } catch (err) {
        refuseBadBody(res, err);
        return true;
      }
      const provider = body.provider ?? (await store.read()).provider ?? 'openrouter';
      if (!AI_PROVIDERS.some((p) => p.id === provider)) {
        sendJson(res, 400, { error: `Unknown AI provider “${provider}”.` });
        return true;
      }
      const apiKey = body.apiKey?.trim();
      // Google sign-in (ADC) reads this computer's credentials file: only a runner bound to this computer may use it.
      if (provider === 'gemini' && !deps.localRun && (apiKey === 'adc' || apiKey?.startsWith('ya29.'))) {
        sendJson(res, 400, {
          saved: false,
          reason: 'Google sign-in works only on a runner on your own computer. Add a Gemini API key.',
        });
        return true;
      }
      // Gemini: a new key (or `model: null` with the saved one) is checked by picking a model it can use. That
      // model is saved unless the person named one; a `-latest` alias counts as not naming one.
      const latestAlias = (m: unknown) => typeof m === 'string' && /-latest$/i.test(m);
      const geminiAuto =
        provider === 'gemini' && (body.model === undefined || body.model === null || latestAlias(body.model));
      let pick: GeminiModelPick | null = null;
      if (provider === 'gemini') {
        const geminiKey = apiKey || (body.model === null ? await store.storedKey('gemini') : undefined);
        if (geminiKey) pick = await store.pickGemini(geminiKey);
        if (pick && !pick.ok && pick.reason === 'key-invalid') {
          sendJson(res, 400, { saved: false, reason: pick.detail, code: pick.reason });
          return true;
        }
      }
      if (apiKey) {
        if (provider === 'openrouter') {
          const validation = await deps.openRouter.validateKey(apiKey);
          if (!validation.valid) {
            sendJson(res, 400, { saved: false, reason: validation.reason });
            return true;
          }
        }
        await deps.keyResolver.saveByokKey(provider, apiKey);
      }
      const current = await store.read();
      const sameProvider = (current.provider ?? 'openrouter') === provider;
      const chosen = body.model !== undefined || body.visionModel !== undefined;
      // Beta: the model choice file is shared by every tester, so only the tester's own key is kept.
      if (!deps.beta) {
        if (geminiAuto && (pick?.ok || body.model === null)) {
          // Chosen automatically (no chosenBy); with no working model, the default is used.
          const picked = pick?.ok ? pick.model : null;
          const namedVision = typeof body.visionModel === 'string' && !latestAlias(body.visionModel);
          await store.write({
            provider,
            text: picked,
            vision: namedVision ? body.visionModel : picked,
            chosenBy: undefined,
          });
        } else {
          await store.write({
            provider,
            text: body.model !== undefined ? body.model : sameProvider ? current.text : null,
            vision: body.visionModel !== undefined ? body.visionModel : sameProvider ? current.vision : null,
            chosenBy: chosen ? 'person' : sameProvider ? current.chosenBy : undefined,
          });
        }
      }
      // Without a chosen model, OpenRouter's free models are picked automatically.
      const key = await store.storedKey(provider);
      if (!deps.beta && provider === 'openrouter' && key && !chosen) {
        await store.refresh(key).catch(() => null);
      }
      const setup = await store.setup();
      sendJson(res, 200, {
        saved: true,
        provider,
        configured: !!setup.key,
        model: setup.text ?? null,
        visionModel: setup.vision ?? null,
        // The key is saved, but no model answered for it: why, for people.
        ...(pick && !pick.ok ? { modelNote: pick.detail } : {}),
      });
      return true;
    }

    // POST test-model: { model? } — one small request to the model, to see that it answers.
    if (route === 'test-model' && req.method === 'POST') {
      let body: { model?: string } = {};
      try {
        body = await readJsonBody(req);
      } catch {
        // tests the saved model
      }
      const setup = await store.setup();
      const model = body.model || setup.text;
      if (!setup.key) {
        sendJson(res, 400, { ok: false, reason: 'Add a key first.' });
        return true;
      }
      const started = Date.now();
      try {
        const answer = await completeWith(
          deps.makeAIProvider(setup.provider, setup.key, model),
          [
            { role: 'system', content: 'Answer with strictly valid JSON only.' },
            { role: 'user', content: 'Reply with {"ok": true} and nothing else.' },
          ],
          { responseFormat: 'json', reasoning: 'low', maxTokens: 512, temperature: 0 }
        );
        const ms = Date.now() - started;
        const ok = /"ok"\s*:\s*true/.test(answer.text);
        const reason = ok
          ? undefined
          : answer.finishReason === 'length' && !answer.text.trim()
            ? 'The model spent its whole answer allowance thinking and answered nothing. Choose another model.'
            : 'The model answered, but not with what was asked. Plans from it may fall back to fixed rules.';
        if (model)
          await store.recordOutcomes({
            [model]: {
              ok: ok ? 1 : 0,
              truncated: answer.finishReason === 'length' ? 1 : 0,
              failed: ok || answer.finishReason === 'length' ? 0 : 1,
            },
          });
        sendJson(res, 200, { ok, ms, model: answer.model ?? model, reason, usage: answer.usage });
      } catch (err) {
        const message = deps.redactedMessage(err);
        console.warn('[Release check-up] The AI model test failed:', message);
        sendJson(res, 200, {
          ok: false,
          ms: Date.now() - started,
          model,
          reason: /\b429\b|rate.?limit/i.test(message)
            ? 'The AI service is busy or today’s free requests are used up. Try again later.'
            : 'The AI service did not answer the test request. Check the model and key, then try again.',
        });
      }
      return true;
    }
    return false;
  }

  async function handleOpenRouter(route: string, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    // POST validate: check a key without keeping it anywhere.
    if (route === 'validate' && req.method === 'POST') {
      let apiKey: string | undefined;
      try {
        ({ apiKey } = await readJsonBody<{ apiKey?: string }>(req));
      } catch {
        // Treated as a missing key below.
      }
      sendJson(res, 200, await deps.openRouter.validateKey(apiKey));
      return;
    }

    // GET key: whether a key is saved on this machine (the key itself is never sent back), and the
    // free models chosen for it, so any browser can skip the setup screen. With ?usage=1, also the
    // free requests the key has left today (one call to OpenRouter).
    if (route === 'key' && req.method === 'GET') {
      const key = await store.storedOpenRouterKey();
      const configured = !!key;
      const models = configured ? await store.read() : {};
      const wantsUsage = new URL(req.url || '/', 'http://localhost').searchParams.get('usage') === '1';
      const today = configured && wantsUsage ? await deps.openRouter.freeRequestsToday(key).catch(() => null) : null;
      sendJson(res, 200, {
        configured,
        model: models.text ?? null,
        visionModel: models.vision ?? null,
        requestsLeft: today?.remaining,
        requestsLimit: today?.limit,
      });
      return;
    }

    // POST key: validate, then save to the OS keychain for future runs.
    if (route === 'key' && req.method === 'POST') {
      let apiKey: string | undefined;
      try {
        ({ apiKey } = await readJsonBody<{ apiKey?: string }>(req));
      } catch {
        // Treated as a missing key below.
      }
      const validation = await deps.openRouter.validateKey(apiKey);
      if (!validation.valid) {
        sendJson(res, 400, { saved: false, reason: validation.reason });
        return;
      }
      await deps.keyResolver.saveByokKey('openrouter', apiKey!.trim());
      // Choose the free models now; a null model means none is free right now.
      const current = await store.read();
      if (!deps.beta && (current.provider ?? 'openrouter') !== 'openrouter') {
        await store.write({ provider: 'openrouter' });
      }
      const models = await store.refresh(apiKey!.trim()).catch(() => ({ text: null, vision: null }));
      sendJson(res, 200, { saved: true, model: models.text, visionModel: models.vision });
      return;
    }

    // GET free-models: key from the Authorization header, else the saved key. Best first, with
    // models that keep stopping before they answer at the end.
    if (route === 'free-models' && req.method === 'GET') {
      const header = req.headers.authorization;
      const apiKey = header?.startsWith('Bearer ') ? header.slice(7) : await store.storedOpenRouterKey();
      try {
        const record = await store.readRecord();
        const models = byTrackRecord(await deps.openRouter.listFreeModels(apiKey), record);
        sendJson(res, 200, {
          models: models.map((m) => ({ ...m, unreliable: unreliable(m.id, record) || undefined })),
          recommendedModel: pickRecommendedModel(models, record),
          recommendedVisionModel: pickVisionModel(models, record),
        });
      } catch (err) {
        if (err instanceof OpenRouterAuthError) {
          if (header?.startsWith('Bearer ') || !apiKey) {
            console.warn('[Release check-up] OpenRouter refused the key:', deps.redactedMessage(err));
            sendJson(res, 401, { error: OPENROUTER_KEY_REFUSED });
          } else {
            sendJson(res, 200, {
              models: [],
              authError: true,
              error: OPENROUTER_KEY_REFUSED,
              recommendedModel: null,
              recommendedVisionModel: null,
            });
          }
        } else {
          sendJson(res, 502, { error: 'Couldn’t get the model list from OpenRouter. Try again in a minute.' });
        }
      }
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  }

  return async ({ req, res, pathname }) => {
    if (pathname.startsWith('/api/ai/') && !pathname.startsWith('/api/ai/openrouter/')) {
      if (await handleAiModelSettings(pathname.slice('/api/ai/'.length), req, res)) return true;
    }
    if (pathname.startsWith('/api/ai/openrouter/')) {
      await handleOpenRouter(pathname.replace('/api/ai/openrouter/', ''), req, res);
      return true;
    }
    return false;
  };
}
