/**
 * Plan Review over HTTP, end to end. Browser tier: the run launches Chromium.
 *
 * A RunnerServer on a free port (no keychain, no AI, no ADC) checks a two-page site served by a loopback HTTP server
 * in this process. The run is started with Plan Review on, so it parks at Plan Review. The test then does what the
 * wizard does: reads the Plan, switches one Plan Item off (PATCH), approves it, and follows the stream to the end.
 *
 * Protected:
 * - nothing is tested before approval; testing starts once, after approve;
 * - the switched-off Plan Item's tests are not run (not in the approve reply, the live events, or the report);
 * - the report exists and is this run's;
 * - a second approve while the first is still being handled is refused with 409 ERR_DUPLICATE_APPROVAL, and starts
 *   nothing; the same approval again (same Idempotency-Key) is answered once, not run again; a new approval of a
 *   Plan that is no longer waiting is refused (404, which the wizard shows as ERR_NO_PLAN).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { RunnerServer } from '../src/server.js';
import { freePort } from './helpers/free-port.js';
import { testKeyResolver, blockGoogleSignIn } from './helpers/test-key-store.js';

const ACCESS = 'plan-approve-access-token-0123456789';
const LAST_EVENTS = new Set(['RUN_COMPLETED', 'RUN_FAILED', 'RUN_ABORTED']);
/** AI keys a developer may have in the shell: put aside for this file, so the run is planned by fixed rules. */
const AI_KEY_ENV = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'OPENROUTER_API_KEY'];

const page = (title: string, body: string) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
  `<title>${title}</title><meta name="description" content="${title} of the test shop."></head>` +
  `<body><header><nav><a href="/">Home</a> <a href="/about">About</a></nav></header>` +
  `<main><h1>${title}</h1>${body}</main></body></html>`;

const SITE: Record<string, string> = {
  '/': page('Home', '<p>Welcome to the test shop.</p><button type="button">Show prices</button>'),
  '/about': page('About us', '<p>We make things.</p><button type="button">Show team</button>'),
};

type Json = Record<string, any>;
interface Reply {
  status: number;
  text: string;
  json: any;
}

let sitePort = 0;
let runnerPort = 0;
let site: http.Server;
let server: RunnerServer;
let scratch: string;
let restoreAdc: () => void;
const savedEnv: Record<string, string | undefined> = {};

function request(method: string, p: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const req = open(method, p, payload, headers);
  req.end(payload);
  return req.reply;
}

/** A request whose body the caller writes: `reply` settles once the runner has answered. */
function open(
  method: string,
  p: string,
  payload: string | undefined,
  headers: Record<string, string> = {}
): http.ClientRequest & { reply: Promise<Reply> } {
  let settle!: (r: Reply) => void;
  let fail!: (e: unknown) => void;
  const reply = new Promise<Reply>((res, rej) => ((settle = res), (fail = rej)));
  const req = http.request(
    {
      host: 'localhost',
      port: runnerPort,
      path: p,
      method,
      agent: false,
      headers: {
        'x-qa-access': ACCESS,
        ...headers,
        ...(payload
          ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) }
          : {}),
      },
    },
    (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json: any;
        try {
          json = JSON.parse(text);
        } catch {
          // not JSON
        }
        settle({ status: res.statusCode ?? 0, text, json });
      });
    }
  );
  req.on('error', fail);
  return Object.assign(req, { reply });
}

