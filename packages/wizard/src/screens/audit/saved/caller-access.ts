/**
 * Is the caller a signed-in Helper (ADR 0037)? `GET /api/runner/status` answers `helper: true` for a Helper
 * without the access key. Kept apart from helper-api.ts so the owner's screens can ask without importing the
 * Helper screens' module; helper-api.ts re-exports it. Any failure answers false: the owner screens then show
 * every action and the runner still refuses what a Helper may not do.
 */

import { isRecord } from '@qa/types/src/browser.js';
import { callAudit, type Fetch } from '../audit-call';

export async function loadCallerIsHelper(fetchImpl: Fetch = fetch): Promise<boolean> {
  const got = await callAudit(
    '/api/runner/status',
    { credentials: 'same-origin' },
    fetchImpl,
    '',
    (body) => (isRecord(body) && body.helper === true ? true : null),
    {}
  );
  return got.ok;
}
