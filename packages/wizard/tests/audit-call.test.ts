import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { callAudit, isAuditErrorCode, type CallOptions } from '../src/screens/audit/audit-call';
import { NOT_RESPONDING } from '../src/lib/not-responding';

const AUDIT = resolve(__dirname, '../src/screens/audit');

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? files(p) : /\.tsx?$/.test(name) ? [p] : [];
  });
}

describe('shared Website Audit API helpers', () => {
  it('knows a runner code from other text', () => {
    expect(isAuditErrorCode('ERR_AUDIT_NOT_FOUND')).toBe(true);
    expect(isAuditErrorCode('nope')).toBe(false);
    expect(isAuditErrorCode(404)).toBe(false);
  });
  it('does not mention a terminal: the hosted copy has none', () => {
    expect(NOT_RESPONDING).toMatch(/isn’t responding/);
    expect(NOT_RESPONDING).not.toMatch(/terminal/);
  });
  it('is declared once', () => {
    const declaring = files(AUDIT).filter((f) =>
      /const (NOT_ANSWERING|NOT_RESPONDING)\s*=/.test(readFileSync(f, 'utf8'))
    );
    expect(declaring).toEqual([]);
    const checks = files(AUDIT).filter((f) => /function isAuditErrorCode/.test(readFileSync(f, 'utf8')));
    expect(checks).toHaveLength(1);
  });
  it('has one result shape: no helper declares its own outcome type', () => {
    const own = files(AUDIT).filter((f) =>
      /type \w*(Outcome|Result)\b[^=\n]*=\s*(\|\s*)?\{\s*ok: (true|false)/.test(readFileSync(f, 'utf8'))
    );
    expect(own).toEqual([]);
  });
});

describe('callAudit: the special cases of the one result shape', () => {
  const answer = (status: number, body: unknown) => async () =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const refusals = { ERR_FORBIDDEN: 'Own sentence.' } as const;

  it('lets a hook add typed extras to a refusal, and turn a refusal into a success', async () => {
    const hooks: CallOptions<string, { errors: Record<string, string> }> = {
      onRefusal: ({ status, body }) =>
        status === 404
          ? { ok: true as const, value: 'empty' }
          : { ok: false as const, message: 'Fix the fields.', errors: body.fields as Record<string, string> },
    };
    const fields = await callAudit('/x', {}, answer(400, { fields: { a: 'Bad.' } }), 'fb', () => 'v', refusals, hooks);
    expect(fields).toEqual({ ok: false, message: 'Fix the fields.', errors: { a: 'Bad.' } });
    expect(await callAudit('/x', {}, answer(404, {}), 'fb', () => 'v', refusals, hooks)).toEqual({
      ok: true,
      value: 'empty',
    });
  });

  it('orders the messages as asked: own sentence first by default, the runner first on request, never on false', async () => {
    const refused = answer(403, { error: ' Runner says. ', code: 'ERR_FORBIDDEN' });
    expect(await callAudit('/x', {}, refused, 'fb', () => 'v', refusals)).toMatchObject({ message: 'Own sentence.' });
    const plain = answer(500, { error: ' Runner says. ' });
    expect(await callAudit('/x', {}, plain, 'fb', () => 'v', refusals)).toEqual({ ok: false, message: 'Runner says.' });
    expect(await callAudit('/x', {}, refused, 'fb', () => 'v', refusals, { runnerError: 'first' })).toMatchObject({
      message: 'Runner says.',
    });
    expect(await callAudit('/x', {}, plain, 'fb', () => 'v', refusals, { runnerError: false })).toEqual({
      ok: false,
      message: 'fb',
    });
    expect(await callAudit('/x', {}, answer(200, {}), 'fb', () => null, refusals, { unreadable: 'odd' })).toEqual({
      ok: false,
      message: 'odd',
    });
  });
});
