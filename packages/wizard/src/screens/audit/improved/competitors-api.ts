import {
  AUDIT_COMPETITOR_API,
  auditPath,
  isRecord,
  type AuditErrorCode,
  type CompetitorCrawlBody,
  type CompetitorDiscoverBody,
  type CompetitorExample,
  type CompetitorsState,
} from '@qa/types/src/browser.js';
import { callAudit, jsonInit, runnerErrorText, type AuditCallResult, type Fetch } from '../audit-call';

/**
 * The competitor calls of the Improved version screen (T-416): read the stored competitors, find 3 similar
 * sites (one AI request), and read the kept ones. Every refusal becomes a plain sentence.
 */
type CompetitorResult = AuditCallResult<CompetitorsState | null, { examples: CompetitorExample[] }>;

/** What a competitors reply holds; `state` is null for a GET with nothing stored yet. */
interface Reply {
  state: CompetitorsState | null;
  examples: CompetitorExample[];
}

export const COMPETITOR_NO_AI_KEY = 'An AI key is needed to find similar sites. Add one in Settings.';

const REFUSALS: Partial<Record<AuditErrorCode, string>> = {
  ERR_NO_AI_KEY: COMPETITOR_NO_AI_KEY,
  ERR_AUDIT_RUNNING: 'This version of the Website Audit is still running. Try again when it has finished.',
  ERR_FORBIDDEN: 'You do not have permission to do this on this Website Audit.',
};

function isState(value: unknown): value is CompetitorsState {
  return isRecord(value) && typeof value.version === 'number' && Array.isArray(value.candidates);
}

function isExample(e: unknown): e is CompetitorExample {
  return (
    isRecord(e) &&
    typeof e.findingId === 'string' &&
    typeof e.host === 'string' &&
    typeof e.urlPath === 'string' &&
    typeof e.text === 'string'
  );
}

async function call(url: string, init: RequestInit, fetchImpl: Fetch, fallback: string): Promise<CompetitorResult> {
  const got = await callAudit<Reply>(
    url,
    init,
    fetchImpl,
    fallback,
    (body) =>
      isRecord(body) && isState(body.competitors)
        ? { state: body.competitors, examples: Array.isArray(body.examples) ? body.examples.filter(isExample) : [] }
        : null,
    REFUSALS,
    {
      // Only a 400 carries a sentence worth showing.
      runnerText: (refusal) => (refusal.status === 400 ? runnerErrorText(refusal) : undefined),
      // A GET with nothing stored yet is not a problem: there are simply no competitors yet.
      onRefusal: ({ status, code }) =>
        status === 404 && init.method === 'GET' && code === 'ERR_AUDIT_NOT_FOUND'
          ? { ok: true, value: { state: null, examples: [] } }
          : null,
    }
  );
  if (!got.ok) return got;
  return got.value.state === null
    ? { ok: true, value: null }
    : { ok: true, value: got.value.state, examples: got.value.examples };
}

export function loadCompetitors(auditId: string, version: number, fetchImpl: Fetch = fetch) {
  const url = `${auditPath(AUDIT_COMPETITOR_API.getCompetitors.path, { id: auditId })}?version=${version}`;
  return call(url, { method: 'GET' }, fetchImpl, 'The competitors could not be loaded. Try again.');
}

export function discoverCompetitors(auditId: string, version: number, fetchImpl: Fetch = fetch) {
  const body: CompetitorDiscoverBody = { version };
  return call(
    auditPath(AUDIT_COMPETITOR_API.discoverCompetitors.path, { id: auditId }),
    jsonInit('POST', body),
    fetchImpl,
    'Similar sites could not be found this time. Try again.'
  );
}

export function crawlCompetitors(auditId: string, version: number, hosts: string[], fetchImpl: Fetch = fetch) {
  const body: CompetitorCrawlBody = { version, hosts };
  return call(
    auditPath(AUDIT_COMPETITOR_API.crawlCompetitors.path, { id: auditId }),
    jsonInit('POST', body),
    fetchImpl,
    'The similar sites could not be read this time. Try again.'
  );
}
