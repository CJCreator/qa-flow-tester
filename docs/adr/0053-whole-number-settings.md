# 0053: Whole-Number Settings Use One Parser

Status: Accepted, 2026-11-28 (owner's answers, architecture clean-up).

## Context

- Each setting was read its own way: `Number()`, `parseInt`, `parseFloat`. `12abc` became 12, `1.5` became 1, and `QA_CRAWL_MAX_MINUTES=abc` turned the audit's crawl cap off.

## Decision

- **One parser:** `envInt(env, name, { default, min, max })` in `packages/core/src/env.ts`.
- **The rule:** a plain whole number (spaces around it are ignored; a minus sign only when `min` is below zero), inside `min..max`. Anything else (unset, empty, `12abc`, `1.5`, out of range) gives the default. It never throws.
- **Ranges** (from `docs/CONFIGURATION.md`): `RUNNER_PORT` 1 to 65535; `RUNNER_TEST_WORKERS` 1 to 8; `RUNNER_TRUSTED_PROXY_HOPS` 0 to 5; `RUNNER_RUN_RETENTION_DAYS` 1 to 365; `RUNNER_BETA_RUNS_PER_VISITOR`, `QA_CRAWL_MAX_MINUTES` and `QA_DISCOVERY_MAX_MINUTES` at least 1; `AUDIT_DAILY_LIMIT` at least 1, else no limit.
- **The CI check-up stays strict** (T-356). A bad `QA_MAX_PAGES` (1 to 1000), `QA_CONCURRENCY` (1 to 5), `QA_DELAY_MS` (0 to 2000) or `--test-cap` (1 to 100000) stops it with a message naming the flag. Why: nobody watches a CI run, and quietly using a default would pass a build that was checked with other settings than the ones asked for.

## Consequences

- A typo in a server setting is harmless (the default is used) but silent; `docs/CONFIGURATION.md` says so.
- A new whole-number setting uses `envInt`; the CI command keeps its own refusal.
