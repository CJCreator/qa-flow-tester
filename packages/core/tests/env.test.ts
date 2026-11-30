import { describe, expect, it } from 'vitest';
import { envInt } from '../src/env.js';

const read = (value: string | undefined, opts: Parameters<typeof envInt>[2]) => envInt({ X: value }, 'X', opts);

describe('envInt', () => {
  it('uses the default when unset or empty', () => {
    expect(read(undefined, { default: 7 })).toBe(7);
    expect(read('', { default: 7 })).toBe(7);
    expect(read('   ', { default: 7 })).toBe(7);
    expect(read(undefined, { default: undefined })).toBeUndefined();
  });
  it('takes a plain whole number, trimmed', () => {
    expect(read('12', { default: 1 })).toBe(12);
    expect(read(' 12 ', { default: 1 })).toBe(12);
    expect(read('0', { default: 1, min: 0 })).toBe(0);
  });
  it('falls back on junk', () => {
    for (const bad of ['12abc', 'abc', '1.5', '1e3', '0x10', '+5', '--5', '5 5', '99999999999999999999'])
      expect(read(bad, { default: 3 })).toBe(3);
  });
  it('enforces min and max', () => {
    expect(read('0', { default: 3, min: 1 })).toBe(3);
    expect(read('9', { default: 3, max: 8 })).toBe(3);
    expect(read('8', { default: 3, min: 1, max: 8 })).toBe(8);
  });
  it('accepts a minus sign only when min allows negatives', () => {
    expect(read('-1', { default: 3 })).toBe(3);
    expect(read('-1', { default: 3, min: 0 })).toBe(3);
    expect(read('-1', { default: 3, min: -5 })).toBe(-1);
    expect(read('-9', { default: 3, min: -5 })).toBe(3);
  });
});