/** One live stream for the whole run: every event, and a wait for the first of a type. */
function openStream() {
  const events: Json[] = [];
  const waiters: Array<{ type: string; resolve: (e: Json) => void }> = [];
  let failed: Error | undefined;
  let req!: http.ClientRequest;
  const connected = new Promise<void>((resolveConnected, rejectConnected) => {
    req = http.request(
      {
        host: 'localhost',
        port: runnerPort,
        path: '/api/runner/stream',
        agent: false,
        headers: { 'x-qa-access': ACCESS },
      },
      (res) => {
        if (res.statusCode !== 200) return rejectConnected(new Error(`stream answered ${res.statusCode}`));
        let buffer = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          buffer += chunk;
          let at: number;
          while ((at = buffer.indexOf('\n\n')) >= 0) {
            const frame = buffer.slice(0, at);
            buffer = buffer.slice(at + 2);
            const data = frame
              .split('\n')
              .filter((l) => l.startsWith('data: '))
              .map((l) => l.slice(6))
              .join('\n');
            if (!data) continue;
            const event = JSON.parse(data) as Json;
            if (event.replayed) continue;
            events.push(event);
            if (event.type === 'connected') resolveConnected();
            for (const w of waiters.splice(0)) {
              if (w.type === event.type || (w.type === 'LAST' && LAST_EVENTS.has(event.type))) w.resolve(event);
              else waiters.push(w);
            }
          }
        });
        res.on('end', () => (failed = new Error(`stream ended: ${events.map((e) => e.type).join(', ')}`)));
      }
    );
    req.on('error', (err) => {
      if (!(err as NodeJS.ErrnoException).code?.includes('ECONNRESET')) rejectConnected(err);
    });
    req.end();
  });
  /** The first event of this type (or 'LAST': the run's last event), seen already or still to come. */
  const waitFor = (type: string, ms: number): Promise<Json> => {
    const seen = events.find((e) => e.type === type || (type === 'LAST' && LAST_EVENTS.has(e.type)));
    if (seen) return Promise.resolve(seen);
    if (failed) return Promise.reject(failed);
    return new Promise<Json>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`no ${type} in ${ms} ms; saw ${events.map((e) => e.type).join(', ')}`)),
        ms
      );
      waiters.push({ type, resolve: (e) => (clearTimeout(timer), resolve(e)) });
    });
  };
  return { events, connected, waitFor, close: () => req.destroy() };
}

beforeAll(async () => {
  [sitePort, runnerPort] = await Promise.all([freePort(), freePort()]);
  site = http.createServer((req, res) => {
    const body = SITE[new URL(req.url ?? '/', 'http://x').pathname];
    res.writeHead(body ? 200 : 404, { 'content-type': body ? 'text/html; charset=utf-8' : 'text/plain' });
    res.end(body ?? 'Not found');
  });
  await new Promise<void>((r) => site.listen(sitePort, '127.0.0.1', r));

  // Hermetic: no gcloud ADC and no AI key from the shell, so nothing on this machine turns the AI on.
  restoreAdc = blockGoogleSignIn();
  for (const name of AI_KEY_ENV) {
    savedEnv[name] = process.env[name];
    delete process.env[name];
  }
  scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'qa-plan-approve-'));
  server = new RunnerServer({
    port: runnerPort,
    host: 'localhost',
    outputDir: path.join(scratch, 'report'),
    dataDir: path.join(scratch, 'data'),
    authDir: path.join(scratch, 'auth'),
    accessToken: ACCESS,
    keyResolver: testKeyResolver(),
  });
  await server.start();
}, 60_000);

