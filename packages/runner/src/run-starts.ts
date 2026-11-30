/**
 * Who may start a check-up right now, and who is waiting. Owns the two things that decide it: the start that is
 * still under way (`inFlight`: set before anything is awaited, so two requests never both pass the check) and the
 * waiting line an account joins when the run slot is busy (ADR 0050). The line is pumped by a timer that runs only
 * while someone waits; a start that fails is kept for the account's next status.
 */
import type http from 'http';
import { Readable } from 'stream';
import { CheckupQueue, type QueueEntry } from './checkup-queue.js';
import { currentSessionId, runInSession } from './beta.js';
import { refuseBadBody, readJsonBody, sendJson } from './routes/body.js';
import type { CheckupSession } from './session/checkup-session.js';

export interface RunStartsDeps {
  readonly beta: boolean;
  readonly session: CheckupSession;
  /** How often the line is looked at while someone waits. */
  readonly queuePumpMs: number;
  /** The request carries a verified Google sign-in, on a copy in account mode. */
  isAccountCaller(req: http.IncomingMessage): boolean;
  /** The request carries the access key (cookie or header). */
  carriesAccessKey(req: http.IncomingMessage): boolean;
  /** The signed-in email of the caller, if any. */
  callerEmail(req: http.IncomingMessage): string | undefined;
  /** Beta: whether a run belongs to the visitor making this request. */
  isMine(runId: string | null | undefined): boolean;
  /** Beta only: answers 400 and returns true for an address that isn't on the public internet. */
  refuseTarget(res: http.ServerResponse, address: string | undefined): Promise<boolean>;
  /** Starts a check-up from a request body (the queue replays a saved one through this). */
  startFromRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void>;
}

export class RunStarts {
  /** Set synchronously when a start begins and cleared when it has claimed the slot or failed. */
  inFlight: Promise<void> | null = null;
  private readonly queue = new CheckupQueue();
  /** Why a queued start did not begin, kept for the account's next status. */
  private readonly failures = new Map<string, { error: string; code: string }>();
  private queueTimer: ReturnType<typeof setInterval> | undefined;
  private queueBusy = false;

  constructor(private readonly deps: RunStartsDeps) {}

  /** The run slot refuses a new Check-up: one is scanning or testing, or a benchmark or audit holds it. */
  get startRefused(): boolean {
    const run = this.deps.session.run;
    return run.kind === 'benchmark' || run.kind === 'audit' || run.phase === 'scanning' || run.phase === 'testing';
  }

  /** How many accounts are waiting for the slot. */
  get waiting(): number {
    return this.queue.length;
  }

  /** Claims `inFlight` for a start; the returned function releases it. Call before awaiting anything. */
  begin(): () => void {
    let finish!: () => void;
    this.inFlight = new Promise<void>((resolve) => (finish = resolve));
    return () => {
      this.inFlight = null;
      finish();
    };
  }

  /** Asking the status keeps a place in the line: the place (or null when not waiting). */
  position(email: string): number | null {
    return this.queue.touch(email);
  }

  /** Why this account's queued start did not begin, once; then forgotten. */
  takeFailure(email: string): { error: string; code: string } | undefined {
    const failed = this.failures.get(email);
    if (failed) this.failures.delete(email);
    return failed;
  }

  /** The account leaves the waiting line; true when it had a place. */
  leave(email: string): boolean {
    return this.queue.leave(email);
  }

  /** Server stop: the timer and the line go. */
  stop(): void {
    this.stopQueueTimer();
    this.queue.clear();
  }

  /** The account may join the waiting line: signed in on a copy in account mode, not holding the access key. */
  canQueue(req: http.IncomingMessage): boolean {
    return this.deps.isAccountCaller(req) && !this.deps.carriesAccessKey(req);
  }

  /** Another visitor's plan is waiting for review, so this visitor's start would have to wait. Inside a session. */
  othersPlanWaiting(): boolean {
    const waiting = this.deps.session.run.phase === 'awaiting-review' ? this.deps.session.plan.currentRecord : null;
    return this.deps.beta && !!waiting && !this.deps.isMine(waiting.plan.runId);
  }

