import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { prepare, publish, looksSecret, ALREADY, tool } from '../dev-run.js';
import { guardDecision, forbiddenPath, editableFile, parseDevTask, readRepos, repoOk } from '../isolation.js';
import { WORKER_DEFAULTS as D, MACHINE_PROFILES, harnessTasks, resolveProfile } from '../lib.js';
import { checkOnce, devToolArgs } from '../worker.js';
import { applyChange, applyAll } from '../apply-change.js';
import { Crosswalk } from '../../wake-poller/poller.js';

const row = (id, title, extra = {}) => ({ id, title, status: 'open', by: 'you', via: 'Claude', for: 'Claude Code PC1', created_at: '2026-12-04T14:06:40Z', ...extra });
const tmp = (n) => fs.mkdtempSync(path.join(os.tmpdir(), n));
const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });

const LIST = JSON.stringify(['peteypete-hoodies', 'wjg-sharepoint', 'oracle-hcm-suite', '../x', 7, 'thehiddenbag']);
test('only listed projects are eligible; an employer name or a broken list never is', () => {
  const repos = readRepos(LIST);
  assert.deepEqual(repos, ['peteypete-hoodies', 'thehiddenbag']);
  for (const r of ['my_wjg-app', 'oracle_hcm_suite', 'OracleHCMCloudGitHub', 'oe-research', 'job.search', 'form-gen', 'Share_Point']) assert.equal(repoOk(r), false, r);
  for (const r of ['oracle-hcm-tables', 'dailyaibetting', 'TeamFloridaWebsite']) assert.equal(repoOk(r), true, r);
  assert.deepEqual(readRepos('\uFEFF' + LIST), repos);
  for (const bad of ['', 'junk', 'null', '[]', '{"develop":["x"]}', '"x"', undefined]) assert.deepEqual(readRepos(bad), []);
  assert.deepEqual(parseDevTask('[DEV] mslugga35/peteypete-hoodies: Fix the title', repos), { repo: 'peteypete-hoodies', title: 'Fix the title' });
  for (const t of ['[DEV] mslugga35/unlisted: x', '[DEV] mslugga35/wjg-sharepoint: x', '[DEV] other/peteypete-hoodies: x', '[DEV] mslugga35/peteypete-hoodies/../x: y', 'DEPLOY x', '[DEV] mslugga35/peteypete-hoodies', undefined]) assert.equal(parseDevTask(t, repos), null, String(t));
  assert.equal(parseDevTask('[DEV] mslugga35/wjg-sharepoint: x', ['wjg-sharepoint']), null);
  assert.equal(parseDevTask('[DEV] mslugga35/peteypete-hoodies: x'), null, 'no list');
});

test('shared queue: a trusted task without an assignee goes to either dedicated worker; other unassigned work is left alone', () => {
  const rows = [row('a1', '[DEV] mslugga35/peteypete-hoodies: x', { for: '' }), row('b1', '[REVIEW] mslugga35/thehiddenbag#3 @abcdef1', { for: undefined }), row('c1', '[DEV] mslugga35/unlisted: x', { for: '' }),
    row('d1', 'DEPLOY x', { for: '' }), row('e1', '[DEV] mslugga35/peteypete-hoodies: x', { for: '', via: 'Grok Bot' }), row('f1', '[DEV] mslugga35/peteypete-hoodies: x', { for: 'Muse' }), row('g1', '[REVIEW] mslugga35/unlisted#3')];
  for (const pc of ['PC1', 'PC2']) assert.deepEqual(harnessTasks(rows, { ...D, ...MACHINE_PROFILES[pc], reviewOnly: true, repos: readRepos(LIST) }).map((t) => t.id).sort(), ['a1', 'b1'], pc);
  assert.deepEqual(harnessTasks(rows, { ...D, ...MACHINE_PROFILES.PC2 }).map((t) => t.id), [], 'a worker without its own identity never takes unassigned work');
});

