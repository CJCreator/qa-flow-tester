/**
 * The questions the wizard asks before a check-up starts: is this address reachable (and a Test Copy), what is the
 * Verified Domain line to publish, how many AI requests will a scan need, and a Word file turned into Markdown for
 * the Product Context. None of them starts a run or changes saved state. Answered inline, behind the access-key gate.
 */
import type http from 'http';
import {
  DOCX_MAX_BYTES,
  DocxRefusedError,
  PreFlightChecker,
  docxToMarkdown,
  estimateScanRequests,
  estimateUsd,
  loadSiteMemory,
  proofLine,
  proofUrl,
  safeGet,
  verifyDomainProof,
  type NetDeps,
  type OpenRouterClient,
} from '@qa/core';
import { summarizeDocument, type AIProviderType, type DocumentSummary, type RunCap } from '@qa/types';
import type { AiSettings } from '../ai-settings.js';
import { claimProofCheck, currentAccount, proofTokenFor } from '../beta.js';
import { checkAiCap } from '../run-inputs.js';
import { resolveTargetUrl } from '../session/checkup-session.js';
import type { AccountProofs } from '../account-proofs.js';
import { readJsonBody, refuseBadBody, sendJson } from './body.js';
import type { InlineHandler } from './inline-common.js';

export interface PrecheckRouteDeps {
  readonly beta: boolean;
  /** Network checks (lookup, connect) used on a shared copy; undefined means the real network. */
  readonly hostChecks: NetDeps | undefined;
  readonly hostAliases: Record<string, string>;
  readonly localhostAlias: string | undefined;
  readonly accountProofs: AccountProofs;
  readonly ai: AiSettings;
  readonly openRouter: OpenRouterClient;
  /** AI requests the visual review of a finished run may use: part of the estimate. */
  readonly visualReviewCalls: number;
  /** Where this visitor's remembered sites live. */
  siteDir(): string;
  /** Beta only: answers 400 and returns true for an address that isn't on the public internet. */
  refuseTarget(res: http.ServerResponse, address: string | undefined): Promise<boolean>;
  /** Whether this address is a Test Copy (by name locally; marked, public and proven on a shared copy). */
  testCopyOf(typed: URL, marked: boolean): Promise<boolean>;
  /** How to pace the AI and how many requests the key has left today. */
  aiBudgetFor(
    settings: { provider: AIProviderType; model?: string },
    key: string,
    cap?: RunCap
  ): Promise<{
    left?: number;
    limit?: number;
    pacing: { concurrency: number; price?: { prompt: number; completion: number } };
  }>;
  redactedMessage(err: unknown): string;
}

