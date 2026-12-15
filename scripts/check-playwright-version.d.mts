// Types for check-playwright-version.mjs, so the runner tests can import it under `tsc`.

export interface VersionCheckResult {
  ok: boolean;
  message: string;
}

export interface ManifestVersion {
  file: string;
  field: string;
  version: string;
}

export interface WorkspaceOverride {
  name: string;
  version: string;
}

export function nodeMajorWarning(running: string, nvmrcText: string): string | null;
export function parseDockerfileVersion(text: string): string | null;
export function parseLockfileVersions(text: string): string[];
export function parseWorkspaceOverrides(text: string): WorkspaceOverride[];
export function parseManifestVersions(root: string): ManifestVersion[];
export function checkVersions(input: {
  docker: string | null;
  locked: string[];
  manifests?: ManifestVersion[];
}): VersionCheckResult;
export function main(root?: string): number;
