// @vitest-environment happy-dom
// Click test on Past check-ups, with only the network faked: a row's link opens that check-up's own report,
// not another one from the list.
import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RunSummary } from '@qa/types';
import { PastCheckupsScreen } from '../src/screens/PastCheckupsScreen';
import { PATHS } from '../src/lib/router';
import { inQuery } from './helpers/query';
import { click, fakeRunner, render, waitFor } from './helpers/dom';

function summary(runId: string, timestamp: string): RunSummary {
  return {
    runId,
    targetUrl: 'https://shop.example.com',
    host: 'shop.example.com',
    timestamp,
    durationMs: 60_000,
    ready: true,
    stamp: 'Ready to release',
    reason: 'No blockers',
    counts: { Blocker: 0, Major: 0, Minor: 1, Suggestion: 0 },
  };
}

// Two check-ups of one site: the second row must open the second report, so a link to the wrong row is caught.
const RUNS = [summary('run-a', '2026-12-10T10:00:00.000Z'), summary('run-b', '2026-12-01T10:00:00.000Z')];

let unmount: (() => void) | undefined;
afterEach(() => {
  unmount?.();
  unmount = undefined;
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

describe('Past check-ups: opening a check-up', () => {
  it('a row’s link opens the report of that check-up', async () => {
    const runner = fakeRunner({ 'GET /api/runs': () => ({ body: { runs: RUNS } }) });
    window.history.replaceState(null, '', PATHS.reports);
    const confirm = vi.fn(async () => false);
    unmount = render(
      createElement(inQuery(PastCheckupsScreen), { confirm, onTestAgain: () => {}, starting: false, actionError: null })
    ).unmount;

    const link = await waitFor(
      () => document.querySelector<HTMLAnchorElement>('[data-run-id="run-b"] a'),
      () => `the second row's link. Calls:\n${runner.paths()}`
    );
    expect(document.querySelectorAll('[data-run-id]')).toHaveLength(2);
    expect(window.location.pathname).toBe(PATHS.reports);
    await click(link);

    expect(window.location.pathname).toBe(PATHS.report('run-b'));
    // Opening is not deleting: nothing was asked and no delete was sent.
    expect(confirm).not.toHaveBeenCalled();
    expect(runner.calls.filter((c) => c.method === 'DELETE')).toHaveLength(0);
  });
});