export function createPrecheckRoutes(deps: PrecheckRouteDeps): InlineHandler {
  /** Shared machine: a GET whose every hop is resolved, checked and connected to by address. */
  async function sharedGet(
    url: string,
    headers: Record<string, string>
  ): Promise<{ status: number; headers: Record<string, string> }> {
    const got = await safeGet(url, { headers, maxBytes: 5_000_000 }, deps.hostChecks);
    if (got.ok) {
      const flat: Record<string, string> = {};
      for (const [k, v] of Object.entries(got.headers))
        if (v !== undefined) flat[k] = Array.isArray(v) ? v.join(', ') : v;
      return { status: got.status, headers: flat };
    }
    // A page over the size cap was still answered: only its body is not read.
    if (got.reason === 'too-large' && got.status) return { status: got.status, headers: {} };
    throw new Error(got.reason);
  }

  /**
   * POST /api/runner/context/docx { name, base64 }: one Word file turned into Markdown for the Product
   * Context, with what was read from it. Stateless: nothing is stored, logged or shared, so it stays open
   * on a shared copy. The size caps and ZIP checks live in docxToMarkdown.
   */
  async function handleContextDocx(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const refuse = (error: string): void => sendJson(res, 400, { error, code: 'ERR_INVALID_CONTEXT' });
    let input: { name?: unknown; base64?: unknown };
    try {
      input = await readJsonBody<{ name?: unknown; base64?: unknown }>(req);
    } catch {
      refuse('Send { name, base64 } with one Word file, 2 MB at most.');
      return;
    }
    const name = typeof input?.name === 'string' ? input.name.trim() : '';
    if (!name || typeof input.base64 !== 'string' || !input.base64) {
      refuse('Send the file name and its content as base64.');
      return;
    }
    if (!/\.docx$/i.test(name)) {
      refuse(`${name}: only .docx files are converted here.`);
      return;
    }
    // base64 is 4 characters per 3 bytes; stop before decoding anything bigger than the raw cap.
    if (input.base64.length > Math.ceil((DOCX_MAX_BYTES * 4) / 3) + 8) {
      refuse(`${name} is larger than 2 MB. Remove images or split it into smaller files.`);
      return;
    }
    const bytes = new Uint8Array(Buffer.from(input.base64, 'base64'));
    try {
      const { text, warnings } = await docxToMarkdown(bytes);
      const summary: DocumentSummary = summarizeDocument(text);
      sendJson(res, 200, { text, warnings, summary });
    } catch (err) {
      // The converter's own refusals are plain sentences for the sender; anything else stays in the server log.
      if (err instanceof DocxRefusedError) return refuse(err.message);
      console.warn('[Release check-up] A Word file could not be read:', deps.redactedMessage(err));
      refuse(`${name} could not be read.`);
    }
  }

  /**
   * POST /api/runner/domain-proof { targetUrl }: the one line to publish at /.well-known/qa-verify.txt on
   * the exact address, and whether it is there now. Shared machine only; the fetched file is never sent back.
   */
  async function handleDomainProof(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    let typed: URL;
    try {
      const { targetUrl } = await readJsonBody<{ targetUrl?: string }>(req);
      typed = new URL(targetUrl || '');
      if (!/^https?:$/.test(typed.protocol)) throw new Error();
    } catch (err) {
      refuseBadBody(res, err, {
        code: 'ERR_INVALID_URL',
        error: 'Please enter a valid HTTP or HTTPS address.',
      });
      return;
    }
    const origin = typed.origin;
    if (!deps.beta) {
      sendJson(res, 200, { required: false, verified: true, origin, proofUrl: '', line: '' });
      return;
    }
    if (await deps.refuseTarget(res, origin)) return;
    const url = proofUrl(origin);
    if (!url) {
      sendJson(res, 200, {
        required: true,
        verified: false,
        origin,
        proofUrl: '',
        line: '',
        reason: typed.protocol === 'https:' ? 'private-address' : 'not-https',
      });
      return;
    }
    let token: string;
    try {
      token = proofTokenFor(origin);
    } catch {
      sendJson(res, 400, { code: 'ERR_NO_SESSION', error: 'Open the QA Tool in your browser first.' });
      return;
    }
    if (!claimProofCheck(origin)) {
      sendJson(res, 429, {
        code: 'ERR_RATE',
        error: 'The Verified Domain line was checked a moment ago. Wait about 10 seconds and check again.',
      });
      return;
    }
    // An account that proved this site within 30 days needs no fetch (ADR 0050).
    const account = currentAccount();
    if (account && (await deps.accountProofs.valid(account, typed.host))) {
      sendJson(res, 200, { required: true, verified: true, origin, proofUrl: url, line: proofLine(token) });
      return;
    }
    const result = await verifyDomainProof(origin, token, deps.hostChecks);
    if (result.ok && account) await deps.accountProofs.save(account, typed.host);
    sendJson(res, 200, {
      required: true,
      verified: result.ok,
      origin,
      proofUrl: url,
      line: proofLine(token),
      ...(result.ok ? {} : { reason: result.reason }),
    });
  }

  async function handlePreflight(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    let targetUrl: string | undefined;
    try {
      ({ targetUrl } = await readJsonBody<{ targetUrl?: string }>(req));
      if (!targetUrl || !/^https?:$/.test(new URL(targetUrl).protocol)) throw new Error();
    } catch (err) {
      refuseBadBody(res, err, {
        reachable: false,
        reason: 'invalid-url',
        code: 'ERR_INVALID_URL',
        suggestion: 'Please enter a valid HTTP or HTTPS address (e.g. http://localhost:5173 or https://example.com).',
      });
      return;
    }

    if (await deps.refuseTarget(res, targetUrl)) return;

    // Said before the scan: whether this address can be tested fully (a Test Copy), and what was
    // chosen for the site last time, so the screen can start from it.
    const typed = new URL(targetUrl);
    const memory = await loadSiteMemory(deps.siteDir(), typed.host).catch(() => null);
    const about = {
      host: typed.host,
      testCopy: await deps.testCopyOf(typed, !!memory?.staging),
      remembered: memory
        ? {
            owner: memory.owner,
            markedTestCopy: memory.staging || undefined,
            searchChecks: memory.searchChecks,
            signIns: memory.signIns?.length
              ? memory.signIns.map((s) => ({ role: s.role, username: s.username }))
              : undefined,
          }
        : undefined,
    };

    const check = await new PreFlightChecker().checkUrlReachable(
      resolveTargetUrl(targetUrl, deps.hostAliases, deps.localhostAlias),
      undefined,
      deps.beta ? (url, headers) => sharedGet(url, headers) : undefined
    );
    if (check.ok || check.startWarning) {
      // On a shared machine a response header never makes a test copy (ADR 0014).
      if (check.testCopyHeader && !deps.beta) {
        about.testCopy = true;
      }
      // A 4xx is reachable, but it is not the page the person expected: pass the warning through so the
      // wizard can say so without blocking the Check-up (LC-007).
      sendJson(res, 200, {
        reachable: true,
        statusCode: check.status,
        ...(check.startWarning ? { startWarning: check.startWarning } : {}),
        ...about,
      });
    } else {
      const code = check.status ? 'ERR_SERVER_ERROR' : 'ERR_TARGET_UNREACHABLE';
      const suggestion = check.status
        ? `The site answered with an error (${check.status}). Check it's working, then try again.`
        : 'Make sure the site is running and the address is right, then try again.';
      sendJson(res, 200, {
        reachable: false,
        reason: check.status ? 'server-error' : 'unreachable',
        code,
        statusCode: check.status,
        suggestion,
        ...(check.startWarning ? { startWarning: check.startWarning } : {}),
        ...about,
      });
    }
  }

  /**
   * { targetUrl, maxPages } → about how many AI requests the scan needs (planning, repairs, and the
   * visual review after the run), and how many the key has left today, before anything starts.
   */
  async function handleAiEstimate(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    let body: { targetUrl?: string; maxPages?: number; aiCap?: unknown } = {};
    try {
      body = await readJsonBody(req);
    } catch {
      // estimated for a typical site
    }
    let host: string | undefined;
    try {
      host = body.targetUrl ? new URL(body.targetUrl).host : undefined;
    } catch {
      // estimated for a typical site
    }
    const memory = host ? await loadSiteMemory(deps.siteDir(), host).catch(() => null) : null;
    const maxPages =
      typeof body.maxPages === 'number' && body.maxPages > 0 ? Math.min(Math.floor(body.maxPages), 1000) : 200;
    // Pages whose approved plan is reused aren't asked about again.
    const planned = memory?.plan ? Object.keys(memory.plan.pages).length : undefined;
    const estimate = estimateScanRequests({
      maxPages,
      pagesSeenBefore: planned ?? memory?.pages.length,
      visualReviewCalls: deps.visualReviewCalls,
    });
    const setup = await deps.ai.setup();
    // Pacing and price come from what the provider reports; dollars only when the model has a price.
    const cap = checkAiCap(body.aiCap);
    const capValue = cap.ok ? cap.value : undefined;
    const budget =
      setup.provider === 'openrouter' && setup.key
        ? await deps.aiBudgetFor({ provider: setup.provider, model: setup.text }, setup.key, capValue).catch(() => null)
        : null;
    const price =
      budget?.pacing.price ??
      (setup.provider === 'openrouter' && setup.key && setup.text
        ? await deps.openRouter.modelPrice(setup.text).catch(() => null)
        : null);
    const requests = estimate.high + estimate.visualReview;
    sendJson(res, 200, {
      ...estimate,
      seenBefore: !!memory,
      provider: setup.provider,
      free: setup.provider === 'openrouter',
      left: budget?.left ?? null,
      limit: budget?.limit ?? null,
      concurrency: budget?.pacing.concurrency ?? 1,
      cap: capValue ?? null,
      // Dollars are shown only when the model has a price above zero: a free key shows requests only.
      price: price && (price.prompt > 0 || price.completion > 0) ? price : null,
      estimatedUsd:
        price && (price.prompt > 0 || price.completion > 0) && typeof requests === 'number'
          ? estimateUsd(requests, price)
          : null,
    });
  }

  return async ({ req, res, pathname }) => {
    if (req.method !== 'POST') return false;
    // POST /api/runner/ai-estimate — about how many AI requests a scan needs, against what's left today
    if (pathname === '/api/runner/ai-estimate') {
      await handleAiEstimate(req, res);
      return true;
    }
    // POST /api/runner/preflight — is the target URL reachable? (no browser, no run)
    if (pathname === '/api/runner/preflight') {
      await handlePreflight(req, res);
      return true;
    }
    // POST /api/runner/context/docx — a Word file as Markdown (stateless; open in beta)
    if (pathname === '/api/runner/context/docx') {
      await handleContextDocx(req, res);
      return true;
    }
    // POST /api/runner/domain-proof — the Verified Domain line to publish, and whether it is there now
    if (pathname === '/api/runner/domain-proof') {
      await handleDomainProof(req, res);
      return true;
    }
    return false;
  };
}
