/**
 * What the runner remembers per site and per machine, as the wizard edits it: the sites list with their choices and
 * saved sign-ins (GET/POST /api/sites), adding or testing a sign-in (it opens a browser), and the screen sizes a
 * check-up starts with (/api/settings/defaults). Passwords go to the keychain only. Answered inline, behind the
 * access-key gate.
 */
import type http from 'http';
import { promises as fs } from 'fs';
import path from 'path';
import {
  BrowserManager,
  PreFlightChecker,
  emptySiteMemory,
  isTestHost,
  listSiteMemories,
  loadSiteMemory,
  saveSiteMemory,
  type KeyResolver,
} from '@qa/core';
import { signInReasonText, type RoleCredential, type SignInFailureReason } from '@qa/types';
import type { BrowserGate } from '../browser-gate.js';
import { checkCustomHeaders } from '../run-inputs.js';
import { readDefaults, upsertSignIn } from '../site-settings.js';
import { ALL_SCREEN_SIZES, resolveTargetUrl, signInAccount } from '../session/checkup-session.js';
import { readJsonBody, refuseBadBody, sendJson } from './body.js';
import { decodePath, INVALID_ADDRESS, type InlineHandler } from './inline-common.js';

export interface SiteRouteDeps {
  readonly beta: boolean;
  readonly keyResolver: KeyResolver;
  /** Browsers for side jobs (a sign-in test): one at a time on the hosted copy, two locally. */
  readonly sideBrowsers: BrowserGate;
  readonly hostAliases: Record<string, string>;
  readonly localhostAlias: string | undefined;
  /** The file the check-up's default screen sizes are kept in. */
  readonly defaultsFile: string;
  /** Where this visitor's remembered sites live: shared outside beta, one folder per visitor in beta. */
  siteDir(): string;
  /** Beta only: counts this start against the visitor's and the day's limits; answers 429 and returns true when over. */
  startLimitHit(req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean>;
}

export function createSiteRoutes(deps: SiteRouteDeps): InlineHandler {
  /**
   * GET "" lists every remembered site: whether it's a test copy, whether search is checked, and its
   * saved sign-ins (never their passwords). POST "<host>" { searchChecks?, forgetSignIn? } changes one.
   */
  async function handleSites(host: string, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (!host && req.method === 'GET') {
      const sites = await listSiteMemories(deps.siteDir());
      sendJson(res, 200, {
        sites: sites.map((m) => ({
          host: m.host,
          owner: m.owner,
          markedTestCopy: m.staging || undefined,
          searchChecks: m.searchChecks,
          signIns: m.signIns ?? [],
          updatedAt: m.updatedAt,
        })),
      });
      return;
    }
    if (host && req.method === 'GET') {
      const memory = await loadSiteMemory(deps.siteDir(), host);
      if (!memory) {
        sendJson(res, 404, { error: 'That site isn’t remembered.' });
        return;
      }
      const needsPassword: string[] = [];
      for (const s of memory.signIns ?? []) {
        const hasPw = await deps.keyResolver.readSecret(signInAccount(memory.host, s.role));
        if (!hasPw) needsPassword.push(s.role);
      }
      sendJson(res, 200, {
        host: memory.host,
        owner: memory.owner,
        markedTestCopy: memory.staging || undefined,
        searchChecks: memory.searchChecks,
        signIns: memory.signIns ?? [],
        needsPassword: needsPassword.length > 0 ? needsPassword : undefined,
        updatedAt: memory.updatedAt,
      });
      return;
    }
    if (host && req.method === 'POST') {
      let body: {
        searchChecks?: boolean | null;
        forgetSignIn?: string;
        addSignIn?: {
          role?: string;
          username?: string;
          password?: string;
          loginPath?: string;
          usernameSelector?: string;
          passwordSelector?: string;
          submitSelector?: string;
          postLoginSelector?: string;
          postLoginUrl?: string;
        };
        testSignIn?: string;
        customHeaders?: unknown;
        rememberSignIns?: RoleCredential[];
      } = {};
      try {
        body = await readJsonBody(req);
      } catch (err) {
        refuseBadBody(res, err);
        return;
      }
      if (body.addSignIn || body.testSignIn) {
        await handleSignInChange(req, host, body, res);
        return;
      }
      if (Array.isArray(body.rememberSignIns)) {
        const memory = (await loadSiteMemory(deps.siteDir(), host)) ?? emptySiteMemory(host);
        const notSaved: string[] = [];
        const existingSignIns = [...(memory.signIns ?? [])];
        for (const role of body.rememberSignIns) {
          if (role.password) {
            const saved = await deps.keyResolver.saveSecret(signInAccount(host, role.role), role.password);
            if (!saved) {
              notSaved.push(role.role);
              continue;
            }
          }
          upsertSignIn(existingSignIns, role);
        }
        memory.signIns = existingSignIns;
        await saveSiteMemory(deps.siteDir(), memory);
        sendJson(res, 200, {
          saved: true,
          signIns: memory.signIns,
          notSaved: notSaved.length > 0 ? notSaved : undefined,
        });
        return;
      }
      const memory = await loadSiteMemory(deps.siteDir(), host);
      if (!memory) {
        sendJson(res, 404, { error: 'That site isn’t remembered.' });
        return;
      }
      if (body.searchChecks !== undefined) memory.searchChecks = body.searchChecks ?? undefined;
      if (body.forgetSignIn) {
        memory.signIns = (memory.signIns ?? []).filter((s) => s.role !== body.forgetSignIn);
        await deps.keyResolver.forgetSecret(signInAccount(memory.host, body.forgetSignIn));
      }
      await saveSiteMemory(deps.siteDir(), memory);
      sendJson(res, 200, { saved: true });
      return;
    }
    sendJson(res, 404, { error: 'Not found' });
  }

  /**
   * Adds a sign-in to a site, or tests a saved one: it signs in on the site's sign-in page and says
   * whether that worked. A new sign-in is kept (password in the keychain) only when it worked.
   */
  async function handleSignInChange(
    req: http.IncomingMessage,
    host: string,
    body: {
      addSignIn?: {
        role?: string;
        username?: string;
        password?: string;
        loginPath?: string;
        usernameSelector?: string;
        passwordSelector?: string;
        submitSelector?: string;
        postLoginSelector?: string;
        postLoginUrl?: string;
      };
      testSignIn?: string;
      customHeaders?: unknown;
    },
    res: http.ServerResponse
  ): Promise<void> {
    const memory = (await loadSiteMemory(deps.siteDir(), host)) ?? emptySiteMemory(host);
    let credential: RoleCredential;
    if (body.addSignIn) {
      const role =
        (body.addSignIn.role || 'member')
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9 _-]/g, '')
          .slice(0, 40) || 'member';
      if (!body.addSignIn.username?.trim() || !body.addSignIn.password) {
        sendJson(res, 400, { error: 'Enter the username and password to sign in with.' });
        return;
      }
      credential = {
        role,
        username: body.addSignIn.username.trim(),
        password: body.addSignIn.password,
        loginPath: body.addSignIn.loginPath?.trim() || undefined,
        usernameSelector: body.addSignIn.usernameSelector?.trim() || undefined,
        passwordSelector: body.addSignIn.passwordSelector?.trim() || undefined,
        submitSelector: body.addSignIn.submitSelector?.trim() || undefined,
        postLoginSelector: body.addSignIn.postLoginSelector?.trim() || undefined,
        postLoginUrl: body.addSignIn.postLoginUrl?.trim() || undefined,
      };
    } else {
      const saved = memory.signIns?.find((s) => s.role === body.testSignIn);
      const password = saved ? await deps.keyResolver.readSecret(signInAccount(memory.host, saved.role)) : undefined;
      if (!saved || !password) {
        sendJson(res, 404, { error: 'That sign-in isn’t saved here.' });
        return;
      }
      credential = { role: saved.role, username: saved.username, password, loginPath: saved.loginPath };
    }

