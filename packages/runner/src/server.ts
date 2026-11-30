import http from 'http';
import { promises as fs } from 'fs';
import path from 'path';
import { handleHealthRoute } from './routes/health.js';
import { exists, hasDotDotSegment, SERVER_FAILED, type InlineHandler } from './routes/inline-common.js';
import { createBaselineRoutes } from './routes/baselines.js';
import { createBenchmarkRoutes } from './routes/benchmarks.js';
import { createAiKeyRoutes } from './routes/ai-keys.js';
import { AiSettings } from './ai-settings.js';
import { RunAi, VISUAL_REVIEW_CALLS } from './run-ai.js';
import { ReportReview } from './report-review.js';
import { createRunRoutes, storedRunHash, type RunRouteDeps } from './routes/runs.js';
import { createRunControlRoutes, startRunFromRequest, type RunControlDeps } from './routes/run-control.js';
import { RunStarts } from './run-starts.js';
import { RunStream, SCHEDULE_RUN_OWNER } from './run-stream.js';
import { AccessGate } from './access-gate.js';
import { BetaGate } from './beta-gate.js';

export { matchesSecret } from './access-gate.js';
import { createSiteRoutes } from './routes/sites.js';
import { readDefaults, signInsFor } from './site-settings.js';
import { createPrecheckRoutes } from './routes/prechecks.js';
import { AccountUsage } from './account-usage.js';
import { AccountProofs } from './account-proofs.js';
import { AccountReports } from './account-reports.js';
import { applySecurityHeaders, runnerCsp } from './security-headers.js';
import { AUDIT_LIMIT_DEFAULTS, type RunStartBody } from '@qa/types';
import { serveUi, type UiApp } from './ui-static.js';
import {
  createCheckupSession,
  type CheckupSession,
  type StoredPlanRecord,
  createCheckupRun,
  type CheckupRun,
  resolveAuthorization,
  resolveReadOnly,
  redactedMessage,
  failureText,
  RUN_FAILED_TEXT,
  resolveTargetUrl,
} from './session/checkup-session.js';
import {
  allRoutes,
  resolveRoute,
  type Route,
  type RouteParams,
  type HelperPermission,
  readJsonBody,
  sendJson,
  type PlanRouteContext,
  getAuditRunsForServer,
  ensurePlanLoaded,
} from './routes/index.js';
import type { AuditCrawl, AuditAddressCheck } from './routes/audit-crawl.js';
import {
  createHelperAccess,
  helperSettingsFromEnv,
  parseOwnerEmails,
  AuditDailyLimiter,
  type HelperAccess,
} from './helpers/index.js';
import type { ReleaseReport, RoleCredential, AIProviderType, RunnerPhase } from '@qa/types';
import {
  createAIProvider,
  KeyResolver,
  OpenRouterClient,
  closePdfBrowser,
  type EgressProxyOptions,
  type NetDeps,
  isAbortError,
  type AIProvider,
  type OrchestratorEvent,
  AUDIT_CHECKPOINT_NAME,
  createAuditStore,
  selectAuditStoreBackend,
  type AuditStore,
  type AuditAiSetup,
  envInt,
} from '@qa/core';
import {
  BackendScheduleStore,
  SchedulerManager,
  type CheckupSchedule,
  type RunOutcome,
  type ScheduleStore,
  type TickSummary,
} from './scheduler.js';
import { schedulerAuthFromEnv, type GoogleOidcVerifier } from './helpers/google-oidc-token.js';
import { isHttpsRequest } from './helpers/helper-session.js';
import {
  SessionKeyResolver,
  betaLimitsFromEnv,
  currentAccount,
  setSessionAccount,
  currentSessionId,
  enterSession,
  refusedTarget,
  peekProofToken,
  sessionFor,
  pinSession,
  markSessionOwner,
  sessionIsOwner,
  SessionRateLimited,
  purgeStaleSessions,
  liveVisitorFolders,
  type BetaLimits,
} from './beta.js';
import { UsageLedger } from './usage-ledger.js';
import { purgeVisitorFolders } from './session/visitor-cleanup.js';
import { BrowserGate } from './browser-gate.js';
import { testCopyFor } from './host-policy.js';
import { isLoopbackBindHost } from './bind-host.js';

export { redactedMessage };

/** Encloses an IPv6 host in square brackets if not already bracketed so it can be used in a URL. */
export function bracketHost(host: string): string {
  const trimmed = host.trim();
  return trimmed.includes(':') && !trimmed.startsWith('[') ? `[${trimmed}]` : trimmed;
}

/** One scheduled run may hold the tick request this long (28 min); past it the run is left going and marked failed. */
const SCHEDULE_RUN_CAP_MS = 28 * 60 * 1000;
/** A tick starts no new run after this long (29 min): Cloud Scheduler gives up on a request at 30 min (ADR 0039). */
const TICK_BUDGET_MS = 29 * 60 * 1000;
const MAX_HOSTED_SCHEDULES = 10;

