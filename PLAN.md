# Architecture clean-up: progress and task pool

Branch `worktree-entropy-reduction`, based on `c36b837`. Rules: behaviour stays the same unless a row says
otherwise; every merge deletes the old copies in the same round; every merged helper gets a row in
`packages/runner/tests/architecture.test.ts` (ADR 0051). Commits wait for the owner's yes, so each round lists
its files for a separate commit.

Baseline (c36b837): `pnpm test` 5160/5161 (the failure, `config-docs.test.ts`, is fixed in round 0), lint 94
warnings (cap 107), build and typecheck clean, 2 import cycles.

## Done

**Round 0: dead doc links.** `docs/README.md` linked to files deleted in 7367901. Proof: `config-docs.test.ts` 7/7.
Files: `docs/README.md`.

**Round 1: one `isPrivateHost`.** Four copies (`safe-crawler.ts`, `same-site.ts`, `safe-net.ts` as
`isLocalOriginHost`, inline in `browser.ts`) → `core/src/address-class.ts`. Redundant second check in
`runner/src/beta.ts` dropped. Breaks the `live-site` ↔ `safe-crawler` cycle. Proof: 30-case equivalence script
(no differences), host tests 136/136. Files: `core/src/{address-class,browser,live-site,post-deploy-smoke,safe-net,same-site}.ts`,
`core/src/competitive/{safe-crawler,robots}.ts`, `core/src/discovery/discovery-agent.ts`,
`core/src/audit/pipeline/{page-recorder,pipeline}.ts`, `runner/src/beta.ts`, `core/tests/private-host.test.ts`.

**Round 2: guard rails.** `fix-rules` moved from core to `@qa/types` (the wizard no longer reaches into core);
unused `export *` in wizard `lib/translate.ts` removed (last cycle gone); architecture test + ADR 0051. Proof:
architecture test fails on each injected violation, passes clean. Files: `types/src/{fix-rules,index,browser}.ts`,
`types/tests/browser-entry.test.ts`, `core/src/audit/documents/{findings,generate,roadmap,roadmap-document}.ts`,
`core/src/audit/documents/labels/{index,fix-rules-ta}.ts`, `core/src/audit/improve/{fix-options,fix-options-store,index}.ts`,
`core/tests/audit-fix-options.test.ts`, `wizard/src/lib/translate.ts`,
`wizard/src/screens/audit/improved/FixOptionsPanel.tsx`, `runner/tests/architecture.test.ts`, `docs/adr/0051-*`,
`docs/adr/README.md`.

**Round 3: four merges in parallel.**

- Core `concurrency.ts`: one `mapInFlight` (6 worker pools) and one `createLimiter` (`LabQueue`, `createAiLimiter`).
  Files: `core/src/concurrency.ts`, `core/tests/concurrency.test.ts`, `core/src/audit/store/{audit-store,gcs-backend}.ts`,
  `core/src/audit/ai/{page-recommendation,assessment}.ts`, `core/src/plan/ai-planner.ts`,
  `core/src/audit/pipeline/{page-recorder,pipeline,index}.ts`.
- Wizard: one `Fetch` type (was 14), `helper-api` and `share-api` on `callAudit`, one `jsonInit`. Five copies kept
  on purpose (different result shapes). Files: `wizard/src/screens/audit/**` (35), `wizard/src/screens/AccountSignInScreen.tsx`, 4 wizard tests.
- Small: `parseCsp` (checkers), document limits and `parseDailyLimit` (runner), `LAB_CHROMIUM_ARGS` →
  `core/src/audit/lab-browser.ts`. Files: `checkers/src/security-depth.ts`, `runner/src/{checkup,server}.ts`,
  `runner/src/helpers/helper-access.ts`, `core/src/audit/{lab-browser,documents/render-pdf,improve/quality-gate,improve/variants}.ts`.
- Scale rank from `AUDIT_SCALE` (two copied maps). Files: `core/src/audit/ai/ranking.ts`, `core/src/audit/documents/roadmap.ts`.

Proof: independent review found no behaviour change; full `pnpm test` 5179/5179; build, typecheck, lint (94),
format clean.

Dropped after a closer look: a `severityRank` wrapper (`SEVERITY_ORDER.indexOf` already uses one source; a
wrapper would be a shallow layer).

**Round 4: four merges in parallel (behaviour kept).**

- Core `ai/json-answer.ts`: `parseJsonAnswer` out of the planner (5 importers); `context-parser.ts` forwarding
  re-exports deleted (core and runner import `@qa/types` directly). `stripFences` and the competitor array parse
  differ on purpose and stay.
- Core `timing.ts`: one `sleep` (5 copies) and `settleOrGiveUp` (4 close/abandon races); frontier
  `normalizeRoute` renamed `crawlRouteKey` (it clashed with a different `@qa/types` function). Races that reject
  on timeout or wait on Playwright stay where they are.
- Runner: `readRawBody` in `routes/body.ts` replaces 3 hand-written body readers; unused `notFound` and
  `fallbackNotFound` aliases deleted.
- Wizard: plan `Badge` wrapper deleted; `BenchmarkScreen` uses the shared `count`; one `isSerious` (in
  `@qa/types` `problems.ts`, was 4 copies); `SEVERITY_ORDER` replaces two re-declared lists; `lib/storage.ts` for
  the release gates and plan view tab.

**Round 5: owner-approved behaviour changes (2026-11-28).**