    let target: string;
    try {
      const typed = new URL(/^https?:\/\//i.test(host) ? host : `http://${host}`);
      const scheme = /^https?:\/\//i.test(host)
        ? typed.protocol
        : !deps.beta && isTestHost(typed.hostname)
          ? 'http:'
          : 'https:';
      target = resolveTargetUrl(`${scheme}//${typed.host}`, deps.hostAliases, deps.localhostAlias);
    } catch {
      sendJson(res, 400, { error: 'That isn’t a site address.' });
      return;
    }
    // The sign-in test sends only the headers its own request carries (T-296): never another run's secrets.
    const ownHeaders = checkCustomHeaders(body.customHeaders);
    if (!ownHeaders.ok) {
      sendJson(res, 400, { error: ownHeaders.problem.error, code: ownHeaders.problem.code });
      return;
    }
    // One sign-in test browser at a time on the hosted copy, two locally; a run's browser has its own slot (T-300).
    const release = deps.sideBrowsers.tryAcquire();
    if (!release) {
      res.setHeader('Retry-After', '30');
      sendJson(res, 429, {
        error: 'Another sign-in test is running on this copy. Try again in a minute.',
        code: 'ERR_BUSY',
      });
      return;
    }
    // On the hosted copy a sign-in test opens a browser, so it counts like a check-up start.
    if (await deps.startLimitHit(req, res)) {
      release();
      return;
    }
    const browser = new BrowserManager();
    let result: { ok: boolean; landingPath?: string; reason?: SignInFailureReason };
    try {
      const context = await browser.createContext({ baseUrl: target, customHeaders: ownHeaders.value });
      result = await new PreFlightChecker().signIn(context, target, credential);
    } catch {
      result = { ok: false, reason: 'unreachable' };
    } finally {
      await browser.close();
      release();
    }

    if (!result.ok) {
      // The reason is one of four fixed ids and the words are fixed text: no typed detail can appear here.
      const reason: SignInFailureReason = result.reason ?? 'no-form';
      sendJson(res, body.addSignIn ? 422 : 200, {
        verified: false,
        reason,
        error: signInReasonText(reason),
      });
      return;
    }
    if (body.addSignIn) {
      if (!(await deps.keyResolver.saveSecret(signInAccount(memory.host, credential.role), credential.password!))) {
        sendJson(res, 200, {
          verified: true,
          saved: false,
          landingPath: result.landingPath,
          error: 'Signing in worked, but this computer has no keychain to keep the password in.',
        });
        return;
      }
      const existing = [...(memory.signIns ?? [])];
      upsertSignIn(existing, credential);
      memory.signIns = existing;
      await saveSiteMemory(deps.siteDir(), memory);
    }
    sendJson(res, 200, { verified: true, saved: !!body.addSignIn, landingPath: result.landingPath });
  }

