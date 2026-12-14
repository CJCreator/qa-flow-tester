// @vitest-environment happy-dom
// Click test on the whole wizard (App), with only the network faked: a Check-up that finishes while the person
// is on Past check-ups shows up there, even though the runner announces the finish before it saves the run.
// The real order (packages/runner/src/session/checkup-run.ts): RUN_COMPLETED is streamed from inside the
// orchestrator, then the AI visual review and redaction run, and only then report.keep() writes the summary
// that GET /api/runs lists. That gap can be minutes.
import { act, createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RunSummary } from '@qa/types';
import App from '../src/App';
import type { RunnerStatus } from '../src/api';
import { PATHS } from '../src/lib/router';
import { fakeRunner, render, shows, waitFor } from './helpers/dom';

const finished: RunSummary = {
  runId: 'run-1',
  targetUrl: 'https://shop.example.com',
  host: 'shop.example.com',
  timestamp: '2026-11-01T10:00:00.000Z',
  durationMs: 60_000,
  ready: true,
  stamp: 'Ready to release',
  reason: 'Nothing blocks the release.',
  counts: { Blocker: 0, Major: 0, Minor: 0, Suggestion: 0 },
};

function statusFor(saved: boolean): RunnerStatus {
  return {
    // Until the save, the runner itself still says testing (it sets done after report.keep()).
    isRunning: !saved,
    hasReport: saved,
    lastRunError: null,
    lastErrorCode: null,
    phase: saved ? 'done' : 'testing',
    hasPlan: !saved,
    runId: 'run-1',
    targetUrl: finished.targetUrl,
    reportRunId: saved ? 'run-1' : null,
    beta: false,
  };
}

/** The runner's live events: a stream the test can send events down. */
class FakeEventSource {
  static instances: FakeEventSource[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  readyState = 1;
  constructor(public url: string) {
    FakeEventSource.instances.push(this);
  }
  addEventListener() {}
  removeEventListener() {}
  close() {
    this.readyState = 2;
  }
}

let nextEventId = 1;
async function send(event: Record<string, unknown>) {
  const source = FakeEventSource.instances.find((s) => s.readyState !== 2);
  if (!source?.onmessage) throw new Error('No open runner stream to send on');
  await act(async () => {
    source.onmessage!({ data: JSON.stringify(event), lastEventId: String(nextEventId++) } as MessageEvent);
  });
}

let unmount: (() => void) | undefined;

afterEach(() => {
  unmount?.();
  unmount = undefined;
  FakeEventSource.instances = [];
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

const openLink = () =>
  document.querySelector<HTMLAnchorElement>(`a[href="${PATHS.report('run-1')}"][aria-label*="shop.example.com"]`);

describe('Past check-ups: a Check-up that finishes while the list is open', () => {
  it('shows the finished run once the runner has saved it, even though the save comes after RUN_COMPLETED', async () => {
    let saved = false;
    const runner = fakeRunner({
      'GET /api/runner/status': () => ({ body: statusFor(saved) }),
      'GET /api/ai/settings': () => ({ body: { configured: true, model: 'test-model', provider: 'openrouter' } }),
      // Listed only once summary.json is written, as report-store.ts list() does.
      'GET /api/runs': () => ({ body: { runs: saved ? [finished] : [] } }),
      'GET /api/runner/waiting-plans': () => ({ body: { plans: [] } }),
    });
    vi.stubGlobal('EventSource', FakeEventSource);

    window.history.replaceState(null, '', PATHS.reports);
    unmount = render(createElement(App)).unmount;

    await waitFor(
      () => shows('No check-ups yet.'),
      () => `the empty Past check-ups list. Calls:\n${runner.paths()}`
    );
    await waitFor(() => FakeEventSource.instances.length > 0, 'the runner stream to open');
    await send({ type: 'connected', head: 0 });

    // The runner announces the finish; the list is read again straight away, before the save.
    const listReadsBefore = runner.to('/api/runs').length;
    await send({ type: 'RUN_COMPLETED', runId: 'run-1' });
    await waitFor(
      () => runner.to('/api/runs').length > listReadsBefore,
      () => `the list to be read again after RUN_COMPLETED. Calls:\n${runner.paths()}`
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    // That early read is the race: the run is not in the list yet.
    expect(openLink()).toBeNull();
    expect(shows('No check-ups yet.')).toBe(true);

    // The runner finishes saving (visual review, redaction, report.keep()). No event says so.
    saved = true;

    await waitFor(
      () => openLink(),
      () => `the finished run in Past check-ups after the save. Calls:\n${runner.paths()}`,
      6000
    );
    expect(shows('No check-ups yet.')).toBe(false);
  });
});