  /** POST /api/runner/run while the slot is busy, from an account: joins the line. */
  async enqueue(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const email = this.deps.callerEmail(req);
    let body: { targetUrl?: unknown };
    try {
      body = await readJsonBody<{ targetUrl?: unknown }>(req);
      if (typeof body.targetUrl !== 'string' || !body.targetUrl) throw new Error();
    } catch (err) {
      refuseBadBody(res, err, {
        error: 'targetUrl is required',
        code: 'ERR_MISSING_TARGET_URL',
        suggestion: 'Please provide a valid website address to check.',
      });
      return;
    }
    if (!email || (await this.deps.refuseTarget(res, body.targetUrl as string))) return;
    const cookie = req.headers.cookie;
    const joined = this.queue.join({
      account: email,
      sessionId: currentSessionId(),
      bodyText: JSON.stringify(body),
      cookie: Array.isArray(cookie) ? cookie.join('; ') : cookie,
      remoteAddress: req.socket?.remoteAddress,
      host: req.headers.host,
      lastPoll: Date.now(),
    });
    if (!joined.joined) {
      res.setHeader('Retry-After', '60');
      sendJson(res, 429, {
        error: 'The waiting line is full right now. Try again in a few minutes.',
        code: 'ERR_QUEUE_FULL',
      });
      return;
    }
    this.failures.delete(email);
    this.startQueueTimer();
    sendJson(res, 202, { queued: true, position: joined.position });
  }

  private startQueueTimer(): void {
    if (this.queueTimer) return;
    this.queueTimer = setInterval(() => void this.pump(), this.deps.queuePumpMs);
    this.queueTimer.unref?.();
  }

  private stopQueueTimer(): void {
    if (this.queueTimer) clearInterval(this.queueTimer);
    this.queueTimer = undefined;
  }

  /**
   * Looks at the waiting line: drops places whose tab is gone, and when the slot is free starts the first one as
   * its own visitor, with a stand-in request carrying its saved body and cookie. A start that fails (no AI key,
   * the day's limit) is kept for the account's next status.
   */
  async pump(): Promise<void> {
    if (this.queueBusy) return;
    this.queueBusy = true;
    try {
      this.queue.prune();
      const entry = this.queue.peek();
      if (!entry) {
        this.stopQueueTimer();
        return;
      }
      if (this.startRefused || this.inFlight) return;
      this.queue.shift();
      const outcome = await runInSession(entry.sessionId, async () => {
        if (this.othersPlanWaiting()) return 'busy' as const;
        return this.startQueuedRun(entry);
      });
      if (outcome === 'busy') this.queue.unshift(entry);
      else if (outcome) this.failures.set(entry.account, outcome);
      if (this.queue.length === 0) this.stopQueueTimer();
    } catch (err) {
      console.error('[Release check-up] A queued check-up could not start.', err instanceof Error ? err.name : '');
    } finally {
      this.queueBusy = false;
    }
  }

  /** Starts one queued run. Null when it began, 'busy' when the slot was taken, else why it did not. */
  private async startQueuedRun(entry: QueueEntry): Promise<null | 'busy' | { error: string; code: string }> {
    const req = Object.assign(Readable.from([Buffer.from(entry.bodyText, 'utf8')]), {
      method: 'POST',
      url: '/api/runner/run',
      headers: {
        'content-type': 'application/json',
        ...(entry.cookie ? { cookie: entry.cookie } : {}),
        ...(entry.host ? { host: entry.host } : {}),
      },
      socket: { remoteAddress: entry.remoteAddress },
    }) as unknown as http.IncomingMessage;
    const answer = { status: 200, body: '' };
    const capture = {
      writeHead(status: number) {
        answer.status = status;
        return capture;
      },
      setHeader() {
        return capture;
      },
      getHeader() {
        return undefined;
      },
      write(chunk: unknown) {
        answer.body += String(chunk);
        return true;
      },
      end(chunk?: unknown) {
        if (chunk) answer.body += String(chunk);
        return capture;
      },
    } as unknown as http.ServerResponse;
    let finishStart!: () => void;
    this.inFlight = new Promise<void>((resolve) => (finishStart = resolve));
    try {
      await this.deps.startFromRequest(req, capture);
    } finally {
      this.inFlight = null;
      finishStart();
    }
    if (answer.status < 400) return null;
    let parsed: { error?: string; code?: string } = {};
    try {
      parsed = JSON.parse(answer.body) as { error?: string; code?: string };
    } catch {
      // keep the fixed text below
    }
    if (answer.status === 409 && parsed.code === 'ERR_RUN_IN_PROGRESS') return 'busy';
    return {
      error: parsed.error ?? 'The check-up could not be started. Try again.',
      code: parsed.code ?? 'ERR_START_FAILED',
    };
  }
}
