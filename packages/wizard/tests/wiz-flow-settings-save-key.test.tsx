// @vitest-environment happy-dom
// Click test on Settings, with only the network faked: choosing a paid AI service and saving its key sends the
// key to the runner once, for that service, and the screen says it is saved. The key is a placeholder.
import { act, createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SettingsScreen } from '../src/screens/SettingsScreen';
import { inQuery } from './helpers/query';
import { buttonWithText, click, fakeRunner, render, shows, waitFor } from './helpers/dom';

const FAKE_KEY = 'test-key-not-real';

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
});

describe('Settings: saving a paid AI key', () => {
  it('sends the key once for the chosen service and shows it saved', async () => {
    let saved = false;
    const runner = fakeRunner({
      'GET /api/ai/settings': () => ({
        body: saved
          ? { configured: true, provider: 'anthropic', model: 'claude-test-model', keySource: 'byok_keychain' }
          : { configured: false, provider: 'openrouter', model: null },
      }),
      'POST /api/ai/settings': () => {
        saved = true;
        return { body: { configured: true, provider: 'anthropic', model: 'claude-test-model' } };
      },
    });
    const onKeySaved = vi.fn();
    unmount = render(createElement(inQuery(SettingsScreen), { onKeySaved })).unmount;

    const anthropic = await waitFor(
      () =>
        Array.from(document.querySelectorAll<HTMLLabelElement>('label')).find((l) =>
          (l.textContent || '').includes('Anthropic (Claude)')
        ),
      () => `the Anthropic choice. Calls:\n${runner.paths()}`
    );
    await click(anthropic.querySelector<HTMLInputElement>('input[type="radio"]')!);

    const field = await waitFor(
      () => document.querySelector<HTMLInputElement>('#paid-key'),
      'the paid key field after choosing Anthropic'
    );
    const save = buttonWithText('Use Anthropic (Claude)');
    expect(save).not.toBeNull();
    expect(save!.disabled).toBe(true);
    await typeInto(field, FAKE_KEY);
    expect(save!.disabled).toBe(false);

    const saves = () => runner.to('/api/ai/settings', 'POST');
    expect(saves()).toHaveLength(0);
    await click(save!);

    await waitFor(
      () => shows('Saved. Check-ups now use it.'),
      () => `the saved message. Calls:\n${runner.paths()}`
    );
    expect(saves()).toHaveLength(1);
    expect(JSON.parse(saves()[0].body ?? '{}')).toEqual({ provider: 'anthropic', apiKey: FAKE_KEY });
    expect(onKeySaved).toHaveBeenCalledTimes(1);
    expect(onKeySaved).toHaveBeenCalledWith('claude-test-model');
    // The key is not left on the screen once it is saved.
    expect(document.querySelector<HTMLInputElement>('#paid-key')?.value ?? '').toBe('');
  });
});