test('protected files can never be changed, under any Windows spelling', () => {
  for (const f of ['.github/workflows/x.yml', '.GIT/config', 'a/.git/hooks/pre-commit', '.git./config', '.git /config', 'git~1/config', '.git::$INDEX_ALLOCATION/config', '.claude/settings.json', 'CLAUDE.md', '.lfsconfig', 'CODEOWNERS', 'docs/CODEOWNERS', 'sub/claude.md', '.env', '.env.local', '.husky/pre-commit', '.gitattributes', 'node_modules/x.js', '.npmrc', 'a//b']) assert.equal(forbiddenPath(f), true, f);
  for (const f of ['src/index.ts', 'docs/engineering-notes/x.md', 'package.json', 'src/environment.ts']) assert.equal(forbiddenPath(f), false, f);
  const root = 'C:\\Users\\w\\src\\dev\\a1';
  for (const f of [`${root}\\src\\a.ts`, 'C:/Users/w/src/dev/a1/src/a.ts']) assert.equal(editableFile(f, root), true, f);
  for (const f of [root, `${root}\\..\\b1\\x`, `${root}2\\x`, 'C:\\Users\\w\\.claude\\settings.json', 'src/a.ts', '\\\\?\\C:\\Users\\w\\src\\dev\\a1\\x', undefined, ['x']]) assert.equal(editableFile(f, root), false, String(f));
});

test('the guard gives a development run files and its own task, no shell; a review run can edit nothing', () => {
  const devRoot = 'C:\\Users\\w\\src\\dev\\a1';
  const g = (tool_name, tool_input, o = { taskId: 'a1', devRoot }) => guardDecision({ tool_name, tool_input }, o).block;
  assert.equal(g('Edit', { file_path: `${devRoot}\\src\\a.ts`, old_string: 'a', new_string: 'b' }), false);
  assert.equal(g('Write', { file_path: `${devRoot}\\.github\\workflows\\x.yml`, content: 'x' }), true);
  assert.equal(g('Write', { file_path: 'C:\\Users\\w\\x.txt', content: 'x' }), true);
  for (const command of ['git push', 'npm test', 'gh pr view 1 -R mslugga35/peteypete-hoodies']) assert.equal(g('Bash', { command }), true, command);
  for (const [t, i] of [['tasks', { action: 'get', id: 'a1' }], ['tasks', { action: 'done', id: 'a1' }], ['read', { action: 'all', crosswalk: 'museclaudepilot' }], ['post', { crosswalk: 'museclaudepilot', brief: 'x' }]]) assert.equal(g(`mcp__crosswalk__${t}`, i), true, JSON.stringify(i));
  assert.equal(g('Read', { file_path: `${devRoot}\\.git\\TASK.md` }), false, 'its own task text');
  assert.equal(g('Edit', { file_path: `${devRoot}\\src\\a.ts` }, { taskId: 'a1' }), true, 'review run');
  for (const [t, i, blocked] of [['Read', { file_path: `${devRoot}\\src\\a.ts` }, false], ['Read', { file_path: 'C:\\Users\\w\\state.json' }, true], ['Read', { file_path: `${devRoot}\\..\\b1\\x` }, true], ['Read', {}, true],
    ['Grep', { pattern: 'a.*b' }, false], ['Grep', { pattern: 'x', path: 'src' }, false], ['Grep', { pattern: 'x', path: '..' }, true], ['Grep', { pattern: 'x', path: 'C:\\Users\\w' }, true], ['Grep', { pattern: 'x', path: '\\\\?\\C:\\Users' }, true],
    ['Glob', { pattern: '**/*.ts' }, false], ['Glob', { pattern: '../**' }, true], ['Glob', { pattern: 'C:/Users/**' }, true], ['Glob', { pattern: '*', path: `${devRoot}2` }, true]]) assert.equal(g(t, i), blocked, `${t} ${JSON.stringify(i)}`);
  for (const i of [{ brief: '[DAILY PC1 2026-12-04] x' }, { brief: 'x', body: '{"kind":"daily-worker-summary"}' }, { brief: 'x', idempotency_key: 'daily-PC1-2026-12-04' }]) assert.equal(g('mcp__crosswalk__post', { crosswalk: 'museclaudepilot', body: 'y', ...i }, { taskId: 'a1' }), true, JSON.stringify(i));
  assert.equal(g('mcp__crosswalk__post', { crosswalk: 'museclaudepilot', brief: 'x', body: 'y' }, { taskId: 'a1' }), false);
  const a = devToolArgs();
  assert.equal(a[a.indexOf('--tools') + 1], 'Read,Glob,Grep,Edit,Write');
  assert.equal(a[a.indexOf('--allowedTools') + 1], 'Edit(./**)');
});

