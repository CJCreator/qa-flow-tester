// @vitest-environment happy-dom
// Click tests on the whole wizard (App), with only the network faked: approving a Plan starts testing, and
// stopping testing (throwing the results away) brings the Plan back for review.
import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReviewPlan } from '@qa/types';
import App from '../src/App';
import type { RunnerStatus } from '../src/api';
import { PATHS } from '../src/lib/router';
import { buttonWithText, click, fakeRunner, render, shows, waitFor } from './helpers/dom';

const plan: ReviewPlan = {
  runId: 'run-1',
  targetUrl: 'https://shop.example.com',
  discoveredAt: '2026-11-01T00:00:00.000Z',
  pages: [{ urlPath: '/', title: 'Home', interactiveElementsCount: 0, formsCount: 0 }],
  planPages: [
    {
      id: 'p1',
      urlPath: '/',
      title: 'Home',
      coverage: 'sample',
      reachedBy: ['visitor'],
      source: 'ai',
      tests: [{ id: 't1', name: 'Check home', role: 'visitor', steps: [], source: 'ai' }],
    },
  ],
  questions: [],
  navigation: [],
  flows: [{ id: 'f1', name: 'Sign up flow', role: 'visitor', description: 'Sign up', startPage: '/', steps: [] }],
  gradedChecks: [{ id: 'c1', name: 'Accessibility', description: 'WCAG 2.2 AA' }],
  wontRun: [],
  rolesNotTested: [],
  notFound: [],
};

function statusFor(phase: RunnerStatus['phase']): RunnerStatus {
  return {
    isRunning: phase === 'testing',
    hasReport: false,
    lastRunError: null,
    lastErrorCode: null,
    phase,
    hasPlan: phase === 'awaiting-review' || phase === 'testing',
    runId: 'run-1',
    targetUrl: plan.targetUrl,
    reportRunId: null,
    beta: false,
  };
}

/** A runner holding one Plan. Its phase moves the way the real one does: approve starts testing, abort keeps the Plan. */
function runnerAt(start: RunnerStatus['phase']) {
  let phase = start;
  const runner = fakeRunner({
    'GET /api/runner/status': () => ({ body: statusFor(phase) }),
    'GET /api/ai/settings': () => ({ body: { configured: true, model: 'test-model', provider: 'openrouter' } }),
    'GET /api/runs': () => ({ body: { runs: [] } }),
    'GET /api/runner/waiting-plans': () => ({ body: { plans: [] } }),
    'GET /api/runner/plan': () => ({ body: plan }),
    'POST /api/runner/plan/approve': () => {
      phase = 'testing';
      return { body: { ok: true } };
    },
    'POST /api/runner/abort': () => {
      phase = 'awaiting-review';
      return { body: { aborted: true, planKept: true } };
    },
  });
  return runner;
}

let unmount: (() => void) | undefined;

afterEach(() => {
  unmount?.();
  unmount = undefined;
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

async function openApp(path: string) {
  window.history.replaceState(null, '', path);
  unmount = render(createElement(App)).unmount;
}

describe('Plan Review: approving the Plan', () => {
  it('calls the approve endpoint once and moves to the testing screen', async () => {
    const runner = runnerAt('awaiting-review');
    await openApp(PATHS.plan);

    const approve = await waitFor(
      () => buttonWithText('Approve the plan and start testing'),
      () => `the Approve button. Calls so far:\n${runner.paths()}`
    );
    expect(runner.to('/api/runner/plan/approve')).toHaveLength(0);
    await click(approve);

    await waitFor(
      () => shows('Stop testing'),
      () => `the testing screen. Calls so far:\n${runner.paths()}`
    );
    expect(runner.to('/api/runner/plan/approve')).toHaveLength(1);
    expect(runner.to('/api/runner/plan/approve', 'POST')).toHaveLength(1);
    expect(window.location.pathname).toBe(PATHS.testing);
    expect(buttonWithText('Approve the plan and start testing')).toBeNull();
  });
});

describe('Testing: stopping and going back to the Plan', () => {
  it('calls the stop endpoint (without finishing) and shows the Plan kept for review', async () => {
    const runner = runnerAt('testing');
    await openApp(PATHS.testing);

    const stop = await waitFor(
      () => buttonWithText('Stop testing'),
      () => `the Stop button. Calls:\n${runner.paths()}`
    );
    await click(stop);
    const throwAway = await waitFor(
      () => buttonWithText('Throw away the results and go back to the plan'),
      'the stop choice dialog'
    );
    expect(runner.to('/api/runner/abort')).toHaveLength(0);
    await click(throwAway);

    await waitFor(
      () => shows('Testing stopped. Your plan is kept.'),
      () => `the stopped notice. Calls:\n${runner.paths()}`
    );
    const aborts = runner.to('/api/runner/abort', 'POST');
    expect(aborts).toHaveLength(1);
    // Throwing away is a plain stop: the "finish" body would make a partial report instead.
    expect(aborts[0].body).toBeUndefined();
    expect(window.location.pathname).toBe(PATHS.plan);
    expect(buttonWithText('Approve the plan and start testing')).not.toBeNull();
  });
});
