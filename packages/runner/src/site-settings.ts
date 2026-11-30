/**
 * What the runner remembers per site and per machine: the saved sign-in list of a site (never the password, that
 * lives in the keychain), the sign-ins a check-up starts with, and the screen sizes a check-up starts with.
 */
import { promises as fs } from 'fs';
import type { Breakpoint, RoleCredential, RunStartBody } from '@qa/types';
import { emptySiteMemory, type KeyResolver, type SiteMemory } from '@qa/core';
import { signInAccount } from './session/checkup-session.js';

type RememberedSignIn = NonNullable<SiteMemory['signIns']>[number];

/** Adds a Role's sign-in details to the remembered list, or updates the entry for that Role. Never the password. */
export function upsertSignIn(
  list: RememberedSignIn[],
  role: Pick<
    RoleCredential,
    | 'role'
    | 'username'
    | 'loginPath'
    | 'usernameSelector'
    | 'passwordSelector'
    | 'submitSelector'
    | 'postLoginSelector'
    | 'postLoginUrl'
  >
): void {
  const entry = {
    role: role.role,
    username: role.username,
    loginPath: role.loginPath,
    usernameSelector: role.usernameSelector,
    passwordSelector: role.passwordSelector,
    submitSelector: role.submitSelector,
    postLoginSelector: role.postLoginSelector,
    postLoginUrl: role.postLoginUrl,
  };
  const idx = list.findIndex((s) => s.role === role.role);
  if (idx >= 0) list[idx] = { ...list[idx], ...entry };
  else list.push(entry);
}

/**
 * The sign-ins a check-up uses: the ones given, remembered for the site when asked (passwords in
 * the OS keychain only); or, when none are given and the person asked for them, the saved ones.
 */
export async function signInsFor(
  keys: KeyResolver,
  body: RunStartBody,
  memory: SiteMemory | null,
  host: string
): Promise<{ roles?: RoleCredential[]; memory: SiteMemory | null; note?: string }> {
  if (body.roles?.length) {
    if (!body.rememberSignIns) return { roles: body.roles, memory };
    const currentSignIns = [...(memory?.signIns ?? [])];
    const notSaved: string[] = [];
    for (const role of body.roles) {
      if (role.password && !(await keys.saveSecret(signInAccount(host, role.role), role.password))) {
        notSaved.push(role.role);
        continue;
      }
      upsertSignIn(currentSignIns, role);
    }
    const next = { ...(memory ?? emptySiteMemory(host)), signIns: currentSignIns };
    return {
      roles: body.roles,
      memory: next,
      note:
        notSaved.length > 0
          ? 'This computer has no keychain to keep passwords in, so the sign-ins weren’t remembered.'
          : undefined,
    };
  }
  if (!body.useSavedSignIns || !memory?.signIns?.length) return { memory };
  const roles: RoleCredential[] = [];
  const needsPassword: string[] = [];
  for (const s of memory.signIns) {
    const password = await keys.readSecret(signInAccount(host, s.role));
    if (password) {
      roles.push({
        role: s.role,
        username: s.username,
        password,
        loginPath: s.loginPath,
        usernameSelector: s.usernameSelector,
        passwordSelector: s.passwordSelector,
        submitSelector: s.submitSelector,
        postLoginSelector: s.postLoginSelector,
        postLoginUrl: s.postLoginUrl,
      });
    } else {
      needsPassword.push(s.role);
    }
  }
  return {
    roles: roles.length > 0 ? roles : undefined,
    memory,
    note: needsPassword.length > 0 ? `Saved passwords were not found for: ${needsPassword.join(', ')}` : undefined,
  };
}

/** The defaults a check-up starts with (screen sizes), read from the settings file; none saved means `{}`. */
export async function readDefaults(file: string): Promise<{ screenSizes?: Breakpoint[] }> {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return {};
  }
}