/** Real git and real ssh-keygen; the project and worker-changes are two local bare repos. */
function sandbox(workflow = '') {
  const d = tmp('dev-run-'); const bare = path.join(d, 'project.git'); const changes = path.join(d, 'changes.git'); const seed = path.join(d, 'seed');
  for (const b of [bare, changes]) execFileSync('git', ['init', '--quiet', '--bare', '-b', 'main', b]);
  execFileSync('git', ['init', '--quiet', '-b', 'main', seed]);
  fs.writeFileSync(path.join(seed, 'a.txt'), 'one\n'); if (workflow) { fs.mkdirSync(path.join(seed, '.github/workflows'), { recursive: true }); fs.writeFileSync(path.join(seed, '.github/workflows/x.yml'), workflow); } git(seed, 'add', '.'); git(seed, 'commit', '-q', '-m', 'seed'); git(seed, 'push', '-q', bare, 'main');
  const calls = [];
  const run = (exe, args, o) => { calls.push([exe, ...args]); return tool(exe, args.map((x) => (x.startsWith('https://github.com/') ? bare : x.startsWith('git@github.com:') ? changes : x)), o); };
  // The owner's session: gh reads the saved patch at the exact commit and opens the pull request.
  const owner = (exe, a, o) => (exe !== 'gh' ? run(exe, a, o) : a[0] === 'pr' ? Promise.resolve('https://github.com/x/pull/7\n') : tool('git', ['-C', changes, 'show', `${a.at(-1).split('ref=')[1]}:${/contents\/(.+)\?/.exec(a.at(-1))[1]}`]));
  return { d, bare, changes, calls, run, owner, start: (p = {}) => prepare({ home: d, workDir: d, taskId: 'abc123', repo: 'peteypete-hoodies', details: 'Fix it', run, ...p }), finish: (clone) => publish({ clone, taskId: 'abc123', repo: 'peteypete-hoodies', title: 'Fix @claude `x`', run }) };
}

