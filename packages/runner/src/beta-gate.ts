/**
 * What the shared (beta) copy refuses and counts: addresses that are not on the public internet (and the egress
 * proxy that enforces it for every browser request, ADR 0014), the routes that change what every tester sees, and
 * the per-visitor, per-account and per-day start limits, kept in the audit store so a restart does not reset them
 * (T-301, ADR 0050). Outside beta every check here lets the request through.
 */
import type http from 'http';
import {
  makeRequestGuard,
  setBrowserPolicy,
  startEgressProxy,
  type EgressProxy,
  type EgressProxyOptions,
  type NetDeps,
} from '@qa/core';
import type { AccountUsage } from './account-usage.js';
import {
  betaDayUsage,
  claimBetaRun,
  currentSessionId,
  refusedTarget,
  restoreBetaDayUsage,
  visitorHit,
  type BetaLimits,
} from './beta.js';
import type { AuditDailyLimiter } from './helpers/index.js';
import { sendJson } from './routes/body.js';
import type { UsageLedger } from './usage-ledger.js';

export interface BetaGateDeps {
  readonly beta: boolean;
  readonly hostChecks: NetDeps | undefined;
  readonly egressConnect: EgressProxyOptions['connect'];
  readonly betaLimits: BetaLimits;
  readonly usageLedger: UsageLedger;
  readonly accountUsage: AccountUsage;
  readonly auditLimiter: AuditDailyLimiter;
  /** The signed-in account's email, only on a copy in account mode. */
  accountEmail(req: http.IncomingMessage): string | undefined;
}

export class BetaGate {
  private egress: EgressProxy | undefined;

  constructor(private readonly deps: BetaGateDeps) {}

  /** Starts the egress proxy: a shared machine checks every browser request, nothing may reach a non-public address. */
  async open(): Promise<void> {
    if (!this.deps.beta) return;
    this.egress = await startEgressProxy({ lookup: this.deps.hostChecks?.lookup, connect: this.deps.egressConnect });
    setBrowserPolicy({ guard: makeRequestGuard(this.deps.hostChecks), proxy: this.egress.url });
  }

  /** Today's counts from before a restart (T-301). Unreadable or another day's: start from zero. */
  async restoreUsage(): Promise<void> {
    const today = betaDayUsage();
    const stored = await this.deps.usageLedger.load(today.day);
    if (stored) {
      restoreBetaDayUsage({ day: stored.day, count: stored.copyStarts });
      this.deps.auditLimiter.restore(stored.day, stored.auditStarts);
    }
  }

  /** Takes the browser policy off and closes the egress proxy. */
  async close(): Promise<void> {
    if (this.deps.beta) setBrowserPolicy(null);
    await this.egress?.close();
    this.egress = undefined;
  }

  /** A usage write still in flight would otherwise write into the data folder after stop() returned. */
  async flush(): Promise<void> {
    await this.deps.usageLedger.flush();
    await this.deps.accountUsage.flush();
  }

  /** Routes that change what every tester sees; shut on a beta copy. */
  closedInBeta(method: string | undefined, pathname: string): boolean {
    if (method === 'POST' && pathname === '/api/runner/spec-override') return true;
    if (method === 'POST' && pathname === '/api/settings/defaults') return true;
    // Triage is remembered for the whole copy's next check-ups; judgement edits a stored report.
    if (method === 'POST' && /^\/api\/runs\/[^/]+\/(triage|accept-judgement)$/.test(pathname)) return true;
    return method === 'DELETE' && (pathname.startsWith('/api/runs/') || pathname.startsWith('/api/runner/baselines/'));
  }

  /** Beta only: answers 400 and returns true when a tester asked for an address that isn't on the public internet. */
  async refuseTarget(res: http.ServerResponse, address: string | undefined): Promise<boolean> {
    if (!this.deps.beta || !address) return false;
    const reason = await refusedTarget(address, this.deps.hostChecks?.lookup);
    if (!reason) {
      this.allowTargetPort(address);
      return false;
    }
    sendJson(res, 400, {
      reachable: false,
      reason: 'private-address',
      code: 'ERR_PRIVATE_TARGET',
      error: reason,
      suggestion: reason,
    });
    return true;
  }

  /** A public target on an explicit port (https://example.com:8443) is let through the egress proxy; other ports stay refused. */
  allowTargetPort(address: string): void {
    if (!this.egress) return;
    const text = address.trim();
    let port = 0;
    try {
      port = Number(new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`).port);
    } catch {
      return;
    }
    if (port) this.egress.allowPort(port);
  }

  /**
   * Beta only: counts this start against the visitor's and the day's limits. Answers 429 and returns true
   * when one is reached. Call it after every other check, so a refused start costs nothing. Counted: check-up
   * and comparison starts, sign-in tests (each opens a browser) and Smoke Check-ups. Not counted: preflight (no browser run) and the plan routes, which continue an
   * already counted check-up (known gap: include-host / add-page can repeat within one plan; the day's cap
   * and one run at a time bound it). Keyed on the session, never the address.
   */
  /** Writes today's counted starts to the audit store, so a restart keeps them (T-301). */
  saveUsage(): void {
    const today = betaDayUsage();
    void this.deps.usageLedger.save({
      day: today.day,
      copyStarts: today.count,
      auditStarts: this.deps.auditLimiter.snapshot(today.day),
    });
  }

  /** Beta, session-counted: the visitor's own count and the day's cap. Account callers go through `startLimitHit`. */
  betaLimitHit(res: http.ServerResponse): boolean {
    if (!this.deps.beta) return false;
    const hit = claimBetaRun(currentSessionId(), { limits: this.deps.betaLimits });
    if (!hit) {
      this.saveUsage();
      return false;
    }
    return this.sendLimitHit(res, hit);
  }

  /**
   * Beta start limits for this request. A signed-in account (ADR 0050) is counted by its email, saved in the
   * store, so a restart or a new browser does not reset it; everyone else by the visitor session, as before.
   */
  async startLimitHit(req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> {
    if (!this.deps.beta) return false;
    const email = this.deps.accountEmail(req);
    if (!email) return this.betaLimitHit(res);
    const day = betaDayUsage().day;
    this.deps.accountUsage.dropOtherDays(day);
    await this.deps.accountUsage.load(day, email);
    // Check, claim the day's cap, then count: synchronous after the load, so a refused start costs nothing.
    if (this.deps.accountUsage.count(day, email) >= this.deps.betaLimits.perVisitor) {
      return this.sendLimitHit(res, visitorHit(this.deps.betaLimits.perVisitor));
    }
    const hit = claimBetaRun(currentSessionId(), { limits: this.deps.betaLimits, ignoreVisitor: true });
    if (hit) return this.sendLimitHit(res, hit);
    this.deps.accountUsage.increment(day, email);
    this.saveUsage();
    return false;
  }

  private sendLimitHit(
    res: http.ServerResponse,
    hit: { error: string; suggestion: string; scope: string; resetsAt: string }
  ): true {
    sendJson(res, 429, {
      error: hit.error,
      code: 'ERR_BETA_LIMIT',
      suggestion: hit.suggestion,
      scope: hit.scope,
      resetsAt: hit.resetsAt,
    });
    return true;
  }
}
