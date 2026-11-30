/**
 * Competitive benchmarks: compare your site with another one. Start one (it holds the run slot), list the
 * visitor's comparisons, fetch or delete one. The running jobs live here; finished ones are kept by BenchmarkStore.
 * Answered inline, behind the access-key gate.
 */
import type http from 'http';
import { promises as fs } from 'fs';
import path from 'path';
import { isPrivateHost, type AIProvider } from '@qa/core';
import type { BenchmarkJob } from '@qa/types';
import { BenchmarkStore, cleanFlowType, compareSites, siteName } from '../benchmarks.js';
import { currentSessionId } from '../beta.js';
import { failureText } from '../session/checkup-session.js';
import type { RunSlot } from '../session/run-slot.js';
import { readJsonBody, sendJson } from './body.js';
import { decodePath, INVALID_ADDRESS, type InlineHandler } from './inline-common.js';

export interface BenchmarkRouteDeps {
  readonly beta: boolean;
  readonly dataDir: string;
  /** The run slot a comparison claims for its whole run (one run at a time). */
  readonly run: RunSlot;
  /** Where this visitor's files live: shared outside beta, one folder per visitor in beta. */
  siteDir(): string;
  /** A Check-up is still starting: it keeps the slot even though the slot looks free. */
  startInFlight(): boolean;
  /** Beta only: answers 400 and returns true for an address that isn't on the public internet. */
  refuseTarget(res: http.ServerResponse, address: string | undefined): Promise<boolean>;
  /** Beta only: counts this start against the visitor's and the day's limits; answers 429 and returns true when over. */
  startLimitHit(req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean>;
  /** The AI for the improvement ideas: the one saved in Settings, or none (fixed rules write them then). */
  improvementAi(): Promise<AIProvider | undefined>;
  /** A typed address turned into the one to open (host aliases, localhost alias). */
  resolveUrl(address: string): string;
  redactedMessage(err: unknown): string;
}

export function createBenchmarkRoutes(deps: BenchmarkRouteDeps): InlineHandler {
  const jobs = new Map<string, { job: BenchmarkJob; owner?: string }>();
  /** An address as typed, with the scheme filled in: http for this computer or a private network, https for the rest. */
  function benchmarkAddress(typed: string | undefined): string | null {
    const text = (typed ?? '').trim();
    if (!text || (/^[a-z][a-z0-9+.-]*:\/\//i.test(text) && !/^https?:\/\//i.test(text))) return null;
    try {
      const withScheme = /^https?:\/\//i.test(text)
        ? text
        : `${isPrivateHost(new URL(`http://${text}`).hostname) ? 'http' : 'https'}://${text}`;
      const url = new URL(withScheme);
      return /^https?:$/.test(url.protocol) ? url.toString() : null;
    } catch {
      return null;
    }
  }

  function benchmarkStore(): BenchmarkStore {
    return new BenchmarkStore(path.join(deps.siteDir(), 'benchmarks'));
  }

  async function handleStartBenchmark(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const body = await readJsonBody<{
      ourUrl?: string;
      ourName?: string;
      refUrl?: string;
      refName?: string;
      flowType?: string;
    }>(req).catch(() => null);
    const ourUrl = benchmarkAddress(body?.ourUrl);
    const refUrl = benchmarkAddress(body?.refUrl);
    if (!body || !ourUrl || !refUrl) {
      sendJson(res, 400, {
        error: 'Both addresses are needed, each a web address such as https://example.com.',
        code: 'ERR_INVALID_REQUEST',
      });
      return;
    }
    if ((await deps.refuseTarget(res, ourUrl)) || (await deps.refuseTarget(res, refUrl))) return;
    const id = `bench-${Date.now()}`;
    // Claimed synchronously, no await since the check: a Check-up, audit or benchmark started together loses.
    // A Check-up still starting (runStartDone) or awaiting Plan Review keeps the slot.
    if (deps.startInFlight() || !deps.run.begin(id, ourUrl, 'benchmark')) {
      sendJson(res, 409, {
        error: deps.beta
          ? 'Someone else is using this shared copy right now. Try again in a few minutes.'
          : 'A check-up or comparison is running. Wait for it to finish first.',
        code: 'ERR_RUN_IN_PROGRESS',
        running: deps.run.running ?? { kind: 'checkup', href: '/check' },
      });
      return;
    }
    if (await deps.startLimitHit(req, res)) {
      deps.run.release();
      return;
    }

    const flowType = cleanFlowType(body.flowType);
    const ourName = siteName(ourUrl, body.ourName);
    const refName = siteName(refUrl, body.refName);
    const job: BenchmarkJob = {
      id,
      status: 'running',
      stage: 'Starting…',
      flowType,
      ourUrl,
      refUrl,
      startedAt: new Date().toISOString(),
    };
    jobs.set(id, { job, owner: deps.beta ? currentSessionId() : undefined });
    const store = benchmarkStore();
    const shots = path.join(deps.dataDir, 'benchmark-shots', id);
    sendJson(res, 202, { id });

    void (async () => {
      try {
        const { result, aiUsed } = await compareSites({
          ourUrl,
          ourName,
          refUrl,
          refName,
          flowType,
          outputDir: shots,
          resolveUrl: (address) => deps.resolveUrl(address),
          ai: await deps.improvementAi(),
          onStage: (stage) => {
            job.stage = stage;
          },
        });
        // The screenshots are not kept: they are another visitor's pages on a shared copy, and large.
        result.ourProduct.screenshots = [];
        result.referenceProduct.screenshots = [];
        job.result = result;
        job.aiUsed = aiUsed;
        job.status = 'done';
        job.stage = 'Done';
      } catch (err) {
        job.status = 'failed';
        job.stage = 'Stopped';
        job.error = failureText(
          err,
          `The comparison couldn’t finish: ${deps.redactedMessage(err)}`,
          'The comparison couldn’t finish. Try again.'
        );
      } finally {
        // Only this benchmark can hold a 'benchmark' slot; the check keeps a Check-up's state safe regardless.
        if (deps.run.kind === 'benchmark') deps.run.release();
        await store.save(job).catch(() => undefined);
        await fs.rm(shots, { recursive: true, force: true }).catch(() => undefined);
        // Kept on disk now; the copy in memory only serves the screen that is waiting on it.
        setTimeout(() => jobs.delete(id), 60_000).unref();
      }
    })();
  }

  /** The comparisons this visitor can see: any running now, then the kept ones, newest first. The full result is fetched one at a time. */
  async function handleListBenchmarks(res: http.ServerResponse): Promise<void> {
    const me = deps.beta ? currentSessionId() : undefined;
    const running = [...jobs.values()]
      .filter((e) => e.job.status === 'running' && (!deps.beta || e.owner === me))
      .map((e) => e.job);
    const kept = await benchmarkStore().list();
    const list = [...running, ...kept.filter((k) => !running.some((r) => r.id === k.id))];
    sendJson(
      res,
      200,
      list.map(({ result: _result, ...summary }) => summary)
    );
  }

  async function handleBenchmarkById(id: string, method: string, res: http.ServerResponse): Promise<void> {
    const live = jobs.get(id);
    const mine = live && (!deps.beta || live.owner === currentSessionId());
    if (method === 'DELETE') {
      if (mine && live.job.status === 'running') {
        sendJson(res, 409, { error: 'That comparison is still running.', code: 'ERR_RUN_IN_PROGRESS' });
        return;
      }
      if (mine) jobs.delete(id);
      const removed = await benchmarkStore().remove(id);
      sendJson(res, removed ? 200 : 404, { removed });
      return;
    }
    const job = mine ? live.job : await benchmarkStore().get(id);
    if (!job) {
      sendJson(res, 404, { error: 'That comparison isn’t here any more.', code: 'ERR_NOT_FOUND' });
      return;
    }
    sendJson(res, 200, job);
  }

  return async ({ req, res, pathname }) => {
    // Benchmarking: compare your site with another one.
    if (pathname === '/api/runner/benchmark' && req.method === 'POST') {
      await handleStartBenchmark(req, res);
      return true;
    }
    if (pathname === '/api/runner/benchmarks' && req.method === 'GET') {
      await handleListBenchmarks(res);
      return true;
    }
    if (pathname.startsWith('/api/runner/benchmark/') && (req.method === 'GET' || req.method === 'DELETE')) {
      const benchmarkId = decodePath(pathname.slice('/api/runner/benchmark/'.length));
      if (benchmarkId === null) {
        sendJson(res, 400, INVALID_ADDRESS);
        return true;
      }
      await handleBenchmarkById(benchmarkId, req.method, res);
      return true;
    }
    return false;
  };
}
