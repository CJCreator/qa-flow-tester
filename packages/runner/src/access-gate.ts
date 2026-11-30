/**
 * Who may talk to the runner: the Host and Origin checks (DNS-rebinding and cross-site guards), the access key and
 * its cookie, the signed-in Helper and account checks, the audit-owner list, and the decision on a matched route row
 * (ADR 0037, 0039, 0050). One place answers "may this request in", so the server only asks. Everything here is
 * checked in the same order the server used to check it inline.
 */
import type http from 'http';
import { createHash, timingSafeEqual } from 'crypto';
import { LOOPBACK_HOSTS } from './session/checkup-session.js';
import { isLoopbackBindHost } from './bind-host.js';
import { readCookie } from './cookies.js';
import { isHttpsRequest } from './helpers/helper-session.js';
import { allows, type HelperAccess } from './helpers/index.js';
import type { GoogleOidcVerifier } from './helpers/google-oidc-token.js';
import {
  ACCESS_KEY_REFUSAL,
  authorizeRoute,
  isLoopbackAddress,
  sendJson,
  type HelperPermission,
  type Route,
  type RouteMatch,
  type RouteParams,
} from './routes/index.js';
import { accountMayReach } from './routes/account-paths.js';

/** The Host header names this computer. A page that points a name it controls at this port (DNS rebinding) doesn't. */
function isLoopbackHost(host: string | undefined): boolean {
  if (!host) return false;
  try {
    const raw = host.trim();
    const formatted =
      raw.includes(':') && !raw.startsWith('[') && !raw.includes(']') && (raw.match(/:/g) || []).length > 1
        ? `[${raw}]`
        : raw;
    const hostname = new URL(`http://${formatted}`).hostname;
    return LOOPBACK_HOSTS.includes(hostname) || isLoopbackBindHost(hostname);
  } catch {
    return false;
  }
}

/** The cookie that carries the access key once a shared link has been opened. */
const ACCESS_COOKIE = 'qa_access';

/**
 * Compared in constant time, so how long a refusal takes says nothing about the key. Both values are hashed first,
 * so a key of any length takes the same path and its length is not revealed either.
 */
export function matchesSecret(given: string | null | undefined, secret: string): boolean {
  if (!given) return false;
  const a = createHash('sha256').update(given.trim()).digest();
  const b = createHash('sha256').update(secret.trim()).digest();
  return timingSafeEqual(a, b);
}

export interface AccessGateOptions {
  readonly beta: boolean;
  readonly accessToken: string | undefined;
  readonly helperAccess: HelperAccess | undefined;
  /** Resolves the Helper permissions a request holds on the audit a route names. */
  readonly helperGrants:
    | ((
        req: http.IncomingMessage,
        params: RouteParams
      ) => Iterable<HelperPermission> | Promise<Iterable<HelperPermission>>)
    | undefined;
  readonly auditOwnerEmails: readonly string[];
  readonly allowedOrigins: ReadonlySet<string>;
  readonly schedulerAuth: GoogleOidcVerifier | undefined;
}

export class AccessGate {
  private readonly beta: boolean;
  private readonly accessToken: string | undefined;
  private readonly helperAccess: HelperAccess | undefined;
  private readonly helperGrants: AccessGateOptions['helperGrants'];
  private readonly auditOwnerEmails: readonly string[];
  private readonly allowedOrigins: ReadonlySet<string>;
  private readonly schedulerAuth: GoogleOidcVerifier | undefined;

  constructor(options: AccessGateOptions) {
    this.beta = options.beta;
    this.accessToken = options.accessToken;
    this.helperAccess = options.helperAccess;
    this.helperGrants = options.helperGrants;
    this.auditOwnerEmails = options.auditOwnerEmails;
    this.allowedOrigins = options.allowedOrigins;
    this.schedulerAuth = options.schedulerAuth;
  }

