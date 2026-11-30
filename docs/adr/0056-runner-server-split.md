# 0056: The Runner Server Is a Composition Root

Status: Accepted, 2026-11-28 (owner's answers, architecture clean-up).

## Context

- `runner/src/server.ts` was 4,492 lines: request order, gates, every inline route and the state they shared, in one class.

## Decision

- **`RunnerServer` (`server.ts`, about 1,380 lines) is the composition root.** It builds each module with only what it needs, owns the `http.Server` and the request order (health, host and origin check, route table, access gate, beta gate, inline routes, wizard).
- **Route modules** in `routes/`, each `create…Routes(deps)`: `runs`, `run-control`, `sites`, `prechecks`, `ai-keys`, `baselines`, `benchmarks`. Shared types in `inline-common.ts`.
- **One owner per piece of shared state:** `access-gate.ts` (Host, Origin, key, cookie, Helper and owner checks), `beta-gate.ts` (shared-copy limits and closed routes), `run-starts.ts` (the start in flight and the waiting line), `run-stream.ts` (replay log and live streams), `ai-settings.ts` (provider, models, keys), `run-ai.ts` (the AI a run uses and its request budget), `report-review.ts` (review and edits of a finished report), `site-settings.ts` (saved sign-ins, default screen sizes).
- **Inline paths stay behind the access gate.** Moving a path into the route table (ADR 0037) needs an access level and a beta policy; moving it into a module does not change who can reach it. Keeping the two steps apart means no path changes its access by accident.
- Unused `pumpQueue` and `isAuditOwnerEmail` methods were removed.

## Consequences

- Three reviewers compared every part of the old file with the new modules: same behaviour.
- Each piece of state has one file to read.
