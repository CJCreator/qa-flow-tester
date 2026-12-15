// Types for site-output.mjs, so the runner tests can import it under `tsc`.

export const TEMPLATED: Set<string>;
export function siteOrigin(raw: unknown): string | null;
export function fillOrigin(dir: string, origin: string): number;
export function resolveOrigin(env?: Record<string, string | undefined>): string | null;
export function inPlaceDir(argv?: string[]): string | null;
export function main(): number | void;
