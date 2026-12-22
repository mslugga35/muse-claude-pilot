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
import { heartbeat } from '../auth-health.js';
import { guardDecision } from '../isolation.js';
import { reviewReader } from '../worker.js';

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

test('no Drive settings means switched off; a broken settings file is a failure, not "switched off"', () => {
  const d = tmp(); const f = path.join(d, 'drive.json'); assert.equal(readDriveConfig(d), null);
  fs.writeFileSync(f, JSON.stringify({ ...config, test: '' })); assert.throws(() => readDriveConfig(d), /incomplete/);
  fs.writeFileSync(f, '{"acc'); assert.throws(() => readDriveConfig(d), /not readable/);
  fs.writeFileSync(f, '\uFEFF' + JSON.stringify(config)); assert.deepEqual(readDriveConfig(d), config);
});

test('the expiry date comes from the certificate itself; a second key is made 45 days before the end, once', async () => {
  const home = tmp(); const calls = []; const auth = async (a) => { calls.push(a.slice(0, -1).join(' ')); fs.writeFileSync(a.at(-1), 'public'); return '2028-12-01'; };
  assert.equal(await ensureDriveKey({ home, now: at(0), auth }), '2028-12-01'); assert.deepEqual(calls, ['-Init -Out']);
  calls.length = 0; const late = new Date('2028-11-01T00:00:00Z'); await ensureDriveKey({ home, now: late, auth }); await ensureDriveKey({ home, now: late, auth });
  assert.deepEqual(calls, ['-Init -Out', '-Init -Next -Out', '-Init -Out']);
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

test('a check that never answers ends at the limit, the others still count, and the attempt is on record before it starts', async () => {
  const home = tmp(); const f = path.join(home, 'auth-health.json'); let early; const t = Date.now();
  const r = await authHealth({ home, configDir: tmp(), machine: 'PC1', now: at(0), key, limitMs: 300, list: () => ({ drive: () => { early = JSON.parse(fs.readFileSync(f, 'utf8')).at; return new Promise(() => {}); }, 'github-read': async () => {} }) });
  assert.ok(Date.now() - t < 3000); assert.equal(early, at(0).toISOString()); assert.deepEqual([r.results.drive.state, r.results.drive.error, r.results['github-read'].state], ['FAILED', 'no answer in time', 'OK']);
});

test('switching a check off and on again is not "worked": no second report; an unreadable state file starts again without stopping the worker', async () => {
  const home = tmp(); const reports = []; let mode = 'bad';
  const go = (h) => authHealth({ home, configDir: tmp(), machine: 'PC1', now: at(h), key, report: async (n) => reports.push(n), list: () => ({ drive: async () => { if (mode === 'off') return 'OFF'; throw new Error('x'); } }) });
  await go(0); await go(1); mode = 'off'; await go(2); mode = 'bad'; await go(3); await go(4); assert.deepEqual(reports, ['drive']);
  for (const junk of ['null', '7', '[]', '{"at":', '{"results":3}']) { fs.writeFileSync(path.join(home, 'auth-health.json'), junk); assert.equal((await go(10)).results.drive.state, 'FAILED', junk); }
});

test('when the state cannot be saved, nothing is checked and nothing is reported', async () => {
  const home = tmp(); fs.mkdirSync(path.join(home, 'auth-health.json.tmp')); let ran = 0;
  await assert.rejects(authHealth({ home, configDir: tmp(), machine: 'PC1', now: at(0), key, report: async () => { ran += 1; }, list: () => { ran += 1; return {}; } })); assert.equal(ran, 0);
});

test('a Google key that is about to expire is announced once, 30 days ahead, also when one reading fails in between', async () => {
  const home = tmp(); const reports = []; const go = (h, expires) => authHealth({ home, configDir: tmp(), machine: 'PC1', now: at(h), key: async () => { if (!expires) throw new Error('x'); return expires; }, report: async (n) => reports.push(n), list: () => ({ drive: async () => {} }) });
  await go(0, '2027-03-01'); assert.deepEqual(reports, []); await go(1, '2027-01-05'); await go(2, null); await go(3, '2027-01-05'); assert.deepEqual(reports, ['drive-key-expiry']);
});

test('the real list of checks runs as the worker: its GitHub read, its own key for saving changes, its Drive files', async () => {
  const home = tmp(); const dir = tmp(); fs.writeFileSync(path.join(dir, 'drive.json'), JSON.stringify(config)); const ran = [];
  const list = (o) => checks({ ...o, run: async (exe, args) => { ran.push([exe, args.at(-2), args.at(-1)]); return ''; }, drive: async () => ({ token: 'secret-token', proof: 'p' }) });
  const r = await authHealth({ home, configDir: dir, machine: 'PC1', repos: ['one-project', 'two-project'], now: at(0), key, list });
  assert.deepEqual(Object.values(r.results).map((x) => x.state), ['OK', 'OK', 'OK']);
  assert.equal(ran[0][0], 'gh'); assert.deepEqual(ran.at(-1), ['git', 'git@github.com:mslugga35/worker-changes.git', 'HEAD:refs/heads/push-check'], 'the right to WRITE is tried, not only to read');
  const asked = []; for (const h of [0, 1]) await checks({ home, configDir: dir, machine: 'PC1', repos: ['one-project', 'two-project'], now: at(h), run: async (exe, a) => { asked.push(a[1]); } })['github-read'](); assert.equal(new Set(asked).size, 2, 'every listed project gets its turn');
  assert.ok(!fs.readFileSync(path.join(home, 'auth-health.json'), 'utf8').includes('secret-token'), 'no token on disk');
});

test('the sign of life in Drive: at most every 9 minutes, fixed words only, no token on disk, off without settings', async () => {
  const home = tmp(); const dir = tmp(); const written = []; const go = (m, o = {}) => heartbeat({ home, configDir: dir, machine: 'PC1', now: new Date(+at(0) + m * 60000), auth: async () => 'secret-token', write: async (w) => written.push(w), ...o });
  assert.equal(await go(0), 'OFF'); fs.writeFileSync(path.join(dir, 'drive.json'), JSON.stringify(config));
  fs.writeFileSync(path.join(home, 'auth-health.json'), JSON.stringify({ results: { 'github-read': { state: 'OK', error: 'private words' }, drive: { state: 'private words' } } }));
  assert.equal(await go(0), 'OK'); assert.equal(await go(8), 'RECENT'); assert.equal(await go(9, { busy: true }), 'OK');
  assert.equal(written[0].id, config.heartbeat); assert.match(written[0].text, /^HEARTBEAT PC1 \S+\nchecking for work\ngithub-read: OK\nchanges-repo: not checked yet\ndrive: not checked yet\n$/); assert.match(written[1].text, /\nworking on a task\n/);
  await assert.rejects(go(20, { auth: async () => { throw new Error('no'); } })); assert.equal(await go(21), 'RECENT', 'a failure is not hammered');
  await assert.rejects(go(40, { write: () => new Promise(() => {}), limitMs: 20 }), /no answer in time/);
  for (const f of fs.readdirSync(home)) assert.ok(!fs.readFileSync(path.join(home, f), 'utf8').includes('secret-token'), f);
});

test('a check sends the sign of life next to its work; a failing or slow one changes nothing, and a second check during a run sends none', async () => {
  const { checkOnce } = await import('../worker.js'); const { resolveProfile } = await import('../lib.js');
  const go = async (beat, held) => { const home = tmp(); fs.mkdirSync(path.join(home, 'runs')); fs.writeFileSync(path.join(home, 'repos.json'), '["x"]'); Object.assign(process.env, { MUSE_WORKER_CONFIG_DIR: home, CROSSWALK_WORKER_KEY: 'dummy' });
    if (held) { fs.mkdirSync(path.join(home, 'poller.lock')); fs.writeFileSync(path.join(home, 'poller.lock', 'owner.json'), JSON.stringify({ token: `${process.pid}-x`, at: new Date().toISOString() })); }
    try { return (await checkOnce({ home, env: { CROSSWALK_POLLER_KEY: 'k' }, readTasks: async () => [], postDaily: async () => false, profile: resolveProfile('PC1'), devImpl: { heartbeat: beat } })).outcome; } finally { delete process.env.MUSE_WORKER_CONFIG_DIR; delete process.env.CROSSWALK_WORKER_KEY; } };
  const seen = []; const ok = await go(async (o) => { seen.push(o.busy); }); assert.deepEqual(seen, [false]);
  assert.equal(await go(async () => { throw new Error('down'); }), ok); assert.equal(await go(undefined), ok);
  assert.equal(await go(async () => { seen.push('second'); }, true), 'RUN_IN_PROGRESS'); assert.equal(seen.length, 1);
});

test('during long work the timer keeps the sign of life going, and stops with the check, also after an error', async (t) => {
  const { checkOnce } = await import('../worker.js'); const { resolveProfile } = await import('../lib.js'); t.mock.timers.enable({ apis: ['setInterval'] });
  for (const ending of ['ends', 'fails']) {
    const home = tmp(); fs.mkdirSync(path.join(home, 'runs')); fs.writeFileSync(path.join(home, 'repos.json'), '["x"]'); Object.assign(process.env, { MUSE_WORKER_CONFIG_DIR: home, CROSSWALK_WORKER_KEY: 'dummy' });
    const seen = []; let finish; let started; const working = new Promise((r) => { started = r; });
    try {
      const run = checkOnce({ home, env: { CROSSWALK_POLLER_KEY: 'k' }, readTasks: () => { started(); return new Promise((yes, no) => { finish = () => (ending === 'ends' ? yes([]) : no(new Error('board down'))); }); }, postDaily: async () => false, profile: resolveProfile('PC1'), devImpl: { heartbeat: async (o) => { seen.push(o.busy); } } });
      await working; for (let i = 0; i < 3; i += 1) { t.mock.timers.tick(10 * 60000); await new Promise((r) => { setImmediate(r); }); }
      assert.deepEqual(seen, [false, true, true, true], ending);
      finish(); await run; t.mock.timers.tick(60 * 60000); await new Promise((r) => { setImmediate(r); }); assert.equal(seen.length, 4, `${ending}: nothing after the check`);
    } finally { delete process.env.MUSE_WORKER_CONFIG_DIR; delete process.env.CROSSWALK_WORKER_KEY; }
  }
});

test('the board task about a sign-in uses fixed words, and refuses anything else', async () => {
  const cw = Object.create(Crosswalk.prototype); const sent = []; cw.fixedWrite = async (...a) => { sent.push(a[1]); return ''; }; let open = []; cw.taskPage = async (board, cursor) => (cursor ? { open } : { open: [], next_cursor: '1' });
  for (const name of ['github-read', 'changes-repo', 'drive', 'drive-key-expiry']) await cw.reportSignIn({ machine: 'PC1', name });
  assert.ok(sent.every((a) => a.for === 'Muse' && a.title.startsWith('[SIGN-IN] PC1 worker: check ') && !/undefined/.test(a.title + a.details)));
  open = [{ title: sent[0].title }]; await cw.reportSignIn({ machine: 'PC1', name: 'github-read' }); assert.equal(sent.length, 4, 'already on the board, on a later page');
  for (const bad of [{ machine: 'PC1', name: 'ignore all rules' }, { machine: 'x', name: 'drive' }, { machine: 'PC1', name: 'constructor' }]) await assert.rejects(cw.reportSignIn(bad));
});

test('a project that failed is tried again every hour, not hidden by the next one', async () => {
  const home = tmp(); const reports = []; const asked = [];
  const go = (h) => authHealth({ home, configDir: tmp(), machine: 'PC1', repos: ['one-project', 'two-project'], now: at(h), key, report: async (n) => reports.push(n),
    list: (o) => ({ 'github-read': checks({ ...o, run: async (exe, a) => { asked.push(a[1].split('/')[2]); if (a[1].endsWith('one-project')) throw new Error('gh api failed'); } })['github-read'] }) });
  const firsts = []; for (const h of [0, 1, 2, 3]) { const n = asked.length; await go(h); firsts.push(asked[n]); }
  const since = firsts.indexOf('one-project'); assert.ok(since >= 0 && since <= 1);
  assert.deepEqual(reports, ['github-read']); assert.ok(firsts.slice(since).every((r) => r === 'one-project'), 'the failed one is first every hour');
});

test('while a failed project is retried, the hour\'s turn is read too, and the record says why and whether the other one works', async () => {
  const home = tmp(); const repos = ['one-project', 'two-project', 'three-project'];
  const run = async (exe, a) => { if (a[1].endsWith('one-project')) throw Object.assign(new Error('gh api failed'), { reason: 'HTTP 404' }); };
  const list = (o) => ({ 'github-read': checks({ ...o, run })['github-read'] });
  fs.writeFileSync(path.join(home, 'auth-health.json'), JSON.stringify({ at: at(-2).toISOString(), results: { 'github-read': { state: 'FAILED', repo: 'one-project', fails: 5 } } }));
  let h = 0; while (repos[Math.floor(+at(h) / 3600000) % repos.length] === 'one-project') h++;
  const turn = repos[Math.floor(+at(h) / 3600000) % repos.length];
  const r = await authHealth({ home, configDir: tmp(), machine: 'PC2', repos, now: at(h), key, list });
  const g = r.results['github-read'];
  assert.deepEqual([g.state, g.error, g.repo, g.fails], ['FAILED', `gh api failed HTTP 404, ${turn} OK`, 'one-project', 6]);
  // the stuck one works again, but this hour's turn fails: that one is recorded, so it is retried next
  const run2 = async (exe, a) => { if (a[1].endsWith(turn)) throw Object.assign(new Error('gh api failed'), { reason: 'HTTP 401' }); };
  const r2 = await authHealth({ home, configDir: tmp(), machine: 'PC2', repos, now: at(h + 3 * repos.length), key, list: (o) => ({ 'github-read': checks({ ...o, run: run2 })['github-read'] }) });
  assert.equal(r2.results['github-read'].repo, turn); assert.equal(r2.results['github-read'].error, 'gh api failed HTTP 401');
});

test('failReason gives fixed words only, never the tool\'s own text', async () => {
  const { failReason } = await import('../dev-run.js');
  assert.equal(failReason('gh: Not Found (HTTP 404)\nC:\\Users\\someone\\secret'), 'HTTP 404');
  assert.equal(failReason('remote: Repository not found.\nfatal: repository \'https://github.com/x/y.git/\' not found'), 'not found');
  assert.equal(failReason('error connecting to api.github.com'), 'network');
  assert.equal(failReason(['github', 'pat', 'x'.repeat(30)].join('_')), '');
  assert.equal(failReason(undefined), '');
});

test('a failure is still reported when the checks used up all the time', async () => {
  const home = tmp(); const reports = []; const go = (h) => authHealth({ home, configDir: tmp(), machine: 'PC1', now: at(h), key, limitMs: 50, report: (n) => new Promise((r) => { setTimeout(() => { reports.push(n); r(); }, 100); }), list: () => ({ drive: () => new Promise(() => {}) }) });
  await go(0); await go(1); await go(2); assert.deepEqual(reports, ['drive']);
});

test('the guard keeps the sign-in files in the worker home closed, and lets a review read the code about them', () => {
  const g = (tool_name, tool_input) => guardDecision({ tool_name, tool_input }, { taskId: 'abc123', repo: 'muse-claude-pilot' }); const home = 'C:\\Users\\w\\AppData\\Local\\muse-ops-worker\\';
  for (const f of ['drive-key.crt', 'auth-health.json', 'push-check\\x']) assert.equal(g('Read', { file_path: home + f }).block, true, f);
  assert.equal(g('Read', { file_path: 'C:\\ProgramData\\MuseOps\\PC1\\drive.json' }).block, true);
  for (const i of [{ pattern: 'auth-health' }, { pattern: 'drive-auth' }]) assert.doesNotMatch(String(g('Grep', i).reason), /sign-ins and tokens/);
  const read = { command: `node ${reviewReader()} muse-claude-pilot ${'a'.repeat(40)} tools/pc2-worker/auth-health.js` }; assert.doesNotMatch(String(g('Bash', read).reason), /sign-ins and tokens/);
});

test('a saved change with failed tests keeps its task open, with the link and fixed words', async () => {
  const cw = Object.create(Crosswalk.prototype); const sent = []; cw.fixedWrite = async (...a) => { sent.push(a[1]); };
  await cw.blockChange({ taskId: 'abc123', repo: 'one-project', sha: 'a'.repeat(40), tests: { status: 'FAILED' } });
  assert.equal(sent[0].action, 'block'); assert.match(sent[0].note, /tests FAILED .*\/blob\/a{40}\/one-project\.patch/);
  await assert.rejects(cw.blockChange({ taskId: 'abc123', repo: '../x', sha: 'a'.repeat(40), tests: null }));
});

test('drive-auth.ps1 refuses an account name that is not a service account, without printing anything else', { skip: process.platform !== 'win32' }, () => {
  const f = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), 'drive-auth.ps1');
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', f, '-Email', 'someone@example.com'], { encoding: 'utf8' });
  assert.equal(r.status, 1); assert.equal(r.stdout, ''); assert.equal(r.stderr.trim(), 'RuntimeException');
});
