/**
 * The Safety Filter's decisions without a browser (C8): the click gate, the submit guard, the off-site check and
 * the delete probe. The `safety-*` browser tests cover the same rules end to end, nightly; these run on every PR.
 * Each decision function gets small stand-ins for the page objects it reads (a Locator, a Page, the DOM globals the
 * in-page guard uses), so the real decision code runs. No Chromium.
 */
import { describe, it, expect } from 'vitest';
import vm from 'node:vm';
import type { BrowserContext, Locator, Page } from 'playwright';
import { clickGate, SENSITIVE_PAUSED, type ClickGateItem } from '../src/discovery/click-gate.js';
import { installSubmitGuard, type BlockedSubmit } from '../src/discovery/submit-guard.js';
import { DeterministicSpider } from '../src/discovery/deterministic-spider.js';
import { inDomainAllowlist, onSiteAddress } from '../src/same-site.js';

// ---------- stand-ins ----------

/** An element as `readClickLabel` and the delete probe read it. */
function fakeElement(a: { text?: string; ariaLabel?: string; title?: string; value?: string; alt?: string }) {
  const attrs: Record<string, string | undefined> = { 'aria-label': a.ariaLabel, title: a.title };
  return {
    getAttribute: (n: string) => attrs[n] ?? null,
    innerText: a.text ?? '',
    textContent: a.text ?? '',
    ...(a.value !== undefined ? { value: a.value } : {}),
    ownerDocument: { getElementById: () => null },
    querySelectorAll: () => (a.alt ? [{ getAttribute: () => a.alt }] : []),
  };
}

/** A Locator whose `first().evaluate(fn)` runs `fn` on the stand-in element. */
function fakeLocator(el: ReturnType<typeof fakeElement>): Locator {
  return { first: () => ({ evaluate: async (fn: (e: unknown) => unknown) => fn(el) }) } as unknown as Locator;
}

// ---------- click gate ----------

describe('click gate (T-421): a Sensitive Action is clicked only when approved on a Test Copy', () => {
  const gate = (el: ReturnType<typeof fakeElement>, item: Partial<ClickGateItem> = {}) =>
    clickGate(fakeLocator(el), { testCopy: false, ...item });

  it('allows an ordinary button', async () => {
    expect(await gate(fakeElement({ text: 'Show details' }))).toEqual({ allowed: true });
  });

  it('refuses "Delete account" that nobody approved, with the paused reason and the kind', async () => {
    const r = await gate(fakeElement({ text: 'Delete account' }), { testCopy: true });
    expect(r).toMatchObject({ allowed: false, reason: SENSITIVE_PAUSED, sensitive: { type: 'deletion' } });
  });

  it('reads the live label, not only the Plan name: an icon button titled "Pay now" is refused', async () => {
    const r = await gate(fakeElement({ text: '', title: 'Pay now' }), { name: 'Click “Continue”' });
    expect(r).toMatchObject({ allowed: false, sensitive: { type: 'payment' } });
  });

  it('refuses an approved Sensitive Action when the App is not a Test Copy', async () => {
    const r = await gate(fakeElement({ text: 'Delete account' }), { sensitiveApproved: true, testCopy: false });
    expect(r.allowed).toBe(false);
  });

  it('allows an approved Sensitive Action on a Test Copy', async () => {
    const r = await gate(fakeElement({ text: 'Delete account' }), { sensitiveApproved: true, testCopy: true });
    expect(r).toEqual({ allowed: true });
  });

  it('refuses a profile forbiddenActions match that the word list alone would allow', async () => {
    const el = fakeElement({ text: 'Archive project' });
    expect(await gate(el)).toEqual({ allowed: true });
    const r = await gate(el, { forbiddenActions: ['Archive project'] });
    expect(r).toMatchObject({ allowed: false, reason: SENSITIVE_PAUSED });
  });
});

// ---------- submit guard ----------

/**
 * Runs the real in-page guard script (as `installSubmitGuard` hands it to the browser) in a Node `vm` with the
 * few DOM globals it touches. Returns a way to make forms and fire the three kinds of send.
 */
