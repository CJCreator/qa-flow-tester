import { RunnerServer, redactedMessage } from './server.js';
import { defaultUiApps } from './ui-static.js';
import { isLoopbackBindHost } from './bind-host.js';
import { createShutdown } from './shutdown.js';
import { isBetaEnv } from './beta.js';
import { envInt, MAX_STEP_TIMEOUT_MS } from '@qa/core';

// Render and Cloud Run say which port to listen on with PORT (Cloud Run sets K_SERVICE). It is only trusted there,
// so a PORT set in someone's shell can't move a local runner.
const hostedPort = (process.env.RENDER || process.env.K_SERVICE) && process.env.PORT;
const port = envInt({ PORT: hostedPort || process.env.RUNNER_PORT }, 'PORT', { default: 3001, min: 1, max: 65535 });
const host = process.env.RUNNER_HOST || 'localhost';
const outputDir = process.env.RUNNER_OUTPUT_DIR || undefined;
const dataDir = process.env.RUNNER_DATA_DIR || undefined;
const localhostAlias = process.env.RUNNER_LOCALHOST_ALIAS || undefined;
// On Render the service's own public address is allowed without setting it by hand.
const originList = [process.env.RUNNER_ALLOWED_ORIGINS, process.env.RENDER_EXTERNAL_URL].filter(Boolean).join(',');
const allowedOrigins = originList
  ? originList
      .split(',')
      .map((o) => {
        const clean = o.replace(/\u001b\[[0-9;]*[a-zA-Z]|\u001b\].*?\u0007/g, '').trim();
        try {
          return new URL(clean).origin;
        } catch {
          return clean;
        }
      })
      .filter(Boolean)
  : undefined;
const accessToken = process.env.RUNNER_ACCESS_TOKEN?.trim() || undefined;
const beta = isBetaEnv();
// Unset or invalid: undefined, and the orchestrator uses its own default.
const stepTimeoutMs = envInt(process.env, 'RUNNER_STEP_TIMEOUT_MS', {
  default: undefined,
  min: 1,
  max: MAX_STEP_TIMEOUT_MS,
});

if (!isLoopbackBindHost(host) && !accessToken) {
  console.error(
    `[Release check-up] Refusing to start on ${host} without RUNNER_ACCESS_TOKEN: anyone who can reach this server could use it, including the saved AI key and sign-ins. Set RUNNER_ACCESS_TOKEN to a long random value, or set RUNNER_HOST=localhost.`
  );
  process.exit(1);
}

// A tunnel or reverse proxy connects from 127.0.0.1, so without a token every outside caller would be the owner.
if (beta && !accessToken) {
  console.error(
    '[Release check-up] Refusing to start: RUNNER_BETA is set without RUNNER_ACCESS_TOKEN. Set RUNNER_ACCESS_TOKEN to a long random value.'
  );
  process.exit(1);
}

if (allowedOrigins && !accessToken) {
  console.error(
    '[Release check-up] Refusing to start: RUNNER_ALLOWED_ORIGINS is set without RUNNER_ACCESS_TOKEN. Set RUNNER_ACCESS_TOKEN to a long random value.'
  );
  process.exit(1);
}

const server = new RunnerServer({
  port,
  host,
  outputDir,
  dataDir,
  localhostAlias,
  allowedOrigins,
  accessToken,
  beta,
  stepTimeoutMs,
  ui: defaultUiApps(),
});

// Ctrl+C, a container stop or a crash-level rejection: stop the run cleanly (a waiting Plan is kept), then exit.
const shutdown = createShutdown({
  shutdown: () => server.shutdown(),
  exit: (code) => process.exit(code),
  log: (message) => console.log(message),
});
process.on('SIGTERM', () => void shutdown('SIGTERM', 0));
process.on('SIGINT', () => void shutdown('SIGINT', 0));
// One stray rejection (say, from one visitor's run on the shared hosted copy) must not stop everyone's runs: log it
// and keep going. A burst means something is badly wrong, so stop cleanly after 5 within 60 seconds.
const REJECTION_LIMIT = 5;
const REJECTION_WINDOW_MS = 60_000;
const rejectionTimes: number[] = [];
process.on('unhandledRejection', (reason) => {
  const now = Date.now();
  rejectionTimes.push(now);
  while (rejectionTimes.length && now - rejectionTimes[0] > REJECTION_WINDOW_MS) rejectionTimes.shift();
  console.error(
    `[Release check-up] Unhandled promise rejection (${rejectionTimes.length} in the last minute):`,
    redactedMessage(reason)
  );
  if (rejectionTimes.length >= REJECTION_LIMIT) {
    void shutdown('Too many unhandled promise rejections', 1);
  }
});
// After an uncaught exception the process state is not safe to continue from: log it and stop cleanly.
process.on('uncaughtException', (err) => {
  console.error('[Release check-up] Uncaught exception:', redactedMessage(err));
  void shutdown('Uncaught exception', 1);
});

server
  .start()
  .then((url) => {
    // Bound to every address (as in Docker), it's still opened as localhost.
    const address = url.replace('://0.0.0.0', '://localhost').replace('://[::]', '://localhost');
    console.log(`[Release check-up] Open ${address}/ in your browser`);
  })
  .catch((err) => {
    console.error('[Release check-up] Failed to start:', err);
    process.exit(1);
  });