test('an edit is saved as a patch that applies to the project; the project itself is never written to and repo hooks never run', async () => {
  const s = sandbox(); const clone = await s.start();
  assert.equal(fs.readFileSync(path.join(clone.dir, '.git', 'TASK.md'), 'utf8'), 'Fix it');
  fs.writeFileSync(path.join(clone.dir, 'a.txt'), 'two\n'); fs.writeFileSync(path.join(clone.dir, 'new file.txt'), 'new\n');
  fs.writeFileSync(path.join(clone.dir, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\ntouch HOOKRAN\nexit 1\n');
  const r = await s.finish(clone);
  assert.equal(git(s.bare, 'for-each-ref', '--format=%(refname)').trim(), 'refs/heads/main', 'project untouched');
  assert.equal(git(s.changes, 'rev-parse', 'pc1/abc123').trim(), r.sha);
  assert.equal(git(s.changes, 'ls-tree', '-r', '--name-only', 'pc1/abc123').trim(), 'peteypete-hoodies.patch', 'one patch file, nothing else');
  assert.ok(!fs.existsSync(path.join(clone.dir, 'HOOKRAN')));
  for (const c of s.calls.filter((x) => x.includes('push'))) assert.deepEqual(c.slice(-2), ['git@github.com:mslugga35/worker-changes.git', 'HEAD:refs/heads/pc1/abc123']);
  assert.ok(!s.calls.some((c) => c[0] === 'gh'));
  // What the owner's session does after the review: checked first, then pushed as worker/<task> with a pull request.
  const at = (p = {}) => applyChange({ repo: 'peteypete-hoodies', sha: r.sha, taskId: 'abc123', run: s.owner, ...p });
  const dry = await at();
  assert.equal(git(s.bare, 'for-each-ref', '--format=%(refname)').trim(), 'refs/heads/main', 'a check pushes nothing');
  assert.equal(fs.readFileSync(path.join(dry.dir, 'a.txt'), 'utf8'), 'two\n');
  assert.equal((await at({ push: true })).pr, 'https://github.com/x/pull/7');
  assert.equal(git(s.bare, 'show', 'worker/abc123:new file.txt'), 'new\n');
  assert.equal(git(s.bare, 'log', '-1', '--format=%s|%an', 'worker/abc123').trim(), 'Worker change abc123|mslugga35', 'no text from the change');
  for (const p of [{ sha: 'pc1/abc123' }, { sha: r.sha.slice(0, 12) }, { repo: 'wjg-sharepoint' }, { taskId: 'zzz999' }]) await assert.rejects(at(p));
});

test('applying refuses a tampered patch, whatever it was when it was saved', async () => {
  const file = (name, mode = '100644', body = '@@ -0,0 +1 @@\n+x\n') => `diff --git a/${name} b/${name}\nnew file mode ${mode}\nindex 0000000000000000000000000000000000000000..587be6b4c3f93f93c489c0111bba5596147a26cb\n--- /dev/null\n+++ b/${name}\n${body}`;
  const mail = (d) => `From ${'a'.repeat(40)} Mon Sep 17 00:00:00 2001\nSubject: x (abc123)\n\n---\n${d}`;
  const tries = [mail(file('.github/workflows/x.yml')), mail(file('CLAUDE.md')), mail(file('run.sh', '100755')), mail(file('link', '120000')), mail(file('../out.txt')), mail(file('.git/hooks/pre-commit')), mail(file('a1.txt')) + mail(file('a2.txt')), mail(file('a1.txt')).replace('abc123', 'other1'),
    mail('diff --git a/a.txt b/b.txt\nsimilarity index 100%\nrename from a.txt\nrename to .npmrc\n'), mail('')];
  for (const patch of tries) {
    const s = sandbox(); const run = (exe, a, o) => (exe === 'gh' ? Promise.resolve(patch) : s.run(exe, a, o));
    await assert.rejects(applyChange({ repo: 'peteypete-hoodies', sha: 'a'.repeat(40), taskId: 'abc123', push: true, run }), undefined, patch);
    assert.equal(git(s.bare, 'for-each-ref', '--format=%(refname)').trim(), 'refs/heads/main');
  }
  const s = sandbox(); const run = (exe, a, o) => (exe === 'gh' ? Promise.resolve(a[0] === 'pr' ? 'ok' : mail(file('a1.txt'))) : s.run(exe, a, o));
  assert.equal((await applyChange({ repo: 'peteypete-hoodies', sha: 'a'.repeat(40), taskId: 'abc123', push: true, run })).pr, 'ok', 'the same patch with an ordinary file is fine');
});

test('automatic pull requests: only listed projects with nothing to expose, each saved change once, never with extra workflow rights', async () => {
  const make = async ({ list = ['peteypete-hoodies'], secrets = 0, envs = 0, token = 'read', prs = [], workflow = '', noPr = false } = {}) => {
    const s = sandbox(workflow); const c = await s.start(); fs.writeFileSync(path.join(c.dir, 'a.txt'), 'two\n'); const { sha } = await s.finish(c);
    const log = []; let down = false; const stateFile = path.join(s.d, 'state');
    const run = (exe, a, o) => {
      const p = String(a.at(-1)); if (exe !== 'gh') return s.run(exe, a, o);
      if (a[1] === 'create') { assert.ok(a.includes('--draft')); if (noPr) { noPr = false; return Promise.reject(new Error('gh pr failed')); } return Promise.resolve('PR-7'); }
      if (a[1] === 'list') return Promise.resolve(JSON.stringify(prs));
      if (down) return Promise.reject(new Error('gh api failed'));
      const j2 = p.includes('matching-refs') ? [{ ref: 'refs/heads/pc1/abc123', object: { sha } }, { ref: 'refs/heads/pcx', object: { sha } }] : p.includes('contents/?') ? [{ name: 'peteypete-hoodies.patch' }]
        : p.endsWith('workflow') ? { default_workflow_permissions: token } : p.endsWith('secrets') ? { total_count: secrets } : p.endsWith('environments') ? { total_count: envs } : null;
      return j2 ? Promise.resolve(JSON.stringify(j2)) : s.owner(exe, a, o);
    };
    const pass = async () => { await applyAll({ list, stateFile, run, log: (l) => log.push(l) }); return log.splice(0).join('|'); };
    return { s, pass, set: (v) => { down = v; }, pushed: () => git(s.bare, 'branch', '--list', 'worker/*').trim() };
  };
  const ok = await make(); ok.set(true); await assert.rejects(ok.pass()); ok.set(false);
  assert.match(await ok.pass(), /PR-7$/); assert.equal(ok.pushed(), 'worker/abc123'); assert.equal(await ok.pass(), '', 'once');
  const retry = await make({ noPr: true }); assert.match(await retry.pass(), /try again later/); assert.match(await retry.pass(), /PR-7$/, 'finishes a half-done change');
  for (const [p, why] of [[{ list: [] }, /not in the automatic list/], [{ secrets: 1 }, /has secrets/], [{ envs: 1 }, /has environments/], [{ token: 'write' }, /token can write/], [{ prs: [{ number: 3 }] }, /already has/],
    [{ workflow: 'on: pull_request\npermissions:\n  contents: write\n' }, /extra rights/]]) {
    const m = await make(p); assert.match(await m.pass(), why); assert.equal(m.pushed(), '', String(why)); assert.equal(await m.pass(), '');
  }
});

test('secrets are refused in any added text, ordinary code is not; a task that already has a branch is not run again', async () => {
  // Built at run time so secret scanners never see token-shaped text in this public repo.
  const fake = ['aB3', 'dE5', 'fG7', 'hJ9', 'kL1', 'mN3', 'pQ5', 'rS7', 'tU9', 'vW1', 'xY2'].join('');
  for (const t of [`authorization: ${'Bear'}er ${'z'.repeat(24)}`, `${'ey'}J${'h'.repeat(16)}.${'s'.repeat(16)}.x`, `k = "${fake}"`]) assert.equal(looksSecret(t, {}), true, t);
  assert.equal(looksSecret('value plain-own-key-value', { MY_KEY: 'plain-own-key-value' }), true);
  for (const t of ['export function aVeryLongCamelCaseFunctionNameWithoutAnyDigits() {}', 'sha 0123456789abcdef0123456789abcdef01234567', 'docs/engineering-notes/2026-12-04-some-longer-file-name.md']) assert.equal(looksSecret(t, {}), false, t);
  const s = sandbox(); const c = await s.start(); fs.writeFileSync(path.join(c.dir, 'a.txt'), 'two\n'); await s.finish(c);
  await assert.rejects(s.start(), { message: ALREADY });
});

test('a change saved by either PC stops the other from doing the task again; the key is made once and only its public half is copied out', async () => {
  const s = sandbox(); const c = await s.start({ machine: 'PC2' });
  fs.writeFileSync(path.join(c.dir, 'a.txt'), 'two\n'); await s.finish(c);
  assert.equal(git(s.changes, 'branch', '--list', 'pc2/abc123').trim(), 'pc2/abc123');
  await assert.rejects(s.start({ machine: 'PC1' }), { message: ALREADY });
  assert.equal(s.calls.filter((x) => x[0] === 'ssh-keygen').length, 1);
  assert.match(fs.readFileSync(path.join(s.d, 'changes-key.pub'), 'utf8'), /^ssh-ed25519 \S+ museops-pc2/);
  assert.deepEqual(fs.readdirSync(s.d).filter((f) => f.startsWith('changes-key')), ['changes-key.pub']);
});

test('a run that touches anything protected, adds a secret, commits by itself or changes git settings pushes nothing', async () => {
  const tries = {
    'protected file changed': (d) => { fs.mkdirSync(path.join(d, '.github/workflows'), { recursive: true }); fs.writeFileSync(path.join(d, '.github/workflows/x.yml'), 'on: push'); },
    'looks like a secret': (d) => fs.writeFileSync(path.join(d, 'k.txt'), `key ghp_${'a'.repeat(36)}`),
    'unexpected commits': (d) => { fs.writeFileSync(path.join(d, 'a.txt'), 'x'); git(d, 'commit', '-qam', 'own'); },
    'git settings changed': (d) => fs.appendFileSync(path.join(d, '.git/config'), '\n[core]\n\tfsmonitor = calc\n'),
    'file too large or not a plain file': (d) => fs.writeFileSync(path.join(d, 'big.txt'), 'a\n'.repeat(600000)),
    'no changes': () => {},
    'only a lock file changed': (d) => fs.writeFileSync(path.join(d, 'package-lock.json'), '{}'),
    'binary file changed': (d) => fs.writeFileSync(path.join(d, 'x.png'), Buffer.from([0, 255, 1])),
  };
  for (const [reason, change] of Object.entries(tries)) {
    const s = sandbox(); const clone = await s.start(); change(clone.dir);
    assert.deepEqual(await s.finish(clone), { refused: reason });
    assert.equal(s.calls.some((c) => c.includes('push') || c[0] === 'gh'), false, reason);
  }
  await assert.rejects(prepare({ workDir: tmp('x-'), taskId: 'abc123', repo: 'wjg-sharepoint', run: () => { throw new Error('must not run'); } }));
});

test('the worker runs a development task end to end: claim, copy, edit run without a board, saved change, report', async () => {
  const home = tmp('dev-e2e-'); fs.writeFileSync(path.join(home, 'worker-prompt.md'), 'x'); fs.writeFileSync(path.join(home, 'repos.json'), LIST);
  let log = []; const spawned = []; let yours = true; let details = 'More'; let broken = '';
  const go = (result, id, title = '[DEV] mslugga35/peteypete-hoodies: Fix it', extra = {}, tests = null) => checkOnce({ home, now: new Date('2026-12-04T17:00:00Z'), env: { CROSSWALK_POLLER_KEY: 'k' }, readTasks: async () => [row(id, title, extra)],
    freeMemImpl: () => 8e9, cpuImpl: async () => 1, canSee: async () => true, cleanupImpl: async () => 0, profile: resolveProfile('PC1'),
    devImpl: { prepare: async (p) => { log.push(['prepare', p.repo, p.details]); if (broken) throw new Error(broken); return { dir: home }; }, publish: async (p) => { log.push(['publish', p.title]); return result; },
      ...(tests ? { runTests: async () => ({ status: tests }) } : {}),
      board: async () => ({ claimTask: async (i, m) => { log.push(['claim', i, m]); return yours; }, getTask: async () => ({ details, claimed_at: '2026-12-15T14:29:42.143+00:00' }), releaseTask: async (i) => log.push(['release', i]), reportChange: async (p) => log.push(['report', p.sha]), blockTask: async (i, r) => log.push(['block', r]), blockChange: async (p) => log.push(['block', p.sha]) }) },
    spawnImpl: (exe, args, opts) => { spawned.push({ args, opts }); const c = new EventEmitter(); c.pid = 1; c.kill = () => {}; setImmediate(() => c.emit('exit', 0, null)); return c; } });
  Object.assign(process.env, { CROSSWALK_WORKER_KEY: 'dummy', MUSE_WORKER_CONFIG_DIR: home });
  const reset = () => { fs.rmSync(path.join(home, 'state.json'), { force: true }); log = []; spawned.length = 0; };
  try {
    await go({ sha: 'abc' }, 'abc123');
    assert.deepEqual(log, [['claim', 'abc123', 90], ['prepare', 'peteypete-hoodies', 'Fix it\n\nMore'], ['publish', 'Fix it'], ['report', 'abc']]);
    assert.equal(spawned[0].opts.cwd, home);
    assert.equal(spawned[0].opts.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, '1');
    assert.match(spawned[0].args[1], /DEVELOPMENT MODE/);
    assert.ok(!spawned[0].args.includes('--mcp-config') && spawned[0].args.includes('--strict-mcp-config'), 'no board in a development run');
    assert.match(fs.readFileSync(spawned[0].args[spawned[0].args.indexOf('--settings') + 1], 'utf8'), /--task abc123 --dev/);
    for (const [status, end] of [['PASSED', 'report'], ['NO_TESTS', 'report'], ['FAILED', 'block'], ['TIMED_OUT', 'block'], ['INSTALL_FAILED', 'block'], ['ERROR', 'block'], ['PORTS_IN_USE', 'block'], ['NETWORK_OPEN', 'block'], ['NO_LOCKFILE', 'report'], ['NOT_INSTALLED', 'report']]) { reset(); await go({ sha: 'abc' }, 'abc132', undefined, {}, status); assert.equal(log.at(-1)[0], end, `${status}: a task is never closed as done when its tests failed or could not run`); }
    reset(); await go({ refused: 'no changes' }, 'abc124');
    assert.deepEqual(log.at(-1), ['block', 'no changes']);
    reset(); broken = 'git clone failed'; await go({}, 'abc129');
    assert.deepEqual([log.map((l) => l[0]), spawned.length], [['claim', 'prepare'], 0], 'an assigned task keeps its assignee when the copy fails: the lease just ends');
    reset(); broken = 'git clone failed'; await go({}, 'abc131', undefined, { for: '' });
    assert.deepEqual([log.at(-1), spawned.length], [['release', 'abc131'], 0], 'a shared-queue task is given back'); broken = '';
    reset(); details = 'Update the WJG form'; await go({}, 'abc130');
    assert.deepEqual([log.map((l) => l[0]), spawned.length], [['claim', 'block'], 0], 'employer text in the details'); details = 'More';
    reset(); yours = false; await go({}, 'abc125');
    const lost = JSON.parse(fs.readFileSync(path.join(home, 'state.json'), 'utf8'));
    assert.deepEqual([lost.runs, Object.keys(lost.claimLost)], [[], ['abc125']], 'remembered, not counted as a run');
    assert.deepEqual([log.map((l) => l[0]), spawned.length], [['claim'], 0], 'taken by the other PC: no copy, no AI run');
    reset(); await go({}, 'abc126', '[REVIEW] mslugga35/thehiddenbag#3 @abcdef1', { for: '' });
    assert.deepEqual([log.map((l) => l[0]), spawned.length], [['claim'], 0], 'an unassigned review is claimed by code too');
    reset(); await go({}, 'abc127', '[REVIEW] mslugga35/thehiddenbag#3 @abcdef1');
    assert.deepEqual([log.map((l) => l[0]), spawned.length], [['claim'], 0], 'so is an assigned one: somebody else holds it');
    reset(); yours = true; await go({}, 'abc128', '[REVIEW] mslugga35/thehiddenbag#3 @abcdef1');
    assert.deepEqual([log.map((l) => l[0]), spawned.length], [['claim'], 1], 'and starts when the claim is ours'); yours = false;
    reset(); delete process.env.MUSE_WORKER_CONFIG_DIR; await go({}, 'abc128');
    assert.equal(spawned.length, 0, 'a project list in the worker\'s own folder never counts');
  } finally { delete process.env.CROSSWALK_WORKER_KEY; delete process.env.MUSE_WORKER_CONFIG_DIR; }
});

test('board reports have a fixed shape', async () => {
  const sent = []; let text = 'Task #rev123 for x';
  const cw = new Crosswalk({ url: 'x', key: 'k', agent: 'a', fetchImpl: async (u, { body }) => { const m = JSON.parse(body); sent.push([m.params.name, m.params.arguments]); return { status: 200, headers: new Map(), text: async () => JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text }] } }) }; } });
  assert.equal(typeof cw.blockChange, 'function');
  assert.equal(await cw.reportChange({ taskId: 'abc123', repo: 'peteypete-hoodies', sha: 'a'.repeat(40) }), 'rev123');
  assert.deepEqual(sent.map(([n, a]) => [n, a.action, a.for]), [['tasks', 'add', 'Muse'], ['post', undefined, undefined], ['tasks', 'done', undefined]], 'the SAVED writer post comes between (P0-1218 B2)');
  assert.match(sent[1][1].brief, /^\[HARNESS PC1\] SAVED abc123 peteypete-hoodies blob\/a{40}\/peteypete-hoodies\.patch https:\/\/github\.com\/mslugga35\/worker-changes\/blob\/a{40}\/peteypete-hoodies\.patch$/);
  await assert.rejects(cw.reportChange({ taskId: 'abc123', repo: 'a/b', sha: 'a'.repeat(40) }));
  assert.equal(await cw.claimTask('abc123', 75), false);
  // Every wording the board gives the holder (read live 2026-12-13): first claim, claim of an assigned task, and a second claim. The last
  // one was missed, so a worker that came back to its own task took it for someone else's.
  for (text of ['Task #abc123 is yours, lease until x', 'Task #abc123 is already yours, lease until x', 'Task #abc123 is already yours, lease renewed until x']) assert.equal(await cw.claimTask('abc123', 75), true, text);
  text = 'Task #abc123 is held by Claude Code PC2'; assert.equal(await cw.claimTask('abc123', 75), false);
  // The board's answer when the lease of another worker ran out (live sample, qigpy3 12-15 17:46Z).
  text = 'Task #abc123 is yours (taken from Pilot Harness (Claude Code PC2), its lease ran out), lease until 2026-12-15 17:56 UTC: x';
  assert.equal(await cw.claimTask('abc123', 75), true, text);
  text = 'Task #abc124 is yours (taken from Pilot Harness (Claude Code PC2), its lease ran out), lease until x'; assert.equal(await cw.claimTask('abc123', 75), false, 'other id');
});
