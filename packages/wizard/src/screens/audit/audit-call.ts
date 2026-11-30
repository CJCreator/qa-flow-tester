import { AUDIT_ERROR_CODES, isRecord, type AuditErrorCode } from '@qa/types/src/browser.js';

import { NOT_RESPONDING } from '../../lib/not-responding';

/** The `fetch` a screen's request functions take, so a test can hand in a fake. */
export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** True for a code the runner's Website Audit routes can return. */
export function isAuditErrorCode(value: unknown): value is AuditErrorCode {
  return typeof value === 'string' && (AUDIT_ERROR_CODES as readonly string[]).includes(value);
}

/** `path` with the defined `query` values appended as a query string; undefined values are left out. */
export function withQuery(path: string, query: Record<string, string | number | undefined>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) if (value !== undefined) params.set(key, String(value));
  const text = params.toString();
  return text === '' ? path : `${path}?${text}`;
}

/** A request init that sends `body` as JSON with `method`. */
export function jsonInit(method: string, body: unknown): RequestInit {
  return { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}

/**
 * What every Website Audit request gives a screen: the accepted value, or one sentence to show (and the code).
 * `X` types the few extras a result can carry (field errors, copied phrases, examples); each is optional.
 */
export type AuditCallResult<T, X extends object = Record<never, never>> =
  ({ ok: true; value: T } & Partial<X>) | ({ ok: false; message: string; code?: AuditErrorCode } & Partial<X>);

/** A refusal (a non-2xx answer), as `callAudit` reads it. */
export interface Refusal {
  status: number;
  code: AuditErrorCode | undefined;
  /** The JSON body, or an empty object when it was not JSON. */
  body: Record<string, unknown>;
}

/** The runner's own sentence in a refusal: its `error`, trimmed, when it has one. */
export function runnerErrorText(refusal: Refusal): string | undefined {
  const { error } = refusal.body;
  return typeof error === 'string' && error.trim() !== '' ? error.trim() : undefined;
}

export interface CallOptions<T, X extends object = Record<never, never>> {
  /**
   * Where the runner's own sentence ranks among a refusal's messages. `true` (default): after the screen's sentence
   * for the code, before `fallback`. `'first'`: before the screen's sentence. `false`: never shown.
   */
  runnerError?: boolean | 'first';
  /** Reads the runner's sentence from a refusal; default `runnerErrorText`. */
  runnerText?: (refusal: Refusal) => string | undefined;
  /** The sentence when a 2xx body is not the reply the screen expects; default `fallback`. */
  unreadable?: string;
  /** Looks at a refusal before anything else. A result it returns is used as is; null carries on. */
  onRefusal?: (refusal: Refusal) => AuditCallResult<T, X> | null;
}

/**
 * One Website Audit request. No answer gives NOT_RESPONDING; a 2xx body `accept` refuses gives `fallback`; a refusal
 * gives the screen's own sentence for its code from `refusals`, else the runner's error text, else `fallback`
 * (`options` changes that order or adds extras).
 */
export async function callAudit<T, X extends object = Record<never, never>>(
  url: string,
  init: RequestInit,
  fetchImpl: Fetch,
  fallback: string,
  accept: (body: unknown) => T | null,
  refusals: Partial<Record<AuditErrorCode, string>>,
  options: CallOptions<T, X> = {}
): Promise<AuditCallResult<T, X>> {
  let res: Response;
  try {
    res = await fetchImpl(url, init);
  } catch {
    return { ok: false, message: NOT_RESPONDING };
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    body = undefined;
  }
  if (res.ok) {
    const value = accept(body);
    return value === null ? { ok: false, message: options.unreadable ?? fallback } : { ok: true, value };
  }
  const refusal = isRecord(body) ? body : {};
  const code = isAuditErrorCode(refusal.code) ? refusal.code : undefined;
  const seen: Refusal = { status: res.status, code, body: refusal };
  const handled = options.onRefusal?.(seen);
  if (handled) return handled;
  const own = code ? refusals[code] : undefined;
  const { runnerError = true, runnerText = runnerErrorText } = options;
  const said = runnerError ? runnerText(seen) : undefined;
  const message = runnerError === 'first' ? (said ?? own ?? fallback) : (own ?? said ?? fallback);
  return code ? { ok: false, message, code } : { ok: false, message };
}
