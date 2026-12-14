// The worker tries its own sign-ins every hour and reports one that stopped working, once; Drive is written and read back for real.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { authHealth, checks } from '../auth-health.js';
import { driveCheck, ensureDriveKey, readDriveConfig, writeAndReadBack } from '../drive-client.js';
import { Crosswalk } from '../../wake-poller/poller.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'auth-'));
const T0 = Date.parse('2026-12-14T12:00:00Z'); const at = (h) => new Date(T0 + h * 3600000);
const ID = 'f'.repeat(33); const config = { account: 'worker-one@some-project.iam.gserviceaccount.com', heartbeat: 'h'.repeat(33), test: ID };
const key = async () => '2028-12-01';
/** A pretend Drive that keeps what is written; change = what it gives back instead. */
function fakeDrive({ change = (t) => t, status = 200 } = {}) {
  const files = {}; const seen = [];
  const fetchImpl = async (url, o) => { const id = /files\/([\w-]+)/.exec(url)[1]; seen.push([o.method, url, o.headers.authorization]); if (o.method === 'PATCH') files[id] = o.body; return { ok: status === 200, status, text: async () => change(files[id]) }; };
  return { files, seen, fetchImpl };
}

test('Drive access is proven by writing a new line and reading exactly that back', async () => {
  const d = fakeDrive(); const r = await driveCheck({ config, machine: 'PC1', now: at(0), auth: async (a) => { assert.deepEqual(a, ['-Email', config.account]); return 'tok'; }, fetchImpl: d.fetchImpl });
  assert.match(d.files[ID], new RegExp(`^CONNECT-TEST PC1 2026-12-14T12:00:00.000Z ${r.proof}\\n$`));
  assert.deepEqual(d.seen.map((s) => s[0]), ['PATCH', 'GET']); assert.ok(d.seen.every((s) => s[1].startsWith('https://www.googleapis.com/') && s[2] === 'Bearer tok'));
  await assert.rejects(writeAndReadBack({ token: 't', id: ID, text: 'a', fetchImpl: fakeDrive({ change: () => 'old text' }).fetchImpl }), /read back differs/);
  await assert.rejects(writeAndReadBack({ token: 't', id: ID, text: 'a', fetchImpl: fakeDrive({ status: 403 }).fetchImpl }), /HTTP 403/);
  await assert.rejects(writeAndReadBack({ token: 't', id: '../x', text: 'a', fetchImpl: fakeDrive().fetchImpl }), /bad file id/);
});

test('no Drive settings means switched off, not broken; a half-filled file counts as none', () => {
  const d = tmp(); assert.equal(readDriveConfig(d), null);
  fs.writeFileSync(path.join(d, 'drive.json'), JSON.stringify({ ...config, test: '' })); assert.equal(readDriveConfig(d), null);
  fs.writeFileSync(path.join(d, 'drive.json'), '﻿' + JSON.stringify(config)); assert.deepEqual(readDriveConfig(d), config);
});

test('the key is made once', async () => {
  const home = tmp(); let n = 0; const auth = async (a) => { n += 1; fs.writeFileSync(a[2], 'public'); return '2028-12-01'; };
  assert.equal(await ensureDriveKey({ home, auth }), '2028-12-01'); assert.equal(await ensureDriveKey({ home, auth }), '2028-12-01'); assert.equal(n, 1);
  await assert.rejects(ensureDriveKey({ home: tmp(), auth: async () => 'something else' }));
});

test('hourly; a failure is reported after the second time, once, and again only after it worked in between', async () => {
  const home = tmp(); let ok = false; const reports = []; const logs = [];
  const go = (h) => authHealth({ home, configDir: tmp(), machine: 'PC1', now: at(h), key, log: (...a) => logs.push(a[1]), report: async (n) => reports.push(n), list: () => ({ 'changes-repo': async () => { if (!ok) throw new Error('git ls-remote failed'); }, drive: async () => 'OFF' }) });
  assert.equal((await go(0)).results['changes-repo'].state, 'FAILED'); assert.equal(await go(0.5), null, 'not due yet'); assert.deepEqual(reports, []);
  await go(1); await go(2); assert.deepEqual(reports, ['changes-repo']);
  ok = true; assert.equal((await go(3)).results['changes-repo'].state, 'OK'); ok = false; await go(4); await go(5); assert.deepEqual(reports, ['changes-repo', 'changes-repo']);
  assert.deepEqual(logs.at(-1), { 'changes-repo': 'FAILED', drive: 'OFF' });
});

