/**
 * The whole Check-up through the runner over HTTP (C3). Browser tier: the run launches Chromium.
 *
 * A RunnerServer on a free port (no keychain, no AI, no ADC) checks a two-page site served by a loopback HTTP
 * server in this process (no real website). The test drives it as the wizard and the CI client do:
 * POST /api/runner/run, read GET /api/runner/stream to the run's last event, then GET /api/runs and /api/report.
 * It checks that the run ends, the report exists and matches the past-runs summary, the stamp is one of the two the
 * verdict allows, and every evidence file the report and the stream point at answers 200.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { releaseVerdict, type ReleaseReport, type RunSummary } from '@qa/types';
import { KeyResolver } from '@qa/core';
import { RunnerServer } from '../src/server.js';
import { evidenceUrl } from '../src/evidence-url.js';
import { freePort } from './helpers/free-port.js';

const ACCESS = 'checkup-e2e-access-token-0123456789';
const STAMPS = ['Ready to release', 'Not ready yet'] as const;
const LAST_EVENTS = new Set(['RUN_COMPLETED', 'RUN_FAILED', 'RUN_ABORTED']);

/** No keychain, no saved AI keys: the run is planned by fixed rules. */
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

const page = (title: string, body: string) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
  `<title>${title}</title><meta name="description" content="${title} of the test shop."></head>` +
  `<body><header><nav><a href="/">Home</a> <a href="/about">About</a></nav></header>` +
  `<main><h1>${title}</h1>${body}</main></body></html>`;

const SITE: Record<string, string> = {
  '/': page('Home', '<p>Welcome to the test shop.</p><button type="button">Show prices</button>'),
  '/about': page('About', '<p>We make things.</p>'),
};

let sitePort = 0;
let runnerPort = 0;
let site: http.Server;
let server: RunnerServer;
let scratch: string;
let outputDir: string;
const savedAdc = process.env.GOOGLE_APPLICATION_CREDENTIALS;

function request(method: string, p: string, body?: unknown): Promise<{ status: number; text: string; json: any }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      {
        host: 'localhost',
        port: runnerPort,
        path: p,
        method,
        agent: false,
        headers: {
          'x-qa-access': ACCESS,
          ...(payload ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) } : {}),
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
            // not JSON (an image)
          }
          resolve({ status: res.statusCode ?? 0, text, json });
        });
      }
    );
    req.on('error', reject);
    req.end(payload);
  });
}

/** Opens the stream; resolves with every event up to and including the run's last one. */
function openStream(): { ready: Promise<void>; events: Promise<Array<Record<string, any>>> } {
  let onReady!: () => void;
  const ready = new Promise<void>((r) => (onReady = r));
  const events = new Promise<Array<Record<string, any>>>((resolve, reject) => {
    const seen: Array<Record<string, any>> = [];
    const req = http.request(
      { host: 'localhost', port: runnerPort, path: '/api/runner/stream', agent: false, headers: { 'x-qa-access': ACCESS } },
      (res) => {
        if (res.statusCode !== 200) return reject(new Error(`stream answered ${res.statusCode}`));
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
            const event = JSON.parse(data);
            seen.push(event);
            if (event.type === 'connected') onReady();
            if (LAST_EVENTS.has(event.type) && !event.replayed) {
              req.destroy();
              resolve(seen);
              return;
            }
          }
        });
        res.on('end', () => reject(new Error(`stream ended before the run did: ${seen.map((e) => e.type).join(', ')}`)));
      }
    );
    req.on('error', (err) => {
      if (!(err as NodeJS.ErrnoException).code?.includes('ECONNRESET')) reject(err);
    });
    req.end();
  });
  return { ready, events };
}

/** Every file a report points at (`screenshotPath`, `videoPath`, ...), as the runner's evidence address. */
function evidenceUrlsOf(report: ReleaseReport): string[] {
  const out = new Set<string>();
  const walk = (value: unknown) => {
    if (Array.isArray(value)) return value.forEach(walk);
    if (!value || typeof value !== 'object') return;
    for (const [key, v] of Object.entries(value)) {
      if (typeof v === 'string' && /Path$/.test(key) && /\.[a-z0-9]{2,5}$/i.test(v)) {
        const url = evidenceUrl(outputDir, report.runId, v);
        expect(url, `${key} "${v}" is outside the output folder`).toBeDefined();
        out.add(url!);
      } else walk(v);
    }
  };
  walk(report);
  return [...out];
}