  /**
   * The request carries the access key (cookie or X-QA-Access header). With none set, only a request from
   * this computer (loopback socket address) counts as the owner (DEC-004). Answers nothing.
   */
  carriesAccessKey(req: http.IncomingMessage): boolean {
    const key = this.accessToken;
    if (!key) return isLoopbackAddress(req.socket?.remoteAddress);
    if (matchesSecret(readCookie(req.headers.cookie, ACCESS_COOKIE), key)) return true;
    const header = req.headers['x-qa-access'];
    return matchesSecret(Array.isArray(header) ? header[0] : header, key);
  }

  /** The Helper permissions this request holds on the audit its params name; none without the hook. */
  async helperPermissionsFor(
    req: http.IncomingMessage,
    route: Route,
    params: RouteParams
  ): Promise<ReadonlySet<HelperPermission>> {
    const access = route.access;
    if (access !== 'view' && access !== 'edit' && access !== 'export') return new Set();
    try {
      // An id-less 'view' row (the audit list, the shortlist) names no audit: a signed-in Helper holding any
      // view-or-higher grant may reach it, and its handler shows only that Helper's audits.
      if (access === 'view' && !params.id && this.helperAccess) {
        return (await this.helperHoldsAnyView(req)) ? new Set<HelperPermission>(['view']) : new Set();
      }
      if (!this.helperGrants) return new Set();
      return new Set(await this.helperGrants(req, params));
    } catch {
      // A resolver that fails grants nothing: closed, never open.
      return new Set();
    }
  }

  /** The signed-in Helper holds at least one grant that allows 'view', read from the store now. */
  private async helperHoldsAnyView(req: http.IncomingMessage): Promise<boolean> {
    const session = this.helperAccess?.session(req);
    if (!session) return false;
    const grants = await this.helperAccess!.store.grantsFor(session.email);
    return grants.some((grant) => grant.email === session.email && allows(grant, 'view'));
  }

  /** A refused request without the access key from a signed-in Helper: the audit error model's answer, or null. */
  async helperRefusal(
    req: http.IncomingMessage,
    route: Route,
    params: RouteParams
  ): Promise<{ status: number; error: string; code: string } | null> {
    // The scheduler row has its own 401; a Helper session means nothing there.
    if (!this.helperAccess || this.carriesAccessKey(req) || route.access === 'scheduler' || route.access === 'account')
      return null;
    if (this.isAuditOwner(req)) return null;
    try {
      return await this.helperAccess.refusal(req, route.access, params);
    } catch {
      return null;
    }
  }

  /**
   * Whether the request is from an audit owner: a signed-in Google account in AUDIT_OWNER_EMAILS (ADR 0042 / T-86),
   * or, on a copy that is not beta, the access key (or this computer when no key is set, DEC-004). On a beta copy
   * every tester holds the key, so the key alone is not ownership there (T-297).
   */
  public isAuditOwner(req: http.IncomingMessage): boolean {
    if (!this.beta && this.carriesAccessKey(req)) return true;
    const session = this.helperAccess?.session(req);
    if (!session?.email) return false;
    return this.isAuditOwnerEmail(session.email);
  }

  public isAuditOwnerEmail(email?: string): boolean {
    if (!email) return false;
    return this.auditOwnerEmails.includes(email.trim().toLowerCase());
  }

  /**
   * T-68: a request with a verified Helper session and no access key may GET/HEAD the wizard page and assets
   * (any non-`/api/` path; serveUi answers only files in its build, else 404) and GET /api/runner/status.
   * A cookie that is merely present is not enough: `session` checks its signature, expiry and account id.
   */
  helperMayLoadWizard(req: http.IncomingMessage, pathname: string): boolean {
    const method = req.method ?? 'GET';
    const wizardPath =
      (pathname === '/api/runner/status' && method === 'GET') ||
      (!pathname.startsWith('/api/') && (method === 'GET' || method === 'HEAD'));
    // The path is checked first, so the session cookie is only verified for requests that could pass.
    return wizardPath && this.hasKeylessSession(req);
  }

