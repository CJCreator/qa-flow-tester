/**
 * Every Check-up endpoint the wizard calls is served by the runner, at the access level the wizard relies on.
 *
 * The wizard calls the runner by literal paths (`packages/wizard/src/api.ts`). This file reads those paths from the
 * wizard's source text, so a path renamed on one side only fails here instead of in a person's browser:
 * - served: a loopback RunnerServer answers each (method, path) with something other than the generic
 *   `{"error":"Not found"}` at the end of the dispatch chain (the same rule as `route-inventory.test.ts`). This covers
 *   the route table and the handlers still answered inline by `server.ts`.
 * - access: a table row's own `access`; a path answered inline keeps the access-key gate, which lets a signed-in
 *   account through only where `accountMayReach` says so (ADR 0050). Each pair is pinned in EXPECTED_ACCESS below.
 *
 * Website Audit paths (`screens/audit/**`) are not read here: `audit-route-registration.test.ts` holds their contract.
 * Unit tier: a loopback server, no Chromium, no outside network (OpenRouter's model list is stubbed, AI keys in the
 * shell are put aside, Google sign-in is blocked).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OpenRouterClient } from '@qa/core';
import { allRoutes, resolveRoute } from '../src/routes/index.js';
import type { RouteAccess } from '../src/routes/route.js';
import { accountMayReach } from '../src/routes/account-paths.js';
import { RunnerServer } from '../src/server.js';
import { testKeyResolver, blockGoogleSignIn } from './helpers/test-key-store.js';
import { freePort } from './helpers/free-port.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const wizardSrc = path.join(here, '../../wizard/src');

/** The generic answer of an unmatched path: the last line of the dispatch chain in `server.ts`. */
const FALLBACK = JSON.stringify({ error: 'Not found' });
const WITH_BODY = new Set(['POST', 'PATCH', 'PUT']);
/** What a `${…}` in a wizard path becomes: an id no run, site, schedule or file has. */
const SAMPLE = 'run-does-not-exist';
/**
 * AI keys a developer may have in the shell. The key resolver reads them, and `gemini/models` and `test-model` would
 * then call the provider for real: put aside for this file.
 */
const AI_KEY_ENV = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'OPENROUTER_API_KEY'];

type Level = 'account' | 'owner';

/**
 * The level each wizard call is served at. 'account': the access key, or a signed-in Google account on a beta copy
 * in account mode (ADR 0050), so a signed-in visitor can run a whole Check-up. 'owner': the access key only
 * (settings, sites, baselines, benchmarks, schedules, overrides: the owner's tools).
 */
const EXPECTED_ACCESS: Record<string, Level> = {
  // The Check-up itself: start, follow, stop, Plan Review, finish the AI review.
  'GET /api/runner/status': 'account',
  'GET /api/runner/stream': 'account',
  'POST /api/runner/run': 'account',
  'POST /api/runner/abort': 'account',
  'POST /api/runner/ai-estimate': 'account',
  'POST /api/runner/preflight': 'account',
  'POST /api/runner/context/docx': 'account',
  'POST /api/runner/domain-proof': 'account',
  'POST /api/runner/ai/finish': 'account',
  'GET /api/runner/plan': 'account',
  'PATCH /api/runner/plan': 'account',
  'POST /api/runner/plan/approve': 'account',
  'POST /api/runner/plan/interpret': 'account',
  'GET /api/runner/plan/markdown': 'account',
  'GET /api/runner/plan/export': 'account',
  'POST /api/runner/plan/replan': 'account',
  'POST /api/runner/plan/add-page': 'account',
  'POST /api/runner/plan/include-host': 'account',
  'POST /api/runner/plan/add-sign-in': 'account',
  'GET /api/runner/waiting-plans': 'account',
  'POST /api/runner/waiting-plans': 'account',
  // Past check-ups and their evidence.
  'GET /api/runs': 'account',
  'GET /api/runs/:x': 'account',
  'DELETE /api/runs/:x': 'account',
  'GET /api/runs/:x/download/:x': 'account',
  'POST /api/runs/:x/triage': 'account',
  'POST /api/runs/:x/accept-judgement': 'account',
  'GET /api/evidence/runs/:x/:x': 'account',
  // A visitor's own AI key.
  'GET /api/ai/settings': 'account',
  'POST /api/ai/settings': 'account',
  'POST /api/ai/openrouter/key': 'account',
  'POST /api/ai/openrouter/validate': 'account',
  // The owner's tools.
  'GET /api/ai/usage': 'owner',
  'GET /api/ai/gemini/models': 'owner',
  'GET /api/ai/openrouter/free-models': 'owner',
  'POST /api/ai/test-model': 'owner',
  'GET /api/sites': 'owner',
  'POST /api/sites/:x': 'owner',
  'GET /api/settings/defaults': 'owner',
  'POST /api/settings/defaults': 'owner',
  'GET /api/runner/baselines': 'owner',
  'POST /api/runner/baselines/accept': 'owner',
  'DELETE /api/runner/baselines/:x': 'owner',
  'POST /api/runner/benchmark': 'owner',
  'GET /api/runner/benchmarks': 'owner',
  'GET /api/runner/benchmark/:x': 'owner',
  'DELETE /api/runner/benchmark/:x': 'owner',
  'GET /api/runner/schedules': 'owner',
  'POST /api/runner/schedules': 'owner',
  'POST /api/runner/schedules/:x/toggle': 'owner',
  'DELETE /api/runner/schedules/:x': 'owner',
  'POST /api/runner/spec-override': 'owner',
};

