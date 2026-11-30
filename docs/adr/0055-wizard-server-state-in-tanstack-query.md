# 0055: Wizard Server State in TanStack Query

Status: Accepted, 2026-11-28 (owner's answers, architecture clean-up).

## Context

- Every screen loaded its data by hand: a request, a loading flag, an error flag, a copy in local state. The same data (runner status, recent runs, AI setup) was fetched and held in several places. `AGENTS.md` already says: server state via TanStack Query.

## Decision

- **TanStack Query 5.62.0**, one client in `wizard/src/lib/query-client.ts`. Defaults: **no retry** and **no refetch on window focus or reconnect**. Why: the hand-written loading did neither, and each screen has its own Retry button. Cache writes reach the screen in the same turn (`queueMicrotask` scheduler), so a new address never shows beside the old status.
- **All keys in `lib/query-keys.ts`.**
- **Moved to queries:** recent runs, waiting plans, AI setup and usage, the plan, reports, Past check-ups, benchmarks, schedules, sites, visual baselines, Settings reads. The runner status is a cache entry written by the poll and the live stream.
- **Stays outside on purpose:** the poll-with-backoff plus live-stream pair (its stale-read guard would be lost inside `refetchInterval`); writes, which are plain calls tied to local notices and dialogs; editable drafts, which are local state.
- **Audit screens:** every Website Audit request helper returns `AuditCallResult` (`screens/audit/audit-call.ts`): the value, or one sentence plus the code. The Check-up screens and the audit screens share one no-answer sentence, `NOT_RESPONDING` (`lib/not-responding.ts`).

## Consequences

- Review fixes that came with it: Settings waits for its own read before showing the AI model choice; Report and Visibility keep a shown report when a background refresh fails.
- Known gap: the "invalid form sends no request" guard now lives in the screen, and the wizard has no DOM test setup to drive it. The form check itself is tested.
- Nothing here is visible to people, except the single not-responding sentence.
