// [RUN] script tasks (owner 12-11). Every test runs against a local bare repository (file://), never the network.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { parseRunTask, runTaskProblem, readRepos } from '../isolation.js';
import { WORKER_DEFAULTS as D, MACHINE_PROFILES, harnessTasks, resolveProfile } from '../lib.js';
import { executeRunTask, runScript, scriptEnv, runScriptTimeoutMs, interpreterFor, redact, runReport, reportRun, OUTPUT_CAP } from '../run-task.js';
import { checkOnce } from '../worker.js';

const tmp = (n) => fs.mkdtempSync(path.join(os.tmpdir(), n));
const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...a], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
const SHA = 'a'.repeat(40);
const REPOS = readRepos(JSON.stringify(['proj', 'peteypete-hoodies', 'wjg-sharepoint']));

test('[RUN] titles: only the exact documented form is accepted', () => {
  const ok = `[RUN] mslugga35/proj@${SHA}: scripts/build.py --mode=fast a/b.txt x@y +1 k:v`;
  assert.deepEqual(parseRunTask(ok, REPOS), { repo: 'proj', sha: SHA, path: 'scripts/build.py', args: ['--mode=fast', 'a/b.txt', 'x@y', '+1', 'k:v'] });
  assert.deepEqual(parseRunTask(`[RUN] mslugga35/proj@${SHA}: run.sh`, REPOS).args, []);
  const refused = {
    'sha must be a full 40-hex commit': [`[RUN] mslugga35/proj@${SHA.slice(0, 7)}: a.py`, `[RUN] mslugga35/proj@${'g'.repeat(40)}: a.py`, `[RUN] mslugga35/proj@${'A'.repeat(40)}: a.py`, `[RUN] mslugga35/proj@${SHA}0: a.py`, '[RUN] mslugga35/proj@main: a.py'],
    'path not allowed': [`[RUN] mslugga35/proj@${SHA}: ../x.py`, `[RUN] mslugga35/proj@${SHA}: a/../../x.py`, `[RUN] mslugga35/proj@${SHA}: /etc/x.sh`, `[RUN] mslugga35/proj@${SHA}: C:/x.py`, `[RUN] mslugga35/proj@${SHA}: C:\\x.py`,
      `[RUN] mslugga35/proj@${SHA}: a\\b.py`, `[RUN] mslugga35/proj@${SHA}: -x.py`, `[RUN] mslugga35/proj@${SHA}: ./x.py`, `[RUN] mslugga35/proj@${SHA}: .github/x.sh`, `[RUN] mslugga35/proj@${SHA}: .git/hooks/x.sh`,
      `[RUN] mslugga35/proj@${SHA}: node_modules/x.js`, `[RUN] mslugga35/proj@${SHA}: a//b.py`, `[RUN] mslugga35/proj@${SHA}: .claude/x.js`, `[RUN] mslugga35/proj@${SHA}: git~1/x.sh`],
    'repo not allowed': [`[RUN] mslugga35/wjg-sharepoint@${SHA}: a.py`, `[RUN] mslugga35/unlisted@${SHA}: a.py`, `[RUN] mslugga35/oracle-hcm-suite@${SHA}: a.py`],
    'arguments not allowed': [`[RUN] mslugga35/proj@${SHA}: a.py $(whoami)`, `[RUN] mslugga35/proj@${SHA}: a.py a;b`, `[RUN] mslugga35/proj@${SHA}: a.py "x"`, `[RUN] mslugga35/proj@${SHA}: a.py a|b`, `[RUN] mslugga35/proj@${SHA}: a.py %PATH%`,
      `[RUN] mslugga35/proj@${SHA}: a.py ${'x'.repeat(201)}`, `[RUN] mslugga35/proj@${SHA}: a.py ${Array(17).fill('x').join(' ')}`, `[RUN] mslugga35/proj@${SHA}: a.py a&b`, `[RUN] mslugga35/proj@${SHA}: a.py a\\b`],
    'unsupported extension': [`[RUN] mslugga35/proj@${SHA}: a.bat`, `[RUN] mslugga35/proj@${SHA}: a.cmd`, `[RUN] mslugga35/proj@${SHA}: a.exe`, `[RUN] mslugga35/proj@${SHA}: Makefile`, `[RUN] mslugga35/proj@${SHA}: a.vbs`, `[RUN] mslugga35/proj@${SHA}: a.py.txt`],
    'not in the form [RUN] mslugga35/<repo>@<sha>: <path> [args]': [`[RUN] other/proj@${SHA}: a.py`, `[RUN] mslugga35/proj ${SHA}: a.py`, `[RUN] mslugga35/proj@${SHA} a.py`, `RUN mslugga35/proj@${SHA}: a.py`, '', undefined],
  };
  for (const [reason, titles] of Object.entries(refused)) for (const t of titles) { assert.equal(runTaskProblem(t, REPOS), reason, String(t)); assert.equal(parseRunTask(t, REPOS), null, String(t)); }
  assert.equal(parseRunTask(`[RUN] mslugga35/proj@${SHA}: a.py`, []), null, 'no list, no work');
  assert.equal(parseRunTask(`[RUN] mslugga35/wjg-sharepoint@${SHA}: a.py`, ['wjg-sharepoint']), null, 'employer filter wins over the list');
  assert.equal(runTaskProblem(`[RUN] mslugga35/proj@${SHA}: a.py ${Array(16).fill('x').join(' ')}`, REPOS), '', '16 args is the limit');
});