  /** A verified sign-in on a copy with an access key, and the request does not carry that key. */
  private hasKeylessSession(req: http.IncomingMessage): boolean {
    if (!this.accessToken || !this.helperAccess || this.carriesAccessKey(req)) return false;
    return !!this.helperAccess.session(req);
  }

  /**
   * A signed-in Helper without the access key, who gets the reduced status. Not an account: on a beta copy in
   * account mode the same sign-in is a way in to Check-ups (ADR 0050) and gets the real, visitor-scoped status.
   */
  isKeylessHelper(req: http.IncomingMessage): boolean {
    return this.hasKeylessSession(req) && !this.isAccountCaller(req);
  }

  /** This copy is a beta copy in account mode (RUNNER_SESSION_SECRET and Firebase set, ADR 0050). */
  get accountMode(): boolean {
    return this.beta && !!this.helperAccess?.accounts;
  }

  /** The request carries a verified Google sign-in, on a copy in account mode. Never the access key. */
  isAccountCaller(req: http.IncomingMessage): boolean {
    return this.accountMode && !!this.helperAccess?.session(req);
  }

  /**
   * With an access key set, a request gets in only with the key. A link's ?access=<key> is moved into
   * a cookie and the page reloaded without it, so the key doesn't stay in the address bar or history.
   * False once the request has been answered here.
   */
  grantAccess(req: http.IncomingMessage, res: http.ServerResponse, url: URL): boolean {
    const key = this.accessToken;
    if (!key) return true;
    if (this.carriesAccessKey(req)) return true;

    if (req.method === 'GET' && matchesSecret(url.searchParams.get('access'), key)) {
      url.searchParams.delete('access');
      // Secure only when the visit was https (a tunnel says so): plain-http localhost would drop the cookie.
      const isHttps = isHttpsRequest(req) || Array.from(this.allowedOrigins).some((o) => o.startsWith('https://'));
      const secure = isHttps ? '; Secure' : '';
      res.writeHead(303, {
        'Set-Cookie': `${ACCESS_COOKIE}=${encodeURIComponent(key)}; Path=/; HttpOnly; SameSite=Lax${secure}`,
        Location: `${url.pathname}${url.search}`,
        'Cache-Control': 'no-store',
      });
      res.end();
      return false;
    }

    if (url.pathname.startsWith('/api/')) {
      sendJson(res, 401, { error: ACCESS_KEY_REFUSAL, code: 'ERR_ACCESS_KEY' });
    } else {
      res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(
        'This Release check-up is shared privately. Open it with the full link you were given: it includes the access key.'
      );
    }
    return false;
  }

  /**
   * Host and Origin checks, CORS headers and the OPTIONS answer. False once the request has been answered here.
   */
  screen(req: http.IncomingMessage, res: http.ServerResponse, port: number): boolean {
    // Only this computer's own names (or explicitly allowed tunnel origins) are answered,
    // so a page can't point a name it controls at this port (DNS rebinding) and read reports.
    const hostHeader = req.headers.host;
    const isAllowedHost =
      isLoopbackHost(hostHeader) ||
      (hostHeader &&
        Array.from(this.allowedOrigins).some((o) => {
          try {
            return new URL(o).hostname.toLowerCase() === hostHeader.split(':')[0].toLowerCase();
          } catch {
            return false;
          }
        })) ||
      (!!process.env.K_SERVICE && !!hostHeader && hostHeader.split(':')[0].toLowerCase().endsWith('.run.app'));

    if (!isAllowedHost) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(
        `Release check-up only answers on this computer or allowed tunnel hosts. Open http://localhost:${port}/ instead.`
      );
      return false;
    }

