# 0054: Same Site Counts the Port

Status: Accepted, 2026-11-28 (owner's answers, architecture clean-up).

## Context

- "Is this address the same site?" had several spellings. The Check-up compared host plus port (`example.com:3000` is not `example.com:8080`). The Website Audit crawl compared the hostname alone, so another port on the same hostname (often a different app) counted as the audited site.
- No earlier ADR states the hostname-only rule for the audit, so none is amended.

## Decision

- **One rule** in `packages/core/src/same-site.ts`: `isSameSite(host, siteHost)` is true when the hosts are identical or one is the other's www twin, **and the ports match**. Any other subdomain (`app.example.com`) is another site.
- Helpers beside it: `withoutWww` (lower-cased, leading `www.` removed) and `wwwTwin` (the other spelling).
- **The audit crawl changed:** another port on the same hostname is no longer treated as the audited site.
- **Different on purpose:** `competitors/discover.ts` compares brands by bare hostname, to drop the audited site's own brand from AI-suggested competitors. That is "same brand", not "same site", and stays.
- Unchanged: the registrable-domain match used by the Domain Allowlist (owner decision 2026-11-19).

## Consequences

- A site that serves pages from a second port must have it on the Domain Allowlist, or those pages are not crawled.
- One place to change the rule.