test('[RUN] tasks use the same trust filter as [DEV]; nothing is widened', () => {
  const row = (id, extra = {}) => ({ id, title: `[RUN] mslugga35/proj@${SHA}: a.py`, status: 'open', by: 'you', via: 'Claude', for: '', created_at: '2026-12-04T14:06:40Z', ...extra });
  const rows = [row('a1'), row('b1', { by: 'someone' }), row('c1', { via: 'Grok Bot' }), row('d1', { via: 'claude code pc2 session 0123abcd (interactive)' }), row('e1', { via: 'Pilot Harness (Claude Code PC2)' }),
    row('f1', { title: `[RUN] mslugga35/proj@${SHA.slice(0, 8)}: a.py` }), row('g1', { title: `[RUN] mslugga35/wjg-sharepoint@${SHA}: a.py` }), row('h1', { for: 'Muse' })];
  const cfg = { ...D, ...MACHINE_PROFILES.PC1, reviewOnly: true, repos: REPOS };
  assert.deepEqual(harnessTasks(rows, cfg).map((t) => t.id).sort(), ['a1', 'd1']);
  assert.deepEqual(harnessTasks([...rows, row('i1', { for: 'Claude Code PC1' })], { ...D, ...MACHINE_PROFILES.PC1, repos: REPOS }).map((t) => t.id), [], 'never without the dedicated identity, even when addressed by name');
});

test('time limit: default 30 min, max 120, always 10 min under the scheduled task limit', () => {
  assert.equal(runScriptTimeoutMs(D), 30 * 60000);
  assert.equal(runScriptTimeoutMs({ runScriptTimeoutMinutes: 500 }), 120 * 60000);
  assert.equal(runScriptTimeoutMs({ runScriptTimeoutMinutes: 500, taskTimeLimitMinutes: 75 }), 65 * 60000);
  assert.equal(runScriptTimeoutMs({ runScriptTimeoutMinutes: 0.01 }), 60000);
});

test('the script environment is built from nothing: no keys, tokens or agent variables', () => {
  const base = { Path: 'C:\\bin', SYSTEMROOT: 'C:\\Windows', USERPROFILE: 'C:\\Users\\w', LOCALAPPDATA: 'L', APPDATA: 'A', CROSSWALK_POLLER_KEY: 'x', CROSSWALK_WORKER_KEY: 'x', CLAUDE_CODE_X: 'x',
    ANTHROPIC_API_KEY: 'x', GH_TOKEN: 'x', GITHUB_TOKEN: 'x', MY_PASSWORD: 'x', FOO_SECRET: 'x', NPM_TOKEN: 'x', COMSPEC: 'cmd', NODE_OPTIONS: '--require x' };
  assert.deepEqual(scriptEnv(base, 'T'), { PATH: 'C:\\bin', SystemRoot: 'C:\\Windows', USERPROFILE: 'C:\\Users\\w', LOCALAPPDATA: 'L', APPDATA: 'A', TEMP: 'T', TMP: 'T' });
});