export interface RunnerServerOptions {
  port?: number;
  host?: string;
  outputDir?: string;
  /**
   * Where saved settings, site memory and history live: `.qa-data` in the working folder by default
   * (git-ignored). Must not be inside outputDir, which is served.
   */
  dataDir?: string;
  /**
   * Where sign-in sessions (cookies) are kept while a run works. Default `<outputDir>/auth`. A caller
   * whose output folder is uploaded or served (the CI check-up) must set a folder outside it.
   */
  authDir?: string;
  /**
   * When the runner runs in a container, `localhost` in a target URL means the user's machine,
   * not the container. Set this (e.g. "host.docker.internal") to rewrite such hosts.
   */
  localhostAlias?: string;
  /**
   * Reach a host at another address, as a hosts file would: { "shop.example.com": "localhost" }.
   * Everything decided about the site (live or test copy, what is remembered) still uses the host
   * as typed. Mainly for tests that need a "live" site on this machine.
   */
  hostAliases?: Record<string, string>;
  keyResolver?: KeyResolver;
  openRouter?: OpenRouterClient;
  /** Test seam: replaces the real AI provider construction. */
  createAIProvider?: (provider: AIProviderType, apiKey: string, model?: string) => AIProvider;
  /** Built UIs served beside the API: the Wizard at "/". None by default. */
  ui?: UiApp[];
  /**
   * Extra origins (full URL origins, e.g. "https://abc.trycloudflare.com") that are allowed to make
   * cross-origin requests in addition to localhost. Set via RUNNER_ALLOWED_ORIGINS (comma-separated).
   * Use only when deliberately sharing this runner over a tunnel or reverse proxy.
   */
  allowedOrigins?: string[];
  /**
   * A key every request must carry (RUNNER_ACCESS_TOKEN): opening any page with ?access=<key> keeps
   * it in a cookie, and scripts send it as an X-QA-Access header. `pnpm tunnel` sets one, because a
   * tunnel reaches this server with a localhost Host header, so the loopback check can't tell this
   * computer's pages from anyone else's.
   */
  accessToken?: string;
  /**
   * Beta mode (RUNNER_BETA=1), for a runner shared with a few outside testers: each tester's AI key and
   * sign-ins live in memory for their session only, only public sites can be checked, and the routes that
   * change what other testers see (deleting check-ups, comparisons) are closed. Schedules are served only to an
   * owner signed in with an AUDIT_OWNER_EMAILS account (T-298).
   */
  beta?: boolean;
  /** Test seam for a shared machine (beta): replaces DNS lookup and the pinned connection used for host checks. */
  hostChecks?: NetDeps;
  /** Test seam (beta): opens the egress proxy's upstream connection, so a test needs no real network. */
  egressConnect?: EgressProxyOptions['connect'];
  /** Beta only: check-ups per visitor and per day. A test seam; default from RUNNER_BETA_RUNS_PER_VISITOR / _PER_DAY. */
  betaLimits?: BetaLimits;
  /** The runner's own public address (RUNNER_PUBLIC_URL): while a run is active it is called every few minutes (T-436). */
  publicUrl?: string;
  /** Tests: how often the keep-alive call is made (default 4 minutes) and the waiting line is looked at (3 seconds). */
  keepAliveMs?: number;
  queuePumpMs?: number;
  /** Most time one test step may spend finding and acting on its element, in ms (env RUNNER_STEP_TIMEOUT_MS). Default 10000. */
  stepTimeoutMs?: number;
  /** Test seam: the route table dispatch matches. Default `allRoutes`. */
  routes?: readonly Route[];
  /**
   * The permissions a signed-in Helper holds on the audit a request names (its `params`). Default: the Helper
   * access's own hook when Helper sign-in is on, else no Helper. Dispatch does not change when it is given.
   */
  helperGrants?: (
    req: http.IncomingMessage,
    params: RouteParams
  ) => Iterable<HelperPermission> | Promise<Iterable<HelperPermission>>;
  /**
   * Helper sign-in and per-audit access (REQ-033). Default (BE-612): built from the environment
   * (helperSettingsFromEnv, with this runner's own access key) over this runner's audit store, and used by
   * dispatch only when Helper sign-in is on. Supplies the `helperGrants` hook when that option is not given,
   * answers refused Helpers in the audit error model, and lets a Helper with any grant reach the id-less 'view'
   * list rows (handlers filter per Helper). A test seam when given: it brings its own grant store.
   */
  helperAccess?: HelperAccess;
  /** Test seam: where schedules are kept. Default: the audit store when it is Cloud Storage, else `<dataDir>/schedules.json`. */
  scheduleStore?: ScheduleStore;
  /**
   * Checks the Google-signed token on the Cloud Scheduler tick call (ADR 0039). Default: built from
   * SCHEDULER_SERVICE_ACCOUNT, audience = this runner's allowed origins; none when unset, which keeps the tick closed.
   */
  schedulerAuth?: GoogleOidcVerifier;
  /** Comma-separated list of Google emails or array of emails for owners of the hosted beta copy (T-86). */
  auditOwnerEmails?: string[] | string;
  /** Daily cap of audit starts per owner email per UTC day (T-86). */
  auditDailyLimit?: number;
  /** Test seam: custom crawl function for audit runs. Default runAuditCrawl. */
  auditCrawl?: AuditCrawl;
  /** Test seam: custom address check function for audit start. Default checkAuditAddress. */
  auditCheckAddress?: AuditAddressCheck;
}

/**
 * The read-only parts of a runner the Website Audit routes use (BE-612), built once per runner, so no route
 * reaches private RunnerServer members.
 */
export interface AuditWiring {
  /** The runner's data folder, resolved. */
  readonly dataDir: string;
  /** The one audit store of this runner (createAuditStore(selectAuditStoreBackend({ dataDir }))), shared with Helper access. */
  readonly store: AuditStore;
  /** Where saved keys are read (a per-visitor resolver on a beta copy). */
  readonly keys: KeyResolver;
  /** Helper sign-in and per-audit access; `enabled` is false when Helper sign-in is not set up. */
  readonly helperAccess: HelperAccess;
  /** The saved AI setup (provider, text and vision models; not secret, never a key). */
  readAiModels(): Promise<AuditAiSetup>;
  /** The request is the owner's (`RunnerServer.isAuditOwner`): an AUDIT_OWNER_EMAILS sign-in, or, outside beta, the access key or this computer (DEC-004). */
  isOwnerRequest(req: http.IncomingMessage): boolean;
  /**
   * The runner is local (ADR 0042): not a beta copy and bound to this computer, so a Website Audit may read
   * localhost and LAN addresses. False on the hosted copy and on any runner reachable from other machines.
   */
  readonly localRun: boolean;
  /** Checks and claims an audit start against AUDIT_DAILY_LIMIT (T-86). */
  claimAuditLimit?: (email?: string) => { allowed: boolean; error?: string };
  /** Opens the explicit port of an audit start address in the egress proxy (beta). */
  readonly targetAccepted?: (url: string) => void;
  /** Test seam: custom crawl function for audit runs. */
  readonly crawl?: AuditCrawl;
  /** Test seam: custom address check function for audit start. */
  readonly checkAddress?: AuditAddressCheck;
}

export type { StoredPlanRecord };

export { resolveReadOnly };

/**
 * Scans stored audits and recovers any version left in 'running' status (ADR 0042, T-85).
 * Marks them 'stopped' with stoppedReason: 'tool-restarted'.
 */
export async function recoverRunningAudits(store: AuditStore, now: () => Date = () => new Date()): Promise<number> {
  let count = 0;
  try {
    const audits = await store.listAudits();
    for (const audit of audits) {
      for (const version of audit.versions) {
        if (version.status === 'running') {
          try {
            // A version with a checkpoint (T-407) waits for Resume; one without has nothing to carry on from.
            let checkpoint: unknown = null;
            try {
              checkpoint = await store.readVersionJson(audit.auditId, version.version, AUDIT_CHECKPOINT_NAME);
            } catch {
              checkpoint = null;
            }
            await store.updateVersion(audit.auditId, version.version, {
              status: checkpoint ? 'paused' : 'stopped',
              stoppedReason: 'tool-restarted',
              finishedAt: now().toISOString(),
              error: checkpoint
                ? 'The tool restarted before the Website Audit finished. Resume it from Saved audits.'
                : 'The tool restarted before the Website Audit finished.',
            });
            count += 1;
          } catch {
            // Version update failure should not break overall recovery
          }
        }
      }
    }
  } catch {
    // Audit store listing failure (e.g. empty or uninitialized)
  }
  return count;
}

/**
 * RunnerServer is the only component that actually invokes FlowTestOrchestrator /
 * DiscoveryAgent on behalf of the Wizard. It is the live, single-flight execution engine
 * for UI-triggered runs.
 */
export class RunnerServer {
  readonly auditRecoveryDone: Promise<number>;
  private server: http.Server | null = null;
  private port: number;
  private host: string;
  private outputDir: string;
  private dataDir: string;
  private stream: RunStream;
  /** Browsers started outside the run slot (sign-in tests): one on the hosted copy, two locally (T-300). */
  private sideBrowsers: BrowserGate;
  /** Beta: which visitor started each run. A visitor sees only their own runs, plans and reports. */
  private runOwners = new Map<string, string>();