async function guardedPage(options: { readOnly: boolean; forbiddenActions?: string[] }) {
  let script = '';
  let binding: ((source: unknown, info: BlockedSubmit) => void) | undefined;
  const context = {
    exposeBinding: async (_name: string, fn: typeof binding) => {
      binding = fn;
    },
    addInitScript: async (s: string) => {
      script = s;
    },
  } as unknown as BrowserContext;
  const blocked: BlockedSubmit[] = [];
  const guard = await installSubmitGuard(context, { ...options, onBlocked: (b) => blocked.push(b) });
  expect(script.length).toBeGreaterThan(0);

  const sent: string[] = [];
  let submitListener: ((e: unknown) => void) | undefined;
  class HTMLFormElement {
    constructor(
      public attrs: Record<string, string>,
      public controls: Array<{ tagName: string; attrs: Record<string, string>; textContent: string }>
    ) {}
    getAttribute(n: string) {
      return this.attrs[n] ?? null;
    }
    querySelectorAll() {
      return this.controls.map((c) => ({
        tagName: c.tagName,
        textContent: c.textContent,
        value: undefined,
        getAttribute: (n: string) => c.attrs[n] ?? null,
      }));
    }
    submit() {
      sent.push('submit');
    }
    requestSubmit() {
      sent.push('requestSubmit');
    }
  }
  const sandbox: Record<string, unknown> = {
    HTMLFormElement,
    URL,
    location: { href: 'https://shop.example/account' },
    document: {
      addEventListener: (type: string, fn: (e: unknown) => void) => {
        if (type === 'submit') submitListener = fn;
      },
    },
  };
  sandbox.window = sandbox;
  // The binding the guard reports through, under the name it was exposed with.
  const name = /"binding":"([^"]+)"/.exec(script)?.[1];
  expect(name).toBeTruthy();
  sandbox[name!] = (info: BlockedSubmit) => binding?.({}, info);
  vm.createContext(sandbox);
  vm.runInContext(script, sandbox);
  expect(submitListener).toBeTypeOf('function');

  const form = (action: string, button: string) =>
    new HTMLFormElement({ action }, [{ tagName: 'BUTTON', attrs: { type: 'submit' }, textContent: button }]);
  /** A submit event (button click or Enter): true when it went through. */
  const fire = (f: HTMLFormElement) => {
    let prevented = false;
    submitListener!({
      target: f,
      submitter: null,
      preventDefault: () => (prevented = true),
      stopImmediatePropagation: () => {},
    });
    return !prevented;
  };
  // `allowNextSubmit` evaluates its function in the page: here, in the vm, where `window` is the sandbox.
  const page = { evaluate: async (fn: (k: string) => void, key: string) => vm.runInContext(`(${fn})`, sandbox)(key) };
  return { form, fire, sent, blocked, guard, page: page as unknown as Page };
}

describe('submit guard (T-422): no form is sent outside the Plan', () => {
  it('lets an ordinary form go through on a submit event, even on the live site', async () => {
    const g = await guardedPage({ readOnly: true });
    expect(g.fire(g.form('/search', 'Search'))).toBe(true);
    expect(g.blocked).toEqual([]);
  });

  it('stops a Sensitive Action form on a submit event, and reports it without field values', async () => {
    const g = await guardedPage({ readOnly: false });
    expect(g.fire(g.form('/account/close', 'Delete my account'))).toBe(false);
    expect(g.blocked).toEqual([{ how: 'event', sensitive: true, action: '/account/close' }]);
  });

  it('on the live site, a script form.submit() does nothing; on a Test Copy it sends', async () => {
    const live = await guardedPage({ readOnly: true });
    // The guard replaced the prototype's submit: the original (which records the send) never runs.
    live.form('/newsletter', 'Join').submit();
    live.form('/newsletter', 'Join').requestSubmit();
    expect(live.sent).toEqual([]);
    expect(live.blocked[0]).toMatchObject({ how: 'submit', sensitive: false });

    const copy = await guardedPage({ readOnly: false });
    copy.form('/newsletter', 'Join').submit();
    expect(copy.sent).toEqual(['submit']);
    expect(copy.blocked).toEqual([]);
  });

  it('stops a form the profile forbids, though its words are not on the list', async () => {
    const g = await guardedPage({ readOnly: false, forbiddenActions: ['Archive project'] });
    expect(g.fire(g.form('/projects/1', 'Archive project'))).toBe(false);
    expect(g.blocked[0]).toMatchObject({ how: 'event', sensitive: true });
  });

  it('allowNextSubmit lets exactly one send through (an approved Plan Item)', async () => {
    const g = await guardedPage({ readOnly: false });
    const f = g.form('/account/close', 'Delete my account');
    await g.guard.allowNextSubmit(g.page);
    expect(g.fire(f)).toBe(true);
    expect(g.fire(f)).toBe(false);
  });
});