test('redaction removes key shapes, the worker\'s own key values and name=value secrets', () => {
  const fakeGh = ['gh', 'p_', 'abcdefghijklmnopqrstuvwxyz0123456789'].join(''); // built at runtime: no key-shaped literal in the source
  const fakeAnt = ['sk', '-ant-', 'api03-', 'abcdefghijklmnopqrstuvwxyz'].join('');
  const out = redact(`ok line\n${fakeGh} and password=hunter2hunter2 and my-own-value-123 and Token: abc.def\n${fakeAnt}`, { WORKER_KEY: 'my-own-value-123' });
  assert.match(out, /^ok line/);
  for (const s of [fakeGh.slice(0, 8), 'hunter2', 'my-own-value-123', 'abc.def', fakeAnt.slice(0, 12)]) assert.ok(!out.includes(s), s);
});

test('output is capped to the last 64 KB of each stream; the hash covers the whole stream', async () => {
  const code = 'process.stdout.write("x".repeat(200000) + "END"); process.stderr.write("e")';
  const r = await runScript({ exe: process.execPath, args: ['-e', code], cwd: os.tmpdir(), env: scriptEnv(process.env, os.tmpdir()), timeoutMs: 30000 });
  assert.equal(r.code, 0);
  assert.equal(r.stdout.bytes, 200003);
  assert.equal(r.stdout.tail.length, OUTPUT_CAP);
  assert.ok(r.stdout.tail.endsWith('END'));
  assert.equal(r.stdout.sha256, crypto.createHash('sha256').update(`${'x'.repeat(200000)}END`).digest('hex'));
  assert.deepEqual([r.stderr.tail, r.stderr.bytes], ['e', 1]);
});

test('the time limit kills the whole process tree and reports TIMEOUT', async () => {
  const dir = tmp('run-kill-'); const pidFile = path.join(dir, 'grandchild.pid');
  const code = `const { spawn } = require('child_process'); const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore' }); require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(c.pid)); setTimeout(() => {}, 120000);`;
  const t0 = Date.now();
  const r = await runScript({ exe: process.execPath, args: ['-e', code], cwd: dir, env: scriptEnv(process.env, dir), timeoutMs: 1500 });
  assert.equal(r.timedOut, true);
  assert.ok(Date.now() - t0 < 20000, 'killed, not waited for');
  const gp = Number(fs.readFileSync(pidFile, 'utf8'));
  await new Promise((res) => { setTimeout(res, 500); });
  assert.throws(() => process.kill(gp, 0), 'grandchild is gone too');
  assert.equal(runReport({ machine: 'PC1', taskId: 'abc123', repo: 'proj', r: { ...r, sha: SHA, path: 'a.js', args: [], interpreter: 'node.exe' } }).status, 'TIMEOUT');
});

// A local bare repository with one script per interpreter.
function fixture() {
  const top = tmp('run-repo-'); const work = path.join(top, 'work'); fs.mkdirSync(path.join(work, 'scripts'), { recursive: true });
  const files = {
    'scripts/hello.js': 'console.log("js " + process.argv.slice(2).join(","))',
    'scripts/hello.mjs': 'console.log("mjs " + process.argv.slice(2).join(","))',
    'scripts/hello.cjs': 'console.log("cjs " + process.argv.slice(2).join(","))',
    'scripts/hello.py': 'import sys\nprint("py " + ",".join(sys.argv[1:]))\n',
    'scripts/hello.ps1': 'Write-Output ("ps1 " + ($args -join ","))\n',
    'scripts/hello.sh': 'echo "sh $1,$2"\n',
    'scripts/env.js': 'console.log(JSON.stringify({ keys: Object.keys(process.env), cwd: process.cwd(), tmp: process.env.TEMP }))',
    'scripts/fail.js': 'console.error("bad thing"); process.exit(3)',
    'scripts/notes.txt': 'x',
  };
  for (const [f, s] of Object.entries(files)) fs.writeFileSync(path.join(work, f), s);
  git(work, 'init', '--quiet', '-b', 'main'); git(work, 'add', '-A'); git(work, 'commit', '--quiet', '-m', 'scripts');
  const sha = git(work, 'rev-parse', 'HEAD').trim();
  git(top, 'clone', '--quiet', '--bare', work, 'proj.git');
  return { sha, remoteBase: `file:///${top.replace(/\\/g, '/')}/` };
}
const FX = fixture();
const cfg = { ...D, runScriptTimeoutMinutes: 2 };
const go = (taskId, p, args = [], extra = {}) => executeRunTask({ home: tmp('run-home-'), taskId, t: { repo: 'proj', sha: FX.sha, path: p, args }, cfg, remoteBase: FX.remoteBase, ...extra });

