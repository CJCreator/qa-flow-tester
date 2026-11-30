/**
 * What the handlers answered inline by the runner share (ADR 0037: these paths are not in the route table, so they
 * sit behind the access-key gate). Each group is a `create…Routes(deps)` function that gets only what it needs and
 * answers true once it has served the request; false means the path is not its own.
 */
import type http from 'http';
import { promises as fs } from 'fs';
import path from 'path';

export interface InlineContext {
  readonly req: http.IncomingMessage;
  readonly res: http.ServerResponse;
  readonly url: URL;
  readonly pathname: string;
}

/** Serves the request and answers true, or answers false without touching `res` when the path is not its own. */
export type InlineHandler = (context: InlineContext) => Promise<boolean>;

/** The one sentence a caller gets when a request fails unexpectedly; the detail goes to the server log. */
export const SERVER_FAILED = 'Something went wrong on our side. Try again.';

/** decodeURIComponent that answers null for a malformed escape instead of throwing (the caller sends 400). */
export function decodePath(part: string): string | null {
  try {
    return decodeURIComponent(part);
  } catch {
    return null;
  }
}

/**
 * Saved sign-in sessions (auth/<role>.json) hold live session cookies: no folder called "auth" is
 * served, at any depth. Any case: Windows and macOS read "AUTH" as "auth".
 */
export function isSavedSession(dir: string, file: string): boolean {
  return path
    .relative(dir, file)
    .split(path.sep)
    .some((part) => part.toLowerCase() === 'auth');
}

/** True when a decoded path has a ".." part, split on either kind of slash. */
export function hasDotDotSegment(rel: string): boolean {
  return rel.split(/[\\/]/).some((part) => part === '..');
}

/** The body of the 400 for a malformed address. */
export const INVALID_ADDRESS = { error: 'The address is not valid.', code: 'ERR_INVALID_REQUEST' } as const;

/** Whether a file or folder exists. */
export async function exists(file: string): Promise<boolean> {
  return fs.stat(file).then(
    () => true,
    () => false
  );
}