beforeAll(async () => {
  [sitePort, runnerPort] = await Promise.all([freePort(), freePort()]);
  site = http.createServer((req, res) => {
    const body = SITE[new URL(req.url ?? '/', 'http://x').pathname];
    res.writeHead(body ? 200 : 404, { 'content-type': body ? 'text/html; charset=utf-8' : 'text/plain' });
    res.end(body ?? 'Not found');
  });
  await new Promise<void>((r) => site.listen(sitePort, '127.0.0.1', r));

  // Hermetic: no gcloud ADC either, so nothing on this machine turns the AI on.
  process.env.GOOGLE_APPLICATION_CREDENTIALS = path.join(os.tmpdir(), 'qa-no-such-adc.json');
  scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'qa-checkup-e2e-'));
  outputDir = path.join(scratch, 'report');
  server = new RunnerServer({
    port: runnerPort,
    host: 'localhost',
    outputDir,
    dataDir: path.join(scratch, 'data'),
    authDir: path.join(scratch, 'auth'),
    accessToken: ACCESS,
    keyResolver: new NoKeysResolver(path.join(scratch, 'data'), undefined, { keyDir: path.join(scratch, 'keys') }),
  });
  await server.start();
}, 60_000);

afterAll(async () => {
  await server?.stop();
  await new Promise<void>((r) => (site ? site.close(() => r()) : r()));
  if (savedAdc === undefined) delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
  else process.env.GOOGLE_APPLICATION_CREDENTIALS = savedAdc;
  if (scratch) await fs.rm(scratch, { recursive: true, force: true });
});

describe('a Check-up end to end through the runner over HTTP (C3)', () => {
  it('runs, streams to its end, and answers a report whose evidence all opens', async () => {
    const stream = openStream();
    await stream.ready;

    // The CI client's body (checkup.ts buildRunBody) with no AI key: fixed-rule Plan, no Plan Review.
    const start = await request('POST', '/api/runner/run', {
      targetUrl: `http://localhost:${sitePort}/`,
      productId: 'ci',
      owner: false,
      useAI: false,
      planWithoutAI: true,
      aiProvider: 'mock',
      maxPages: 2,
      skipReview: true,
      breakpoints: ['1440px'],
    });
    expect(start.status, start.text).toBe(202);
    const runId = start.json.runId as string;
    expect(runId).toMatch(/\S/);

    const events = await stream.events;
    const last = events[events.length - 1];
    expect(last.type, `run ended with ${JSON.stringify(last).slice(0, 500)}`).toBe('RUN_COMPLETED');
    expect(last.runId).toBe(runId);
    const types = events.map((e) => e.type);
    expect(types).toContain('RUN_STARTED');
    expect(types).toContain('TEST_POINT_STARTED');

    // RUN_COMPLETED is streamed before the run is kept (redacted, written to Past check-ups): the run has ended
    // once the status says done.
    let status: Record<string, any> = {};
    for (let i = 0; i < 240; i++) {
      status = (await request('GET', '/api/runner/status')).json ?? {};
      if (status.phase === 'done' && status.isRunning === false) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    expect(status, JSON.stringify(status).slice(0, 300)).toMatchObject({ phase: 'done', isRunning: false });

    // Past check-ups lists the run with a stamp the verdict allows.
    const runs = await request('GET', '/api/runs');
    expect(runs.status, runs.text).toBe(200);
    const list: RunSummary[] = Array.isArray(runs.json) ? runs.json : (runs.json.runs ?? []);
    const summary = list.find((r) => r.runId === runId);
    expect(summary, `run ${runId} in ${runs.text.slice(0, 300)}`).toBeDefined();
    expect(STAMPS).toContain(summary!.stamp);
    expect(typeof summary!.ready).toBe('boolean');

    // The report exists, is this run's, and its verdict is the one the summary shows.
    const rep = await request('GET', '/api/report');
    expect(rep.status, rep.text.slice(0, 300)).toBe(200);
    const report = rep.json as ReleaseReport;
    expect(report.runId).toBe(runId);
    expect(report.targetUrl).toContain(`localhost:${sitePort}`);
    expect(report.results.length).toBeGreaterThan(0);
    const verdict = releaseVerdict(report.findings, undefined, report.grades, report.coverage);
    expect(STAMPS).toContain(verdict.stamp);
    expect(verdict.stamp).toBe(summary!.stamp);
    expect(verdict.ready).toBe(summary!.ready);

    // Every evidence file the report or the live stream points at opens.
    const urls = new Set(evidenceUrlsOf(report));
    for (const e of events) if (typeof e.screenshotUrl === 'string') urls.add(e.screenshotUrl);
    expect(urls.size, 'the run left evidence to open').toBeGreaterThan(0);
    for (const url of urls) {
      const got = await request('GET', url);
      expect(got.status, url).toBe(200);
      expect(got.text.length, url).toBeGreaterThan(0);
    }
  }, 240_000);
});
