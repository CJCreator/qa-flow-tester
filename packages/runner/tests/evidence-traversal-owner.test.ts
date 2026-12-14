/**
 * GET /api/evidence/<path> on the owner's own runner serves files under the output folder only. An encoded "..",
 * a link that leads out of the folder, and a saved sign-in session (any "auth" folder) are refused, and none of
 * their bytes are sent. Raw paths go through http.request: fetch would tidy "%2e%2e" and ".." away first.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { RunnerServer } from '../src/server.js';
import { freePort } from './helpers/free-port.js';
import { testKeyResolver } from './helpers/test-key-store.js';

const SECRET = 'OUTSIDE-THE-EVIDENCE-FOLDER-7f3a';
const SESSION = 'SAVED-SIGN-IN-SESSION-c41d';
const EVIDENCE = 'EVIDENCE-BYTES-OK-92be';

let scratch: string;
let outputDir: string;
let port: number;
let server: RunnerServer;

function get(rawPath: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: rawPath, method: 'GET' }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

beforeAll(async () => {
  scratch = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'qa-evidence-owner-')));
  outputDir = path.join(scratch, 'report');
  // Outside the output folder: a file next to it and a folder a link points to.
  await fs.writeFile(path.join(scratch, 'secret.txt'), SECRET);
  await fs.mkdir(path.join(scratch, 'outside'), { recursive: true });
  await fs.writeFile(path.join(scratch, 'outside', 'secret.txt'), SECRET);
  // Inside: one real evidence file, and a saved sign-in session.
  await fs.mkdir(path.join(outputDir, 'runs', 'run-1', 'evidence'), { recursive: true });
  await fs.writeFile(path.join(outputDir, 'runs', 'run-1', 'evidence', 'note.txt'), EVIDENCE);
  await fs.mkdir(path.join(outputDir, 'auth'), { recursive: true });
  await fs.writeFile(path.join(outputDir, 'auth', 'owner.json'), SESSION);
  // Links inside the output folder: one leads out of it, one leads into the sessions folder.
  // 'junction' works on Windows without admin rights and is ignored elsewhere.
  await fs.symlink(path.join(scratch, 'outside'), path.join(outputDir, 'escape'), 'junction');
  await fs.symlink(path.join(outputDir, 'auth'), path.join(outputDir, 'innocent'), 'junction');

  port = await freePort();
  server = new RunnerServer({
    keyResolver: testKeyResolver(),
    port,
    host: '127.0.0.1',
    outputDir,
    dataDir: path.join(scratch, 'data'),
  });
  await server.start();
}, 60_000);

afterAll(async () => {
  await server?.stop();
  await fs.rm(scratch, { recursive: true, force: true }).catch(() => {});
});

describe('evidence on the owner runner', () => {
  it('serves a file under the output folder (the route under test is reachable)', async () => {
    const res = await get('/api/evidence/runs/run-1/evidence/note.txt');
    expect(res.status).toBe(200);
    expect(res.body).toBe(EVIDENCE);
  });

  it.each([
    ['..%2Fsecret.txt', 403],
    ['..%5Csecret.txt', 403],
    ['%2e%2e%2Fsecret.txt', 403],
    ['%2E%2E%5Csecret.txt', 403],
    ['runs%2F..%2F..%2Fsecret.txt', 403],
    // The server reads the address with URL rules first, which resolve a bare "%2e%2e" segment: the path
    // leaves /api/evidence/ and no route serves it.
    ['%2e%2e/secret.txt', 404],
  ])('refuses the encoded way out %s with %i and sends no file bytes', async (rel, status) => {
    const res = await get(`/api/evidence/${rel}`);
    expect(res.status).toBe(status);
    expect(res.body).not.toContain(SECRET);
  });

  it('refuses a link that leads out of the output folder', async () => {
    const res = await get('/api/evidence/escape/secret.txt');
    expect(res.status).toBe(403);
    expect(res.body).not.toContain(SECRET);
  });

  it.each(['auth/owner.json', 'AUTH/owner.json', 'Auth%2Fowner.json', 'runs/..%2Fauth/owner.json'])(
    'refuses the saved sign-in session at %s',
    async (rel) => {
      const res = await get(`/api/evidence/${rel}`);
      expect(res.status).toBe(403);
      expect(res.body).not.toContain(SESSION);
    }
  );

  it('refuses a link inside the output folder that leads to the saved sessions', async () => {
    const res = await get('/api/evidence/innocent/owner.json');
    expect(res.status).toBe(403);
    expect(res.body).not.toContain(SESSION);
  });
});