  private localhostAlias?: string;
  private hostAliases: Record<string, string>;
  private keyResolver: KeyResolver;
  /** Shared with outside testers: see RunnerServerOptions.beta. */
  private beta: boolean;
  private betaLimits: BetaLimits;
  private hostChecks: NetDeps | undefined;
  private betaGate: BetaGate;
  private stepTimeoutMs: number | undefined;
  private openRouter: OpenRouterClient;
  private runAi: RunAi;
  private review: ReportReview;
  private uiApps: UiApp[];
  private allowedOrigins: Set<string>;
  private accessToken?: string;
  private routes: readonly Route[];
  private gate: AccessGate;
  private helperGrants: RunnerServerOptions['helperGrants'];
  /** The Helper access dispatch uses: given, or this runner's own when Helper sign-in is on. */
  private helperAccess: HelperAccess | undefined;
  private readonly csp: string;
  readonly auditOwnerEmails: readonly string[];
  readonly auditDailyLimit?: number;
  private auditLimiter: AuditDailyLimiter;
  private usageLedger: UsageLedger;
  private accountUsage: AccountUsage;
  private accountProofs: AccountProofs;
  private accountReports: AccountReports;
  /** The account (email) each run in progress belongs to, for the bucket copy when it ends (T-437). */
  private runAccounts = new Map<string, string>();
  private starts: RunStarts;
  private runControlDeps!: RunControlDeps;
  private keepAliveTimer: ReturnType<typeof setInterval> | undefined;
  private publicUrl: string | undefined;
  private keepAliveMs: number;
  private queuePumpMs: number;
  private readonly wiring: AuditWiring;
  /** Not a shared copy and bound to this computer (ADR 0042): Google sign-in and private addresses are allowed. */
  private readonly localRun: boolean;

  public readonly session: CheckupSession;
  /** The defaults a check-up starts with (screen sizes). */
  private defaultsFile: string;
  private baselineDir: string;
  private ai: AiSettings;
  private scheduler: SchedulerManager;
  private inlineHandlers: InlineHandler[] = [];
  /** What the run routes know of a caller and the saved runs; also answers who may read a run kept in the bucket. */
  private runDeps!: RunRouteDeps;
  private schedulerAuth: GoogleOidcVerifier | undefined;
  private checkupRun: CheckupRun;

  private get isRunning(): boolean {
    return this.session.run.isRunning;
  }
  private set isRunning(val: boolean) {
    this.session.run.setIsRunning(val);
  }

  private get phase(): RunnerPhase {
    return this.session.run.phase;
  }

  /** The run slot refuses a new Check-up: one is scanning or testing, or a benchmark or audit holds it. */
  private get checkupStartRefused(): boolean {
    return this.starts.startRefused;
  }
  private set phase(p: RunnerPhase) {
    this.session.run.setPhase(p);
  }

  private get currentRunId(): string | null {
    return this.session.run.runId;
  }
  private set currentRunId(val: string | null) {
    this.session.run.setRunId(val);
  }

  private get currentTargetUrl(): string | null {
    return this.session.run.targetUrl;
  }
  private set currentTargetUrl(val: string | null) {
    this.session.run.setTargetUrl(val);
  }

  private get runGeneration(): number {
    return this.session.run.generation;
  }

  private get lastReport(): ReleaseReport | null {
    return this.session.report.last;
  }
  private set lastReport(val: ReleaseReport | null) {
    this.session.report.set(val);
  }

  private get lastRunError(): string | null {
    return this.session.report.error().message;
  }
  private set lastRunError(val: string | null) {
    this.session.report.setError(val, this.session.report.error().code);
  }

  private get lastErrorCode(): string | null {
    return this.session.report.error().code;
  }
  private set lastErrorCode(val: string | null) {
    this.session.report.setError(this.session.report.error().message, val);
  }

  private get currentCustomHeaders(): Record<string, string> | undefined {
    return this.session.secrets.headers;
  }

  private get currentTunnelAuth(): string | undefined {
    return this.session.secrets.tunnelAuth;
  }

  private get legacyDataDir(): string | undefined {
    return this.session.paths.legacyDataDir;
  }

  /** What the Website Audit routes use (BE-612): read-only, the same object on every read. */
  public get auditWiring(): AuditWiring {
    return this.wiring;
  }

  private redactedMessage(err: unknown, extraRoles?: Array<Partial<RoleCredential>>): string {
    const headers = this.currentCustomHeaders || this.session.plan.currentRecord?.context?.customHeaders;
    const tunnel = this.currentTunnelAuth || this.session.plan.currentRecord?.context?.tunnelAuth;
    return redactedMessage(err, {
      roles: extraRoles,
      customHeaders: headers,
      tunnelAuth: tunnel,
      targetUrl: this.currentTargetUrl || this.session.plan.currentRecord?.context?.targetUrl || undefined,
    });
  }