    // Only localhost pages (or explicitly allowed origins) may drive the runner; a wildcard
    // would let any website trigger runs. Extra origins are set via RUNNER_ALLOWED_ORIGINS.
    const origin = req.headers.origin;
    const originNorm = origin ? origin.replace(/\/+$/, '') : undefined;
    // Only exact origins: this server's own, or one listed. Not any other localhost port.
    const ownHost = (req.headers.host ?? '').toLowerCase();
    const isOwnOrigin =
      !!originNorm && !!ownHost && [`http://${ownHost}`, `https://${ownHost}`].includes(originNorm.toLowerCase());
    if (origin && (isOwnOrigin || (originNorm && this.allowedOrigins.has(originNorm)))) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-QA-Access, Idempotency-Key');
    } else if (origin && req.method !== 'GET') {
      sendJson(res, 403, { error: 'Cross-origin requests are only accepted from localhost' });
      return false;
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return false;
    }
    return true;
  }

  /**
   * The access decision for the request: Helper refusals, the access-key gate (which also moves ?access= into a
   * cookie), and the matched route's own level. False once the request has been answered here.
   */
  async admit(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
    pathname: string,
    matched: RouteMatch | undefined
  ): Promise<boolean> {
    if (matched?.route.access === 'owner' && !url.searchParams.has('access')) {
      // A signed-in Helper without the key on an owner row gets the audit error model (403 ERR_FORBIDDEN).
      const refusal = await this.helperRefusal(req, matched.route, matched.params);
      if (refusal) {
        sendJson(res, refusal.status, { error: refusal.error, code: refusal.code });
        return false;
      }
    }
    // A verified Helper session (T-68, ADR 0037 D-005) may load the wizard page and its assets and ask the
    // reduced status; it passes nothing else here, so every other unmatched or owner path keeps the gate.
    const helperLoadsWizard = !matched && !url.searchParams.has('access') && this.helperMayLoadWizard(req, pathname);
    const isAuditOwner = this.isAuditOwner(req);
    const ownerAllowed = matched?.route.access === 'owner' && isAuditOwner;
    // Account mode (ADR 0050): a signed-in account reaches the Check-up endpoints still answered inline,
    // and anyone may ask the status (answered reduced below when nobody is signed in), so the wizard can
    // load and show its Google sign-in. Every other inline path keeps the access key.
    const accountPasses =
      !matched &&
      !url.searchParams.has('access') &&
      this.accountMode &&
      ((req.method === 'GET' && pathname === '/api/runner/status') ||
        (this.isAccountCaller(req) && accountMayReach(req.method, pathname)));
    if (
      (!matched || matched.route.access === 'owner') &&
      !helperLoadsWizard &&
      !ownerAllowed &&
      !accountPasses &&
      !this.grantAccess(req, res, url)
    )
      return false;
    if (matched) {
      // Closed by default: a row without an access level, or one this caller doesn't meet, is refused.
      const granted = await this.helperPermissionsFor(req, matched.route, matched.params);
      // A scheduler row is the Cloud Scheduler's: only a valid Google-signed token opens it, never the key.
      const scheduler =
        matched.route.access === 'scheduler' && this.schedulerAuth
          ? await this.schedulerAuth.verify(req.headers.authorization).then(
              () => true,
              () => false
            )
          : false;
      const decision = authorizeRoute(matched.route, {
        hasAccessKey: this.carriesAccessKey(req),
        beta: this.beta,
        helper: (permission) => granted.has(permission),
        scheduler,
        // Email only: on a beta copy every tester holds the access key, so the key is not ownership.
        auditOwner: this.isAuditOwnerEmail(this.helperAccess?.session(req)?.email),
        account: this.isAccountCaller(req),
      });
      if (!decision.allow) {
        const refusal = await this.helperRefusal(req, matched.route, matched.params);
        if (refusal) {
          sendJson(res, refusal.status, { error: refusal.error, code: refusal.code });
          return false;
        }
        sendJson(res, decision.status, { error: decision.error, code: decision.code });
        return false;
      }
    }
    return true;
  }
}