// ---------- off-site (Domain Allowlist) ----------

describe('off-site check (T-424, T-426): a click or step that leaves the Domain Allowlist is refused', () => {
  const site = 'https://www.shop.example/';

  it('allows the site, its www twin, a ticked host and its own subdomains', () => {
    expect(inDomainAllowlist(new URL('https://shop.example/cart'), site)).toBe(true);
    expect(inDomainAllowlist(new URL('https://www.shop.example/cart'), site)).toBe(true);
    expect(inDomainAllowlist(new URL('https://api.shop.example/v1'), site)).toBe(true);
    expect(inDomainAllowlist(new URL('https://pay.partner.example/'), site, ['pay.partner.example'])).toBe(true);
  });

  it('refuses another host, a look-alike and a non-web scheme', () => {
    expect(inDomainAllowlist(new URL('https://partner.example/landing'), site)).toBe(false);
    expect(inDomainAllowlist(new URL('https://shop.example.evil.test/'), site)).toBe(false);
    expect(inDomainAllowlist(new URL('mailto:sales@shop.example'), site)).toBe(false);
    expect(inDomainAllowlist(new URL('javascript:alert(1)'), site)).toBe(false);
    // The site's own host, but not http or https: only the scheme rule refuses it.
    expect(inDomainAllowlist(new URL('ftp://www.shop.example/file'), site)).toBe(false);
    expect(inDomainAllowlist(new URL('ws://shop.example/live'), site)).toBe(false);
  });

  it('a Test Copy on this computer reaches its other local ports; a public site never reaches a local one', () => {
    expect(inDomainAllowlist(new URL('http://localhost:4000/api'), 'http://localhost:3050/')).toBe(true);
    expect(inDomainAllowlist(new URL('http://127.0.0.1:8080/'), site)).toBe(false);
  });

  it('a Plan step address: on-site resolves, off-site, credentials and other schemes give null', () => {
    expect(onSiteAddress('/cart', site)).toBe('https://www.shop.example/cart');
    expect(onSiteAddress('https://partner.example/', site)).toBeNull();
    expect(onSiteAddress('https://user:pw@www.shop.example/', site)).toBeNull();
    expect(onSiteAddress('ftp://www.shop.example/file', site)).toBeNull();
    expect(onSiteAddress('https://partner.example/x', site, ['partner.example'])).toBe('https://partner.example/x');
  });
});

// ---------- delete probe ----------

describe('delete probe (T-428): only a plain one-row delete is probed', () => {
  type Verdict = { probe: true } | { probe: false; reason: string };
  /** The Spider's private verdict, called on a stand-in page whose marked control has this label. */
  const verdict = (el: ReturnType<typeof fakeElement>, forbidden: string[] = []): Promise<Verdict> => {
    const spider = new DeterministicSpider(forbidden, 5) as unknown as {
      deleteProbeVerdict(page: Page): Promise<Verdict>;
    };
    const page = { locator: () => fakeLocator(el) } as unknown as Page;
    return spider.deleteProbeVerdict(page);
  };

  it('probes "Delete row"', async () => {
    expect(await verdict(fakeElement({ text: 'Delete row' }))).toEqual({ probe: true });
  });

  it('does not probe a delete that names a whole account, read from the title', async () => {
    const v = await verdict(fakeElement({ text: 'Delete', title: 'Delete account' }));
    expect(v).toMatchObject({ probe: false, reason: expect.stringMatching(/not a plain delete of one row/) });
    expect((v as { reason: string }).reason).toContain('Delete account');
  });

  it('does not probe a control the profile forbids', async () => {
    const el = fakeElement({ text: 'Remove', title: 'Remove draft' });
    expect(await verdict(el)).toEqual({ probe: true });
    expect(await verdict(el, ['Remove draft'])).toMatchObject({
      probe: false,
      reason: expect.stringMatching(/forbidden action/),
    });
  });

  it('does not probe a control with no label, or one that is not a delete', async () => {
    expect(await verdict(fakeElement({}))).toMatchObject({ probe: false, reason: expect.stringMatching(/no label/) });
    expect(await verdict(fakeElement({ text: 'Edit' }))).toMatchObject({ probe: false });
  });
});