for (const [ext, want] of [['js', 'js a,b'], ['mjs', 'mjs a,b'], ['cjs', 'cjs a,b'], ['py', 'py a,b'], ['ps1', 'ps1 a,b'], ['sh', 'sh a,b']]) {
  const it = interpreterFor(`x.${ext}`);
  test(`runs a .${ext} script with its fixed interpreter, from the exact commit`, { skip: it ? false : `no interpreter for .${ext} on this machine` }, async () => {
    const r = await go(`t${ext}`, `scripts/hello.${ext}`, ['a', 'b']);
    assert.equal(r.stderr.tail, '', r.stderr.tail);
    assert.equal(r.stdout.tail.trim(), want);
    assert.deepEqual([r.code, r.timedOut, r.sha], [0, false, FX.sha]);
  });
}

test('the script sees only the scrubbed environment, runs in the clone root, temp inside its run folder', async () => {
  const secrets = { CROSSWALK_POLLER_KEY: 'x', CROSSWALK_WORKER_KEY: 'x', CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1', ANTHROPIC_API_KEY: 'x', GH_TOKEN: 'x', GITHUB_TOKEN: 'x', SOME_PASSWORD: 'x', A_SECRET_THING: 'x', NODE_OPTIONS: '--inspect' };
  const r = await go('tenv01', 'scripts/env.js', [], { env: { ...process.env, ...secrets } });
  const o = JSON.parse(r.stdout.tail);
  for (const k of o.keys) assert.ok(!/^(CROSSWALK_|CLAUDE_|ANTHROPIC_)|^(GH_TOKEN|GITHUB_TOKEN)$|KEY|TOKEN|SECRET|PASSWORD/i.test(k), k);
  for (const k of Object.keys(secrets)) assert.ok(!o.keys.includes(k), k);
  // libuv itself always adds these Windows basics to a child's environment (uv_spawn's required list); none is a secret.
  const libuv = ['HOMEDRIVE', 'HOMEPATH', 'LOGONSERVER', 'SYSTEMDRIVE', 'USERDOMAIN', 'USERNAME', 'WINDIR'];
  const allowed = new Set(['PATH', 'SYSTEMROOT', 'USERPROFILE', 'HOME', 'LOCALAPPDATA', 'APPDATA', 'TEMP', 'TMP', ...libuv]);
  assert.deepEqual(o.keys.filter((k) => !allowed.has(k.toUpperCase()) && !k.startsWith('=')), [], 'nothing else is passed');
  assert.equal(path.basename(o.cwd), 'src');
  assert.equal(path.dirname(o.tmp), path.dirname(o.cwd), 'temp folder is beside the clone, in the run folder');
});

test('a script that exits non-zero is reported FAILED with its exit code, and the task is blocked', async () => {
  const r = await go('tfail1', 'scripts/fail.js');
  assert.deepEqual([r.code, r.timedOut], [3, false]);
  const calls = [];
  const status = await reportRun({ fixedWrite: async (name, a) => { calls.push([name, a]); return ''; } }, { machine: 'PC1', taskId: 'tfail1', repo: 'proj', r });
  assert.equal(status, 'FAILED');
  assert.equal(calls[0][0], 'post');
  assert.match(calls[0][1].brief, /^\[RUN PC1\] FAILED mslugga35\/proj@/);
  const errText = r.stderr.tail;
  for (const s of ['exit code: 3', `sha: ${FX.sha}`, 'path: scripts/fail.js', 'timed out: no', 'bad thing', `stderr: ${Buffer.byteLength(errText)} bytes, sha256 ${crypto.createHash('sha256').update(errText).digest('hex')}`]) assert.ok(calls[0][1].body.includes(s), s);
  assert.deepEqual([calls[0][1].task, calls[0][1].fyi, calls[0][1].idempotency_key], ['tfail1', true, 'run-PC1-tfail1']);
  assert.deepEqual([calls[1][0], calls[1][1].action, calls[1][1].id], ['tasks', 'block', 'tfail1']);
});

test('the fetched commit, the file and the interpreter are checked before anything runs', async () => {
  await assert.rejects(go('tbad01', 'scripts/missing.js'));
  await assert.rejects(go('tbad02', 'scripts/notes.txt'), /no interpreter/);
  await assert.rejects(executeRunTask({ home: tmp('run-home-'), taskId: 'tbad03', t: { repo: 'proj', sha: 'b'.repeat(40), path: 'scripts/hello.js', args: [] }, cfg, remoteBase: FX.remoteBase }));
  await assert.rejects(executeRunTask({ home: tmp('run-home-'), taskId: 'tbad04', t: { repo: 'proj', sha: 'main', path: 'scripts/hello.js', args: [] }, cfg, remoteBase: FX.remoteBase }), /bad run task/);
});

test('the worker runs a [RUN] task end to end once: claim, run, post, done; a second request never runs it again', async () => {
  const home = tmp('run-e2e-'); fs.writeFileSync(path.join(home, 'repos.json'), JSON.stringify(['proj']));
  const log = []; let executed = 0;
  const title = `[RUN] mslugga35/proj@${FX.sha}: scripts/hello.js x`;
  const board = async () => ({ claimTask: async (i, m) => { log.push(['claim', i, m]); return true; }, releaseTask: async (i) => log.push(['release', i]),
    fixedWrite: async (name, a) => { log.push([name, a.action || a.brief]); return ''; } });
  const once = () => checkOnce({ home, now: new Date('2026-12-04T17:00:00Z'), env: { CROSSWALK_POLLER_KEY: 'k' }, readTasks: async () => [{ id: 'run123', title, status: 'open', by: 'you', via: 'Claude', for: 'Claude Code PC1', created_at: '2026-12-04T14:06:40Z' }],
    freeMemImpl: () => 8e9, cpuImpl: async () => 1, canSee: async () => true, cleanupImpl: async () => 0, profile: resolveProfile('PC1'),
    devImpl: { board, key: async () => {} },
    runImpl: { execute: (p) => { executed += 1; return executeRunTask({ ...p, remoteBase: FX.remoteBase }); }, report: reportRun },
    spawnImpl: () => { throw new Error('no AI run for a [RUN] task'); } });
  Object.assign(process.env, { CROSSWALK_WORKER_KEY: 'dummy', MUSE_WORKER_CONFIG_DIR: home });
  try {
    const r1 = await once();
    assert.deepEqual([r1.outcome, r1.status], ['EXITED_OK', 'OK']);
    assert.deepEqual(log, [['claim', 'run123', 75], ['post', `[RUN PC1] OK mslugga35/proj@${FX.sha.slice(0, 7)}: scripts/hello.js`], ['tasks', 'done']]);
    const run = JSON.parse(fs.readFileSync(path.join(home, 'state.json'), 'utf8')).runs.at(-1);
    assert.deepEqual([run.outcome, run.exitCode, run.finished], ['EXITED_OK', 0, 1]);
    fs.rmSync(path.join(home, 'state.json')); log.length = 0; // the board still shows it open, and the worker's own history is gone
    const r2 = await once();
    assert.equal(r2.outcome, 'RUN_DUPLICATE');
    assert.deepEqual(log.map((l) => l[0]), ['claim', 'tasks'], 'claimed, then blocked without running');
    assert.equal(log[1][1], 'block');
    assert.equal(executed, 2, 'asked twice, ran once');
    assert.ok(fs.existsSync(path.join(home, 'runs', 'script', 'run123', 'result.json')));
  } finally { delete process.env.CROSSWALK_WORKER_KEY; delete process.env.MUSE_WORKER_CONFIG_DIR; }
});
