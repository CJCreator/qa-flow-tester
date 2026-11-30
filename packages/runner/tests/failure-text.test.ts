import { describe, it, expect } from 'vitest';
import { failureText, RUN_FAILED_TEXT } from '../src/session/checkup-run.js';

describe('failureText: what a person sees when a run fails', () => {
  it('keeps the sentence of a typed ERR_ error', () => {
    const typed = Object.assign(new Error('Sign-in failed for admin: wrong password.'), { code: 'ERR_SIGN_IN_FAILED' });
    expect(failureText(typed, typed.message, RUN_FAILED_TEXT)).toBe('Sign-in failed for admin: wrong password.');
  });

  it('keeps the text of a failure the wizard explains in its own words, so it can still tell which one it was', () => {
    for (const text of [
      'pre-flight failed: net::ERR_CONNECTION_REFUSED at http://localhost:4173/',
      'This site’s robots.txt asks tools to stay out',
      'OpenRouter API error (401)',
      'Navigation timed out after 30000 ms',
    ]) {
      expect(failureText(new Error(text), text, RUN_FAILED_TEXT)).toBe(text);
    }
  });

  it('replaces internal errors, the browser-launch error and empty text with the fixed sentence', () => {
    const internal = new TypeError("Cannot read properties of undefined (reading 'click') at C:\\app\\x.js:12");
    expect(failureText(internal, internal.message, RUN_FAILED_TEXT)).toBe(RUN_FAILED_TEXT);
    const launch = Object.assign(new Error('spawn /usr/lib/chrome ENOENT'), { code: 'ERR_BROWSER_LAUNCH' });
    expect(failureText(launch, launch.message, RUN_FAILED_TEXT)).toBe(RUN_FAILED_TEXT);
    expect(failureText(Object.assign(new Error(''), { code: 'ERR_X' }), '', RUN_FAILED_TEXT)).toBe(RUN_FAILED_TEXT);
    expect(failureText(undefined, '', RUN_FAILED_TEXT)).toBe(RUN_FAILED_TEXT);
  });
});