interface WizardCall {
  method: string;
  /** With each `${…}` as `:x`: the key into EXPECTED_ACCESS. */
  shape: string;
  /** With each `${…}` as SAMPLE: what is sent. */
  path: string;
  where: string;
}

/** Wizard source files outside the Website Audit screens, tests excluded. */
function wizardFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (path.relative(wizardSrc, full).split(path.sep).join('/') === 'screens/audit') continue;
      out.push(...wizardFiles(full));
    } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.(ts|tsx)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

/** Comments out, same length kept (blanked), so positions still map to lines. */
function withoutComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/^(\s*)\/\/.*$/gm, (m) => m.replace(/[^\n]/g, ' '));
}

/**
 * The method of the call whose first argument starts at `end`: read forward to the end of that call (a `)` that
 * closes it) or of the statement (`;` at the same depth), and take its `method: '…'`. None: GET.
 */
function methodAfter(source: string, end: number): string {
  let depth = 0;
  let i = end;
  for (; i < source.length; i++) {
    const ch = source[i];
    if (ch === '(' || ch === '{' || ch === '[') depth++;
    else if (ch === ')' || ch === '}' || ch === ']') {
      depth--;
      if (depth < 0) break;
    } else if (ch === ';' && depth === 0) break;
  }
  const m = /\bmethod:\s*['"]([A-Z]+)['"]/.exec(source.slice(end, i));
  return m ? m[1] : 'GET';
}

function wizardCalls(): WizardCall[] {
  const calls: WizardCall[] = [];
  for (const file of wizardFiles(wizardSrc)) {
    const raw = withoutComments(fs.readFileSync(file, 'utf8'));
    const rel = path.relative(wizardSrc, file).split(path.sep).join('/');
    const add = (literal: string, start: number, end: number) => {
      // `startPlanUpdate(route, body)` posts its route (api.ts): the method is in the helper, not at the call.
      const viaPlanUpdate = /startPlanUpdate\(\s*$/.test(raw.slice(Math.max(0, start - 40), start));
      const method = viaPlanUpdate ? 'POST' : methodAfter(raw, end);
      const line = raw.slice(0, start).split('\n').length;
      calls.push({
        method,
        shape: literal.replace(/\$\{(?:[^{}]|\{[^{}]*\})*\}/g, ':x'),
        path: literal.replace(/\$\{(?:[^{}]|\{[^{}]*\})*\}/g, SAMPLE),
        where: `${rel}:${line}`,
      });
    };
    // Template literals first (they can hold quotes inside `${…}`), then blanked so the quote scan skips them.
    let text = raw;
    for (const m of raw.matchAll(/`(\/api\/(?:[^`$]|\$\{(?:[^{}]|\{[^{}]*\})*\})*)`/g)) {
      add(m[1], m.index!, m.index! + m[0].length);
      text = text.slice(0, m.index!) + ' '.repeat(m[0].length) + text.slice(m.index! + m[0].length);
    }
    for (const m of text.matchAll(/(['"])(\/api\/[^'"\s]*)\1/g)) add(m[2], m.index!, m.index! + m[0].length);
  }
  return calls;
}

/** The level the runner serves a path at: the table row's own, or the inline gate's (ADR 0050). */
function servedLevel(method: string, p: string): RouteAccess | Level {
  const row = resolveRoute(allRoutes, method, p);
  if (row) return row.route.access ?? ('closed' as RouteAccess);
  return accountMayReach(method, p) ? 'account' : 'owner';
}

const CALLS = wizardCalls();
const PAIRS = [...new Map(CALLS.map((c) => [`${c.method} ${c.shape}`, c])).values()];

describe('Check-up route registration: every path the wizard calls is served', () => {
  let runner: RunnerServer;
  let base: string;
  let scratch: string;
  let restoreAdc: () => void;
  const savedEnv: Record<string, string | undefined> = {};

  beforeAll(async () => {
    restoreAdc = blockGoogleSignIn();
    for (const name of AI_KEY_ENV) {
      savedEnv[name] = process.env[name];
      delete process.env[name];
    }
    scratch = await fsp.mkdtemp(path.join(os.tmpdir(), 'qa-checkup-routes-'));
    // OpenRouter's model list answers from here: no outside network in the unit tier.
    const offline = (async () =>
      new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch;
    runner = new RunnerServer({
      port: await freePort(),
      host: '127.0.0.1',
      outputDir: path.join(scratch, 'out'),
      dataDir: path.join(scratch, 'data'),
      authDir: path.join(scratch, 'auth'),
      keyResolver: testKeyResolver(),
      openRouter: new OpenRouterClient(offline),
    });
    base = await runner.start();
  }, 30_000);

  afterAll(async () => {
    await runner?.stop();
    restoreAdc?.();
    for (const name of AI_KEY_ENV) {
      if (savedEnv[name] === undefined) delete process.env[name];
      else process.env[name] = savedEnv[name];
    }
    if (scratch) await fsp.rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('reads the wizard calls from its source (the scan itself works)', () => {
    expect(PAIRS.length, PAIRS.map((p) => `${p.method} ${p.shape}`).join('\n')).toBeGreaterThanOrEqual(45);
    const keys = new Set(PAIRS.map((p) => `${p.method} ${p.shape}`));
    for (const known of [
      'GET /api/runner/stream',
      'POST /api/runner/run',
      'GET /api/runner/plan',
      'PATCH /api/runner/plan',
      'POST /api/runner/plan/approve',
      'POST /api/runner/plan/replan',
      'GET /api/runs/:x/download/:x',
      'GET /api/evidence/runs/:x/:x',
    ]) {
      expect(keys.has(known), known).toBe(true);
    }
  });

  it('every wizard call has a pinned access level, and every pinned one is still called', () => {
    const keys = PAIRS.map((p) => `${p.method} ${p.shape}`);
    const unpinned = keys.filter((k) => !(k in EXPECTED_ACCESS));
    expect(unpinned, 'wizard calls with no level in EXPECTED_ACCESS').toEqual([]);
    const notCalled = Object.keys(EXPECTED_ACCESS).filter((k) => !keys.includes(k));
    expect(notCalled, 'EXPECTED_ACCESS rows the wizard no longer calls').toEqual([]);
  });

  it.each(PAIRS)('$method $shape ($where) is served by the runner', async ({ method, path: p }) => {
    const res = await fetch(`${base}${p}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: WITH_BODY.has(method) ? '{}' : undefined,
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
    });
    if (p === '/api/runner/stream') {
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('text/event-stream');
      await res.body?.cancel();
      return;
    }
    const body = await res.text();
    expect(body, `${method} ${p} answered the generic 404 (status ${res.status}): no runner route`).not.toBe(FALLBACK);
  });

  it.each(PAIRS)('$method $shape is served at the level the wizard expects', ({ method, shape, path: p }) => {
    const level = servedLevel(method, p);
    expect(['account', 'owner'], `${method} ${p}: a wizard call is never public, Helper or scheduler`).toContain(level);
    expect(level, `${method} ${shape}`).toBe(EXPECTED_ACCESS[`${method} ${shape}`]);
  });
});
