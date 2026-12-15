// @vitest-environment happy-dom
// Click test on the whole wizard (App), with only the network faked: typing an address that can be reached and
// pressing Start sends one start request for that address, and the screen moves to the scan.
import { act, createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import App from '../src/App';
import type { RunnerStatus } from '../src/api';
import { PATHS } from '../src/lib/router';
import { buttonWithText, click, fakeRunner, render, shows, waitFor } from './helpers/dom';

function statusFor(phase: RunnerStatus['phase']): RunnerStatus {
  const scanning = phase === 'scanning';
  return {
    isRunning: scanning,
    hasReport: false,
    lastRunError: null,
    lastErrorCode: null,
    phase,
    hasPlan: false,
    runId: scanning ? 'run-1' : null,
    targetUrl: scanning ? 'https://shop.example.com' : null,
    reportRunId: null,
    beta: false,
  };
}

/** Types into a React-controlled input: the native setter, then an input event React listens for. */
async function typeInto(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

let unmount: (() => void) | undefined;
afterEach(() => {
  unmount?.();
  unmount = undefined;
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

describe('New check-up: starting a Check-up', () => {
  it('sends one start request with the typed address and moves to the scan', async () => {
    // The runner's phase moves the way the real one does: a start puts it in the scan.
    let phase: RunnerStatus['phase'] = 'idle';
    const runner = fakeRunner({
      'GET /api/runner/status': () => ({ body: statusFor(phase) }),
      'GET /api/ai/settings': () => ({ body: { configured: true, model: 'test-model', provider: 'openrouter' } }),
      'GET /api/runs': () => ({ body: { runs: [] } }),
      'GET /api/runner/waiting-plans': () => ({ body: { plans: [] } }),
      'POST /api/runner/preflight': () => ({ body: { reachable: true, statusCode: 200, host: 'shop.example.com' } }),
      'POST /api/runner/run': () => {
        phase = 'scanning';
        return { body: { runId: 'run-1' } };
      },
    });
    window.history.replaceState(null, '', PATHS.new);
    unmount = render(createElement(App)).unmount;

    const field = await waitFor(
      () => document.querySelector<HTMLInputElement>('#url-input'),
      () => `the address field. Calls:\n${runner.paths()}`
    );
    await typeInto(field, 'shop.example.com');
    await waitFor(
      () => shows('Reachable'),
      () => `the address to be checked. Calls:\n${runner.paths()}`
    );

    const start = await waitFor(() => {
      const b = buttonWithText('Start the check-up');
      return b && !b.disabled ? b : null;
    }, 'Start the check-up to be on');
    const starts = () => runner.to('/api/runner/run', 'POST');
    expect(starts()).toHaveLength(0);
    await click(start);

    await waitFor(
      () => shows('Exploring shop.example.com'),
      () => `the scan screen. Calls:\n${runner.paths()}`
    );
    expect(starts()).toHaveLength(1);
    const body = JSON.parse(starts()[0].body ?? '{}') as { targetUrl?: string };
    expect(new URL(body.targetUrl ?? 'http://missing').host).toBe('shop.example.com');
    expect(window.location.pathname).toBe(PATHS.scan);
  });
});
