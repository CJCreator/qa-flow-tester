/**
 * Review of a finished run after the fact: the AI's visual look at the run's screens (which ones it has not got to
 * yet are remembered for "Finish the visual review"), and writing a report that was changed after the run (visual
 * review done, a problem marked as intended) back to its files and its summary. One place owns that state, so the
 * check-up, the Past check-ups edits and the "finish" button all see the same pending screens.
 */
import { promises as fs } from 'fs';
import path from 'path';
import {
  BudgetSpentError,
  PacedAI,
  VisualReviewer,
  buildIssuesModel,
  generateSingleFileHtmlReport,
  renderIssuesHtml,
  renderIssuesMarkdown,
  type VisualReviewItemInput,
} from '@qa/core';
import { releaseVerdict } from '@qa/types';
import type { AIProviderType, DiscoveryDraft, ReleaseReport, RunSummary } from '@qa/types';
import { addTokens } from './ai-tokens.js';
import type { AiSettings } from './ai-settings.js';
import { regradeReport } from './regrade.js';
import { VISUAL_REVIEW_CALLS, type RunAi } from './run-ai.js';
import { screensForReview } from './session/checkup-session.js';
import type { ReportStore } from './session/report-store.js';

export interface ReportReviewOptions {
  readonly ai: AiSettings;
  readonly runAi: RunAi;
  readonly reports: ReportStore;
}

export class ReportReview {
  private readonly ai: AiSettings;
  private readonly runAi: RunAi;
  private readonly reports: ReportStore;
  /** Screens of the latest run the visual review hasn't looked at yet: "Finish the visual review" does them. */
  private pending: { runId: string; screens: VisualReviewItemInput[] } | null = null;

  constructor(options: ReportReviewOptions) {
    this.ai = options.ai;
    this.runAi = options.runAi;
    this.reports = options.reports;
  }

  /** The screens of this run the visual review has not looked at yet. */
  pendingFor(runId: string): VisualReviewItemInput[] {
    return this.pending?.runId === runId ? this.pending.screens : [];
  }

  screensFor(report: ReleaseReport, draft?: DiscoveryDraft): VisualReviewItemInput[] {
    return screensForReview(report, draft, this.reports.dirFor(report.runId));
  }

  /**
   * The AI's visual review of `screens`, added to the report: its findings, the grades again, and
   * what's left for later. Null when no model that reads screenshots is set up.
   */
  async review(
    report: ReleaseReport,
    screens: VisualReviewItemInput[],
    /** The run's own AI, when it was started with a key and models of its own. */
    runAi?: { provider: AIProviderType; apiKey?: string; vision?: string }
  ): Promise<{ reviewed: number; remaining: number; added: number; note?: string; outOfRequests?: boolean } | null> {
    const saved = await this.ai.setup();
    // A key given with the run is the one to use; otherwise the one saved on this computer.
    const setup = runAi?.apiKey ? { provider: runAi.provider, key: runAi.apiKey, vision: runAi.vision } : saved;
    if (!setup.key || !setup.vision) return null;
    const budget = await this.runAi.budgetFor({ provider: setup.provider }, setup.key);
    const paced = new PacedAI(
      this.runAi.make(setup.provider, setup.key, setup.vision),
      Math.min(budget.left ?? Infinity, VISUAL_REVIEW_CALLS),
      {
        model: setup.vision,
      }
    );
    const result = await new VisualReviewer().reviewScreens(screens, paced, { maxCalls: VISUAL_REVIEW_CALLS });
    report.aiUsage = addTokens(report.aiUsage, paced.tokens);
    await this.ai.recordOutcomes(paced.models);
    this.pending =
      result.remainingScreens.length > 0 ? { runId: report.runId, screens: result.remainingScreens } : null;
    if (result.findings.length > 0) report.findings.push(...result.findings);
    if (result.reviewedCount > 0) {
      regradeReport(report, ['ai-review']);
    }
    report.visualReview = {
      reviewed: (report.visualReview?.reviewed ?? 0) + result.reviewedCount,
      total: report.visualReview?.total ?? screens.length,
      remaining: result.remainingScreens.length,
    };
    return {
      reviewed: result.reviewedCount,
      remaining: result.remainingScreens.length,
      added: result.findings.length,
      note: result.note,
      outOfRequests: !result.stoppedBy || result.stoppedBy instanceof BudgetSpentError,
    };
  }

  /**
   * Writes a report changed after the run (the visual review finished, a problem marked as intended)
   * back to its files, and its verdict to the summary Past check-ups lists.
   */
  async save(report: ReleaseReport): Promise<void> {
    const dir = this.reports.dirFor(report.runId);
    await generateSingleFileHtmlReport(report, { outputDir: dir }).catch(() => {});
    // The issues files follow the report (an accepted judgement item now counts).
    try {
      const model = buildIssuesModel(report);
      await fs.writeFile(path.join(dir, 'issues.md'), renderIssuesMarkdown(model), 'utf8');
      await fs.writeFile(path.join(dir, 'issues.html'), await renderIssuesHtml(model, dir), 'utf8');
    } catch {
      // the report's own files are what matter
    }
    await fs.writeFile(path.join(dir, 'report.json'), JSON.stringify(report), 'utf8').catch(() => {});
    const summaryFile = path.join(dir, 'summary.json');
    const summary = JSON.parse(await fs.readFile(summaryFile, 'utf8').catch(() => 'null')) as RunSummary | null;
    if (!summary) return;
    const verdict = releaseVerdict(report.findings, undefined, report.grades, report.coverage);
    await fs
      .writeFile(
        summaryFile,
        JSON.stringify(
          { ...summary, ready: verdict.ready, stamp: verdict.stamp, reason: verdict.reason, counts: verdict.counts },
          null,
          2
        ),
        'utf8'
      )
      .catch(() => {});
    // The summary changed in place; the folder's time did not, so the cached index would stay stale.
    this.reports.invalidate();
  }
}
