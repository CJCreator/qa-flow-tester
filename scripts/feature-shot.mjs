// Captures a full-page PNG screenshot of one Wizard screen at a given viewport width.
// Usage: node scripts/feature-shot.mjs <route> <width> [height]
// Example: node scripts/feature-shot.mjs /check 360
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_PORT = 3592;
const DEFAULT_HEIGHT = 800;
const READY_POLL_MS = 500;
const READY_MAX_POLLS = 600;
const SHUTDOWN_WAIT_MS = 3000;

function parseArgs(argv) {
  const [routeArg, widthArg, heightArg, ...extra] = argv;
  if (!routeArg || !widthArg || extra.length > 0) {
    throw new Error('Pass a route, a width, and an optional height (for example: /check 360).');
  }
  const route = routeArg.startsWith('/') ? routeArg : `/${routeArg}`;
  const width = Number(widthArg);
  if (!Number.isInteger(width) || width <= 0) {
    throw new Error(`Width must be a positive whole number, got "${widthArg}".`);
  }
  const height = heightArg === undefined ? DEFAULT_HEIGHT : Number(heightArg);
  if (!Number.isInteger(height) || height <= 0) {
    throw new Error(`Height must be a positive whole number, got "${heightArg}".`);
  }
  return { route, width, height };
}

function slugForRoute(route) {
  const pathname = route.split(/[?#]/, 1)[0];
  const slug = pathname
    .replace(/^\/+|\/+$/g, '')
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'root';
}

function loadChromium(root) {
  const require = createRequire(path.join(root, 'packages/core/package.json'));
  return require('playwright').chromium;
}

async function waitForApp(base, tool) {
  for (let i = 0; i < READY_MAX_POLLS && tool.exitCode === null; i++) {
    try {
      const res = await fetch(`${base}/`);
      if (res.status === 200) {
        const body = await res.text();
        if (body.includes('id="root"')) return;
      }
    } catch {
      // Server is still starting or building.
    }
    await new Promise((r) => setTimeout(r, READY_POLL_MS));
  }
  throw new Error('The QA Tool did not become ready with GET / returning id="root".');
}

async function stopApp(tool, scratch) {
  if (tool && tool.exitCode === null) {
    tool.kill();
    await Promise.race([once(tool, 'exit').catch(() => {}), new Promise((r) => setTimeout(r, SHUTDOWN_WAIT_MS))]);
    if (tool.exitCode === null) tool.kill('SIGKILL');
  }
  try {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // Best-effort scratch cleanup.
  }
}

function oneSentence(err) {
  const raw = err instanceof Error ? err.message : String(err);
  const flat = raw.replace(/\s+/g, ' ').trim();
  if (!flat) return 'Screenshot capture failed.';
  return /[.!?]$/.test(flat) ? flat : `${flat}.`;
}

async function main() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const { route, width, height } = parseArgs(process.argv.slice(2));
  const port = Number(process.env.FEATURE_SHOT_PORT || DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`FEATURE_SHOT_PORT must be between 1 and 65535, got "${process.env.FEATURE_SHOT_PORT}".`);
  }

  const base = `http://localhost:${port}`;
  const outPath = path.resolve(root, '.qa-evidence', `${slugForRoute(route)}-${width}.png`);
  const scratch = mkdtempSync(path.join(os.tmpdir(), 'qa-feature-shot-'));
  const env = {
    ...process.env,
    SKIP_BROWSER_CHECK: '1',
    RUNNER_PORT: String(port),
    RUNNER_DATA_DIR: path.join(scratch, 'data'),
    RUNNER_OUTPUT_DIR: path.join(scratch, 'report'),
  };

  const tool = spawn(process.execPath, [path.join(root, 'scripts/start.mjs'), '--no-open'], {
    cwd: root,
    env,
    stdio: 'ignore',
  });

  let browser;
  try {
    await waitForApp(base, tool);
    const chromium = loadChromium(root);
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width, height } });
    await page.goto(`${base}${route}`, { waitUntil: 'networkidle' });
    mkdirSync(path.dirname(outPath), { recursive: true });
    await page.screenshot({ path: outPath, fullPage: true });
    const { size } = statSync(outPath);
    if (size <= 0) throw new Error(`Saved screenshot is empty at ${outPath}.`);
    console.log(`${outPath} (${size} bytes)`);
  } finally {
    if (browser) await browser.close().catch(() => {});
    await stopApp(tool, scratch);
  }
}

try {
  await main();
} catch (err) {
  console.error(oneSentence(err));
  process.exitCode = 1;
}
