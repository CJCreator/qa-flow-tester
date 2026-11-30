/**
 * Visual baselines and spec-drift overrides: the approved reference images (list, serve, accept, delete) and the
 * owner's recorded decisions on drifted requirements. Answered inline, behind the access-key gate.
 */
import type http from 'http';
import { promises as fs } from 'fs';
import path from 'path';
import { isInside } from '@qa/core';
import type { Breakpoint, ReleaseReport } from '@qa/types';
import { evidenceUrl } from '../evidence-url.js';
import { readJsonBody, sendJson } from './body.js';
import { decodePath, INVALID_ADDRESS, isSavedSession, type InlineHandler } from './inline-common.js';

export interface BaselineRouteDeps {
  readonly baselineDir: string;
  readonly outputDir: string;
  readonly dataDir: string;
  /** The last completed report: where a baseline's visual-regression finding is read from. */
  lastReport(): ReleaseReport | null;
  /** An unexpected failure: logged redacted, the caller gets one fixed sentence. */
  refuseFailure(res: http.ServerResponse, err: unknown): void;
}

export function createBaselineRoutes(deps: BaselineRouteDeps): InlineHandler {
  async function handleServeBaseline(fileName: string, res: http.ServerResponse): Promise<void> {
    const target = path.resolve(deps.baselineDir, fileName);
    if (!isInside(deps.baselineDir, target)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('Forbidden');
      return;
    }
    try {
      const data = await fs.readFile(target);
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(data);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Baseline image not found');
    }
  }

  async function handleListBaselines(res: http.ServerResponse): Promise<void> {
    try {
      await fs.mkdir(deps.baselineDir, { recursive: true });
      const entries = await fs.readdir(deps.baselineDir, { withFileTypes: true });
      const items = [];

      // Check current report for any visual diff findings
      const visualFindings = (deps.lastReport()?.findings || []).filter(
        (f) => f.checker === 'design-standards' && f.title?.toLowerCase().includes('visual regression')
      );

      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.png')) continue;
        const stat = await fs.stat(path.join(deps.baselineDir, entry.name));
        const base = entry.name.slice(0, -4);
        const matchBp = base.match(/(375px|768px|1440px)$/);
        const breakpoint = (matchBp ? matchBp[1] : '1440px') as Breakpoint;
        const testCaseId = matchBp ? base.slice(0, -matchBp[1].length - 1) : base;

        // The baseline's file name (site, Plan Item, role, breakpoint) is the finding's reference: the finding says
        // `Matches approved baseline <path>`, so the last path segment is compared with this file name.
        const matchingFinding = visualFindings.find(
          (f) => f.where.breakpoint === breakpoint && f.expectedVsActual.expected.split(/[\\/]/).pop() === entry.name
        );

        let diffPercent: number | undefined;
        let diffUrl: string | undefined;
        let currentUrl: string | undefined;

        if (matchingFinding) {
          const matchPercent = matchingFinding.expectedVsActual.actual?.match(/([\d.]+)%\s+of pixels differ/);
          if (matchPercent) diffPercent = parseFloat(matchPercent[1]);
          const runId = deps.lastReport()?.runId ?? '';
          diffUrl = evidenceUrl(deps.outputDir, runId, matchingFinding.evidence?.screenshotPath);
          currentUrl = evidenceUrl(deps.outputDir, runId, matchingFinding.evidence?.currentScreenshotPath);
        }

        items.push({
          id: base,
          testCaseId,
          breakpoint,
          fileName: entry.name,
          fileSizeBytes: stat.size,
          updatedAt: stat.mtime.toISOString(),
          previewUrl: `/api/baselines/${encodeURIComponent(entry.name)}`,
          hasRegression: !!matchingFinding,
          diffPercent,
          diffUrl,
          currentUrl,
        });
      }

      sendJson(res, 200, items);
    } catch (err: unknown) {
      deps.refuseFailure(res, err);
    }
  }

  async function handleAcceptBaseline(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const body = await readJsonBody<{ id: string; currentEvidencePath?: string }>(req).catch(() => null);
    if (!body || typeof body.id !== 'string' || !body.id) {
      sendJson(res, 400, { error: 'Missing baseline id' });
      return;
    }
    if (!/^[\w-]+$/.test(body.id)) {
      sendJson(res, 400, { error: 'That baseline id is not allowed.' });
      return;
    }
    try {
      await fs.mkdir(deps.baselineDir, { recursive: true });
      const dest = path.join(deps.baselineDir, `${body.id}.png`);
      if (!isInside(deps.baselineDir, dest)) {
        sendJson(res, 403, { error: 'Forbidden' });
        return;
      }
      if (body.currentEvidencePath) {
        // The Visual Baselines screen sends the address it showed (`/api/evidence/...`); a plain path under the
        // output folder is accepted too.
        const given = String(body.currentEvidencePath);
        const EVIDENCE_PREFIX = '/api/evidence/';
        const rel = given.startsWith(EVIDENCE_PREFIX) ? decodePath(given.slice(EVIDENCE_PREFIX.length)) : given;
        const src = rel === null ? null : path.resolve(deps.outputDir, rel);
        if (src && isInside(deps.outputDir, src) && !isSavedSession(deps.outputDir, src)) {
          await fs.copyFile(src, dest);
        }
      }
      sendJson(res, 200, { ok: true, id: body.id });
    } catch (err: unknown) {
      deps.refuseFailure(res, err);
    }
  }

  async function handleDeleteBaseline(id: string, res: http.ServerResponse): Promise<void> {
    const cleanId = id.replace(/\.png$/, '');
    const target = path.join(deps.baselineDir, `${cleanId}.png`);
    if (!isInside(deps.baselineDir, target)) {
      sendJson(res, 403, { error: 'Forbidden' });
      return;
    }
    try {
      await fs.unlink(target);
      sendJson(res, 200, { ok: true });
    } catch {
      sendJson(res, 404, { error: 'Baseline not found' });
    }
  }

  async function handleRecordSpecOverride(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const body = await readJsonBody<{
      requirementId: string;
      runId?: string;
      reason?: string;
      status?: 'retired' | 'updated' | 'postponed';
      newSelector?: string;
      newUrlPath?: string;
    }>(req).catch(() => null);

    if (!body || !body.requirementId) {
      sendJson(res, 400, { error: 'requirementId is required' });
      return;
    }

    try {
      await fs.mkdir(deps.dataDir, { recursive: true });
      const filePath = path.join(deps.dataDir, 'spec-overrides.json');
      let records: Array<{
        id: string;
        requirementId: string;
        runId?: string;
        reason?: string;
        status?: 'retired' | 'updated' | 'postponed';
        newSelector?: string;
        newUrlPath?: string;
        timestamp: string;
      }> = [];

      try {
        const raw = await fs.readFile(filePath, 'utf8');
        records = JSON.parse(raw);
        if (!Array.isArray(records)) records = [];
      } catch {
        records = [];
      }

      const newRecord = {
        id: `spec-override-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        requirementId: body.requirementId,
        runId: body.runId,
        reason: body.reason || 'Spec updated/changed in product',
        status: body.status || 'updated',
        newSelector: body.newSelector,
        newUrlPath: body.newUrlPath,
        timestamp: new Date().toISOString(),
      };

      const existingIdx = records.findIndex((r) => r.requirementId === body.requirementId);
      if (existingIdx >= 0) {
        records[existingIdx] = newRecord;
      } else {
        records.push(newRecord);
      }

      await fs.writeFile(filePath, JSON.stringify(records, null, 2), 'utf8');
      sendJson(res, 200, { ok: true, override: newRecord });
    } catch (err: unknown) {
      deps.refuseFailure(res, err);
    }
  }

  async function handleListSpecOverrides(res: http.ServerResponse): Promise<void> {
    try {
      const filePath = path.join(deps.dataDir, 'spec-overrides.json');
      try {
        const raw = await fs.readFile(filePath, 'utf8');
        const records = JSON.parse(raw);
        sendJson(res, 200, Array.isArray(records) ? records : []);
      } catch {
        sendJson(res, 200, []);
      }
    } catch (err: unknown) {
      deps.refuseFailure(res, err);
    }
  }

  return async ({ req, res, pathname }) => {
    // GET /api/baselines/* — static visual baseline image serving
    if (pathname.startsWith('/api/baselines/') && req.method === 'GET') {
      const baselineId = decodePath(pathname.replace('/api/baselines/', ''));
      if (baselineId === null) {
        sendJson(res, 400, INVALID_ADDRESS);
        return true;
      }
      await handleServeBaseline(baselineId, res);
      return true;
    }

    // Visual Baseline API
    if (pathname === '/api/runner/baselines' && req.method === 'GET') {
      await handleListBaselines(res);
      return true;
    }
    if (pathname === '/api/runner/baselines/accept' && req.method === 'POST') {
      await handleAcceptBaseline(req, res);
      return true;
    }
    if (pathname.startsWith('/api/runner/baselines/') && req.method === 'DELETE') {
      const baselineId = decodePath(pathname.replace('/api/runner/baselines/', ''));
      if (baselineId === null) {
        sendJson(res, 400, INVALID_ADDRESS);
        return true;
      }
      await handleDeleteBaseline(baselineId, res);
      return true;
    }

    // Spec Drift Overrides API (FR-2.6, FR-9.4.1)
    if (pathname === '/api/runner/spec-override' && req.method === 'POST') {
      await handleRecordSpecOverride(req, res);
      return true;
    }
    if (pathname === '/api/runner/spec-overrides' && req.method === 'GET') {
      await handleListSpecOverrides(res);
      return true;
    }
    return false;
  };
}
