/**
 * The run's progress events: kept for replay (so a page that opens or reconnects mid-run catches up) and sent to
 * every open Server-Sent Events stream. On a shared copy a run's events go only to the visitor who started it (or,
 * for a scheduled run, to the copy's owners), and each visitor may hold only a few streams open (T-300).
 */
import type http from 'http';
import type { OrchestratorEvent } from '@qa/core';
import { currentSessionId, sessionIsOwner } from './beta.js';
import { sendJson } from './routes/body.js';
import { isResumable } from './session/run-events.js';
import type { CheckupSession } from './session/checkup-session.js';

/** The owner of a run a schedule started on the hosted copy: any signed-in owner of the copy. Never a session id (those are base64url). */
export const SCHEDULE_RUN_OWNER = '(schedule)';

/** Open event streams per visitor on a beta copy, and in total on any copy (T-300). Each one holds a Cloud Run request. */
const MAX_STREAMS_PER_VISITOR = 4;
const MAX_STREAMS = 40;

/**
 * The event id a reconnecting page last saw (LAT-10): the Last-Event-ID header, or `?lastEventId=` (the wizard's
 * way, since a browser EventSource cannot set headers on its own reconnect). Null when absent or not a whole number.
 */
function lastEventIdOf(req: http.IncomingMessage, url: URL): number | null {
  const header = req.headers['last-event-id'];
  const raw = (Array.isArray(header) ? header[0] : header) ?? url.searchParams.get('lastEventId');
  if (typeof raw !== 'string' || !/^\d{1,15}$/.test(raw.trim())) return null;
  return Number(raw.trim());
}

export interface RunStreamDeps {
  readonly beta: boolean;
  readonly session: CheckupSession;
  /** Beta: which visitor started each run. A visitor sees only their own runs, plans and reports. */
  readonly runOwners: ReadonlyMap<string, string>;
  /** Beta: whether a run belongs to the visitor making this request. */
  isMine(runId: string | null | undefined): boolean;
}

export class RunStream {
  private readonly clients = new Set<http.ServerResponse>();
  /** Beta: which visitor each open stream belongs to, so a run's events reach only the visitor who started it. */
  private readonly sessions = new Map<http.ServerResponse, string | undefined>();

  constructor(private readonly deps: RunStreamDeps) {}

  /** Keeps the event for replay and sends it to the open streams. */
  broadcast(event: OrchestratorEvent | Record<string, unknown>): void {
    this.record(event as Record<string, unknown>);
    this.send(event);
  }

  /** Sends one event to the open event streams (SSE). Does not log it: see recordRunEvent. */
  send(event: OrchestratorEvent | Record<string, unknown>): void {
    // The id the event got when the session logged it (LAT-10): a reconnecting page resumes after it.
    const id = typeof event === 'object' && event ? this.deps.session.events.idOf(event) : undefined;
    const payload = `${id === undefined ? '' : `id: ${id}\n`}data: ${JSON.stringify(event)}\n\n`;
    const eventRun =
      typeof (event as Record<string, unknown>).runId === 'string'
        ? ((event as Record<string, unknown>).runId as string)
        : this.deps.session.run.runId;
    const owner = this.deps.beta && eventRun ? this.deps.runOwners.get(eventRun) : undefined;
    for (const client of this.clients) {
      // Beta: a run's events go only to the visitor who started it.
      const mine =
        owner === SCHEDULE_RUN_OWNER
          ? sessionIsOwner(this.sessions.get(client))
          : !!owner && this.sessions.get(client) === owner;
      if (this.deps.beta && !mine) continue;
      try {
        client.write(payload);
      } catch {
        this.clients.delete(client);
      }
    }
  }

  /**
   * Keeps the event for replay. The finished report is left out (it is fetched on its own), and on a
   * very long run the oldest step events go first: only the latest step matters to someone catching up.
   */
  private record(event: Record<string, unknown>): void {
    if (!this.deps.session.run.runId) return;
    if (typeof event.runId === 'string' && event.runId !== this.deps.session.run.runId) return;
    this.deps.session.events.publish(event.type === 'RUN_COMPLETED' ? { type: event.type, runId: event.runId } : event);
  }

  /**
   * GET /api/runner/stream: opens a Server-Sent Events stream. A reconnecting page resumes after the id it last saw
   * (LAT-10); one that opens mid-run catches up on this run's events so far (beta: only the visitor's own run).
   */
  connect(req: http.IncomingMessage, res: http.ServerResponse, url: URL): void {
    if (this.refused()) {
      res.setHeader('Retry-After', '30');
      sendJson(res, 429, {
        error: 'Too many progress streams are open. Close another tab of this page and try again.',
        code: 'ERR_TOO_MANY_STREAMS',
      });
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    // `head` is the newest id this process has given out: a page holding a larger id has reached a restarted runner.
    // `resumed` is false when the page must take the whole retained log again: no id, an id from a restarted
    // runner, or events between the id and the oldest retained one that fell off the replay cap (truncated).
    const after = lastEventIdOf(req, url);
    const resumed = isResumable(this.deps.session.events, after);
    res.write(
      `data: ${JSON.stringify({ type: 'connected', timestamp: Date.now(), head: this.deps.session.events.lastId, resumed })}\n\n`
    );
    // A page that opens or reconnects mid-run catches up: this run's events so far, in order (beta: only the visitor's own run).
    // LAT-10: a resumable reconnect gets only the events after its id; otherwise the whole retained log.
    if (this.deps.isMine(this.deps.session.run.runId))
      for (const { id, event } of this.deps.session.events.since(resumed && after !== null ? after : 0))
        res.write(`id: ${id}\ndata: ${JSON.stringify({ ...event, replayed: true })}\n\n`);
    this.clients.add(res);
    if (this.deps.beta) this.sessions.set(res, currentSessionId());
    req.on('close', () => {
      this.clients.delete(res);
      this.sessions.delete(res);
    });
  }

  /** True when this request may not open another event stream: too many on the copy, or (beta) for this visitor. */
  private refused(): boolean {
    if (this.clients.size >= MAX_STREAMS) return true;
    if (!this.deps.beta) return false;
    const me = currentSessionId();
    let mine = 0;
    for (const owner of this.sessions.values()) if (owner === me) mine++;
    return mine >= MAX_STREAMS_PER_VISITOR;
  }

  /** Server stop: open event streams would otherwise keep the server from ever finishing its close. */
  closeAll(): void {
    for (const client of this.clients) client.end();
    this.clients.clear();
  }
}