- `RUNNER_BETA` accepts `1` or `true` everywhere (`isBetaEnv` in `runner/src/beta.ts`).
- `Retry-After` read the strict way in both places (`page-recorder.ts` uses `navigate.ts` `parseRetryAfter`).
- One `escapeHtml` (`core/src/html-escape.ts`); the preview page now escapes quotes too.
- One `isInside`/`resolveInside` (`core/src/fs-inside.ts`): names like `..notes` are accepted, `..` and `../x`
  refused; the runner shim deleted. URL checks (`hasDotDotSegment`, the screenshot query check) stay stricter on
  purpose.
- Error replies: one `refuse`/`refuseStoreFailure` pair (unknown audit id is 404 everywhere; no raw error text);
  every request 500 is a fixed sentence with the detail in the server log; oversized bodies answer 413 "The
  request is too large." and bad JSON stays 400. `docs/API.md` updated. The wizard reads code and text, not the
  status, so it needed no change.
- A browser that cannot launch fails the audit with a fixed sentence (the launch error, which can hold file paths,
  goes to the server log only). The Word converter's refusals get their own type (`DocxRefusedError`), so the
  sender still sees "not a Word file" or "expands to more than 20 MB", while library errors stay in the log.
- An oversized sign-in request answers 413 "too large" like every other route (a bad body is still a failed
  sign-in). A reply after a body the runner stopped reading (any status) now closes the connection, and a keep-alive client
  (every browser, Node's default agent) otherwise waited forever on its next request.
- Live updates, the status page's last error, Plan updates and comparison jobs: a typed `ERR_` error keeps its
  sentence (sign-in failed, site blocked...); anything else is a fixed sentence, with the detail in the server
  log (`failureText` in `runner/src/session/checkup-run.ts`).
- `CLAUDE.md` and `AGENTS.md` point at this file for open work.

## Round 6: owner's decisions of 2026-11-28

- [x] `runner/src/server.ts` split from 4,492 to about 1,380 lines: route modules (`routes/runs`, `run-control`,
      `sites`, `prechecks`, `ai-keys`, `baselines`, `benchmarks`) and owners of shared state (`access-gate`,
      `beta-gate`, `run-starts`, `run-stream`, `ai-settings`, `run-ai`, `report-review`, `site-settings`).
      `RunnerServer` is the composition root. Three reviewers compared every part of the old file: same
      behaviour. Unused `pumpQueue` and `isAuditOwnerEmail` server methods removed.
- [x] Review fixes: Settings waits for its own read before showing the AI model choice (the shared cache can
      hold a short setup just after a key was saved); Report and Visibility keep a shown report when a
      background refresh fails.
- [x] Wizard data loading on TanStack Query 5.62.0 (`lib/query-client.ts`, `lib/query-keys.ts`): recent runs,
      waiting plans, AI setup, the plan, reports, past check-ups, benchmarks, settings reads. The runner status is
      a cache entry written by the poll and the live stream. Kept: the poll-with-backoff plus stream pair (its
      stale-read guard would be lost in `refetchInterval`), writes as plain calls (each is tied to local notices
      and dialogs), editable drafts as local state.
- [x] Same-site rule counts the port everywhere (`isSameSite`, `wwwTwin`, `withoutWww` in `core/src/same-site.ts`).
      The audit crawl no longer treats another port on the same hostname as the audited site.
      `competitors/discover.ts` compares brands by bare hostname on purpose and stays.
- [x] One env number parser, `envInt` (`core/src/env.ts`): a plain whole number in range, else the default.
      The CI check-up keeps refusing bad `QA_MAX_PAGES`/`QA_CONCURRENCY`/`QA_DELAY_MS` (T-356). Also fixed:
      `QA_CRAWL_MAX_MINUTES=abc` turned the audit's crawl cap off.
- [x] One "not responding" sentence (`wizard/src/lib/not-responding.ts`).
- [x] Benchmark screen dates in day-month-year (`formatWhen`).
- [x] One result shape for the audit-screen API helpers (`AuditCallResult` in `screens/audit/audit-call.ts`).
      Known gap: the "invalid form sends no request" guard now lives in the screen, and the wizard has no DOM
      test setup to drive it; the form check itself is tested.
- Kept on purpose: one shared browser policy slot; email hashes stay separate.

## Found in the live run of 2026-11-30 (already on `main`; not fixed here)

- "Plan with fixed rules now, using no AI requests" still checks the saved AI key: the wizard sends
  `planWithoutAI` but `useAI: true`, so a broken saved key stops the check-up (`run-ai.ts` `prepare`, same
  logic on `main`). The product guide says fixed rules need no key.
- A typed failure sentence the wizard has no pattern for (e.g. "The key was not recognised. Check it in
  Settings") is shown as the generic "Something went wrong" (`plainFailure`).
- A Website Audit's AI notes step waited more than 8 minutes on a provider outage with no overall timeout.
- `DELETE /api/runs/<unknown id>` answers 200 `{ deleted: true }`; the deleted-audit page offers "Try again"
  on a 404.

Fixed from the same run: the 1f change had replaced untyped failures with one sentence before the wizard saw
them, so its explanations (site unreachable, robots.txt, AI key refused, timeout) all fell back to the generic
sentence. One shared classifier, `failureKind` in `@qa/types`, now decides which failures keep their text.

## Left as is, on purpose

- Email hashing: three copies give different hashes because they key different stored data. Merging would
  change stored keys (a data migration), so they stay distinct.
- One browser policy slot shared by concurrent runs (`core/src/browser.ts`): kept (owner, 2026-11-28).
- Large wizard screens (`PlanDocument.tsx`, `ReportScreen.tsx`, `NewCheckupScreen.tsx`): split when next touched.
