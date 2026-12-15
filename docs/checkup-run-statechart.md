# Check-up Run Lifecycle Statechart

States and transitions for a Check-up run across `DefaultRunSlot`, `createCheckupRun`, and the Plan / run-control routes.

```mermaid
stateDiagram-v2
    state "awaiting-review" as awaiting_review

    [*] --> idle

    idle --> scanning: start Check-up
    idle --> awaiting_review: load or unpark Waiting Plan
    idle --> idle: stop (no-op)

    scanning --> awaiting_review: discovery complete (skipReview false)
    scanning --> testing: discovery complete (auto-run or spec)
    scanning --> done: safe-public scan complete
    scanning --> failed: scan error
    scanning --> idle: stop

    awaiting_review --> testing: approve Plan
    awaiting_review --> scanning: new Check-up (park or replace Plan)
    awaiting_review --> awaiting_review: stop (without discard)
    awaiting_review --> idle: stop (discard)

    testing --> done: tests complete
    testing --> awaiting_review: stop or execution error (Plan kept)
    testing --> idle: stop (no Plan kept)
    testing --> failed: execution error (no Plan kept)

    done --> scanning: start Check-up
    done --> awaiting_review: unpark Waiting Plan
    done --> done: stop (no-op)

    failed --> scanning: start Check-up
    failed --> awaiting_review: unpark Waiting Plan
    failed --> failed: stop (no-op)
```

> **Note on `RunSlot` exclusion (`DefaultRunSlot`):** A Website Audit or Competitive Benchmark may acquire the shared `RunSlot` only when no Check-up is active (`isRunning === false`), leaving the Check-up's `phase`, `runId`, and `generation` untouched while blocking any Check-up `begin` or `waitingPlans` resume until `DefaultRunSlot.release` frees it (`packages/runner/src/session/run-slot.ts`).

## Transitions by Source File and Function

- `[*] -> idle`: `packages/runner/src/session/run-slot.ts` — `DefaultRunSlot` (initial `_phase = 'idle'`, `_isRunning = false`)
- `idle -> scanning`: `packages/runner/src/session/checkup-run.ts` — `startRun` (via `DefaultRunSlot.begin` in `packages/runner/src/session/run-slot.ts` and HTTP `handleTriggerRun` / `startRunFromRequest` in `packages/runner/src/routes/run-control.ts`)
- `idle -> awaiting-review`: `packages/runner/src/routes/plan.ts` — `ensurePlanLoaded` (saved Plan on disk) and `waitingPlans` (unparking a Waiting Plan)
- `idle -> idle`: `packages/runner/src/session/checkup-run.ts` — `stopRun` (returns `{ aborted: false }` when `!session.run.isRunning`)
- `scanning -> awaiting-review`: `packages/runner/src/session/checkup-run.ts` — `executeRun` (saves Plan and emits `PLAN_READY` when `skipReview === false` or `testAgain` requires review)
- `scanning -> testing`: `packages/runner/src/session/checkup-run.ts` — `executeRun` calling `executeTesting` (direct `specTestCases`, no-AI fallback, `skipReview !== false`, or `testAgain` with `nothingNew`)
- `scanning -> done`: `packages/runner/src/session/checkup-run.ts` — `executeRun` (`mode === 'safe-public'` succeeds)
- `scanning -> failed`: `packages/runner/src/session/checkup-run.ts` — `executeRun` and `startRun` `.catch` (non-abort error while generation matches)
- `scanning -> idle`: `packages/runner/src/session/checkup-run.ts` — `stopRun` (called from `handleAbortRun` in `packages/runner/src/routes/run-control.ts`)
- `awaiting-review -> testing`: `packages/runner/src/routes/plan.ts` — `approvePlan` / `approveOnce` invoking `onApproved` (`packages/runner/src/server.ts`) -> `packages/runner/src/session/checkup-run.ts` — `executeTesting`
- `awaiting-review -> scanning`: `packages/runner/src/session/checkup-run.ts` — `startRun` (parks another host's Waiting Plan or replaces the same host's Plan when `replacePlan` is set, then calls `DefaultRunSlot.begin` in `packages/runner/src/session/run-slot.ts`)
- `awaiting-review -> awaiting-review`: `packages/runner/src/session/checkup-run.ts` — `stopRun` (without `discard: true`, keeps the Waiting Plan and returns `{ aborted: false, planKept: true }`)
- `awaiting-review -> idle`: `packages/runner/src/session/checkup-run.ts` — `stopRun` (with `discard: true`, clears Plan and secrets)
- `testing -> done`: `packages/runner/src/session/checkup-run.ts` — `executeTesting` (keeps report, clears active Plan, cleans secrets, sets phase `'done'`)
- `testing -> awaiting-review`: `packages/runner/src/session/checkup-run.ts` — `stopRun` (`planKept === true` saves Waiting Plan) and `executeTesting` `catch` (on non-abort error when `context.draft` exists)
- `testing -> idle`: `packages/runner/src/session/checkup-run.ts` — `stopRun` (`planKept === false` when no draft Plan matches `runId`)
- `testing -> failed`: `packages/runner/src/session/checkup-run.ts` — `executeTesting` `catch` rethrowing into `startRun` `.catch`, or `packages/runner/src/server.ts` — `onApproved` `.catch`
- `done / failed -> scanning`: `packages/runner/src/session/checkup-run.ts` — `startRun` -> `DefaultRunSlot.begin` (`packages/runner/src/session/run-slot.ts`)
- `done / failed -> awaiting-review`: `packages/runner/src/routes/plan.ts` — `waitingPlans` (unparks a Waiting Plan and calls `DefaultRunSlot.begin` + `setPhase('awaiting-review')`)
- `done / failed -> done / failed`: `packages/runner/src/session/checkup-run.ts` — `stopRun` (idempotent no-op returning `{ aborted: false }`)
- `* -> idle` (slot reset): `packages/runner/src/session/run-slot.ts` — `DefaultRunSlot.release` (resets Check-up slot when no `_other` holds it)
