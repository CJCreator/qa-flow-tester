/**
 * Runner tests never read this machine's OS keychain or its `.qa-keys.json`: a RunnerServer built without a
 * keyResolver falls back to `new KeyResolver(dataDir)`, whose default store is the real keychain, so a key the
 * developer saved would make the tests call a real AI provider. Inject `testKeyResolver()` instead.
 * `no-keychain-in-tests.test.ts` fails when a test builds a RunnerServer or KeyResolver without one.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { KeyResolver, type SecretStore } from '@qa/core';

/** A secret store kept in memory. Empty unless a test puts a fake key in it on purpose. */
export class MemorySecretStore implements SecretStore {
  readonly entries = new Map<string, string>();

  constructor(initial: Record<string, string> = {}) {
    for (const [account, secret] of Object.entries(initial)) this.entries.set(account, secret);
  }

  async get(account: string): Promise<string | null> {
    return this.entries.get(account) || null;
  }

  async set(account: string, secret: string): Promise<void> {
    this.entries.set(account, secret);
  }

  async delete(account: string): Promise<void> {
    this.entries.delete(account);
  }
}

/**
 * A real KeyResolver over an in-memory store, rooted in its own new temp folder (never the server's data folder
 * or the working folder), so neither the keychain nor a saved `.qa-keys.json` is read.
 */
export function testKeyResolver(store: SecretStore = new MemorySecretStore()): KeyResolver {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-test-keys-'));
  return new KeyResolver(dir, store, { keyDir: path.join(dir, 'key') });
}

/**
 * A local run on the owner's computer also uses Google sign-in (gcloud ADC) when no key is saved (ADR 0042),
 * found through GOOGLE_APPLICATION_CREDENTIALS or gcloud's default file. This points it at a file that does not
 * exist, so the run has no AI as on a machine with no AI setup. Returns the function that puts it back.
 */
export function blockGoogleSignIn(): () => void {
  const saved = process.env.GOOGLE_APPLICATION_CREDENTIALS;
  process.env.GOOGLE_APPLICATION_CREDENTIALS = path.join(os.tmpdir(), 'qa-test-no-google-sign-in', 'missing.json');
  return () => {
    if (saved === undefined) delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
    else process.env.GOOGLE_APPLICATION_CREDENTIALS = saved;
  };
}