  constructor(options: RunnerServerOptions = {}) {
    this.port = options.port || 3001;
    // Stored without brackets: listen() needs `::1`, and bracketHost() adds them back for URLs.
    this.host = (options.host || 'localhost').replace(/^\[|\]$/g, '');
    this.outputDir = path.resolve(options.outputDir || path.join(process.cwd(), '.qa-runner-report'));
    this.baselineDir = path.resolve(process.cwd(), '.qa-baselines');
    this.localhostAlias = options.localhostAlias;
    this.hostAliases = Object.fromEntries(
      Object.entries(options.hostAliases || {}).map(([k, v]) => [k.toLowerCase(), v])
    );
    this.dataDir = path.resolve(options.dataDir || path.join(process.cwd(), '.qa-data'));
    const legacyDataDir = !options.dataDir ? process.cwd() : undefined;
    this.session = createCheckupSession({
      outputDir: this.outputDir,
      dataDir: this.dataDir,
      authDir: options.authDir,
      legacyDataDir,
    });
    this.defaultsFile = path.join(this.dataDir, '.qa-settings.json');
    this.beta = !!options.beta;
    this.sideBrowsers = new BrowserGate(this.beta ? 1 : 2);
    this.betaLimits = options.betaLimits ?? betaLimitsFromEnv();
    this.hostChecks = options.hostChecks;
    this.stepTimeoutMs = options.stepTimeoutMs;
    this.keyResolver = options.keyResolver || (this.beta ? new SessionKeyResolver() : new KeyResolver(this.dataDir));
    this.openRouter = options.openRouter || new OpenRouterClient();
    this.ai = new AiSettings({
      aiModelsFile: path.join(this.dataDir, '.qa-ai-models.json'),
      modelRecordFile: path.join(this.dataDir, '.qa-ai-model-record.json'),
      keyResolver: this.keyResolver,
      openRouter: this.openRouter,
      beta: this.beta,
    });
    this.localRun = !this.beta && isLoopbackBindHost(this.host);
    this.runAi = new RunAi({
      ai: this.ai,
      openRouter: this.openRouter,
      beta: this.beta,
      make:
        options.createAIProvider ||
        ((provider, apiKey, model) =>
          createAIProvider(provider, apiKey, undefined, model, { allowAdc: this.localRun })),
    });
    this.review = new ReportReview({ ai: this.ai, runAi: this.runAi, reports: this.session.report });
    this.uiApps = options.ui || [];
    this.allowedOrigins = new Set(
      (options.allowedOrigins || []).map((o) => {
        const clean = o
          .replace(/\u001b\[[0-9;]*[a-zA-Z]|\u001b\].*?\u0007/g, '')
          .trim()
          .replace(/\/+$/, '');
        try {
          return new URL(clean).origin;
        } catch {
          return clean;
        }
      })
    );
    this.accessToken = options.accessToken?.trim() || undefined;
    this.routes = options.routes ?? allRoutes;
    // One audit store per runner (ADR 0036), shared by Helper access and the audit routes. Recovery of
    // versions left "running" by a crash starts here and is awaited before the first audit request.
    const auditStore = createAuditStore(selectAuditStoreBackend({ dataDir: this.dataDir }));
    this.usageLedger = new UsageLedger(auditStore.backend);
    this.accountUsage = new AccountUsage(auditStore.backend);
    this.accountProofs = new AccountProofs(auditStore.backend);
    this.accountReports = new AccountReports(auditStore.backend);
    // A finished run of a signed-in account is copied to the bucket and kept 30 days (ADR 0050, T-437).
    this.session.report.onKept = async (report) => {
      const account = this.runAccounts.get(report.runId);
      this.runAccounts.delete(report.runId);
      if (account) {
        await this.accountReports.archive(account, report.runId, this.runDir(report.runId), (rel) =>
          rel.split('/').some((part) => part.toLowerCase() === 'auth')
        );
      }
    };
    const publicUrl = (options.publicUrl ?? process.env.RUNNER_PUBLIC_URL ?? '').trim().replace(/\/+$/, '');
    this.publicUrl = /^https?:\/\//i.test(publicUrl) ? publicUrl : undefined;
    this.keepAliveMs = options.keepAliveMs ?? 4 * 60 * 1000;
    this.queuePumpMs = options.queuePumpMs ?? 3000;
    this.auditRecoveryDone = recoverRunningAudits(auditStore);
    // Schedules follow the audit store: in the bucket on the hosted copy (they survive a redeploy), a file otherwise.
    this.scheduler = new SchedulerManager(
      options.scheduleStore ??
        (auditStore.backend.kind === 'gcs' ? new BackendScheduleStore(auditStore.backend) : this.dataDir)
    );
    this.schedulerAuth = options.schedulerAuth ?? schedulerAuthFromEnv(process.env, () => [...this.allowedOrigins]);
    this.auditOwnerEmails = parseOwnerEmails(options.auditOwnerEmails ?? process.env.AUDIT_OWNER_EMAILS);
    const rawDailyLimit =
      options.auditDailyLimit ?? envInt(process.env, 'AUDIT_DAILY_LIMIT', { default: undefined, min: 1 });
    this.auditDailyLimit = rawDailyLimit && rawDailyLimit > 0 ? rawDailyLimit : undefined;
    this.auditLimiter = new AuditDailyLimiter({ limit: this.auditDailyLimit });
    // Helper sign-in takes this runner's own access key: with none, every local caller is the owner (DEC-004).
    const ownHelperAccess = createHelperAccess({
      ...helperSettingsFromEnv(),
      accessToken: this.accessToken,
      store: auditStore,
      auditOwnerEmails: this.auditOwnerEmails,
      auditDailyLimit: this.auditDailyLimit,
    });
    this.helperAccess = options.helperAccess ?? (ownHelperAccess.enabled ? ownHelperAccess : undefined);
    this.helperGrants = options.helperGrants ?? this.helperAccess?.helperGrants;
    this.csp = runnerCsp(this.helperAccess?.firebaseWeb?.authDomain);
    this.betaGate = new BetaGate({
      beta: this.beta,
      hostChecks: this.hostChecks,
      egressConnect: options.egressConnect,
      betaLimits: this.betaLimits,
      usageLedger: this.usageLedger,
      accountUsage: this.accountUsage,
      auditLimiter: this.auditLimiter,
      accountEmail: (req) => (this.gate.accountMode ? this.helperAccess?.session(req)?.email : undefined),
    });
    this.gate = new AccessGate({
      beta: this.beta,
      accessToken: this.accessToken,
      helperAccess: this.helperAccess,
      helperGrants: this.helperGrants,
      auditOwnerEmails: this.auditOwnerEmails,
      allowedOrigins: this.allowedOrigins,
      schedulerAuth: this.schedulerAuth,
    });
    const wiring: AuditWiring = {
      dataDir: this.dataDir,
      store: auditStore,
      keys: this.keyResolver,
      helperAccess: options.helperAccess ?? ownHelperAccess,
      readAiModels: async () => {
        const { provider, text, vision } = await this.ai.read();
        return { provider, text, vision };
      },
      isOwnerRequest: (req) => this.gate.isAuditOwner(req),
      localRun: this.localRun,
      targetAccepted: (url) => this.betaGate.allowTargetPort(url),
      claimAuditLimit: (email) => {
        const outcome = this.auditLimiter.claim(email);
        if (outcome.allowed && email && this.auditDailyLimit) this.betaGate.saveUsage();
        return outcome;
      },
      ...(options.auditCrawl ? { crawl: options.auditCrawl } : {}),
      ...(options.auditCheckAddress ? { checkAddress: options.auditCheckAddress } : {}),
    };
    this.wiring = Object.freeze(wiring);
    this.checkupRun = createCheckupRun(this.session, {
      prepareAI: (body) => this.runAi.prepare(body),
      aiBudgetFor: (settings, key, cap) => this.runAi.budgetFor(settings, key, cap),
      signInsFor: (body, memory, host) => signInsFor(this.keyResolver, body, memory, host),
      readDefaults: () => readDefaults(this.defaultsFile),
      siteDir: () => this.siteDir(),
      hostAliases: this.hostAliases,
      localhostAlias: this.localhostAlias,
      beta: this.beta,
      hostChecks: this.hostChecks,
      stepTimeoutMs: this.stepTimeoutMs,
      // The checkup session already logged this event (CheckupRun's broadcast): only stream it here, do not log it twice.
      onEvent: (event) => this.streamRunnerEvent(event),
      screensForReview: (report, draft) => this.review.screensFor(report, draft),
      visualReview: (report, screens, options) => this.review.review(report, screens, options),
      saveReviewedReport: (report) => this.review.save(report),
      recordModelOutcomes: (models) => this.ai.recordOutcomes(models),
      claimOwner: (runId) => {
        if (this.beta) {
          const me = currentSessionId();
          if (me) {
            this.runOwners.set(runId, me);
            pinSession(me);
          }
          const account = currentAccount();
          if (account) this.runAccounts.set(runId, account);
        }
      },
      isMine: (runId) => this.isMine(runId),
    });
    this.stream = new RunStream({
      beta: this.beta,
      session: this.session,
      runOwners: this.runOwners,
      isMine: (runId) => this.isMine(runId),
    });
    this.starts = new RunStarts({
      beta: this.beta,
      session: this.session,
      queuePumpMs: this.queuePumpMs,
      isAccountCaller: (req) => this.gate.isAccountCaller(req),
      carriesAccessKey: (req) => this.gate.carriesAccessKey(req),
      callerEmail: (req) => this.helperAccess?.session(req)?.email,
      isMine: (runId) => this.isMine(runId),
      refuseTarget: (res, address) => this.betaGate.refuseTarget(res, address),
      startFromRequest: (req, res) => startRunFromRequest(this.runControlDeps, req, res),
    });
    this.runControlDeps = {
      beta: this.beta,
      outputDir: this.outputDir,
      session: this.session,
      checkupRun: this.checkupRun,
      starts: this.starts,
      stream: this.stream,
      keyResolver: this.keyResolver,
      ai: this.ai,
      hostChecks: this.hostChecks,
      siteDir: () => this.siteDir(),
      callerEmail: (req) => this.helperAccess?.session(req)?.email,
      isMine: (runId) => this.isMine(runId),
      refuseTarget: (res, address) => this.betaGate.refuseTarget(res, address),
      startLimitHit: (req, res) => this.betaGate.startLimitHit(req, res),
      savedProofFor: (typed) => this.savedProofFor(typed),
      refuseFailure: (res, err) => this.refuseFailure(res, err),
      activeAudit: () => getAuditRunsForServer(this)?.active,
    };
    this.inlineHandlers = this.buildInlineHandlers();
  }