  /** GET: the defaults a check-up starts with. POST { screenSizes }: changes them. */
  async function handleDefaults(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (req.method === 'GET') {
      const defaults = await readDefaults(deps.defaultsFile);
      sendJson(res, 200, { screenSizes: defaults.screenSizes ?? ALL_SCREEN_SIZES });
      return;
    }
    if (req.method === 'POST') {
      let body: { screenSizes?: string[] } = {};
      try {
        body = await readJsonBody(req);
      } catch {
        // checked below
      }
      const sizes = ALL_SCREEN_SIZES.filter((s) => body.screenSizes?.includes(s));
      if (sizes.length === 0) {
        sendJson(res, 400, { error: 'Choose at least one screen size.' });
        return;
      }
      await fs.mkdir(path.dirname(deps.defaultsFile), { recursive: true });
      await fs.writeFile(
        deps.defaultsFile,
        JSON.stringify({ ...(await readDefaults(deps.defaultsFile)), screenSizes: sizes }, null, 2),
        'utf8'
      );
      sendJson(res, 200, { screenSizes: sizes });
      return;
    }
    sendJson(res, 404, { error: 'Not found' });
  }

  return async ({ req, res, pathname }) => {
    // GET /api/sites, POST /api/sites/<host> — what's remembered per site: its choices and saved sign-ins
    if (pathname === '/api/sites' || pathname.startsWith('/api/sites/')) {
      const sitePath = decodePath(pathname.slice('/api/sites'.length).replace(/^\//, ''));
      if (sitePath === null) {
        sendJson(res, 400, INVALID_ADDRESS);
        return true;
      }
      await handleSites(sitePath, req, res);
      return true;
    }

    // GET/POST /api/settings/defaults — the screen sizes a check-up starts with
    if (pathname === '/api/settings/defaults') {
      await handleDefaults(req, res);
      return true;
    }
    return false;
  };
}
