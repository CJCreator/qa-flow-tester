/**
 * The Plan routes over real HTTP (C9): a RunnerServer with an access key on a free loopback port. For each row in
 * `planRoutes`: a caller without the key is refused, an oversized body is 413 with a closed connection (ADR 0052),
 * refusals carry `{ error, code? }` with no internal text, and one success path. Unit tier: nothing here starts a
 * crawl, a sign-in, an AI request or a test run (no Chromium), so routes whose success runs in the background
 * (replan, add-page, add-sign-in, include-host) and approve are covered through their refusals only.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import http from 'http';
import os from 'os';
import path from 'path';
import { promises as fs } from 'fs';
import type { DiscoveryDraft, ReviewPlan, PageInventoryItem, PlanPage } from '@qa/types';
import { KeyResolver, defaultTestCase } from '@qa/core';
import { RunnerServer } from '../src/server.js';
import type { StoredPlanRecord } from '../src/session/plan-store.js';
import { MAX_BODY_CHARS, planRoutes } from '../src/routes/index.js';
import { freePort } from './helpers/free-port.js';

const KEY = 'k3y-plan-routes-http-0123456789';

/** No keychain, no environment keys, no saved AI settings: nothing here can reach an AI provider. */
class NoKeysResolver extends KeyResolver {
  override async resolveKey(): Promise<null> {
    return null;
  }
  override async resolveServiceKey(): Promise<null> {
    return null;
  }
  override async loadByokConfig(): Promise<Record<string, string>> {
    return {};
  }
}
const savedAdc = process.env.GOOGLE_APPLICATION_CREDENTIALS;

interface Answer {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

let port = 0;

/** One HTTP call. `raw` is sent as-is (an oversized body); the reply may come before the body is all written. */
function call(
  method: string,
  rawPath: string,
  opts: { key?: boolean; json?: unknown; raw?: string } = {}
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const payload = opts.raw ?? (opts.json === undefined ? undefined : JSON.stringify(opts.json));
    const headers: Record<string, string> = { host: `localhost:${port}` };
    if (opts.key !== false) headers['x-qa-access'] = KEY;
    if (payload !== undefined) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(Buffer.byteLength(payload));
    }
    let answered = false;
    const req = http.request({ host: 'localhost', port, path: rawPath, method, headers, agent: false }, (res) => {
      answered = true;
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode || 0, headers: res.headers, body }));
    });
    // The server may close while an oversized body is still being written: that is fine once it answered.
    req.on('error', (err) => {
      if (!answered) reject(err);
    });
    req.end(payload);
  });
}

const json = (a: Answer) => JSON.parse(a.body) as Record<string, unknown>;