  /** The inline route groups (routes/inline-common.ts), each given only what it needs. */
  private buildInlineHandlers(): InlineHandler[] {
    const runDeps: RunRouteDeps = {
      outputDir: this.outputDir,
      reports: this.session.report,
      run: this.session.run,
      accountReports: this.accountReports,
      isMine: (runId) => this.isMine(runId),
      refuseNotMine: (res, runId) => this.refuseNotMine(res, runId),
      callerEmail: (req) => this.helperAccess?.session(req)?.email,
      isOwnerCaller: (req) => this.gate.carriesAccessKey(req) || this.gate.isAuditOwner(req),
      review: this.review,
    };
    this.runDeps = runDeps;
    return [
      createBaselineRoutes({
        baselineDir: this.baselineDir,
        outputDir: this.outputDir,
        dataDir: this.dataDir,
        lastReport: () => this.lastReport,
        refuseFailure: (res, err) => this.refuseFailure(res, err),
      }),
      createBenchmarkRoutes({
        beta: this.beta,
        dataDir: this.dataDir,
        run: this.session.run,
        siteDir: () => this.siteDir(),
        startInFlight: () => this.starts.inFlight !== null,
        refuseTarget: (res, address) => this.betaGate.refuseTarget(res, address),
        startLimitHit: (req, res) => this.betaGate.startLimitHit(req, res),
        improvementAi: () => this.runAi.forImprovementIdeas(),
        resolveUrl: (address) => resolveTargetUrl(address, this.hostAliases, this.localhostAlias),
        redactedMessage: (err) => this.redactedMessage(err),
      }),
      createAiKeyRoutes({
        settings: this.ai,
        openRouter: this.openRouter,
        keyResolver: this.keyResolver,
        beta: this.beta,
        localRun: this.localRun,
        makeAIProvider: (provider, key, model) => this.runAi.make(provider, key, model),
        redactedMessage: (err) => this.redactedMessage(err),
      }),
      createRunRoutes(this.runDeps),
      createRunControlRoutes(this.runControlDeps),
      createSiteRoutes({
        beta: this.beta,
        keyResolver: this.keyResolver,
        sideBrowsers: this.sideBrowsers,
        hostAliases: this.hostAliases,
        localhostAlias: this.localhostAlias,
        defaultsFile: this.defaultsFile,
        siteDir: () => this.siteDir(),
        startLimitHit: (req, res) => this.betaGate.startLimitHit(req, res),
      }),
      createPrecheckRoutes({
        beta: this.beta,
        hostChecks: this.hostChecks,
        hostAliases: this.hostAliases,
        localhostAlias: this.localhostAlias,
        accountProofs: this.accountProofs,
        ai: this.ai,
        openRouter: this.openRouter,
        visualReviewCalls: VISUAL_REVIEW_CALLS,
        siteDir: () => this.siteDir(),
        refuseTarget: (res, address) => this.betaGate.refuseTarget(res, address),
        testCopyOf: (typed, marked) => this.testCopyOf(typed, marked),
        aiBudgetFor: (settings, key, cap) => this.runAi.budgetFor(settings, key, cap),
        redactedMessage: (err) => this.redactedMessage(err),
      }),
    ];
  }

  private storedRunHash(req: http.IncomingMessage, runId: string): Promise<string | null> {
    return storedRunHash(this.runDeps, req, runId);
  }

  /** Beta: whether a run belongs to the visitor making this request. Outside beta every run is everyone's. */
  private isMine(runId: string | null | undefined): boolean {
    if (!this.beta) return true;
    const owner = runId ? this.runOwners.get(runId) : undefined;
    // A scheduled run belongs to the copy's owners (T-298): any request signed in with an owner email.
    if (owner === SCHEDULE_RUN_OWNER) return sessionIsOwner();
    const me = currentSessionId();
    return !!me && !!owner && owner === me;
  }

  /** Where this visitor's remembered sites live: shared outside beta, one folder per visitor in beta. */
  private siteDir(): string {
    if (!this.beta) return this.dataDir;
    return path.join(this.dataDir, 'sessions', (currentSessionId() ?? 'none').replace(/[^\w-]/g, '_'));
  }

  /** Answers 404 and returns true when the run is another visitor's. */
  private refuseNotMine(res: http.ServerResponse, runId: string | null | undefined): boolean {
    if (this.isMine(runId)) return false;
    this.sendJson(res, 404, { error: 'There’s nothing of yours at that address.', code: 'ERR_NOT_YOURS' });
    return true;
  }

  /** Whether the request is from an audit owner (route rows reach this through `RouteContext.server`). */
  public isAuditOwner(req: http.IncomingMessage): boolean {
    return this.gate.isAuditOwner(req);
  }

  public broadcastRunnerEvent(event: OrchestratorEvent | Record<string, unknown>): void {
    this.stream.broadcast(event);
  }

  /** Sends one event to the open streams without logging it again (the Check-up session already logged it). */
  private streamRunnerEvent(event: OrchestratorEvent | Record<string, unknown>): void {
    this.stream.send(event);
  }

  /**
   * `accounts`, `account` and the waiting line for the status reply: absent when this copy is not in account
   * mode. Asking the status is what keeps a place in the line (a tab gone for 10 minutes loses it).
   */
  private accountFields(req: http.IncomingMessage): {
    accounts?: true;
    account?: string | null;
    viaKey?: true;
    queue?: { position?: number; failed?: { error: string; code: string } };
  } {
    if (!this.gate.accountMode) return {};
    const email = this.helperAccess?.session(req)?.email ?? null;
    const base = {
      accounts: true as const,
      account: email,
      ...(this.gate.carriesAccessKey(req) ? { viaKey: true as const } : {}),
    };
    if (!email) return base;
    const position = this.starts.position(email);
    if (position !== null) return { ...base, queue: { position } };
    const failed = this.starts.takeFailure(email);
    if (failed) return { ...base, queue: { failed } };
    return base;
  }

  /** Something is running or waiting for the slot: the instance should not be stopped (T-436). */
  private get needsKeepAlive(): boolean {
    return this.isRunning || this.checkupStartRefused || this.starts.inFlight !== null || this.starts.waiting > 0;
  }

  private startKeepAlive(): void {
    if (!this.publicUrl || this.keepAliveTimer) return;
    const target = `${this.publicUrl}/api/runner/ping`;
    this.keepAliveTimer = setInterval(() => {
      if (!this.needsKeepAlive) return;
      // The answer is not used: the call only has to arrive. A failure is not worth a log line.
      void fetch(target, { method: 'GET', signal: AbortSignal.timeout(15_000) }).catch(() => {});
    }, this.keepAliveMs);
    this.keepAliveTimer.unref?.();
  }

