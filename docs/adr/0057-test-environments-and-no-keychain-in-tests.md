# 0057: Test Environments, Coverage Report, and No Keychain in Tests

Status: Accepted, 2026-12-14 (owner's answers, test hardening wave 2).

## Context

- Runner tests built a `RunnerServer` without a key store. The server then read the developer's OS keychain, so a saved AI key made a test call a real provider. `audit-documents-flow` ("no outbound request") failed on the owner's machine and passed on CI, which has no keychain.
- The wizard tests ran in the Node environment with no DOM. They could render, but not click, so approve and stop were only tested by reading source text.
- No coverage number was produced, so no change could be measured.

## Decision

- **Runner tests never read the OS keychain or `.qa-keys.json`.** Every `RunnerServer` and `KeyResolver` built in a test gets `testKeyResolver()` (`packages/runner/tests/helpers/test-key-store.ts`): an empty in-memory store under a new temp folder. A test that needs an AI key puts a fake key in `MemorySecretStore` on purpose.
- **`no-keychain-in-tests.test.ts` enforces it.** It fails when a test under `packages/*/tests` builds a `RunnerServer` or `KeyResolver` without a store. The CLI tests, which start the runner as a child process, are on a short allowlist with a reason.
- **Wizard DOM tests use happy-dom.** A wizard test file that needs a DOM starts with `// @vitest-environment happy-dom` and runs in the `unit` project. The new dependency is `happy-dom` (exact version in `package.json`). `@testing-library/react` is not used; tests render with `react-dom/client` and `act`.
- **Coverage is reported, not gated.** `pnpm test:coverage` runs the unit tier with `@vitest/coverage-v8` (pinned to vitest's version) over `packages/*/src` only. Output goes to `coverage/`, which git ignores. No threshold yet; a threshold needs a later decision.

## Consequences

- A local run and CI now test the same thing: no AI key is read by a test.
- Adding a runner test that builds a server without a store fails the suite, on purpose.
- Happy-dom is a new dev dependency; it runs only in the wizard test files that opt in.
- A coverage threshold is deliberately left out until the gap list is closed.