/** A refusal as ADR 0052 shapes it: `error` (a sentence), an optional `ERR_` code, nothing internal. */
function expectRefusal(a: Answer, status: number, code?: string) {
  expect(a.status, a.body).toBe(status);
  expect(a.headers['content-type']).toMatch(/application\/json/);
  const body = json(a);
  expect(typeof body.error, a.body).toBe('string');
  expect((body.error as string).length).toBeGreaterThan(0);
  if (code) expect(body.code).toBe(code);
  if (body.code !== undefined) expect(body.code).toMatch(/^ERR_[A-Z_]+$/);
  // No stack, file path or raw exception text in a reply.
  expect(a.body).not.toMatch(/\bat \w+ \(|[A-Za-z]:\\\\|\/home\/|node_modules|Error:/);
}

const home: PageInventoryItem = {
  urlPath: '/',
  title: 'Home',
  interactiveElementsCount: 1,
  formsCount: 0,
  elements: [{ selector: '#go', role: 'button', name: 'Go', tagName: 'button', visible: true, enabled: true }],
  links: [],
};

/** A Plan awaiting review for a reserved `.example` host that no test reaches. `tests: false` gives an empty Plan. */
function storedPlan(runId: string, host: string, tests = true): StoredPlanRecord {
  const targetUrl = `http://${host}/`;
  const planPages: PlanPage[] = tests
    ? [
        {
          id: 'page:/',
          urlPath: '/',
          title: 'Home',
          coverage: 'tested',
          reachedBy: ['visitor'],
          source: 'fallback',
          tests: [
            {
              id: 'test-item-1',
              name: 'Home test',
              role: 'visitor',
              source: 'fallback',
              steps: [{ action: 'wait', name: 'Wait for load' }],
            },
          ],
        },
      ]
    : [];
  const draft: DiscoveryDraft = {
    version: '1.0',
    productId: 'plan-routes-http',
    targetUrl,
    timestamp: new Date().toISOString(),
    plan: {
      pages: planPages,
      navigation: [],
      layoutGroups: [],
      otherHosts: [],
      budget: { needed: 0, used: 0, left: 10 },
    },
    pages: [home],
    forms: [],
    flows: [],
    sensitiveActions: [],
    ambiguityQuestions: [],
    exploration: { signedInAs: [], signInFailed: [], signInPages: [], notReached: [], notes: [] },
  };
  const plan: ReviewPlan = {
    runId,
    targetUrl,
    discoveredAt: new Date().toISOString(),
    pages: [],
    flows: [],
    questions: [],
    testCases: tests ? [defaultTestCase()] : [],
    planPages,
    navigation: [],
    screenSizes: ['1440px'],
  };
  return {
    plan,
    status: 'awaiting-review',
    context: { runId, targetUrl, productId: 'plan-routes-http', siteHost: host, draft },
  };
}

/** Every Plan row, with a body for the ones that read one. */
const ROWS: Array<{ method: string; path: string; body?: unknown }> = [
  { method: 'GET', path: '/api/runner/plan' },
  { method: 'PATCH', path: '/api/runner/plan', body: {} },
  { method: 'POST', path: '/api/runner/plan/approve', body: {} },
  { method: 'POST', path: '/api/runner/plan/interpret', body: { sentence: 'x' } },
  { method: 'GET', path: '/api/runner/plan/markdown' },
  { method: 'GET', path: '/api/runner/plan/export' },
  { method: 'POST', path: '/api/runner/plan/replan', body: { all: true } },
  { method: 'POST', path: '/api/runner/plan/add-page', body: { address: '/new' } },
  { method: 'GET', path: '/api/runner/waiting-plans' },
  { method: 'POST', path: '/api/runner/waiting-plans', body: { host: 'kept.example' } },
  { method: 'POST', path: '/api/runner/plan/add-sign-in', body: { role: 'member', username: 'u', password: 'p' } },
  { method: 'POST', path: '/api/runner/plan/include-host', body: { host: 'other.example' } },
];

/** A body just over the limit, still valid JSON up to where the server stops reading. */
const OVERSIZED = `{"pad":"${'x'.repeat(MAX_BODY_CHARS)}"}`;

let scratch: string;
let server: RunnerServer;

beforeAll(async () => {
  port = await freePort();
  // Hermetic: no gcloud ADC either.
  process.env.GOOGLE_APPLICATION_CREDENTIALS = path.join(os.tmpdir(), 'qa-no-such-adc.json');
  scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'qa-plan-routes-http-'));
  server = new RunnerServer({
    port,
    outputDir: path.join(scratch, 'report'),
    dataDir: path.join(scratch, 'data'),
    accessToken: KEY,
    keyResolver: new NoKeysResolver(path.join(scratch, 'data'), undefined, { keyDir: path.join(scratch, 'keys') }),
  });
  await server.start();
});

afterAll(async () => {
  await server?.stop();
  if (savedAdc === undefined) delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
  else process.env.GOOGLE_APPLICATION_CREDENTIALS = savedAdc;
  if (scratch) await fs.rm(scratch, { recursive: true, force: true });
});

afterEach(async () => {
  // Back to an idle Check-up with no Plan, waiting or kept aside.
  server.session.run.release();
  for (const host of [...server.session.plan.parked.keys()]) await server.session.plan.unpark(host);
  await server.session.plan.clear();
});

