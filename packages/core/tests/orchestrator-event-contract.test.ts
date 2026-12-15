/**
 * Contract between core's live events and the wizard (C4). The orchestrator's `OrchestratorEvent` union is what
 * the runner sends on `/api/runner/stream`; the wizard handles events in two switches: `runEventStep`
 * (`run-events.ts`: moves, plan loads) and `reduceFeed` (`translate.ts`: the live feed). Both have a `default`,
 * so a new event type compiles and silently shows "Working on it…". This test reads the sources and fails when
 * core adds an event type that neither switch names. No browser.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';

const root = path.resolve(__dirname, '../../..');
const read = (rel: string) => readFileSync(path.join(root, rel), 'utf8');

/** The `type: '...'` names inside `export type OrchestratorEvent = ...;`, and nowhere else in the file. */
function coreEventTypes(): string[] {
  const src = read('packages/core/src/orchestrator.ts');
  const start = src.indexOf('export type OrchestratorEvent =');
  expect(start, 'OrchestratorEvent union not found in orchestrator.ts').toBeGreaterThanOrEqual(0);
  const end = src.indexOf('\nfunction pathOf', start);
  expect(end, 'end of the OrchestratorEvent union not found').toBeGreaterThan(start);
  const block = src.slice(start, end);
  return [...new Set([...block.matchAll(/\btype:\s*'([A-Z_]+)'/g)].map((m) => m[1]))];
}

/** The `case '...':` labels of every `switch (event.type)` block in a wizard file. */
function wizardCases(rel: string): string[] {
  const src = read(rel);
  const out = new Set<string>();
  let from = 0;
  for (;;) {
    const at = src.indexOf('switch (event.type)', from);
    if (at < 0) break;
    // The switch body: from its opening brace to the matching closing one.
    const open = src.indexOf('{', at);
    let depth = 0;
    let close = open;
    for (let i = open; i < src.length; i++) {
      if (src[i] === '{') depth++;
      else if (src[i] === '}' && --depth === 0) {
        close = i;
        break;
      }
    }
    for (const m of src.slice(open, close).matchAll(/case\s+'([A-Za-z_]+)'\s*:/g)) out.add(m[1]);
    from = close;
  }
  return [...out];
}

describe('core OrchestratorEvent types are all handled by the wizard (C4)', () => {
  const core = coreEventTypes();
  const feed = wizardCases('packages/wizard/src/lib/translate.ts');
  const step = wizardCases('packages/wizard/src/lib/run-events.ts');
  const handled = new Set([...feed, ...step]);

  it('the parse finds the union and both switches (a broken regex fails here, not silently)', () => {
    expect(core.length).toBeGreaterThan(0);
    expect(feed.length).toBeGreaterThan(0);
    expect(step.length).toBeGreaterThan(0);
    // The union as of 2026-12-14. When core adds one, add it here and handle it in the wizard.
    expect(core.sort()).toEqual(
      [
        'FINDINGS_UPDATED',
        'PLAN_READY',
        'PREFLIGHT_STARTED',
        'RUN_COMPLETED',
        'RUN_STARTED',
        'STEP_COMPLETED',
        'STEP_STARTED',
        'TESTING_STARTED',
        'TEST_POINT_STARTED',
      ].sort()
    );
  });

  it('every event type in the union has its own case in runEventStep or reduceFeed', () => {
    const missing = core.filter((t) => !handled.has(t));
    expect(missing, `wizard has no case for: ${missing.join(', ')}`).toEqual([]);
  });
});
