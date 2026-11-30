/**
 * Finished check-ups and their files: the Past check-ups list, one run's report, its downloads, triage and
 * "needs your judgement" edits, delete; the last run's report and downloads; and the evidence files (screenshots,
 * thumbnails) of a run. A run the folder no longer has is served from the account's bucket copy (ADR 0050).
 * Answered inline, behind the access-key gate.
 */
import type http from 'http';
import { promises as fs } from 'fs';
import path from 'path';
import { SuppressionsManager, isInside } from '@qa/core';
import type { RunnerPhase } from '@qa/types';
import type { AccountReports } from '../account-reports.js';
import { accountHash } from '../account-usage.js';
import { evidenceContentType, sendEvidenceFile } from '../evidence-file.js';
import { regradeReport } from '../regrade.js';
import type { ReportReview } from '../report-review.js';
import { isRunId } from '../session/report-store.js';
import type { ReportStore } from '../session/report-store.js';
import { readJsonBody, refuseBadBody, sendJson } from './body.js';
import {
  decodePath,
  exists,
  hasDotDotSegment,
  INVALID_ADDRESS,
  isSavedSession,
  type InlineHandler,
} from './inline-common.js';

/** The report files a run offers for download, with their content types. */
export const DOWNLOADABLE_REPORT_FILES: Record<string, string> = {
  'report.html': 'text/html; charset=utf-8',
  'report.md': 'text/markdown; charset=utf-8',
  'findings.json': 'application/json; charset=utf-8',
  'issues.md': 'text/markdown; charset=utf-8',
  'issues.html': 'text/html; charset=utf-8',
};

export interface RunRouteDeps {
  readonly outputDir: string;
  /** The finished runs: their folders, the list, the last report. */
  readonly reports: ReportStore;
  /** The run in progress (a run being scanned, tested or reviewed cannot be deleted). */
  readonly run: { readonly runId: string | null; readonly phase: RunnerPhase };
  readonly accountReports: AccountReports;
  /** Beta: whether a run belongs to the visitor making this request. */
  isMine(runId: string | null | undefined): boolean;
  /** Answers 404 and returns true when the run is another visitor's. */
  refuseNotMine(res: http.ServerResponse, runId: string | null | undefined): boolean;
  /** The signed-in email of the caller, if any. */
  callerEmail(req: http.IncomingMessage): string | undefined;
  /** The caller holds the access key or is an audit owner (may read anyone's saved run). */
  isOwnerCaller(req: http.IncomingMessage): boolean;
  /** Edits of a finished report: writes it back to its run folder, and the visual review of what was left. */
  readonly review: Pick<ReportReview, 'save' | 'review' | 'pendingFor'>;
}

/** What finding a saved run's bucket folder needs: who the caller is and whether they own the copy. */
export type StoredRunLookup = Pick<RunRouteDeps, 'accountReports' | 'callerEmail' | 'isOwnerCaller'>;

/**
 * The bucket folder (account hash) that holds this run for this caller: their own saved run, or, for the owner
 * (access key or AUDIT_OWNER_EMAILS), whoever's it is. Null when the caller may not read it or it is not there.
 */
export async function storedRunHash(
  deps: StoredRunLookup,
  req: http.IncomingMessage,
  runId: string
): Promise<string | null> {
  const email = deps.callerEmail(req);
  if (email && (await deps.accountReports.has(email, runId))) return accountHash(email);
  if (deps.isOwnerCaller(req)) return deps.accountReports.locate(runId);
  return null;
}

