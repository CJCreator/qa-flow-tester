/**
 * The Fixed-Rule Fallback (C11): with no AI, or with the AI Request Budget used up, a Plan is still built by fixed
 * rules. Every tested page gets fallback tests labeled with why, and the site's links still get Navigation Checks.
 * No browser, no network.
 */
import { describe, it, expect } from 'vitest';
import type { AIMessage, AICompletionOptions, AIProviderType, PageInventoryItem } from '@qa/types';
import type { AIProvider } from '../src/ai/ai-provider.js';
import { PacedAI } from '../src/plan/ai-budget.js';
import { buildSiteGraph } from '../src/plan/site-graph.js';
import { sampleLayoutGroups } from '../src/plan/sampling.js';
import { planPagesAndMenus, type PagePlannerInput } from '../src/plan/ai-planner.js';

const el = (name: string, selector: string, role = 'button', tagName = 'button') => ({
  role,
  name,
  selector,
  tagName,
  visible: true,
  enabled: true,
});

const home: PageInventoryItem = {
  urlPath: '/',
  title: 'Home',
  interactiveElementsCount: 3,
  formsCount: 0,
  elements: [el('Show prices', '#prices'), el('Pricing', 'a[href="/pricing"]', 'link', 'a')],
  reachedBy: ['visitor'],
  links: [{ name: 'Pricing', selector: 'a[href="/pricing"]', to: '/pricing' }],
  layoutGroup: 'home',
};
const pricing: PageInventoryItem = {
  urlPath: '/pricing',
  title: 'Pricing',
  interactiveElementsCount: 2,
  formsCount: 0,
  elements: [el('Monthly', '#monthly', 'tab'), el('Home', 'a[href="/"]', 'link', 'a')],
  reachedBy: ['visitor'],
  links: [{ name: 'Home', selector: 'a[href="/"]', to: '/' }],
  layoutGroup: 'pricing',
};

const input = (): PagePlannerInput => {
  const pages = [home, pricing];
  return {
    pages,
    forms: [],
    coverage: sampleLayoutGroups(pages).coverage,
    graph: buildSiteGraph(pages, '/'),
    targetUrl: 'https://shop.example/',
    siteType: 'shop',
    readOnly: true,
    redact: (t) => t,
  };
};

/** An AI that would answer, so any fallback seen is the budget's doing. Counts the requests that reach it. */
class CountingAI implements AIProvider {
  readonly providerType: AIProviderType = 'mock';
  calls = 0;
  async generateText(_m: AIMessage[], _o?: AICompletionOptions): Promise<string> {
    this.calls++;
    return JSON.stringify({ pages: [] });
  }
}

type Out = Awaited<ReturnType<typeof planPagesAndMenus>>;

function expectRulePlan(out: Out, reason: string) {
  // Every page is in the Plan, planned by fixed rules, labeled with why.
  expect(out.pages.map((p) => p.urlPath).sort()).toEqual(['/', '/pricing']);
  for (const page of out.pages) {
    expect(page.source, page.urlPath).toBe('fallback');
    expect(page.fallbackReason, page.urlPath).toBe(reason);
    expect(page.tests.length, `${page.urlPath} has fixed-rule tests`).toBeGreaterThan(0);
    for (const t of page.tests) expect(t.source).toBe('fallback');
  }
  // The links still get Navigation Checks, one per link, aimed at the planned page.
  expect(out.navigation.length).toBeGreaterThan(0);
  const toPricing = out.navigation.find((n) => n.selector === 'a[href="/pricing"]');
  expect(toPricing, 'a Navigation Check for the Pricing link').toBeDefined();
  expect(toPricing).toMatchObject({ startPage: '/', to: '/pricing', linkName: 'Pricing' });
}

describe('Fixed-Rule Fallback Plan (C11)', () => {
  it('with AI off, every page is planned by fixed rules (no-ai) and links get Navigation Checks', async () => {
    const out = await planPagesAndMenus(input(), undefined);
    expectRulePlan(out, 'no-ai');
    for (const n of out.navigation) expect(n).toMatchObject({ source: 'fallback', fallbackReason: 'no-ai' });
  });

  it('with the AI Request Budget used up, no request is sent and the Plan is still built (budget)', async () => {
    const inner = new CountingAI();
    const out = await planPagesAndMenus(input(), new PacedAI(inner, 0, { sleep: async () => {} }));
    expect(inner.calls).toBe(0);
    expectRulePlan(out, 'budget');
    expect(out.overBudget).toBeGreaterThanOrEqual(1);
    expect(out.notes.join('\n')).toMatch(/AI Request Budget ran out/);
  });
});