afterAll(async () => {
  await server?.stop();
  await new Promise<void>((r) => (site ? site.close(() => r()) : r()));
  restoreAdc?.();
  for (const name of AI_KEY_ENV) {
    if (savedEnv[name] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[name];
  }
  if (scratch) await fs.rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

/**
 * Whether a test the runner started (its name and start page) is one of the About page item's: the page visit, or a
 * test planned on that page. Run ids are numbered in Plan order (TEST-1...), so they are not compared across the
 * switch-off. A Navigation Check that starts on /about is its own Plan Item and may run.
 */
function isAboutItemTest(name: string, startPage: string | undefined, aboutTestNames: string[]): boolean {
  if (name === 'Visit /about' || name.startsWith('Visit /about as ')) return true;
  return startPage === '/about' && aboutTestNames.includes(name);
}

describe('Plan Review over HTTP: approve starts the approved Plan, once', () => {
  const stream = { current: undefined as ReturnType<typeof openStream> | undefined };
  let runId = '';
  let winnerKey = '';
  let reportSeen = false;

  afterAll(() => stream.current?.close());

  it('parks at Plan Review, runs the Plan without the switched-off Plan Item after approve, and keeps a report', async () => {
    const s = openStream();
    stream.current = s;
    await s.connected;

    // The CI client's body with no AI key, but with Plan Review on: the run stops when the Plan is ready.
    const start = await request('POST', '/api/runner/run', {
      targetUrl: `http://localhost:${sitePort}/`,
      productId: 'plan-approve',
      owner: false,
      useAI: false,
      planWithoutAI: true,
      aiProvider: 'mock',
      maxPages: 2,
      skipReview: false,
      breakpoints: ['1440px'],
    });
    expect(start.status, start.text).toBe(202);
    runId = start.json.runId as string;
    expect(runId).toMatch(/\S/);

    const ready = await s.waitFor('PLAN_READY', 120_000);
    expect(ready.runId).toBe(runId);

    // Parked: the Plan waits, nothing is tested yet.
    const parked = await request('GET', '/api/runner/status');
    expect(parked.json, parked.text.slice(0, 300)).toMatchObject({ phase: 'awaiting-review', hasPlan: true });

    const got = await request('GET', '/api/runner/plan');
    expect(got.status, got.text.slice(0, 300)).toBe(200);
    const plan = got.json as Json;
    expect(plan.runId).toBe(runId);
    // A Plan never approved has no generation yet; the wizard then sends none.
    expect(plan.planGeneration === undefined || typeof plan.planGeneration === 'number').toBe(true);
    const pages: Json[] = plan.planPages ?? [];
    const pageSummary = JSON.stringify(
      pages.map((p) => ({
        id: p.id,
        urlPath: p.urlPath,
        coverage: p.coverage,
        tests: (p.tests ?? []).map((t: Json) => t.id),
      }))
    );

    // Switch off the About page's Plan Item; Home stays on, so something still runs.
    const about = pages.find((p) => p.urlPath === '/about');
    const home = pages.find((p) => p.urlPath === '/');
    expect(about, `no /about Plan Item in ${pageSummary}`).toBeDefined();
    expect(home, `no / Plan Item in ${pageSummary}`).toBeDefined();
    const aboutTestNames: string[] = (about!.tests ?? []).map((t: Json) => String(t.name));
    expect(about!.coverage, `/about is tested on its own: ${pageSummary}`).toBe('tested');

    const patched = await request('PATCH', '/api/runner/plan', {
      ...(plan.planGeneration === undefined ? {} : { generation: plan.planGeneration }),
      items: [{ id: about!.id, skipped: true }],
    });
    expect(patched.status, patched.text.slice(0, 300)).toBe(200);

    const reread = (await request('GET', '/api/runner/plan')).json as Json;
    expect(reread.planPages.find((p: Json) => p.id === about!.id)?.skipped).toBe(true);
    expect(reread.planPages.find((p: Json) => p.id === home!.id)?.skipped).not.toBe(true);
    expect(
      s.events.some((e) => e.type === 'TESTING_STARTED'),
      'tested before approval'
    ).toBe(false);

    // Two approvals of the same Plan. The first sends half its body and waits, so the runner is still handling it
    // when the second arrives: the second is refused and starts nothing.
    winnerKey = `approve-first-${Date.now()}`;
    const body = JSON.stringify({ breakpoints: ['1440px'] });
    const first = open('POST', '/api/runner/plan/approve', body, { 'Idempotency-Key': winnerKey });
    first.write(body.slice(0, 5));
    await new Promise((r) => setTimeout(r, 750));
    const second = await request(
      'POST',
      '/api/runner/plan/approve',
      {},
      { 'Idempotency-Key': `approve-second-${Date.now()}` }
    );
    first.end(body.slice(5));
    const approved = await first.reply;

    expect(second.status, second.text).toBe(409);
    expect(second.json?.code, second.text).toBe('ERR_DUPLICATE_APPROVAL');
    expect(approved.status, approved.text.slice(0, 300)).toBe(200);
    expect(approved.json).toMatchObject({ status: 'approved', runId });
    const approvedTests: Json[] = approved.json.tests ?? [];
    const approvedIds = approvedTests.map((t) => String(t.id));
    expect(approvedIds.length).toBeGreaterThan(0);
    const approvedNames = approvedTests.map((t) => String(t.name));
    expect(approvedNames, 'the About page visit was approved to run').not.toContain('Visit /about');
    expect(approvedNames, 'the Home page visit is in the approved Plan').toContain('Visit /');

    const last = await s.waitFor('LAST', 240_000);
    expect(last.type, `run ended with ${JSON.stringify(last).slice(0, 500)}`).toBe('RUN_COMPLETED');
    expect(last.runId).toBe(runId);

    // Testing started once, after approve, with the approved tests only.
    const testingStarted = s.events.filter((e) => e.type === 'TESTING_STARTED');
    expect(testingStarted, 'testing started more than once').toHaveLength(1);
    expect(testingStarted[0].testCaseCount).toBe(approvedIds.length);
    const started = s.events.filter((e) => e.type === 'TEST_POINT_STARTED');
    const startedById = new Map(started.map((e) => [String(e.testCaseId), e]));
    const ranAbout = started.filter((e) => isAboutItemTest(String(e.testCaseName), e.startPage, aboutTestNames));
    expect(
      ranAbout.map((e) => `${e.testCaseId} ${e.testCaseName} @ ${e.startPage}`),
      'tests of the switched-off About item ran'
    ).toEqual([]);
    expect(
      started.some((e) => e.testCaseName === 'Visit /' && e.startPage === '/'),
      'the Home page visit ran'
    ).toBe(true);
    for (const e of started)
      expect(approvedIds, `${e.testCaseId} ran without being approved`).toContain(String(e.testCaseId));

    // The run is kept once the status says done; then the report is this run's and lacks the switched-off tests.
    let status: Json = {};
    for (let i = 0; i < 240; i++) {
      status = (await request('GET', '/api/runner/status')).json ?? {};
      if (status.phase === 'done' && status.isRunning === false) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    expect(status, JSON.stringify(status).slice(0, 300)).toMatchObject({ phase: 'done', isRunning: false });

    const rep = await request('GET', '/api/report');
    expect(rep.status, rep.text.slice(0, 300)).toBe(200);
    expect(rep.json.runId).toBe(runId);
    const results: Json[] = rep.json.results ?? [];
    expect(results.length).toBeGreaterThan(0);
    for (const r of results) {
      const id = String(r.testCaseId);
      expect(approvedIds, `${id} is in the report but was not approved`).toContain(id);
      const point = startedById.get(id);
      expect(point, `${id} is in the report but never started`).toBeDefined();
      expect(
        isAboutItemTest(String(point!.testCaseName), point!.startPage, aboutTestNames),
        `${id} (${point!.testCaseName} @ ${point!.startPage}) of the switched-off About item is in the report`
      ).toBe(false);
    }
    reportSeen = true;
  }, 420_000);

  it('the same approval again is answered once, and a new approval of the finished Plan is refused', async () => {
    expect(winnerKey && reportSeen, 'the first test ran to its end').toBeTruthy();
    const s = stream.current!;
    const seen = s.events.length;

    const again = await request('POST', '/api/runner/plan/approve', {}, { 'Idempotency-Key': winnerKey });
    expect(again.status, again.text).toBe(200);
    expect(again.json).toMatchObject({ status: 'approved', runId, repeated: true });

    const fresh = await request(
      'POST',
      '/api/runner/plan/approve',
      {},
      { 'Idempotency-Key': `approve-late-${Date.now()}` }
    );
    expect(fresh.status, fresh.text).toBe(404);
    expect(fresh.json?.error).toBe('No plan awaiting review');

    // Neither started anything.
    await new Promise((r) => setTimeout(r, 500));
    const status = (await request('GET', '/api/runner/status')).json as Json;
    expect(status).toMatchObject({ phase: 'done', isRunning: false });
    expect(s.events.slice(seen).filter((e) => e.type === 'TESTING_STARTED' || e.type === 'RUN_STARTED')).toEqual([]);
  }, 30_000);
});
