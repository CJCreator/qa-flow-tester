// @vitest-environment happy-dom
// Click test on the whole wizard (App), with only the network faked: a Check-up that stopped during the scan says
// why in plain words (never the runner's raw error), and its one way out leads back to the new check-up form.
import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import App from '../src/App';
import type { RunnerStatus } from '../src/api';
import { PATHS } from '../src/lib/router';
import { click, fakeRunner, render, shows, waitFor } from './helpers/dom';

const RAW_ERROR = 'page.goto: net::ERR_NAME_NOT_RESOLVED at https://shop.example.com/';

const failed: RunnerStatus = {
  isRunning: false,
  hasReport: false,
  lastRunError: RAW_ERROR,
  lastErrorCode: null,
  phase: 'failed',
  hasPlan: false,
  runId: 'run-1',
  targetUrl: 'https://shop.example.com',
  reportRunId: null,
  beta: false,
};

let unmount: (() => void) | undefined;
afterEach(() => {
  unmount?.();
  unmount = undefined;
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

describe('Scan: a Check-up that stopped', () => {
  it('shows the plain reason and leads back to the new check-up form', async () => {
    const runner = fakeRunner({
      'GET /api/runner/status': () => ({ body: failed }),
      'GET /api/ai/settings': () => ({ body: { configured: true, model: 'test-model', provider: 'openrouter' } }),
      'GET /api/runs': () => ({ body: { runs: [] } }),
      'GET /api/runner/waiting-plans': () => ({ body: { plans: [] } }),
    });
    window.history.replaceState(null, '', PATHS.scan);
    unmount = render(createElement(App)).unmount;

    await waitFor(
      () => shows('The check-up of shop.example.com stopped'),
      () => `the stopped heading. Calls:\n${runner.paths()}`
    );
    expect(
      shows('Your site couldn’t be reached. Make sure it’s running and the address is right, then try again.')
    ).toBe(true);
    expect(shows('net::')).toBe(false);
    expect(shows('ERR_NAME_NOT_RESOLVED')).toBe(false);

    // The way out sits inside the failure notice (the top bar has links of its own).
    const notice = await waitFor(
      () =>
        Array.from(document.querySelectorAll<HTMLElement>('main *')).find(
          (el) => el.textContent?.startsWith('What happened') && el.querySelector('a')
        ),
      'the failure notice with its link'
    );
    const back = Array.from(notice.querySelectorAll('a')).find((a) => a.textContent === 'Start a new check-up');
    expect(back).toBeDefined();
    expect(window.location.pathname).toBe(PATHS.scan);
    await click(back!);

    expect(window.location.pathname).toBe(PATHS.new);
    await waitFor(
      () => document.querySelector('#url-input'),
      () => `the address field on the new check-up form. Calls:\n${runner.paths()}`
    );
    expect(shows('Site address')).toBe(true);
  });
});