  public async start(): Promise<string> {
    // A shared machine checks every browser request: nothing may reach a non-public address (ADR 0014).
    await this.betaGate.open();
    await this.auditRecoveryDone;
    await this.betaGate.restoreUsage();
    await this.moveLegacyData();
    await ensurePlanLoaded(this.session);
    await this.loadLatestReport();
    // A schedule does what its screen says: it is checked every minute from the moment the server is up.
    // The hosted copy (beta) has no timer of its own: Cloud Scheduler calls the tick route (ADR 0039).
    if (!this.beta) this.scheduler.start((schedule) => this.runSchedule(schedule));
    this.startKeepAlive();
    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => {
        void (async () => {
          try {
            const url = new URL(req.url || '/', `http://${bracketHost(this.host)}:${this.port}`);
            const pathname = url.pathname;
            // Frame, script and transport defaults for every answer (T-303); a page's own writeHead headers win.
            applySecurityHeaders(req, res, this.csp);

            // Liveness & health check routes (/health, /healthz)
            if (handleHealthRoute(req, res, pathname)) {
              return;
            }

            if (!this.gate.screen(req, res, this.port)) return;

            // The route table is matched before the access-key gate, so 'public' and 'sign-in' rows are served
            // without the key and Helper rows can be reached with a Helper grant. Rows for the tool user and
            // everything not in the table keep the gate as before (it also moves ?access= into a cookie).
            const matched = resolveRoute(this.routes, req.method ?? 'GET', pathname);
            if (!(await this.gate.admit(req, res, url, pathname, matched))) return;

            // Account mode: nobody signed in, no key. The status says only that a sign-in is needed. No visitor session
            // is made, so anonymous requests cannot fill the session table (T-302).
            if (
              !matched &&
              this.gate.accountMode &&
              req.method === 'GET' &&
              pathname === '/api/runner/status' &&
              !this.gate.carriesAccessKey(req) &&
              !this.gate.isAccountCaller(req)
            ) {
              this.sendJson(res, 200, {
                isRunning: false,
                hasReport: false,
                lastRunError: null,
                lastErrorCode: null,
                phase: 'idle',
                hasPlan: false,
                runId: null,
                targetUrl: null,
                reportRunId: null,
                beta: true,
                auditOwner: false,
                ...this.accountFields(req),
              });
              return;
            }

            // A 'public' row (a Shared Link page) and a 'sign-in' row (Helper sign-in) need no visitor session: a
            // Shared Link viewer keeps no cookie, and Helper sign-in uses only the Helper cookie. Making a session
            // there would let anyone, without the key, push testers' idle sessions out (T-302).
            if (
              this.beta &&
              matched?.route.access !== 'scheduler' &&
              matched?.route.access !== 'public' &&
              matched?.route.access !== 'sign-in'
            ) {
              try {
                const accountEmail = this.gate.accountMode ? this.helperAccess?.session(req)?.email : undefined;
                const visitor = sessionFor(
                  req,
                  res,
                  isHttpsRequest(req),
                  this.gate.accountMode ? { account: accountEmail } : undefined
                );
                enterSession(visitor);
                markSessionOwner(visitor, this.gate.isAuditOwnerEmail(this.helperAccess?.session(req)?.email));
                setSessionAccount(visitor, this.gate.accountMode ? this.helperAccess?.session(req)?.email : undefined);
              } catch (err) {
                if (!(err instanceof SessionRateLimited)) throw err;
                res.setHeader('Retry-After', '600');
                this.sendJson(res, 429, { error: err.message, code: 'ERR_BETA_LIMIT' });
                return;
              }
              if (this.betaGate.closedInBeta(req.method, pathname)) {
                this.sendJson(res, 403, {
                  error: 'This is closed on the shared beta copy, so testers don’t change each other’s check-ups.',
                  code: 'ERR_BETA',
                });
                return;
              }
              if (await this.betaScope(req, res, pathname)) return;
            }

            // A table row is served here, before the inline handlers below, so no inline handler can answer a
            // path the table authorized under a weaker access level.
            if (matched) {
              await matched.route.handle({
                server: this,
                ...this.planRouteContext(req, res, url),
                params: matched.params,
              });
              return;
            }

            // QA Flow Studio is retired (ADR 0010): its old addresses lead to Past check-ups.
            if (pathname === '/studio' || pathname.startsWith('/studio/')) {
              res.writeHead(308, { Location: '/reports' });
              res.end();
              return;
            }

            // GET /api/runner/status
            if (pathname === '/api/runner/status' && req.method === 'GET') {
              // A Helper without the access key learns only that the copy is up: nothing about any run (T-68).
              if (this.gate.isKeylessHelper(req)) {
                this.sendJson(res, 200, {
                  isRunning: false,
                  hasReport: false,
                  lastRunError: null,
                  lastErrorCode: null,
                  phase: 'idle',
                  hasPlan: false,
                  runId: null,
                  targetUrl: null,
                  reportRunId: null,
                  beta: this.beta,
                  helper: true,
                  auditOwner: this.gate.isAuditOwner(req),
                });
                return;
              }
              // Read-only: reading status does not load or start a plan (S11). Startup already loaded any saved one.
              sendJson(res, 200, {
                isRunning: this.isRunning,
                hasReport: !!this.lastReport,
                lastRunError: this.lastRunError,
                lastErrorCode: this.lastErrorCode,
                phase: this.phase,
                hasPlan: !!this.session.plan.currentRecord,
                runId: this.currentRunId,
                // The site the run in progress or paused is for, as typed, for the Resume card.
                targetUrl: this.session.plan.currentRecord?.plan.targetUrl ?? this.currentTargetUrl,
                // The finished report, when the last run finished.
                reportRunId: this.lastReport?.runId ?? null,
                // A copy shared with other people: their check-ups and reports are visible to each other.
                beta: this.beta,
                auditOwner: this.gate.isAuditOwner(req),
                ...this.accountFields(req),
                ...this.auditMaxPagesField(),
              });
              return;
            }

            // The groups answered by their own modules (routes/inline-common.ts), still behind the gate above.
            for (const handle of this.inlineHandlers) if (await handle({ req, res, url, pathname })) return;

            // Everything that isn't the API is one of the built UIs.
            if (!pathname.startsWith('/api/') && (await serveUi(this.uiApps, req, res, pathname))) return;

            sendJson(res, 404, { error: 'Not found' });
          } catch (err: unknown) {
            // A response that already started (a stream, a partly sent body) can't take a 500: just end it.
            if (res.headersSent) {
              if (!res.writableEnded) res.end();
              return;
            }
            // The detail stays in the server log; the caller gets one fixed sentence.
            console.warn('[Release check-up] A request failed:', this.redactedMessage(err));
            sendJson(res, 500, { error: SERVER_FAILED });
          }
        })().catch((err: unknown) => console.warn('[Release check-up] A request failed:', this.redactedMessage(err)));
      });

