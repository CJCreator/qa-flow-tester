import { configDefaults } from 'vitest/config';
import { sharedTest, sharedResolve } from './vitest.shared';

// Two tiers. Every test file belongs to exactly one project.
//   unit    : no Chromium, no external network. A loopback server on a port the OS picks is allowed (a
//             RunnerServer, or an http.createServer stub). `pnpm test` and PR CI run only this.
//   browser : launches Chromium (directly, or through the Spider, a discovery agent, the orchestrator or the
//             runner's CLI). `pnpm test:browser`; nightly only, never on PRs.
// `pnpm test:all` runs both. Checked on 2026-11-03 by running `--project unit` with PLAYWRIGHT_BROWSERS_PATH
// set to an empty folder: no unit file tried to launch Chromium.
// Checked on 2026-11-12 with an empty PLAYWRIGHT_BROWSERS_PATH: the runner files not listed below run in unit.
// A new test file lands in `unit` by default. Add it here when it launches Chromium.
const BROWSER_TESTS: Record<string, string[]> = {
  checkers: [
    'aeo-geo-dom',
    'alt-text-quality',
    'design-ux-checkers',
    'keyboard-a11y',
    'marketing-heuristics',
    'performance',
    'refusal-rule',
    'security',
  ],
  core: [
    'browser-guard',
    'browser-restart',
    'egress-proxy-browser',
    'element-inventory',
    'finding-groups',
    'form-selectors',
    'multi-browser-network',
    'orchestrator-run-paths',
    'role-selector-exact',
    // Safety Filter and Domain Allowlist (T-421 to T-428): Check-up runs and Spider crawls on routed pages.
    'safety-click-gate',
    'safety-spider-click',
    'safety-submit-guard',
    'safety-offsite-click',
    'safety-host-allowlist',
    'safety-popups',
    'safety-delete-probe',
    'safety-get-side-effects',
    'small-fixes',
    'visual-capture',
    // Website audit (REQ-033, REQ-048...): each launches Chromium through `playwright` or the Spider.
    'audit-crawl-browser',
    'audit-doc-pdf',
    'audit-phone-layout',
    'audit-variant-axe',
  ],
  runner: [
    // Website audit: these launch Chromium (PDF export, or a page driven by the runner).
    'audit-documents-flow',
    'audit-flow-browser',
    'audit-preview-browser',
    'checkup-e2e-browser',
    // Plan Review end to end: a Check-up parked at Plan Review, then approved over HTTP.
    'plan-approve-browser',
  ],
  wizard: ['landing-audit-browser'],
};

const browserFiles = Object.entries(BROWSER_TESTS).flatMap(([pkg, names]) =>
  names.map((name) => `packages/${pkg}/tests/${name}.test.ts`)
);

// Read by vitest.config.ts (`test.projects`). Plain array: vitest 4 no longer has defineWorkspace.
export const projects = [
  {
    resolve: sharedResolve,
    test: {
      ...sharedTest,
      name: 'unit',
      include: ['packages/*/tests/**/*.test.{ts,tsx}'],
      exclude: [...configDefaults.exclude, ...browserFiles],
    },
  },
  {
    resolve: sharedResolve,
    test: {
      ...sharedTest,
      name: 'browser',
      include: browserFiles,
    },
  },
];
