/**
 * Starting and stopping a check-up: POST /api/runner/run (the checks on what was typed, the smoke preset, the plan
 * that may be waiting, the limits of a shared copy, then the run itself), leaving the waiting line, and abort/stop.
 * A busy slot sends an account to the waiting line (RunStarts) and everyone else a 409. Answered inline, behind the
 * access-key gate.
 */
import type http from 'http';
import { promises as fs } from 'fs';
import {
  ReportGenerator,
  apiChecksSection,
  generateApiChecks,
  loadSiteMemory,
  runApiChecks,
  runPostDeploySmoke,
  smokeReport,
  type NetDeps,
} from '@qa/core';
import { hostOf, releaseVerdict, type RunStartBody } from '@qa/types';
import type { KeyResolver } from '@qa/core';
import { AI_PROVIDERS, type AiSettings } from '../ai-settings.js';
import { peekProofToken } from '../beta.js';
import {
  checkAiCap,
  checkContextDocuments,
  checkContextUrl,
  checkCustomHeaders,
  checkLoginPath,
  checkRoles,
  checkSavedSessions,
} from '../run-inputs.js';
import type { RunStarts } from '../run-starts.js';
import type { RunStream } from '../run-stream.js';
import { signInsFor } from '../site-settings.js';
import { resolveAuthorization, type CheckupRun, type CheckupSession } from '../session/checkup-session.js';
import { readJsonBody, refuseBadBody, sendJson } from './body.js';
import type { InlineHandler } from './inline-common.js';
import { ensurePlanLoaded } from './plan.js';

