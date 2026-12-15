// Types for scan-commit-secrets.mjs, so the runner tests can import it under `tsc`.

export interface SecretFinding {
  file: string;
  line?: number;
  [key: string]: unknown;
}

export interface CopySummary {
  copied: number;
  allowlisted: number;
  envFiles: string[];
}

export interface CommitScanResult {
  copied: number;
  allowlisted: number;
  placeholders: number;
  findings: SecretFinding[];
}

export interface ScanArgs {
  aieos: string;
  root?: string;
}

export function listCommitFiles(root: string): string[];
export function parseGitleaksAllowlistPaths(toml: string): RegExp[];
export function copyCommitSet(root: string, files: string[], dest: string, allowlist: RegExp[]): CopySummary;
export function isTemplatePlaceholder(finding: SecretFinding, dir: string): boolean;
export function scanCommitSet(input: { root: string; aieos: string }): CommitScanResult;
export function parseArgs(argv: string[]): ScanArgs | null;
export function main(argv?: string[]): number;