      this.server.listen(this.port, this.host, () => {
        resolve(`http://${bracketHost(this.host)}:${this.port}`);
      });
      this.server.on('error', reject);
    });
  }

  /**
   * A due schedule starts a read-only check-up of its address (nothing is sent or changed, no AI request
   * is spent). False when it could not start, for instance because a check-up is already running.
   */
  private async runSchedule(schedule: CheckupSchedule): Promise<RunOutcome> {
    // A Plan awaiting review is the owner's work in progress: a schedule never sets it aside, it retries later.
    if (this.checkupStartRefused || this.starts.inFlight || this.phase === 'awaiting-review') return 'busy';
    // resolveAuthorization({ beta: false }) below skips the public-address check, so the hosted copy does it here.
    if (this.beta && (await refusedTarget(schedule.targetUrl, this.hostChecks?.lookup))) return false;
    const finishStart = this.starts.begin();
    try {
      const body: RunStartBody = {
        targetUrl: schedule.targetUrl,
        owner: false,
        useAI: false,
        planWithoutAI: true,
        skipReview: true,
        maxPages: schedule.preset === 'quick' ? 20 : undefined,
      };
      const authorization = await resolveAuthorization({
        targetUrl: body.targetUrl,
        owner: false,
        ownerExplicit: false,
        beta: false,
        hostChecks: this.hostChecks,
      });
      const started = await this.checkupRun.start({ body, authorization });
      // The tick has no visitor session, so claimOwner recorded nothing: the run is the copy's owners' (T-299).
      if (this.beta) this.runOwners.set(started.runId, SCHEDULE_RUN_OWNER);
    } catch (err) {
      // The slot was taken between the check above and the start: the schedule is retried, not failed (R5).
      return (err as { code?: unknown } | null)?.code === 'ERR_RUN_IN_PROGRESS' ? 'busy' : false;
    } finally {
      finishStart();
    }
    // Hold on until the run has finished: on Cloud Run the CPU is only there while a request is open.
    try {
      await this.checkupRun.waitFor(SCHEDULE_RUN_CAP_MS);
    } catch {
      return false;
    }
    // Past the cap the run is left going (stopping it could park a plan and keep the slot busy); the schedule
    // is marked failed because its end was not seen.
    if (this.session.run.isRunning) return false;
    return !this.session.report.error().message;
  }

  /**
   * Process shutdown (SIGTERM, SIGINT): a running check-up is stopped and torn down first (a waiting Plan is kept),
   * then the server closes.
   */
  public async shutdown(): Promise<void> {
    // A running Website Audit is stopped too: its browser must not outlive the server.
    getAuditRunsForServer(this)?.active?.controller.abort();
    await this.checkupRun.stop().catch(() => {});
    await this.stop();
  }

  public async stop(): Promise<void> {
    this.scheduler.stop();
    this.starts.stop();
    if (this.keepAliveTimer) clearInterval(this.keepAliveTimer);
    this.keepAliveTimer = undefined;
    await this.betaGate.close();
    // The one shared Chromium for PDF exports (T-410) would otherwise outlive the server.
    await closePdfBrowser().catch(() => {});
    // Open event streams would otherwise keep the server from ever finishing its close.
    this.stream.closeAll();
    // A usage write still in flight would otherwise write into the data folder after stop() returned.
    await this.betaGate.flush();
    return new Promise((resolve) => {
      if (this.server) {
        this.server.close(() => resolve());
        // Website Audit streams and idle keep-alive connections would keep close() waiting.
        this.server.closeAllConnections?.();
      } else {
        resolve();
      }
    });
  }

  /**
   * Beta only: each visitor sees their own check-up and nothing of anyone else's. The runner holds one
   * run at a time, so what is "current" belongs to whoever started it; to everyone else it doesn't
   * exist. True once the request has been answered here.
   */
  /** `auditMaxPages` for the status reply: the shared copy's cap on a Website Audit; absent on a local runner. */
  private auditMaxPagesField(): { auditMaxPages?: number } {
    return this.localRun ? {} : { auditMaxPages: AUDIT_LIMIT_DEFAULTS.hostedMaxPages };
  }

  private async betaScope(req: http.IncomingMessage, res: http.ServerResponse, pathname: string): Promise<boolean> {
    const method = req.method;
    if (pathname === '/api/runner/status' && method === 'GET') {
      // A Helper's reduced status is answered by the status handler (it carries `helper: true`).
      if (this.gate.isKeylessHelper(req) || this.isMine(this.currentRunId)) return false;
      const busy = this.checkupStartRefused;
      this.sendJson(res, 200, {
        isRunning: false,
        hasReport: false,
        lastRunError: null,
        lastErrorCode: null,
        phase: 'idle',
        hasPlan: false,
        runId: null,
        targetUrl: null,
        reportRunId: null,
        beta: true,
        busy,
        auditOwner: this.gate.isAuditOwner(req),
        ...this.accountFields(req),
        ...this.auditMaxPagesField(),
      });
      return true;
    }
    // What the current run offers: its plan, its changes, finishing its review.
    const ofCurrentRun =
      (pathname.startsWith('/api/runner/plan') && pathname !== '/api/runner/waiting-plans') ||
      pathname === '/api/runner/ai/finish';
    if (ofCurrentRun) return this.refuseNotMine(res, this.currentRunId);
    if ((pathname === '/api/runner/abort' || pathname === '/api/runner/stop') && method === 'POST') {
      if (this.isMine(this.currentRunId)) return false;
      this.sendJson(res, 200, { aborted: false, message: 'No run currently active' });
      return true;
    }
    if ((pathname === '/api/report' || pathname.startsWith('/api/report/download/')) && method === 'GET') {
      return this.refuseNotMine(res, this.lastReport?.runId);
    }
    if (pathname.startsWith('/api/evidence/')) {
      let rel = '';
      try {
        rel = decodeURIComponent(pathname.slice('/api/evidence/'.length));
      } catch {
        // not a path
      }
      // Ownership is read from the decoded path; one that climbs out of its run folder is nobody's.
      if (hasDotDotSegment(rel)) return this.refuseNotMine(res, undefined);
      const evidenceRun = rel.match(/^runs\/(run-\d+)\//)?.[1];
      // A run kept in the bucket belongs to its account even after a restart forgot who started it.
      if (evidenceRun && !this.isMine(evidenceRun) && (await this.storedRunHash(req, evidenceRun))) return false;
      return this.refuseNotMine(res, evidenceRun);
    }
    // Visual baselines are kept per site for the whole copy: not offered here.
    if (pathname.startsWith('/api/baselines/') || pathname.startsWith('/api/runner/baselines')) {
      if (pathname === '/api/runner/baselines' && method === 'GET') {
        this.sendJson(res, 200, []);
        return true;
      }
      this.sendJson(res, 403, {
        error: 'This is closed on the shared beta copy, so testers don’t change each other’s check-ups.',
        code: 'ERR_BETA',
      });
      return true;
    }
    return false;
  }

  /** Beta, session-counted start limit; a test calls it directly. */
  private betaLimitHit(res: http.ServerResponse): boolean {
    return this.betaGate.betaLimitHit(res);
  }

  /** An unexpected failure: logged redacted, the caller gets one fixed sentence. */
  private refuseFailure(res: http.ServerResponse, err: unknown): void {
    console.warn('[Release check-up] A request failed:', this.redactedMessage(err));
    sendJson(res, 500, { error: SERVER_FAILED });
  }

  private sendJson(res: http.ServerResponse, status: number, body: unknown): void {
    sendJson(res, status, body);
  }

  private planRouteContext(req: http.IncomingMessage, res: http.ServerResponse, url: URL): PlanRouteContext {
    return {
      session: this.session,
      req,
      res,
      url,
      broadcastRunnerEvent: (event) => this.broadcastRunnerEvent(event),
      isMine: (runId) => this.isMine(runId),
      isBeta: this.beta,
      aiFor: (context) => this.runAi.forPlan(context),
      aiBudgetFor: (settings, key, cap) => this.runAi.budgetFor(settings, key, cap),
      recordModelOutcomes: (models) => this.ai.recordOutcomes(models),
      refuseTarget: (response, target) => this.betaGate.refuseTarget(response, target),
      siteDir: () => this.siteDir(),
      testCopyOf: (typed, marked) => this.testCopyOf(typed, marked),
      onApproved: (record, specTestCases, notRun, generation) => {
        this.checkupRun.executeTesting(record, specTestCases, notRun, generation).catch((err: unknown) => {
          if (generation !== this.runGeneration || isAbortError(err)) return;
          const msg = failureText(err, this.redactedMessage(err), RUN_FAILED_TEXT);
          this.lastRunError = msg;
          this.lastErrorCode = 'ERR_TEST_EXECUTION_FAILED';
          this.phase = 'failed';
          this.isRunning = false;
          this.broadcastRunnerEvent({
            type: 'RUN_FAILED',
            runId: record.plan.runId,
            error: msg,
            code: 'ERR_TEST_EXECUTION_FAILED',
            timestamp: Date.now(),
          });
        });
      },
    };
  }

  /**
   * Whether this address is a Test Copy. Local mode: by its name (and the owner's mark), as before.
   * Shared machine: marked AND public AND the Verified Domain proof passes right now (ADR 0014).
   */
  /** The signed-in account's saved Verified Domain proof for this site, or undefined (ADR 0050). */
  private savedProofFor(typed: URL): { valid: () => Promise<boolean>; save: () => Promise<void> } | undefined {
    const account = currentAccount();
    if (!account) return undefined;
    return {
      valid: () => this.accountProofs.valid(account, typed.host),
      save: () => this.accountProofs.save(account, typed.host),
    };
  }

  private testCopyOf(typed: URL, marked: boolean): Promise<boolean> {
    return testCopyFor({
      saved: this.savedProofFor(typed),
      beta: this.beta,
      hostname: typed.hostname,
      origin: typed.origin,
      marked,
      token: () => peekProofToken(typed.origin),
      deps: this.hostChecks,
    });
  }

  /** The folder that holds one run's files: its scan, evidence and reports. */
  private runDir(runId: string): string {
    return this.session.report.dirFor(runId);
  }

  /** The newest finished run's report, so a restart still has it. */
  private async loadLatestReport(): Promise<void> {
    return this.session.report.loadLatest();
  }

  /**
   * Before `.qa-data` existed, site memory, history, the saved key and a waiting plan lived in the
   * working folder, where git could pick them up. They move once, copied first, then removed.
   */
  private async moveLegacyData(): Promise<void> {
    if (!this.legacyDataDir) return;
    for (const name of ['sites', '.qa-keys.json', '.qa-ai-models.json', '.qa-plan.json']) {
      const from = path.join(this.legacyDataDir, name);
      const to = path.join(this.dataDir, name);
      if (!(await exists(from)) || (await exists(to))) continue;
      try {
        await fs.mkdir(path.dirname(to), { recursive: true });
        await fs.cp(from, to, { recursive: true });
        await fs.rm(from, { recursive: true, force: true });
        console.log(
          `[Release check-up] Moved ${name} into ${path.relative(process.cwd(), this.dataDir) || this.dataDir}`
        );
      } catch (err) {
        console.warn(`[Release check-up] Couldn’t move ${name} into the data folder:`, this.redactedMessage(err));
      }
    }
  }

  /** The schedule routes' reach into the runner (ADR 0039): rows call these, never private members. */
  public listSchedules(): Promise<CheckupSchedule[]> {
    return this.scheduler.loadSchedules();
  }

  public addScheduleFromRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    return this.handleAddSchedule(req, res);
  }

  public toggleScheduleById(id: string, enabled: boolean): Promise<CheckupSchedule | null> {
    return this.scheduler.toggleSchedule(id, enabled);
  }

  public deleteScheduleById(id: string): Promise<boolean> {
    return this.scheduler.deleteSchedule(id);
  }

  /** What the Cloud Scheduler's call does: runs due schedules one by one and holds on until each run has finished. */
  public runScheduleTick(): Promise<TickSummary> {
    return this.scheduler.tick((schedule) => this.runSchedule(schedule), new Date(), {
      deadlineMs: Date.now() + TICK_BUDGET_MS,
    });
  }

  /**
   * What the Cloud Scheduler's cleanup call does (M3): forgets visitor sessions idle for 24 hours, and deletes
   * their folders under `<dataDir>/sessions` that have been untouched for 24 hours. Counts only.
   */
  public async purgeVisitorSessions(now: Date = new Date()): Promise<{ sessions: number; folders: number }> {
    const sessions = purgeStaleSessions(now.getTime());
    const folders = await purgeVisitorFolders(path.join(this.dataDir, 'sessions'), now.getTime(), liveVisitorFolders());
    return { sessions, folders };
  }

  private async handleAddSchedule(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const body = await readJsonBody<{
      targetUrl: string;
      name?: string;
      cadence?: 'daily' | 'weekly' | 'hourly';
      hour?: number;
      dayOfWeek?: number;
      preset?: 'full' | 'quick';
    }>(req).catch(() => null);

    if (!body || !body.targetUrl) {
      this.sendJson(res, 400, { error: 'Target URL is required' });
      return;
    }
    if (typeof body.targetUrl !== 'string') {
      this.sendJson(res, 400, { error: 'Target URL is required' });
      return;
    }

    // On the hosted copy a schedule may only aim at a public address (ADR 0014); it is checked again at run time.
    if (await this.betaGate.refuseTarget(res, body.targetUrl)) return;
    const target = body.targetUrl.trim();
    if (/^[a-z][a-z0-9+.-]*:(?!\d+(\/|$))/i.test(target) && !/^https?:\/\//i.test(target)) {
      this.sendJson(res, 400, {
        error: 'Only http and https addresses can be checked.',
        code: 'ERR_INVALID_REQUEST',
      });
      return;
    }
    const whole = (value: unknown, min: number, max: number) =>
      value === undefined || (typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max);
    if (
      !whole(body.hour, 0, 23) ||
      !whole(body.dayOfWeek, 0, 6) ||
      (body.cadence !== undefined && !['daily', 'weekly', 'hourly'].includes(body.cadence)) ||
      (body.preset !== undefined && !['full', 'quick'].includes(body.preset))
    ) {
      this.sendJson(res, 400, {
        error: 'That schedule has a value that is out of range.',
        code: 'ERR_INVALID_REQUEST',
      });
      return;
    }

    try {
      // The hosted copy has one run slot for everyone: a few schedules, not a full day of them (T-298).
      if (this.beta && (await this.scheduler.loadSchedules()).length >= MAX_HOSTED_SCHEDULES) {
        this.sendJson(res, 429, {
          error: `This copy already has ${MAX_HOSTED_SCHEDULES} schedules. Delete one before adding another.`,
          code: 'ERR_SCHEDULE_LIMIT',
        });
        return;
      }
      let hostname = body.targetUrl;
      try {
        hostname = new URL(body.targetUrl).hostname;
      } catch {}
      const schedule = await this.scheduler.addSchedule({
        targetUrl: body.targetUrl,
        name: body.name || `Checkup for ${hostname}`,
        cadence: body.cadence || 'daily',
        hour: body.hour ?? 2,
        dayOfWeek: body.dayOfWeek ?? 1,
        preset: body.preset || 'full',
        enabled: true,
      });
      this.sendJson(res, 201, schedule);
    } catch (err: unknown) {
      this.refuseFailure(res, err);
    }
  }
}