export interface RunControlDeps {
  readonly beta: boolean;
  readonly outputDir: string;
  /** The run slot and the plan store. */
  readonly session: CheckupSession;
  /** Starts and stops the run itself. */
  readonly checkupRun: CheckupRun;
  /** Who may start now, and the waiting line. */
  readonly starts: RunStarts;
  /** The progress stream a page watches a run through. */
  readonly stream: RunStream;
  readonly keyResolver: KeyResolver;
  readonly ai: AiSettings;
  readonly hostChecks: NetDeps | undefined;
  /** Where this visitor's remembered sites live. */
  siteDir(): string;
  /** The signed-in email of the caller, if any. */
  callerEmail(req: http.IncomingMessage): string | undefined;
  /** Beta: whether a run belongs to the visitor making this request. */
  isMine(runId: string | null | undefined): boolean;
  /** Beta only: answers 400 and returns true for an address that isn't on the public internet. */
  refuseTarget(res: http.ServerResponse, address: string | undefined): Promise<boolean>;
  /** Beta only: counts this start against the visitor's and the day's limits; answers 429 and returns true when over. */
  startLimitHit(req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean>;
  /** The signed-in account's saved Verified Domain proof for a site, if any. */
  savedProofFor(typed: URL): { valid: () => Promise<boolean>; save: () => Promise<void> } | undefined;
  /** An unexpected failure: logged redacted, the caller gets one fixed sentence. */
  refuseFailure(res: http.ServerResponse, err: unknown): void;
  /** The Website Audit holding the run slot, if any (a stop reaches it too). */
  activeAudit(): { controller: AbortController } | undefined;
}

async function handleTriggerRun(
  deps: RunControlDeps,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  // An account also waits when others are ahead of it in line, or another visitor's plan awaits review.
  const queueing = deps.starts.canQueue(req) && (deps.starts.waiting > 0 || deps.starts.othersPlanWaiting());
  if (
    queueing ||
    deps.starts.startRefused ||
    deps.starts.inFlight // a second start while the first is still starting
  ) {
    // An account waits in line; the owner and CI (the access key) keep the plain 409.
    if (deps.starts.canQueue(req)) {
      await deps.starts.enqueue(req, res);
      return;
    }
    sendJson(res, 409, {
      error: deps.beta
        ? 'Someone else is running a check-up on this shared copy. Try again in a few minutes.'
        : 'Another check-up is running. Wait for it to finish, or stop it first.',
      code: 'ERR_RUN_IN_PROGRESS',
      suggestion: deps.beta
        ? 'Only one check-up runs at a time here. Try again in a few minutes.'
        : 'Wait for the check-up in progress to finish, or stop it, then start this one.',
      running: deps.session.run.running ?? { kind: 'checkup', href: '/check' },
    });
    return;
  }
  // No await between the check above and this line, so two requests never both pass it.
  const finish = deps.starts.begin();
  try {
    await startRunFromRequest(deps, req, res);
  } finally {
    finish();
  }
}

export async function startRunFromRequest(
  deps: RunControlDeps,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  let body: RunStartBody;
  try {
    body = await readJsonBody<RunStartBody>(req);
  } catch (err) {
    refuseBadBody(res, err, {
      error: 'Invalid JSON body',
      code: 'ERR_INVALID_REQUEST',
      suggestion: 'Check the request format and try again.',
    });
    return;
  }

  if (!body.targetUrl) {
    sendJson(res, 400, {
      error: 'targetUrl is required',
      code: 'ERR_MISSING_TARGET_URL',
      suggestion: 'Please provide a valid website address to check.',
    });
    return;
  }

  if (await deps.refuseTarget(res, body.targetUrl)) return;
  // Outside beta refuseTarget lets everything through, so the scheme is checked here for every copy.
  if (/^[a-z][a-z0-9+.-]*:(?!\d+(\/|$))/i.test(body.targetUrl.trim()) && !/^https?:\/\//i.test(body.targetUrl.trim())) {
    sendJson(res, 400, {
      error: 'Only http and https addresses can be checked.',
      code: 'ERR_INVALID_REQUEST',
      suggestion: 'Type an address that starts with http:// or https://.',
    });
    return;
  }

  // Smoke Check-up: a few read-only GETs, no browser, no plan. Runs here and answers with the report.
  if (body.preset === 'smoke') {
    if (await deps.startLimitHit(req, res)) return;
    try {
      const result = await runPostDeploySmoke({
        targetUrl: body.targetUrl,
        healthPath: body.healthPath,
        expectedVersion: body.expectedVersion,
        confirmLive: body.stagingHost === true,
        beta: deps.beta,
      });
      if (result.refused) {
        sendJson(res, 400, { error: result.refused, code: 'ERR_SMOKE_REFUSED' });
        return;
      }
      const report = smokeReport(result, body.targetUrl);
      // No API description is given on this route, so the API section says so and nothing is sent.
      const api = await runApiChecks(generateApiChecks(undefined), { baseUrl: body.targetUrl });
      report.findings.push(...api.findings);
      report.notes = [...(report.notes ?? []), ...apiChecksSection(api)];
      await fs.mkdir(deps.outputDir, { recursive: true });
      await new ReportGenerator(deps.outputDir).generate(report);
      const verdict = releaseVerdict(report.findings, undefined, report.grades, report.coverage);
      sendJson(res, 200, { preset: 'smoke', report, verdict });
    } catch (err: unknown) {
      deps.refuseFailure(res, err);
    }
    return;
  }

  // The new Source inputs are checked before anything starts. Messages never repeat what was sent.
  let typedHostname = '';
  try {
    typedHostname = new URL(body.targetUrl).hostname;
  } catch {
    // refuseTarget has already judged the address
  }
  for (const checked of [
    checkContextDocuments(body.contextDocuments),
    checkContextUrl(body.contextUrl),
    checkSavedSessions(body.savedSessions, typedHostname),
    checkAiCap(body.aiCap),
    checkCustomHeaders(body.customHeaders),
  ]) {
    if (!checked.ok) {
      sendJson(res, 400, { error: checked.problem.error, code: checked.problem.code });
      return;
    }
  }
  if (body.roles) {
    const checkedRoles = checkRoles(body.roles);
    if (!checkedRoles.ok) {
      sendJson(res, 400, { error: checkedRoles.problem.error, code: checkedRoles.problem.code });
      return;
    }
    for (const role of body.roles) {
      if (role.loginPath) {
        const checkedLogin = checkLoginPath(role.loginPath, body.targetUrl);
        if (!checkedLogin.ok) {
          sendJson(res, 400, { error: checkedLogin.problem.error, code: checkedLogin.problem.code });
          return;
        }
      }
    }
  }
  if (deps.beta && body.useAI && body.aiProvider === 'mock') {
    sendJson(res, 400, {
      error: 'The test AI is not available here.',
      code: 'ERR_NO_AI_KEY',
      suggestion: 'Add an OpenRouter key in Settings (the free tier works), then start the check-up again.',
    });
    return;
  }
  // Only a provider the runner knows: an unknown name must not reach the test AI (createAIProvider).
  if (
    body.aiProvider !== undefined &&
    body.aiProvider !== 'mock' &&
    !AI_PROVIDERS.some((p) => p.id === body.aiProvider)
  ) {
    sendJson(res, 400, {
      error: 'This AI provider is not known. Choose one in Settings.',
      code: 'ERR_NO_AI_KEY',
    });
    return;
  }

  // A plan waiting for review is kept aside when another site is checked (one waiting plan per
  // site). Only a new check-up of the same site throws it away, so the caller has to say so.
  await ensurePlanLoaded(deps.session);
  const waiting = deps.session.run.phase === 'awaiting-review' ? deps.session.plan.currentRecord : null;
  // Beta: a plan another visitor left waiting is kept aside for them, whatever the site, and is never named here.
  const othersPlan = deps.beta && !!waiting && !deps.isMine(waiting.plan.runId);
  // Beta: another visitor's waiting plan is never moved aside by this start; the start waits instead.
  if (othersPlan) {
    sendJson(res, 409, {
      error: 'Someone else is running a check-up on this shared copy. Try again in a few minutes.',
      code: 'ERR_RUN_IN_PROGRESS',
      suggestion: 'Only one check-up runs at a time here. Try again in a few minutes.',
    });
    return;
  }
  const parkWaiting = !!waiting && deps.session.plan.hostOf(waiting) !== hostOf(body.targetUrl);
  if (waiting && !parkWaiting && !body.replacePlan) {
    let waitingFor = waiting.plan.targetUrl;
    try {
      waitingFor = new URL(waitingFor).host;
    } catch {
      // keep it as typed
    }
    sendJson(res, 409, {
      error: `The plan for ${waitingFor} is waiting for your review. Starting a new check-up of it throws that plan away.`,
      code: 'ERR_PLAN_WAITING',
      suggestion: 'Open the plan to finish reviewing it, or start again to replace it.',
      targetUrl: waiting.plan.targetUrl,
    });
    return;
  }

  // The wizard's plan is written by the AI (ADR 0009), so its scans need a working AI key.
  const wizardScan = body.owner !== undefined && body.mode !== 'safe-public' && !body.specTestCases?.length;
  const wantedProvider = body.aiProvider ?? 'openrouter';
  if (
    wizardScan &&
    body.useAI &&
    wantedProvider !== 'mock' &&
    !body.apiKey &&
    !(await deps.ai.storedKey(wantedProvider))
  ) {
    sendJson(res, 400, {
      error: 'An AI key is needed: the AI writes the plan.',
      code: 'ERR_NO_AI_KEY',
      suggestion: 'Add an OpenRouter key in Settings (the free tier works), then start the check-up again.',
    });
    return;
  }

  if (await deps.startLimitHit(req, res)) return;

  let typed: URL;
  try {
    typed = new URL(body.targetUrl);
  } catch {
    typed = new URL(`http://${body.targetUrl}`);
  }
  const siteHost = typed.host;
  const memory = await loadSiteMemory(deps.siteDir(), siteHost);
  const marked = body.stagingHost !== undefined ? !!body.stagingHost : !!memory?.staging;
  const signIns = await signInsFor(deps.keyResolver, body, memory, siteHost);
  const authorization = await resolveAuthorization({
    targetUrl: body.targetUrl,
    owner: body.owner,
    ownerExplicit: body.owner === true,
    signInConsent: body.signInConsent,
    roles: signIns.roles,
    testCopyMarked: marked,
    stagingHost: body.stagingHost,
    beta: deps.beta,
    hostChecks: deps.hostChecks,
    token: () => peekProofToken(typed.origin),
    saved: deps.savedProofFor(typed),
  });

  try {
    const { runId } = await deps.checkupRun.start({ body, authorization });
    sendJson(res, 202, { runId });
  } catch (e) {
    const err = e as { code?: string; message?: string; suggestion?: unknown; targetUrl?: unknown };
    if (err?.code === 'ERR_PLAN_WAITING') {
      sendJson(res, 409, {
        error: err.message,
        code: err.code,
        suggestion: err.suggestion,
        targetUrl: err.targetUrl,
      });
      return;
    }
    if (err?.code === 'ERR_RUN_IN_PROGRESS') {
      sendJson(res, 409, { error: err.message, code: err.code });
      return;
    }
    deps.refuseFailure(res, e);
  }
}

async function handleAbortRun(
  deps: RunControlDeps,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  const body = await readJsonBody<{ finish?: boolean; discard?: boolean }>(req).catch(
    () => ({}) as { finish?: boolean; discard?: boolean }
  );
  // A stop that arrives while a start is still under way waits for the start, then stops that run.
  if (deps.starts.inFlight) await deps.starts.inFlight;

  // Check if an active Website Audit run is present and stop it (STK-001)
  const activeAudit = deps.activeAudit();
  if (activeAudit) {
    activeAudit.controller.abort();
    sendJson(res, 200, {
      aborted: true,
      code: 'ERR_RUN_ABORTED',
      message: 'Website Audit stopped successfully',
    });
    return;
  }

  const result = await deps.checkupRun.stop(body);
  if (result.finishing) {
    sendJson(res, 200, { aborted: false, finishing: true });
    return;
  }
  if (!result.aborted) {
    sendJson(res, 200, { aborted: false, message: 'No run currently active' });
    return;
  }
  sendJson(res, 200, {
    aborted: true,
    planKept: result.planKept,
    code: 'ERR_RUN_ABORTED',
    message: 'Run aborted successfully',
  });
}

export function createRunControlRoutes(deps: RunControlDeps): InlineHandler {
  return async ({ req, res, url, pathname }) => {
    // GET /api/runner/stream (Server-Sent Events)
    if (pathname === '/api/runner/stream' && req.method === 'GET') {
      deps.stream.connect(req, res, url);
      return true;
    }

    // POST /api/runner/run
    if (pathname === '/api/runner/run' && req.method === 'POST') {
      await handleTriggerRun(deps, req, res);
      return true;
    }

    // DELETE /api/runner/queue: leave the waiting line (ADR 0050, T-436)
    if (pathname === '/api/runner/queue' && req.method === 'DELETE') {
      const email = deps.callerEmail(req);
      sendJson(res, 200, { left: !!email && deps.starts.leave(email) });
      return true;
    }

    // POST /api/runner/abort or /api/runner/stop
    if ((pathname === '/api/runner/abort' || pathname === '/api/runner/stop') && req.method === 'POST') {
      await handleAbortRun(deps, req, res);
      return true;
    }
    return false;
  };
}
