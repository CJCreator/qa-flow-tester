// @vitest-environment happy-dom
// Click test on the New check-up screen, with only the network faked: when the runner refuses the address, its
// own words are shown, and "Check again" asks the runner again.
import { createElement, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NewCheckupScreen } from '../src/screens/NewCheckupScreen';
import { EMPTY_FORM, type CheckupForm } from '../src/lib/form';
import { inQuery } from './helpers/query';
import { buttonWithText, click, fakeRunner, render, shows, waitFor, type Reply } from './helpers/dom';

/** The runner's own refusal (beta-gate.ts refuseTarget): a 400 whose `error` is the sentence to show. */
const REFUSAL =
  'shop.example.com points at a private network address, which this shared copy cannot check. Use a public address.';

function Screen() {
  // The form lives in App; here a wrapper holds it, already filled in, so no typing is needed.
  const [form, setForm] = useState<CheckupForm>({ ...EMPTY_FORM, address: 'https://shop.example.com' });
  return createElement(NewCheckupScreen, {
    ai: { configured: false, model: null },
    onKeySaved: () => {},
    form,
    onFormChange: (update) => setForm(update),
    onStart: () => {},
    starting: false,
    startError: null,
    inProgress: null,
    recent: [],
  });
}

let unmount: (() => void) | undefined;
afterEach(() => {
  unmount?.();
  unmount = undefined;
  vi.unstubAllGlobals();
});

describe('New check-up: an address the runner refuses', () => {
  it('shows the runner’s own words, and Check again asks the runner again', async () => {
    const replies: Reply[] = [
      {
        status: 400,
        body: {
          reachable: false,
          reason: 'private-address',
          code: 'ERR_PRIVATE_TARGET',
          error: REFUSAL,
          suggestion: REFUSAL,
        },
      },
      { status: 200, body: { reachable: true, statusCode: 200, host: 'shop.example.com' } },
    ];
    const runner = fakeRunner({ 'POST /api/runner/preflight': () => replies.shift() ?? { status: 500 } });
    unmount = render(createElement(inQuery(Screen))).unmount;

    await waitFor(
      () => shows(REFUSAL),
      () => `the refusal. Calls:\n${runner.paths()}`
    );
    const preflights = () => runner.to('/api/runner/preflight', 'POST');
    expect(preflights()).toHaveLength(1);
    expect(new URL(JSON.parse(preflights()[0].body ?? '{}').targetUrl).host).toBe('shop.example.com');
    expect(shows('Reachable')).toBe(false);
    expect(document.querySelector('input[aria-invalid="true"]')).not.toBeNull();

    const again = buttonWithText('Check again');
    expect(again).not.toBeNull();
    await click(again!);

    await waitFor(
      () => shows('Reachable'),
      () => `Reachable after Check again. Calls:\n${runner.paths()}`
    );
    expect(preflights()).toHaveLength(2);
    expect(shows(REFUSAL)).toBe(false);
    expect(buttonWithText('Check again')).toBeNull();
  });
});