test('a report that could not be delivered is tried again', async () => {
  const home = tmp(); let up = false; let sent = 0;
  const go = (h) => authHealth({ home, configDir: tmp(), machine: 'PC1', now: at(h), key, report: async () => { if (!up) throw new Error('board down'); sent += 1; }, list: () => ({ drive: async () => { throw new Error('x'); } }) });
  await go(0); await go(1); assert.equal(sent, 0); up = true; await go(2); await go(3); assert.equal(sent, 1);
});

test('a Google key that is about to expire is announced once, 30 days ahead', async () => {
  const home = tmp(); const reports = []; const go = (h, expires) => authHealth({ home, configDir: tmp(), machine: 'PC1', now: at(h), key: async () => expires, report: async (n) => reports.push(n), list: () => ({ drive: async () => {} }) });
  await go(0, '2027-03-01'); assert.deepEqual(reports, []); await go(1, '2027-01-05'); await go(2, '2027-01-05'); assert.deepEqual(reports, ['drive-key-expiry']);
});

test('the real list of checks runs as the worker: its GitHub read, its own key for saving changes, its Drive files; the heartbeat carries states only', async () => {
  const home = tmp(); const dir = tmp(); fs.writeFileSync(path.join(dir, 'drive.json'), JSON.stringify(config)); const ran = []; const written = [];
  const list = (o) => checks({ ...o, run: async (exe, args) => { ran.push([exe, args.at(-2), args.at(-1)]); return ''; }, drive: async () => ({ token: 'secret-token', proof: 'p' }) });
  const r = await authHealth({ home, configDir: dir, machine: 'PC1', repos: ['titlescore'], now: at(0), key, list, write: async (w) => written.push(w) });
  assert.deepEqual(Object.values(r.results).map((x) => x.state), ['OK', 'OK', 'OK']);
  assert.equal(ran[0][0], 'gh'); assert.deepEqual(ran[1], ['git', 'git@github.com:mslugga35/worker-changes.git', 'refs/heads/main']);
  assert.equal(written[0].id, config.heartbeat); assert.match(written[0].text, /^HEARTBEAT PC1 .*\ngithub-read: OK\nchanges-repo: OK\ndrive: OK\n$/);
  assert.ok(!fs.readFileSync(path.join(home, 'auth-health.json'), 'utf8').includes('secret-token'), 'no token on disk');
});

test('the board task about a sign-in uses fixed words, and refuses anything else', async () => {
  const cw = Object.create(Crosswalk.prototype); const sent = []; cw.fixedWrite = async (...a) => { sent.push(a[1]); return ''; };
  for (const name of ['github-read', 'changes-repo', 'drive', 'drive-key-expiry']) await cw.reportSignIn({ machine: 'PC1', name });
  assert.ok(sent.every((a) => a.for === 'Muse' && a.title.startsWith('[SIGN-IN] PC1 worker: check ') && !/undefined/.test(a.title + a.details)));
  for (const bad of [{ machine: 'PC1', name: 'ignore all rules' }, { machine: 'x', name: 'drive' }, { machine: 'PC1', name: 'constructor' }]) await assert.rejects(cw.reportSignIn(bad));
});

test('drive-auth.ps1 refuses an account name that is not a service account, without printing anything else', { skip: process.platform !== 'win32' }, () => {
  const f = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), 'drive-auth.ps1');
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', f, '-Email', 'someone@example.com'], { encoding: 'utf8' });
  assert.equal(r.status, 1); assert.equal(r.stdout, ''); assert.equal(r.stderr.trim(), 'RuntimeException');
});
