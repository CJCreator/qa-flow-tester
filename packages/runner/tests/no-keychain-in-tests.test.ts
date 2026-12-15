/**
 * Tests never read the developer's OS keychain. A RunnerServer built without a keyResolver, or a KeyResolver
 * built without a store, falls back to the real keychain, so a saved AI key would make tests call a real
 * provider (and pass or fail by machine). This reads every test file's source and fails on such a construction.
 *
 * Fix a failure by injecting `testKeyResolver()` from `helpers/test-key-store.ts`, or by passing an in-memory
 * store as the KeyResolver's second argument. A beta copy (`beta: true`) uses its own per-session key resolver,
 * never the keychain, so it needs none. Tests that start the runner as a child process (cli-bind-host,
 * cli-unhandled-rejection) have no construction in their text: the started CLI only answers /healthz and
 * /api/runner/status and is stopped long before the scheduler's first tick, so it never resolves a key.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(__dirname, '../../..');

/** Constructions allowed to use the default store, each with the reason it never reads the keychain. */
const ALLOWED: ReadonlyArray<{ file: string; call: string; reason: string }> = [
  {
    file: 'packages/core/tests/ai-provider.test.ts',
    call: 'new KeyResolver(tmpDir)',
    reason: 'resolveKey is called with an explicit key, which is returned before any store is read',
  },
];

interface Construction {
  file: string;
  line: number;
  call: string;
}

function* testFiles(dir: string): Generator<string> {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') yield* testFiles(full);
    } else if (entry.name.endsWith('.test.ts')) yield full;
  }
}

/** The text between a call's parentheses, matched by depth. */
function argsAt(source: string, open: number): string {
  let depth = 1;
  let i = open;
  while (depth > 0 && i < source.length) {
    if (source[i] === '(') depth++;
    else if (source[i] === ')') depth--;
    i++;
  }
  return source.slice(open, i - 1);
}

/** Top-level arguments of a call, split on commas outside brackets. */
function topLevelArgs(args: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (const ch of args) {
    if ('([{'.includes(ch)) depth++;
    else if (')]}'.includes(ch)) depth--;
    if (ch === ',' && depth === 0) {
      parts.push(current.trim());
      current = '';
    } else current += ch;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

/** Every construction in one file's source that would fall back to the OS keychain. */
function keychainConstructions(file: string, source: string): Construction[] {
  const found: Construction[] = [];
  const at = (index: number, call: string) =>
    found.push({ file, line: source.slice(0, index).split('\n').length, call: call.replace(/\s+/g, ' ') });

  for (const m of source.matchAll(/new RunnerServer\(/g)) {
    const args = argsAt(source, m.index! + m[0].length);
    if (/\bkeyResolver\b/.test(args) || /\bbeta\s*:\s*true\b/.test(args)) continue;
    at(m.index!, `new RunnerServer(${args})`);
  }
  for (const m of source.matchAll(/new (\w*KeyResolver)\(/g)) {
    if (m[1] === 'SessionKeyResolver') continue;
    const args = argsAt(source, m.index! + m[0].length);
    const store = topLevelArgs(args)[1];
    if (store && store !== 'undefined') continue;
    at(m.index!, `new ${m[1]}(${args})`);
  }
  return found;
}

function scanRepo(): { scanned: number; offending: Construction[] } {
  let scanned = 0;
  const offending: Construction[] = [];
  for (const pkg of fs.readdirSync(path.join(ROOT, 'packages'))) {
    const tests = path.join(ROOT, 'packages', pkg, 'tests');
    if (!fs.existsSync(tests)) continue;
    for (const full of testFiles(tests)) {
      if (full === __filename) continue; // its own samples are built to be found
      scanned++;
      const rel = path.relative(ROOT, full).split(path.sep).join('/');
      offending.push(...keychainConstructions(rel, fs.readFileSync(full, 'utf8')));
    }
  }
  return { scanned, offending };
}

describe('tests never read the OS keychain', () => {
  it('finds the constructions it is looking for', () => {
    const sample = [
      'new RunnerServer({ port, dataDir })',
      'new RunnerServer({ port, keyResolver: testKeyResolver() })',
      'new RunnerServer({ port, beta: true })',
      'new RunnerServer({ port, beta: false })',
      'new KeyResolver(dir)',
      'new KeyResolver(dir, undefined, { keyDir })',
      'new KeyResolver(dir, store)',
      'new NoKeysResolver(dir, new MemorySecretStore(), { keyDir })',
    ].join('\n');
    expect(keychainConstructions('sample.test.ts', sample).map((c) => c.line)).toEqual([1, 4, 5, 6]);
  });

  it('every RunnerServer gets a key resolver and every KeyResolver a store', () => {
    const { scanned, offending } = scanRepo();
    expect(scanned).toBeGreaterThan(100);
    const allowed = (c: Construction) => ALLOWED.some((a) => a.file === c.file && a.call === c.call);
    const report = offending.filter((c) => !allowed(c)).map((c) => `${c.file}:${c.line} ${c.call.slice(0, 120)}`);
    expect(report).toEqual([]);
  });

  it('every allowlist entry still matches a construction', () => {
    const { offending } = scanRepo();
    const stale = ALLOWED.filter((a) => !offending.some((c) => c.file === a.file && c.call === a.call));
    expect(stale).toEqual([]);
  });
});
