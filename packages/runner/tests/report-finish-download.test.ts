/**
 * POST /api/runner/ai/finish ends the visual review of the latest run and keeps its results; GET
 * /api/report/download/<file> serves that run's own files with their content type, and refuses any other name.
 * No AI model is set up (the key store is empty), as on a machine with no AI.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { RunnerServer } from '../src/server.js';
import { freePort } from './helpers/free-port.js';
import { testKeyResolver } from './helpers/test-key-store.js';

const runId = 'run-1700000000000';
const grades = { overall: 'B', categories: { accessibility: 'A' } };
const finding = {
  id: 'F-1',
  severity: 'Major',
  checker: 'bug-detection',
  title: 'Totals look off on the invoice',
  where: { urlPath: '/invoices', role: 'member', breakpoint: '1440px' },
  expectedVsActual: { expected: 'a total', actual: 'a different total' },
  stepsToReproduce: ['Open /invoices'],
  evidence: {},
  resolution: 'Check the total',
};
const REPORT_MD = '# Release report for run-1700000000000\n';
const FINDINGS_JSON = '[{"id":"F-1"}]';

let scratch: string;
let base: string;
let emptyBase: string;
let server: RunnerServer;
let empty: RunnerServer;

async function latestReport(): Promise<{ runId: string; grades: unknown; findings: unknown[] }> {
  const res = await fetch(`${base}/api/report`);
  expect(res.status).toBe(200);
  return (await res.json()) as { runId: string; grades: unknown; findings: unknown[] };
}

beforeAll(async () => {
  scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'qa-report-finish-'));
  const outputDir = path.join(scratch, 'report');
  const dir = path.join(outputDir, 'runs', runId);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, 'report.json'),
    JSON.stringify({
      runId,
      targetUrl: 'http://localhost:1/',
      timestamp: new Date().toISOString(),
      findings: [finding],
      results: [],
      recommendations: [],
      grades,
    })
  );
  // The summary is what makes it a finished run the runner loads as its latest report.
  await fs.writeFile(
    path.join(dir, 'summary.json'),
    JSON.stringify({
      runId,
      targetUrl: 'http://localhost:1/',
      host: 'localhost',
      timestamp: new Date().toISOString(),
      stamp: 'Not ready',
      durationMs: 1000,
      ready: false,
      counts: { Major: 1 },
    })
  );
  await fs.writeFile(path.join(dir, 'report.md'), REPORT_MD);
  await fs.writeFile(path.join(dir, 'findings.json'), FINDINGS_JSON);
  // A file next to the run's folder that is not a report file: never downloadable.
  await fs.writeFile(path.join(outputDir, 'secret.json'), '{"secret":true}');

  const [port, emptyPort] = await Promise.all([freePort(), freePort()]);
  server = new RunnerServer({ keyResolver: testKeyResolver(), port, outputDir, dataDir: path.join(scratch, 'data') });
  empty = new RunnerServer({
    keyResolver: testKeyResolver(),
    port: emptyPort,
    outputDir: path.join(scratch, 'empty-report'),
    dataDir: path.join(scratch, 'empty-data'),
  });
  await server.start();
  await empty.start();
  base = `http://localhost:${port}`;
  emptyBase = `http://localhost:${emptyPort}`;
}, 60_000);

afterAll(async () => {
  await server?.stop();
  await empty?.stop();
  await fs.rm(scratch, { recursive: true, force: true }).catch(() => {});
});

describe('POST /api/runner/ai/finish', () => {
  it('ends the visual review when no screens are left and keeps the report', async () => {
    const res = await fetch(`${base}/api/runner/ai/finish`, { method: 'POST' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      completed: true,
      message: 'No remaining screens to review',
      reviewedCount: 0,
      remainingCount: 0,
      addedFindingsCount: 0,
      grades,
    });
    const after = await latestReport();
    expect(after.runId).toBe(runId);
    expect(after.grades).toEqual(grades);
    expect(after.findings).toHaveLength(1);
  });

  it('with screens left and no AI model, refuses and keeps the report and its files', async () => {
    // The pending screens are only set by a check-up run (which needs Chromium); set them directly.
    const review = (server as unknown as { review: { pending: unknown } }).review;
    review.pending = { runId, screens: [{ urlPath: '/invoices', role: 'member', screenshotPath: 'x.png' }] };
    try {
      const res = await fetch(`${base}/api/runner/ai/finish`, { method: 'POST' });
      expect(res.status).toBe(409);
      expect(((await res.json()) as { code: string }).code).toBe('ERR_NO_VISION_MODEL');
    } finally {
      review.pending = null;
    }
    const after = await latestReport();
    expect(after.grades).toEqual(grades);
    expect(after.findings).toHaveLength(1);
    const md = await fetch(`${base}/api/report/download/report.md`);
    expect(await md.text()).toBe(REPORT_MD);
  });

  it('answers 404 when there is no finished run', async () => {
    const res = await fetch(`${emptyBase}/api/runner/ai/finish`, { method: 'POST' });
    expect(res.status).toBe(404);
  });
});

describe('GET /api/report/download/<file>', () => {
  it.each([
    ['report.md', 'text/markdown', REPORT_MD],
    ['findings.json', 'application/json', FINDINGS_JSON],
  ])('serves the latest run’s %s as %s, byte for byte', async (file, type, content) => {
    const res = await fetch(`${base}/api/report/download/${file}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain(type);
    expect(res.headers.get('content-disposition')).toBe(`attachment; filename="${file}"`);
    expect(await res.text()).toBe(content);
  });

  it.each(['secret.json', 'report.json', 'summary.json', '..%2Fsecret.json', 'REPORT.MD'])(
    'refuses %s, which is not a report file',
    async (file) => {
      const res = await fetch(`${base}/api/report/download/${file}`);
      expect(res.status).toBe(404);
      const body = await res.text();
      expect(body).toContain('Unknown report file');
      expect(body).not.toContain('secret');
    }
  );

  it('answers 404 for a report file the run did not write', async () => {
    const res = await fetch(`${base}/api/report/download/issues.html`);
    expect(res.status).toBe(404);
    expect(await res.text()).toContain('was not written for the last run');
  });

  it('answers 404 when there is no finished run', async () => {
    const res = await fetch(`${emptyBase}/api/report/download/report.md`);
    expect(res.status).toBe(404);
    expect(await res.text()).toContain('No completed run yet');
  });
});
