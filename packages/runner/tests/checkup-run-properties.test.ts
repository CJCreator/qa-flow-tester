/**
 * Property-based tests for the Check-up run lifecycle: run slot exclusivity,
 * stop idempotency, terminal-state monotonicity, Waiting Plan pruning safety,
 * and run event replay bounds.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fc from 'fast-check';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import type { DiscoveryDraft, ReleaseReport, RunnerPhase, RunStartBody, RunSummary, TestCase } from '@qa/types';
import { DiscoveryAgent, FlowTestOrchestrator, type OrchestratorEvent } from '@qa/core';
import { createCheckupRun, type RunAuthorization } from '../src/session/checkup-run.js';
import { createCheckupSession } from '../src/session/checkup-session.js';
import type { StoredPlanRecord } from '../src/session/plan-store.js';
import { DefaultRunSlot, type RunKind } from '../src/session/run-slot.js';
import { DefaultRunEvents, MAX_RUN_EVENTS, isResumable } from '../src/session/run-events.js';

const AUTH: RunAuthorization = {
  readOnly: true,
  readOnlyReason: '',
  testCopy: false,
  owner: false,
  signInConsent: false,
};

const SPEC_BODY = {
  targetUrl: 'https://a.example/',
  useAI: false,
  specTestCases: [{ id: 'tc-1', name: 'Smoke', steps: [] } as unknown as TestCase],
} as unknown as RunStartBody;

const REVIEW_BODY = {
  targetUrl: 'https://a.example/',
  useAI: true,
  skipReview: false,
} as unknown as RunStartBody;

function makeDraft(targetUrl: string): DiscoveryDraft {
  return {
    version: '1.0',
    productId: 'prop-test',
    targetUrl,
    timestamp: new Date().toISOString(),
    plan: { pages: [], navigation: [], layoutGroups: [], otherHosts: [] },
    pages: [{ urlPath: '/', title: 'Home', elements: [], interactiveElementsCount: 0, formsCount: 0 }],
    flows: [],
    forms: [],
    sensitiveActions: [],
    ambiguityQuestions: [],
  };
}

function makeReport(runId: string, targetUrl = 'https://a.example/'): ReleaseReport {
  return {
    runId,
    timestamp: new Date().toISOString(),
    durationMs: 10,
    targetUrl,
    findings: [],
    results: [],
    summary: { total: 1, passed: 1, failed: 0, warnings: 0 },
  } as unknown as ReleaseReport;
}

function makeParkedRecord(host: string, runId: string): StoredPlanRecord {
  const targetUrl = `https://${host}/`;
  return {
    status: 'awaiting-review',
    plan: {
      runId,
      targetUrl,
      discoveredAt: new Date().toISOString(),
      pages: [],
      flows: [],
      questions: [],
    },
    context: {
      runId,
      targetUrl,
      productId: 'prop-test',
      siteHost: host,
      draft: makeDraft(targetUrl),
    },
  };
}

describe('Check-up run lifecycle properties', () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'qa-checkup-prop-'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
  });

  it('at most one run holds the RunSlot at any time', () => {
    interface SlotModel {
      holder: RunKind | null;
      checkupPhase: RunnerPhase;
      checkupId: string | null;
      generation: number;
    }

    const kindArb = fc.constantFrom<RunKind>('checkup', 'benchmark', 'audit');
    const phaseArb = fc.constantFrom<RunnerPhase>('idle', 'scanning', 'awaiting-review', 'testing', 'done', 'failed');

    const beginCmd = fc.tuple(fc.string({ minLength: 1, maxLength: 10 }), kindArb).map(([id, kind]) => ({
      check: () => true,
      run(m: SlotModel, slot: DefaultRunSlot) {
        const ok = slot.begin(id, 'https://a.example/', kind);
        const allowed =
          m.holder === null || (m.holder === 'checkup' && m.checkupPhase === 'awaiting-review' && kind === 'checkup');
        expect(ok).toBe(allowed);
        if (ok) {
          m.holder = kind;
          if (kind === 'checkup') {
            m.checkupPhase = 'scanning';
            m.checkupId = id;
            m.generation += 1;
          }
        }
        expect(slot.kind).toBe(m.holder);
        expect(slot.phase).toBe(m.checkupPhase);
        expect(slot.runId).toBe(m.checkupId);
        expect(slot.generation).toBe(m.generation);
        expect(slot.running !== null).toBe(m.holder !== null);
      },
      toString: () => `Begin(${id}, ${kind})`,
    }));

    const setPhaseCmd = phaseArb.map((phase) => ({
      check: (m: Readonly<SlotModel>) => m.holder === 'checkup' || m.holder === null,
      run(m: SlotModel, slot: DefaultRunSlot) {
        slot.setPhase(phase);
        m.checkupPhase = phase;
        m.holder = phase === 'scanning' || phase === 'testing' || phase === 'awaiting-review' ? 'checkup' : null;
        expect(slot.kind).toBe(m.holder);
        expect(slot.isRunning).toBe(m.holder === 'checkup');
      },
      toString: () => `SetPhase(${phase})`,
    }));

    const releaseCmd = fc.constant({
      check: () => true,
      run(m: SlotModel, slot: DefaultRunSlot) {
        slot.release();
        if (m.holder === 'checkup' || m.holder === null) {
          m.checkupPhase = 'idle';
          m.checkupId = null;
        }
        m.holder = null;
        expect(slot.kind).toBeNull();
        expect(slot.isRunning).toBe(false);
        expect(slot.phase).toBe(m.checkupPhase);
        expect(slot.runId).toBe(m.checkupId);
      },
      toString: () => 'Release',
    });

    fc.assert(
      fc.property(fc.commands([beginCmd, setPhaseCmd, releaseCmd], { maxCommands: 40 }), (cmds) => {
        const slot = new DefaultRunSlot();
        const model: SlotModel = { holder: null, checkupPhase: 'idle', checkupId: null, generation: 0 };
        fc.modelRun(() => ({ model, real: slot }), cmds);
      }),
      { numRuns: 100 }
    );
  });

  it('stop() is idempotent and preserves done, failed, idle, and un-discarded awaiting-review state', async () => {
    const stopOptArb = fc.record({ discard: fc.boolean(), finish: fc.boolean() });
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<'done' | 'failed' | 'awaiting-review' | 'idle'>('done', 'failed', 'awaiting-review', 'idle'),
        fc.array(stopOptArb, { minLength: 1, maxLength: 6 }),
        async (initialTarget, stops) => {
          const dir = await fs.mkdtemp(path.join(root, 'stop-'));
          const session = createCheckupSession({ outputDir: dir, dataDir: dir });
          let gate!: () => void;
          const prepGate = new Promise<void>((r) => {
            gate = r;
          });
          const run = createCheckupRun(session, { siteDir: () => dir, prepareAI: async () => (await prepGate, {}) });
          vi.spyOn(FlowTestOrchestrator.prototype, 'run').mockImplementation(async (opts) => {
            if (initialTarget === 'failed') throw new Error('boom');
            return makeReport(opts.runId ?? 'r1');
          });
          vi.spyOn(DiscoveryAgent.prototype, 'discoverWithSession').mockResolvedValue({
            draft: makeDraft('https://a.example/'),
            preflight: {} as never,
          });
          if (initialTarget === 'awaiting-review' || initialTarget === 'idle') {
            await run.start({ body: REVIEW_BODY, authorization: AUTH });
            if (initialTarget === 'idle') {
              const p = run.stop();
              gate();
              await p;
            } else {
              gate();
              await run.waitFor(2_000);
            }
          } else {
            gate();
            await run.start({ body: SPEC_BODY, authorization: AUTH });
            await run.waitFor(2_000);
          }
          expect(session.run.phase).toBe(initialTarget);
          let expectedPhase: RunnerPhase = initialTarget;
          for (const opts of stops) {
            const snap = { err: session.report.error(), last: session.report.last };
            const res = await run.stop(opts);
            if (expectedPhase === 'awaiting-review') {
              if (opts.discard) {
                expect(res.aborted).toBe(true);
                expectedPhase = 'idle';
              } else {
                expect(res).toEqual({ aborted: false, planKept: true });
              }
            } else {
              expect(res).toEqual({ aborted: false });
              expect(session.report.error()).toEqual(snap.err);
              expect(session.report.last).toBe(snap.last);
            }
            expect(session.run.phase).toBe(expectedPhase);
            expect(session.run.isRunning).toBe(expectedPhase === 'awaiting-review');
          }
          vi.restoreAllMocks();
          vi.spyOn(console, 'warn').mockImplementation(() => {});
        }
      ),
      { numRuns: 30 }
    );
  });

  it('a finished or stopped Check-up never returns to running even on late completion or events', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<'stop' | 'complete' | 'fail'>('stop', 'complete', 'fail'),
        fc.boolean(),
        fc.boolean(),
        async (action, rejectLate, startNext) => {
          const dir = await fs.mkdtemp(path.join(root, 'mono-'));
          const session = createCheckupSession({ outputDir: dir, dataDir: dir });
          const run = createCheckupRun(session, { siteDir: () => dir, prepareAI: async () => ({}) });
          let resolveLate!: (r: ReleaseReport) => void;
          let rejectFn!: (e: Error) => void;
          let resolveSecond: ((r: ReleaseReport) => void) | undefined;
          let onEntered!: () => void;
          let onEntered2!: () => void;
          const entered = new Promise<void>((r) => {
            onEntered = r;
          });
          const entered2 = new Promise<void>((r) => {
            onEntered2 = r;
          });
          let emitLate: ((e: OrchestratorEvent) => void) | undefined;
          let callIdx = 0;

          vi.spyOn(FlowTestOrchestrator.prototype, 'run').mockImplementation((opts) => {
            callIdx += 1;
            if (callIdx === 1) {
              emitLate = opts.onEvent;
              onEntered();
              return new Promise<ReleaseReport>((res, rej) => {
                resolveLate = res;
                rejectFn = rej;
              });
            }
            onEntered2();
            return new Promise<ReleaseReport>((res) => {
              resolveSecond = res;
            });
          });

          const first = await run.start({ body: SPEC_BODY, authorization: AUTH });
          await entered;
          const gen1 = session.run.generation;
          if (action === 'stop') {
            const stopping = run.stop();
            if (rejectLate) rejectFn(new Error('late error'));
            else resolveLate(makeReport(first.runId));
            await stopping;
            expect(session.run.phase).toBe('idle');
          } else {
            if (action === 'complete') resolveLate(makeReport(first.runId));
            else rejectFn(new Error('boom'));
            await run.waitFor(2_000);
            expect(session.run.phase).toBe(action === 'complete' ? 'done' : 'failed');
          }
          const expectedPhase = action === 'stop' ? 'idle' : action === 'complete' ? 'done' : 'failed';
          expect(session.run.phase).toBe(expectedPhase);
          expect(session.run.isRunning).toBe(false);
          const logBefore = session.events.log.length;
          emitLate?.({
            type: 'RUN_COMPLETED',
            runId: first.runId,
            report: makeReport(first.runId),
          } as unknown as OrchestratorEvent);
          expect(session.run.isRunning).toBe(false);
          expect(session.run.phase).toBe(expectedPhase);
          if (action === 'stop') expect(session.events.log.length).toBe(logBefore);

          if (startNext) {
            const second = await run.start({ body: SPEC_BODY, authorization: AUTH });
            await entered2;
            expect(session.run.generation).toBeGreaterThan(gen1);
            expect(session.run.isRunning).toBe(true);
            const nextLog = session.events.log.length;
            emitLate?.({ type: 'STEP_STARTED', stepIndex: 0, stepName: 'x', action: 'wait', testCaseId: 't' });
            expect(session.run.isRunning).toBe(true);
            expect(session.events.log.length).toBe(nextLog);
            const stopSecond = run.stop();
            resolveSecond?.(makeReport(second.runId));
            await stopSecond;
          }
          vi.restoreAllMocks();
          vi.spyOn(console, 'warn').mockImplementation(() => {});
        }
      ),
      { numRuns: 30 }
    );
  });

  it('plan pruning never removes a non-expired Waiting Plan or the active run folder', async () => {
    const hostArb = fc.constantFrom('alpha.test', 'beta.test', 'gamma.test', 'delta.test');
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(hostArb, { minLength: 1, maxLength: 4 }),
        fc.integer({ min: 0, max: 14 }),
        fc.array(fc.stringMatching(/^[a-z0-9]{4,8}$/), { maxLength: 4 }),
        fc.boolean(),
        async (waitingHosts, finishedCount, staleSuffixes, hasActive) => {
          const dir = await fs.mkdtemp(path.join(root, 'prune-'));
          const session = createCheckupSession({ outputDir: dir, dataDir: dir, authDir: path.join(dir, 'auth') });
          const waitingIds: Array<{ host: string; runId: string }> = [];

          for (const [i, host] of waitingHosts.entries()) {
            const runId = `wait-${i}`;
            await session.plan.park(makeParkedRecord(host, runId));
            await fs.mkdir(session.report.dirFor(runId), { recursive: true });
            await fs.writeFile(path.join(session.report.dirFor(runId), 'shot.png'), 'x');
            waitingIds.push({ host, runId });
          }

          if (hasActive) {
            session.run.begin('active-run', 'https://active.test/');
            await fs.mkdir(session.report.dirFor('active-run'), { recursive: true });
          }

          const oldIso = new Date(Date.now() - 45 * 86_400_000).toISOString();
          for (let i = 0; i < finishedCount; i++) {
            const runId = `fin-${i}`;
            const runDir = session.report.dirFor(runId);
            await fs.mkdir(runDir, { recursive: true });
            const summary: RunSummary = {
              runId,
              targetUrl: `https://${waitingHosts[0]}/`,
              host: waitingHosts[0],
              timestamp: oldIso,
              durationMs: 5,
              ready: true,
              stamp: 'Ready to release',
              reason: 'ok',
              counts: { Blocker: 0, Major: 0, Minor: 0, Suggestion: 0 },
            };
            await fs.writeFile(path.join(runDir, 'summary.json'), JSON.stringify(summary));
          }

          const staleIds = [...new Set(staleSuffixes)].map((s) => `stale-${s}`);
          for (const id of staleIds) await fs.mkdir(session.report.dirFor(id), { recursive: true });

          await session.report.prune(waitingHosts[0]);

          for (const { host, runId } of waitingIds) {
            await expect(fs.stat(session.plan.parkedFileFor(host))).resolves.toBeDefined();
            await expect(fs.stat(path.join(session.report.dirFor(runId), 'shot.png'))).resolves.toBeDefined();
          }
          if (hasActive) await expect(fs.stat(session.report.dirFor('active-run'))).resolves.toBeDefined();
          for (const id of staleIds) {
            await expect(fs.stat(session.report.dirFor(id))).rejects.toThrow();
          }
        }
      ),
      { numRuns: 25 }
    );
  });

  it('DefaultRunEvents keeps monotonic ids across clear() and exact replay bounds', () => {
    const opArb = fc.oneof(
      fc.record({ kind: fc.constant<'publish'>('publish'), seq: fc.integer({ min: 0, max: 1000 }) }),
      fc.constant({ kind: 'clear' as const })
    );
    fc.assert(
      fc.property(fc.array(opArb, { maxLength: 260 }), fc.integer({ min: -1, max: 300 }), (ops, afterId) => {
        const events = new DefaultRunEvents();
        let nextId = 1;
        let retained: Array<{ id: number; event: Record<string, unknown> }> = [];

        for (const op of ops) {
          if (op.kind === 'publish') {
            const ev = { type: 'STEP', seq: op.seq };
            const id = events.publish(ev);
            expect(id).toBe(nextId++);
            retained.push({ id, event: ev });
            if (retained.length > MAX_RUN_EVENTS) retained.shift();
          } else {
            events.clear();
            retained = [];
          }
          expect(events.lastId).toBe(nextId - 1);
          expect(events.log.length).toBeLessThanOrEqual(MAX_RUN_EVENTS);
          expect(events.firstId).toBe(retained[0]?.id ?? null);
        }

        const replayed = events.since(afterId);
        expect(replayed).toEqual(retained.filter((e) => e.id > afterId));
        const expectedResumable =
          afterId <= events.lastId && (events.firstId === null || events.firstId <= afterId + 1);
        expect(isResumable(events, afterId)).toBe(expectedResumable);
        expect(isResumable(events, null)).toBe(false);
      }),
      { numRuns: 100 }
    );
  });
});