describe('Plan routes over HTTP (C9)', () => {
  it('ROWS lists every Plan route in the table', () => {
    const table = planRoutes.map((r) => `${r.method === '*' ? 'GET' : r.method} ${r.path}`).sort();
    const listed = [...new Set(ROWS.map((r) => `${r.method} ${r.path}`))].sort();
    expect(listed).toEqual(expect.arrayContaining(table));
    expect(planRoutes.length).toBe(11);
  });

  describe('access: a caller without the access key is refused on every row', () => {
    for (const row of ROWS) {
      it(`${row.method} ${row.path}`, async () => {
        await server.session.plan.save(storedPlan('run-access', 'access.example'));
        const before = JSON.stringify(server.session.plan.currentRecord);
        const a = await call(row.method, row.path, { key: false, json: row.body });
        expectRefusal(a, 401);
        expect(json(a).code).toMatch(/^ERR_(ACCESS_KEY|ACCOUNT_REQUIRED)$/);
        // Nothing changed for the refused caller.
        expect(JSON.stringify(server.session.plan.currentRecord)).toBe(before);
      });
    }
  });

  describe('body size: an oversized body is 413 "The request is too large." and the connection is closed', () => {
    const bodyRows = ROWS.filter((r) => r.body !== undefined && !/approve|waiting-plans/.test(r.path));
    for (const row of bodyRows) {
      it(`${row.method} ${row.path}`, async () => {
        await server.session.plan.save(storedPlan('run-size', 'size.example'));
        const before = JSON.stringify(server.session.plan.currentRecord?.plan);
        const a = await call(row.method, row.path, { raw: OVERSIZED });
        expectRefusal(a, 413);
        expect(json(a)).toEqual({ error: 'The request is too large.' });
        expect(a.headers.connection).toBe('close');
        expect(JSON.stringify(server.session.plan.currentRecord?.plan)).toBe(before);
      });
    }

    // ADR 0052: "Oversized bodies are 413 ... on every route". An empty Plan, so a swallowed body cannot start a run.
    it('POST /api/runner/plan/approve', async () => {
      await server.session.plan.save(storedPlan('run-size-approve', 'size-approve.example', false));
      const a = await call('POST', '/api/runner/plan/approve', { raw: OVERSIZED });
      expectRefusal(a, 413);
      expect(a.headers.connection).toBe('close');
    });

    it('POST /api/runner/waiting-plans', async () => {
      await server.session.plan.save(storedPlan('run-size-waiting', 'size-waiting.example'));
      const a = await call('POST', '/api/runner/waiting-plans', { raw: OVERSIZED });
      expectRefusal(a, 413);
      expect(a.headers.connection).toBe('close');
    });
  });

  describe('no Plan waiting: each row refuses with the error shape', () => {
    const cases: Array<[string, string, unknown, number, string?]> = [
      ['GET', '/api/runner/plan', undefined, 404],
      ['PATCH', '/api/runner/plan', {}, 404],
      ['POST', '/api/runner/plan/approve', {}, 404],
      ['POST', '/api/runner/plan/interpret', { sentence: 'x' }, 404],
      ['GET', '/api/runner/plan/markdown', undefined, 404],
      ['GET', '/api/runner/plan/export', undefined, 404],
      ['POST', '/api/runner/plan/replan', { all: true }, 404],
      ['POST', '/api/runner/plan/add-page', { address: '/new' }, 404],
      ['POST', '/api/runner/waiting-plans', { host: 'none.example' }, 404],
      ['POST', '/api/runner/plan/add-sign-in', { role: 'member', username: 'u', password: 'p' }, 404],
      ['POST', '/api/runner/plan/include-host', { host: 'other.example' }, 400],
    ];
    for (const [method, p, body, status, code] of cases) {
      it(`${method} ${p} → ${status}`, async () => {
        expectRefusal(await call(method, p, { json: body }), status, code);
      });
    }

    it('a body that is not JSON is 400, not 413 or 500', async () => {
      await server.session.plan.save(storedPlan('run-bad-json', 'bad-json.example'));
      for (const p of ['/api/runner/plan/replan', '/api/runner/plan/add-page', '/api/runner/plan/interpret']) {
        expectRefusal(await call('POST', p, { raw: '{not json' }), 400);
      }
      expectRefusal(await call('PATCH', '/api/runner/plan', { raw: '{not json' }), 400);
    });
  });

  describe('a Plan waiting for review', () => {
    it('GET /api/runner/plan answers the Plan with its generation', async () => {
      await server.session.plan.save({ ...storedPlan('run-get', 'get.example'), planGeneration: 2 });
      const a = await call('GET', '/api/runner/plan');
      expect(a.status).toBe(200);
      expect(json(a)).toMatchObject({ runId: 'run-get', planGeneration: 2 });
    });

    it('PATCH /api/runner/plan switches a Plan Item off, and a stale generation is 409 ERR_PLAN_STALE', async () => {
      await server.session.plan.save({ ...storedPlan('run-patch', 'patch.example'), planGeneration: 3 });
      const ok = await call('PATCH', '/api/runner/plan', {
        json: { items: [{ id: 'test-item-1', skipped: true }], generation: 3 },
      });
      expect(ok.status, ok.body).toBe(200);
      const saved = server.session.plan.currentRecord?.context.draft.plan?.pages[0].tests[0];
      expect(saved?.skipped).toBe(true);

      const stale = await call('PATCH', '/api/runner/plan', {
        json: { items: [{ id: 'test-item-1', skipped: false }], generation: 1 },
      });
      expectRefusal(stale, 409, 'ERR_PLAN_STALE');
      expect(server.session.plan.currentRecord?.context.draft.plan?.pages[0].tests[0].skipped).toBe(true);
    });

    it('GET /api/runner/plan/markdown answers the Plan as Markdown', async () => {
      await server.session.plan.save(storedPlan('run-md', 'md.example'));
      const a = await call('GET', '/api/runner/plan/markdown');
      expect(a.status).toBe(200);
      expect(a.body).toContain('md.example');
    });

    it('GET /api/runner/plan/export answers a zip; an empty Plan is 409', async () => {
      await server.session.plan.save(storedPlan('run-zip', 'zip.example'));
      const a = await call('GET', '/api/runner/plan/export');
      expect(a.status, a.body.slice(0, 200)).toBe(200);
      expect(a.headers['content-type']).toMatch(/zip/);

      await server.session.plan.save(storedPlan('run-zip-empty', 'zip-empty.example', false));
      expectRefusal(await call('GET', '/api/runner/plan/export'), 409);
    });

    it('POST /api/runner/plan/approve on a Plan with no tests is 409 ERR_NO_TESTS and starts nothing', async () => {
      await server.session.plan.save(storedPlan('run-approve', 'approve.example', false));
      const a = await call('POST', '/api/runner/plan/approve', { json: {} });
      expectRefusal(a, 409, 'ERR_NO_TESTS');
      expect(server.session.run.phase).toBe('awaiting-review');
    });

    it('POST /api/runner/plan/interpret answers 200 with an interpretation (no AI here)', async () => {
      await server.session.plan.save(storedPlan('run-interpret', 'interpret.example'));
      const a = await call('POST', '/api/runner/plan/interpret', {
        json: { sentence: 'Click Go on the home page', urlPath: '/' },
      });
      expect(a.status, a.body).toBe(200);
      expect(typeof json(a).ok).toBe('boolean');
    });

    it('add-page, add-sign-in, include-host refuse bad input before any background work', async () => {
      await server.session.plan.save(storedPlan('run-add', 'add.example'));
      expectRefusal(await call('POST', '/api/runner/plan/add-page', { json: { address: '/' } }), 400);
      expectRefusal(
        await call('POST', '/api/runner/plan/add-page', { json: { address: 'https://elsewhere.example/x' } }),
        400
      );
      expectRefusal(await call('POST', '/api/runner/plan/add-sign-in', { json: { username: 'u' } }), 400);
      expectRefusal(await call('POST', '/api/runner/plan/include-host', { json: { host: 'nope.example' } }), 400);
      expect(server.session.plan.update()).toBeFalsy();
    });

    it('waiting-plans: GET lists the kept Plans; POST brings one back and keeps the waiting one aside', async () => {
      await server.session.plan.save(storedPlan('run-waiting-a', 'site-a.example'));
      await server.session.plan.park(storedPlan('run-kept-b', 'site-b.example'));
      expect((await call('GET', '/api/runner/plan')).status).toBe(200);

      const list = await call('GET', '/api/runner/waiting-plans');
      expect(list.status).toBe(200);
      expect((json(list).plans as Array<{ host: string }>).map((p) => p.host)).toContain('site-b.example');

      const back = await call('POST', '/api/runner/waiting-plans', { json: { host: 'site-b.example' } });
      expect(back.status, back.body).toBe(200);
      expect(json(back)).toEqual({ resumed: true, runId: 'run-kept-b', targetUrl: 'http://site-b.example/' });
      expect(server.session.plan.parked.get('site-a.example')?.plan.runId).toBe('run-waiting-a');
    });
  });
});