export function createRunRoutes(deps: RunRouteDeps): InlineHandler {
  /** Serves a saved run's report or download from the bucket. True when it answered. */
  async function serveStoredRun(
    hash: string,
    runId: string,
    action: string | undefined,
    file: string | undefined,
    res: http.ServerResponse
  ): Promise<boolean> {
    if (!action) {
      const bytes = await deps.accountReports.read(hash, runId, 'report.json');
      if (!bytes) return false;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(Buffer.from(bytes));
      return true;
    }
    const contentType = file ? DOWNLOADABLE_REPORT_FILES[file] : undefined;
    if (action !== 'download' || !file || !contentType) return false;
    const bytes = await deps.accountReports.read(hash, runId, file);
    if (!bytes) return false;
    const [base, ext] = file.split('.');
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Disposition': `attachment; filename="${base}-${runId}.${ext}"`,
    });
    res.end(Buffer.from(bytes));
    return true;
  }

  async function handleRuns(rest: string, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if ((rest === '' || rest === '/') && req.method === 'GET') {
      const mine = (await deps.reports.list()).filter((r) => deps.isMine(r.runId));
      // Reports kept in the bucket for 30 days (ADR 0050): this account's, besides the ones still on disk.
      const email = deps.callerEmail(req);
      const saved = email ? await deps.accountReports.list(email) : [];
      const known = new Set(mine.map((r) => r.runId));
      const merged = [...mine, ...saved.filter((r) => !known.has(r.runId))].sort((a, b) =>
        b.timestamp.localeCompare(a.timestamp)
      );
      sendJson(res, 200, { runs: merged });
      return;
    }
    const [, runId, action, file] = rest.split('/');
    if (!runId || !isRunId(runId)) {
      sendJson(res, 404, { error: 'No such check-up' });
      return;
    }
    // The local folder is gone (a cold start) or the run is not this visitor's in memory: the bucket copy, when
    // this account (or the owner) has one (ADR 0050).
    if (req.method === 'GET' && (!action || action === 'download')) {
      const localHere =
        deps.isMine(runId) &&
        (await fs.stat(deps.reports.dirFor(runId)).then(
          () => true,
          () => false
        ));
      if (!localHere) {
        const hash = await storedRunHash(deps, req, runId);
        if (hash && (await serveStoredRun(hash, runId, action, file, res))) return;
      }
    }
    if (deps.refuseNotMine(res, runId)) return;

    if (!action && req.method === 'GET') {
      const report = await deps.reports.read(runId);
      if (!report) sendJson(res, 404, { error: 'That check-up’s report isn’t there any more.' });
      else sendJson(res, 200, report);
      return;
    }

    // POST triage { titles, status: 'Intended' | 'False Positive' | null, reason? }: the person says a
    // problem is intended, or not a problem (null undoes it). The report is updated, and the site's
    // next check-ups remember it.
    if (action === 'triage' && req.method === 'POST') {
      let body: { titles?: string[]; status?: 'Intended' | 'False Positive' | null; reason?: string };
      try {
        body = await readJsonBody(req);
      } catch (err) {
        refuseBadBody(res, err);
        return;
      }
      const report = await deps.reports.read(runId);
      const titles = Array.isArray(body.titles) ? body.titles.filter((t) => typeof t === 'string') : [];
      if (!report || titles.length === 0) {
        sendJson(res, report ? 400 : 404, {
          error: report ? 'Say which problem.' : 'That check-up’s report isn’t there any more.',
        });
        return;
      }
      let host: string | undefined;
      try {
        host = new URL(report.targetUrl).host;
      } catch {
        // rules for every site
      }
      const status = body.status === 'Intended' || body.status === 'False Positive' ? body.status : null;
      for (const f of report.findings) {
        if (!titles.includes(f.title)) continue;
        f.triageStatus = status ?? 'Pending';
        f.triageReason = status ? body.reason?.trim() || undefined : undefined;
      }
      const suppressions = new SuppressionsManager(deps.outputDir);
      if (status) {
        for (const title of titles) {
          await suppressions.saveSuppression({
            findingTitle: title,
            triageStatus: status,
            reason: body.reason?.trim() || undefined,
            dateAdded: new Date().toISOString(),
            host,
          });
        }
      } else {
        await suppressions.removeSuppressions(titles, host);
      }
      // The grades, what to improve and the verdict follow.
      regradeReport(report);
      await deps.review.save(report);
      if (deps.reports.last?.runId === runId) deps.reports.set(report);
      sendJson(res, 200, report);
      return;
    }

    // POST accept-judgement { titles, accept? }: the person has judged these "Needs your judgement"
    // items and counts them as problems (accept: false puts them back). The verdict, grades and
    // recommendations follow from the findings; the issues files are written again.
    if (action === 'accept-judgement' && req.method === 'POST') {
      let body: { titles?: string[]; accept?: boolean };
      try {
        body = await readJsonBody(req);
      } catch (err) {
        refuseBadBody(res, err);
        return;
      }
      const report = await deps.reports.read(runId);
      const titles = Array.isArray(body.titles) ? body.titles.filter((t) => typeof t === 'string') : [];
      if (!report || titles.length === 0) {
        sendJson(res, report ? 400 : 404, {
          error: report ? 'Say which item.' : 'That check-up’s report isn’t there any more.',
        });
        return;
      }
      const accept = body.accept !== false;
      for (const f of report.findings) {
        if (!f.needsJudgement || !titles.includes(f.title)) continue;
        f.judgementAccepted = accept || undefined;
        f.needsConfirmation = accept ? undefined : true;
      }
      regradeReport(report);
      await deps.review.save(report);
      if (deps.reports.last?.runId === runId) deps.reports.set(report);
      sendJson(res, 200, report);
      return;
    }

    if (action === 'download' && req.method === 'GET') {
      const contentType = file ? DOWNLOADABLE_REPORT_FILES[file] : undefined;
      if (!file || !contentType) {
        sendJson(res, 404, { error: 'Unknown report file' });
        return;
      }
      try {
        const content = await fs.readFile(path.join(deps.reports.dirFor(runId), file));
        let host = 'site';
        try {
          host =
            new URL((await deps.reports.read(runId))?.targetUrl || '').host.replace(/[^a-z0-9.-]/gi, '_') || 'site';
        } catch {
          // keep "site"
        }
        const [base, ext] = file.split('.');
        res.writeHead(200, {
          'Content-Type': contentType,
          'Content-Disposition': `attachment; filename="${base}-${host}-${runId}.${ext}"`,
        });
        res.end(content);
      } catch {
        sendJson(res, 404, { error: `${file} isn’t there for that check-up.` });
      }
      return;
    }

    if (!action && req.method === 'DELETE') {
      if (
        runId === deps.run.runId &&
        (deps.run.phase === 'scanning' || deps.run.phase === 'testing' || deps.run.phase === 'awaiting-review')
      ) {
        sendJson(res, 409, { error: 'That check-up is still in progress. Stop it first.' });
        return;
      }
      await fs.rm(deps.reports.dirFor(runId), { recursive: true, force: true });
      if (deps.reports.last?.runId === runId) {
        deps.reports.set(null);
        await deps.reports.loadLatest();
      }
      sendJson(res, 200, { deleted: true });
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  }

  async function handleReportDownload(fileName: string, res: http.ServerResponse): Promise<void> {
    const contentType = DOWNLOADABLE_REPORT_FILES[fileName];
    if (!contentType) {
      sendJson(res, 404, { error: 'Unknown report file' });
      return;
    }
    if (!deps.reports.last) {
      sendJson(res, 404, { error: 'No completed run yet' });
      return;
    }
    try {
      // The latest run's own copy; runs from before per-run folders wrote to the top of the folder.
      const own = path.join(deps.reports.dirFor(deps.reports.last.runId), fileName);
      const content = await fs.readFile((await exists(own)) ? own : path.join(deps.outputDir, fileName));
      res.writeHead(200, {
        'Content-Type': contentType,
        'Content-Disposition': `attachment; filename="${fileName}"`,
      });
      res.end(content);
    } catch {
      sendJson(res, 404, { error: `${fileName} was not written for the last run` });
    }
  }

  /** GET /api/evidence/<path>: a file under the output folder, never a saved sign-in session. */
  async function handleEvidence(relPath: string, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (hasDotDotSegment(relPath)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('Forbidden');
      return;
    }
    const targetFile = path.resolve(deps.outputDir, relPath);
    // Checked again on the path the file system really opens, so neither a link nor another
    // spelling of the same folder can reach a saved session.
    const realTarget = await fs.realpath(targetFile).catch(() => null);
    const realRoot = realTarget ? await fs.realpath(deps.outputDir).catch(() => deps.outputDir) : deps.outputDir;
    const forbidden =
      !isInside(deps.outputDir, targetFile) ||
      isSavedSession(deps.outputDir, targetFile) ||
      (realTarget !== null && (!isInside(realRoot, realTarget) || isSavedSession(realRoot, realTarget)));
    if (forbidden) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('Forbidden');
      return;
    }
    try {
      const stat = await fs.stat(targetFile);
      if (!stat.isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Not a file');
        return;
      }
      sendEvidenceFile(req, res, targetFile, stat, evidenceContentType(path.extname(targetFile)));
    } catch {
      if (relPath.endsWith('product-context.md')) {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('');
        return;
      }
      // The run's folder is gone: the bucket copy, for the account that owns it (ADR 0050).
      const saved = relPath.match(/^runs\/([^/]+)\/(.+)$/);
      const hash = saved && isRunId(saved[1]) ? await storedRunHash(deps, req, saved[1]) : null;
      const bytes = saved && hash ? await deps.accountReports.read(hash, saved[1], saved[2]) : null;
      if (bytes) {
        res.writeHead(200, {
          'Content-Type': evidenceContentType(path.extname(relPath)),
          'Cache-Control': 'private, max-age=300',
        });
        res.end(Buffer.from(bytes));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end(`Evidence file not found: ${relPath}`);
    }
  }

  /**
   * Finishes the visual review of the latest run: the screens it didn't get to, with the vision
   * model, within what's left of the AI Request Budget.
   */
  async function handleAiFinish(res: http.ServerResponse): Promise<void> {
    const report = deps.reports.last;
    if (!report) {
      sendJson(res, 404, { error: 'No report available to finish AI review' });
      return;
    }
    const pending = deps.review.pendingFor(report.runId);
    if (pending.length === 0) {
      sendJson(res, 200, {
        completed: true,
        message: 'No remaining screens to review',
        reviewedCount: 0,
        remainingCount: 0,
        addedFindingsCount: 0,
        grades: report.grades,
      });
      return;
    }
    const reviewed = await deps.review.review(report, pending);
    if (!reviewed) {
      sendJson(res, 409, {
        error: 'No AI model that reads screenshots is set up. Choose one in Settings.',
        code: 'ERR_NO_VISION_MODEL',
      });
      return;
    }
    await deps.review.save(report);
    sendJson(res, 200, {
      completed: reviewed.remaining === 0,
      reviewedCount: reviewed.reviewed,
      remainingCount: reviewed.remaining,
      addedFindingsCount: reviewed.added,
      grades: report.grades,
      note: reviewed.note,
    });
  }

  return async ({ req, res, pathname }) => {
    // Past check-ups: GET /api/runs, GET /api/runs/<runId>, GET /api/runs/<runId>/download/<file>,
    // DELETE /api/runs/<runId>
    if (pathname === '/api/runs' || pathname.startsWith('/api/runs/')) {
      await handleRuns(pathname.slice('/api/runs'.length), req, res);
      return true;
    }

    // POST /api/runner/ai/finish (Task 2.4: finish visual review on remaining screens)
    if (pathname === '/api/runner/ai/finish' && req.method === 'POST') {
      await handleAiFinish(res);
      return true;
    }

    // GET /api/report — last completed run's ReleaseReport
    if (pathname === '/api/report' && req.method === 'GET') {
      if (!deps.reports.last) {
        sendJson(res, 404, { error: 'No completed run yet' });
        return true;
      }
      sendJson(res, 200, deps.reports.last);
      return true;
    }

    // GET /api/report/download/<report.md|findings.json> — the run's files, byte-for-byte
    if (pathname.startsWith('/api/report/download/') && req.method === 'GET') {
      await handleReportDownload(pathname.replace('/api/report/download/', ''), res);
      return true;
    }

    // GET /api/evidence/* — static evidence file serving, rooted at this runner's own output
    // dir. A run's files are under runs/<runId>/ (evidence, page thumbnails, its reports).
    if (pathname.startsWith('/api/evidence/') && req.method === 'GET') {
      const relPath = decodePath(pathname.replace('/api/evidence/', ''));
      if (relPath === null) {
        sendJson(res, 400, INVALID_ADDRESS);
        return true;
      }
      await handleEvidence(relPath, req, res);
      return true;
    }
    return false;
  };
}
