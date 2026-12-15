// Types for scan-build-secrets.mjs, so the runner tests can import it under `tsc`.

export interface KeyPattern {
  name: string;
  re: RegExp;
}

export interface KeyFinding {
  file: string;
  pattern: string;
}

export interface ScanResult {
  scanned: number;
  findings: KeyFinding[];
  unreadable: string[];
}

export const AI_KEY_PATTERNS: KeyPattern[];
export function findKeyPatterns(text: string): string[];
export function scanDir(dir: string): ScanResult;
export function main(argv?: string[]): number;
