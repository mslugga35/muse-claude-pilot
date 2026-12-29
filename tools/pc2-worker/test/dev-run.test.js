import { probed } from '../testkit/billing.mjs';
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
import { checkOnce as checkOnceGated, devToolArgs } from '../worker.js';
const checkOnce = probed(checkOnceGated); // billing probe answers "extra usage off" (testkit/billing.mjs)
import { applyChange, applyAll, approvalFor, approvalLine, approversProblem, autoPathProblem, eligible, loadExport, trialProblem, workflowProblem } from '../apply-change.js';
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
function sandbox(workflow = '', extra = {}) {
  const d = tmp('dev-run-'); const bare = path.join(d, 'project.git'); const changes = path.join(d, 'changes.git'); const seed = path.join(d, 'seed');
  for (const b of [bare, changes]) execFileSync('git', ['init', '--quiet', '--bare', '-b', 'main', b]);
  execFileSync('git', ['init', '--quiet', '-b', 'main', seed]);
  fs.writeFileSync(path.join(seed, 'a.txt'), 'one\n'); if (workflow) { fs.mkdirSync(path.join(seed, '.github/workflows'), { recursive: true }); fs.writeFileSync(path.join(seed, '.github/workflows/x.yml'), workflow); } for (const [f, body] of Object.entries(extra)) { fs.mkdirSync(path.dirname(path.join(seed, f)), { recursive: true }); fs.writeFileSync(path.join(seed, f), body); } git(seed, 'add', '.'); git(seed, 'commit', '-q', '-m', 'seed'); git(seed, 'push', '-q', bare, 'main');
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

const REVIEWER = '1111111111111111'; const ST = { review: REVIEWER, other: '2222222222222222' };
const W = { pc1: '3333333333333333', pc2: '4444444444444444' }; const MUSE = '5555555555555555'; const ALLOWED = [REVIEWER, W.pc1, W.pc2, MUSE];
const TRIAL = new Date(Date.now() + 7 * 86400000).toISOString(); // U8-1: a trial that is running
const approveText = (sha, id = 'abc123') => `Position APPROVE ${sha} ${id}`;
/** The broker's own result post for a saved change (its via_number is the writer). */
const savedPost = (sha, via = W.pc1, repo = 'peteypete-hoodies') => ({ via_number: via, when: '2026-12-18T09:00:00Z', text: `Change for ${repo} saved for review. Not applied to the project. Review task: zzz999 proof https://github.com/mslugga35/worker-changes/blob/${sha}/${repo}.patch` });
/** What GitHub says for a clean project; each key can be replaced by a failure or an odd shape. */
const clean = (o = {}) => ({ token: 'read', canApprove: false, deployments: [], tree: [{ path: 'README.md', type: 'blob' }], secrets: 0, envs: 0, hooks: [], runners: 0, branch: 'main', statuses: [], runs: [{ app: { slug: 'github-actions' } }], rules: [{ type: 'pull_request', ruleset_id: 7 }, { type: 'deletion', ruleset_id: 7 }], ruleset: { enforcement: 'active', bypass_actors: [] }, ...o });
function ghFake(g, extra = {}) {
  return (p) => {
    const bad = (k) => (g[k] instanceof Error ? Promise.reject(g[k]) : null);
    const t = (k, v) => bad(k) || Promise.resolve(JSON.stringify(g[k + 'Raw'] !== undefined ? g[k + 'Raw'] : v));
    if (p.endsWith('actions/permissions/workflow')) return t('token', { default_workflow_permissions: g.token, can_approve_pull_request_reviews: g.canApprove });
    if (p.includes('/deployments')) return t('deployments', g.deployments);
    if (p.includes('/git/trees/')) return t('tree', { tree: g.tree, truncated: false });
    if (p.endsWith('actions/secrets')) return t('secrets', { total_count: g.secrets });
    if (p.endsWith('/environments')) return t('envs', { total_count: g.envs });
    if (p.includes('/hooks')) return t('hooks', g.hooks);
    if (p.includes('actions/runners')) return t('runners', { total_count: g.runners });
    if (p.includes('/status')) return t('statuses', { statuses: g.statuses, total_count: g.statuses.length });
    if (p.includes('/check-runs')) return t('runs', { total_count: g.runs.length, check_runs: g.runs });
    if (p.includes('/rules/branches/')) return t('rules', g.rules);
    if (p.includes('/rulesets/')) return t('ruleset', g.ruleset);
    if (/repos\/mslugga35\/[^/]+$/.test(p)) return t('branch', { default_branch: g.branch });
    return null;
  };
}

const make2 = async ({ list = ['peteypete-hoodies'], gh = {}, prs = [], workflow = '', noPr = false, approve = true, posts, prefix = 'pc1', writer = W[prefix], record = true } = {}) => {
  const s = sandbox(workflow); const c = await s.start(); fs.writeFileSync(path.join(c.dir, 'a.txt'), 'two\n'); const { sha } = await s.finish(c);
  const log = []; let down = false; const stateFile = path.join(s.d, 'state'); const calls = []; const g = clean(gh); const api = ghFake(g);
  const run = (exe, a, o) => {
    const p = String(a.at(-1)); if (exe !== 'gh') return s.run(exe, a, o); calls.push(a.join(' '));
    if (a[1] === 'create') { assert.ok(a.includes('--draft')); if (noPr) { noPr = false; return Promise.reject(new Error('gh pr failed')); } return Promise.resolve('PR-7'); }
    if (a[1] === 'list') return Promise.resolve(JSON.stringify(prs));
    if (down) return Promise.reject(new Error('gh api failed'));
    const j2 = p.includes('matching-refs') ? [{ ref: `refs/heads/${prefix}/abc123`, object: { sha } }, { ref: 'refs/heads/pcx', object: { sha } }] : p.includes('contents/?') ? [{ name: 'peteypete-hoodies.patch' }] : null;
    if (j2) return Promise.resolve(JSON.stringify(j2));
    return api(p) || s.owner(exe, a, o);
  };
  const board = posts || [...(record ? [savedPost(sha, writer)] : []), ...(approve ? [{ via_number: REVIEWER, when: '2026-12-18T10:00:00Z', text: approveText(sha) }] : [])];
  const pass = async () => { await applyAll({ list, stateFile, run, log: (l) => log.push(l), readPosts: async () => board, allowedNumbers: ALLOWED, writerNumbers: W, trialUntil: TRIAL }); return log.splice(0).join('|'); };
  return { s, pass, sha, calls, g, stateFile, set: (v) => { down = v; }, pushed: () => git(s.bare, 'branch', '--list', 'worker/*').trim() };
};

test('automatic pull requests: only listed, approved projects with nothing to expose, each saved change once, never with extra workflow rights', async () => {
  const make = make2;
  const ok = await make(); ok.set(true); await assert.rejects(ok.pass()); ok.set(false);
  assert.match(await ok.pass(), /PR-7$/); assert.equal(ok.pushed(), 'worker/abc123'); assert.equal(await ok.pass(), '', 'once');
  assert.ok(ok.calls.some((c) => c.startsWith('pr create') && c.includes('--draft')), 'a draft pull request was made');
  assert.ok(!ok.calls.some((c) => /\bmerge\b|\bdeploy\b/.test(c)) && !ok.calls.some((c) => /--method (POST|PUT|PATCH|DELETE)/.test(c)), 'never a merge or a write through the API');
  const retry = await make({ noPr: true }); assert.match(await retry.pass(), /try again later/); assert.match(await retry.pass(), /PR-7$/, 'finishes a half-done change');
  for (const [p, why] of [[{ list: [] }, /not in the automatic list/], [{ gh: { secrets: 1 } }, /has secrets/], [{ gh: { envs: 1 } }, /has environments/], [{ gh: { token: 'write' } }, /token can write/], [{ prs: [{ number: 3 }] }, /already has/],
    [{ workflow: 'on: pull_request\npermissions:\n  contents: write\n' }, /extra rights/], [{ workflow: 'on: push\njobs:\n  a:\n    runs-on: my-own-box\n' }, /extra rights/], [{ workflow: 'on: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n' }, /PR-7$/]]) {
    const m = await make(p); assert.match(await m.pass(), why); assert.equal(m.pushed(), why.source === 'PR-7$' ? 'worker/abc123' : '', String(why)); assert.equal(await m.pass(), '');
  }
});

test('eligible(): every missing safety guarantee is a refusal with its reason, and a check that cannot run is a refusal too', async () => {
  const check = (g) => eligible('peteypete-hoodies', (_exe, a) => ghFake(clean(g))(a.at(-1)) || Promise.reject(new Error('unexpected call')));
  assert.equal(await check({}), '');
  assert.equal(await check({ tree: [{ path: 'vercel.json.bak' }, { path: 'src', type: 'tree' }, { path: 'docs/vercel.json' }] }), '', 'only the root names count');
  assert.equal(await check({ runs: [] }), '', 'no checks at all is fine');
  const refusals = [
    [{ hooks: [{ id: 1 }] }, /webhooks/], [{ runners: 2 }, /self-hosted runners/], [{ statuses: [{ context: 'vercel' }] }, /commit status/],
    [{ runs: [{ app: { slug: 'github-actions' } }, { app: { slug: 'vercel' } }] }, /check runs from an app/], [{ runs: [{ name: 'x' }] }, /check runs from an app/],
    [{ deployments: [{ id: 5 }] }, /has deployments/], [{ tree: [{ path: 'vercel.json' }] }, /has vercel.json/], [{ tree: [{ path: 'netlify.toml' }] }, /netlify.toml/], [{ tree: [{ path: 'wrangler.toml' }] }, /wrangler.toml/],
    [{ tree: [{ path: 'wrangler.jsonc' }] }, /wrangler.jsonc/], [{ tree: [{ path: '.vercel', type: 'tree' }] }, /\.vercel/], [{ canApprove: true }, /approve pull requests/], [{ canApproveRaw: undefined, tokenRaw: { default_workflow_permissions: 'read' } }, /cannot check default token/],
    [{ deploymentsRaw: { total_count: 0 } }, /cannot check deployments: unexpected/], [{ deployments: new Error('HTTP 403') }, /cannot check deployments.*403/], [{ treeRaw: { tree: 'x' } }, /cannot check root files/], [{ treeRaw: { tree: [], truncated: true } }, /cannot check root files/],
    [{ treeRaw: { tree: [{ type: 'blob' }] } }, /cannot check root files/], [{ tree: new Error('HTTP 404') }, /cannot check git\/trees.*404/],
    [{ secrets: 3 }, /has secrets/], [{ envs: 1 }, /has environments/], [{ token: 'write' }, /token can write/],
    // fail closed: 403 (token lacks Secrets / Administration / Webhooks read) and unexpected shapes
    [{ secrets: new Error('gh: Resource not accessible by personal access token (HTTP 403)') }, /cannot check actions\/secrets.*403/],
    [{ runners: new Error('HTTP 403') }, /cannot check actions\/runners.*403/], [{ hooks: new Error('HTTP 403') }, /cannot check hooks.*403/],
    [{ statuses: new Error('HTTP 403') }, /cannot check/], [{ runs: new Error('HTTP 500') }, /cannot check/], [{ envs: new Error('HTTP 403') }, /cannot check environments/],
    [{ secretsRaw: { message: 'Forbidden' } }, /cannot check secrets: unexpected/], [{ secretsRaw: '<html>' }, /cannot check/], [{ hooksRaw: { total_count: 0 } }, /cannot check webhooks: unexpected/],
    [{ runnersRaw: {} }, /cannot check runners: unexpected/], [{ runnersRaw: { total_count: '0' } }, /cannot check runners: unexpected/], [{ tokenRaw: {} }, /cannot check default token/],
    [{ branchRaw: {} }, /cannot check default branch/], [{ statusesRaw: { state: 'success' } }, /cannot check commit statuses: unexpected/], [{ runsRaw: { check_runs: [] } }, /cannot check/],
    [{ runsRaw: { total_count: 150, check_runs: [{ app: { slug: 'github-actions' } }] } }, /cannot check check runs/], [{ tokenRaw: null }, /cannot check/],
    // U8-1 (a): an active, non-bypassable ruleset that requires a pull request on the default branch
    [{ rules: [] }, /no active ruleset that requires a pull request/], [{ rules: [{ type: 'deletion', ruleset_id: 7 }] }, /no active ruleset that requires a pull request/],
    [{ ruleset: { enforcement: 'active', bypass_actors: [{ actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' }] } }, /can be bypassed/],
    [{ rules: new Error('HTTP 403') }, /cannot check rules\/branches.*403/], [{ rulesRaw: {} }, /cannot check branch rules/], [{ rulesRaw: [{ type: 'pull_request' }] }, /cannot check branch rules/],
    [{ rulesRaw: [{ ruleset_id: 7 }] }, /cannot check branch rules/], [{ rulesetRaw: { enforcement: 'active' } }, /cannot check ruleset bypass/], [{ rulesetRaw: { enforcement: 'evaluate', bypass_actors: [] } }, /cannot check ruleset bypass/],
    [{ ruleset: new Error('HTTP 404') }, /cannot check rulesets.*404/],
  ];
  for (const [g, why] of refusals) assert.match(await check(g), why, JSON.stringify(g, (k, v) => (v instanceof Error ? v.message : v)));
});

test('approvalFor: only an allowed poster number, the exact sha and task, the fixed text; a later revision cancels', () => {
  const sha = 'a'.repeat(40); const other = 'b'.repeat(40); const id = 'abc123';
  const post = (text, via = REVIEWER, when = '2026-12-18T10:00:00Z') => ({ via_number: via, when, text });
  const at = (posts, o = {}) => { const { writer = W.pc1, record = true, ...rest } = o; const prefix = writer === W.pc2 ? 'pc2' : 'pc1'; return approvalFor(Array.isArray(posts) && record ? [savedPost(sha, writer), ...posts] : posts, { sha, taskId: id, allowedNumbers: ALLOWED, writerNumbers: W, prefix, ...rest }); };
  assert.equal(at([post(approveText(sha))]).approved, true, 'right sha');
  assert.equal(at([{ via_number: REVIEWER, when: '2026-12-18T10:00:00+00:00', brief: approveText(sha) }]).approved, true, 'the board brief field and a numeric zone work too');
  for (const when of [undefined, '2026-12-18T10:00:00', '2026-12-18', 'yesterday', 1766052000000]) assert.equal(at([{ via_number: REVIEWER, when, text: approveText(sha) }]).approved, false, `time ${when}: no ISO-8601 time with a zone never counts`);
  assert.equal(at([post(approveText(other))]).approved, false, 'wrong sha');
  assert.equal(at([post(approveText(sha.slice(0, 12)))]).approved, false, 'short sha');
  assert.equal(at([post(approveText(sha, 'zzz999'))]).approved, false, 'other task');
  assert.equal(at([post(approveText(sha), ST.other)]).approved, false, 'number not allowed');
  assert.equal(at([post(approveText(sha), '')]).approved, false, 'no number');
  assert.equal(at([{ when: '2026-12-18T10:00:00Z', text: `${approveText(sha)}`, number: REVIEWER }]).approved, false, 'a number is never taken from anywhere but via_number');
  // author is not approver
  assert.equal(at([post(approveText(sha), W.pc1)]).approved, false, 'the PC that wrote the change cannot approve it');
  assert.equal(at([post(approveText(sha), W.pc2)]).approved, true, 'the other PC can');
  assert.equal(at([post(approveText(sha), MUSE)]).approved, true, 'Muse can');
  assert.equal(at([post(approveText(sha), W.pc2)], { writer: W.pc2 }).approved, false, 'a pc2 change is not approved by pc2');
  assert.equal(at([post(approveText(sha), W.pc1)], { writer: W.pc2 }).approved, true, 'but by pc1');
  assert.equal(at([post(approveText(sha), MUSE)], { writerNumbers: undefined }).approved, false, 'unknown writer number fails closed');
  // H1: the writer comes from the board's record, never from the ref name
  const forged = at([post(approveText(sha), W.pc2)], { prefix: 'pc2' }); assert.deepEqual([forged.approved, forged.refused, forged.reason], [false, true, 'writer mismatch'], 'a pc2 ref whose saved-post came from the PC1 number');
  assert.equal(at([post(approveText(sha), MUSE)], { record: false }).reason, 'no writer record'); assert.equal(at([post(approveText(sha), MUSE)], { record: false }).approved, false, 'missing writer post');
  assert.equal(at([post(approveText(sha), MUSE), savedPost(sha, W.pc2)]).reason, 'writer mismatch', 'two different writer records for one sha');
  assert.equal(at([post(approveText(sha), MUSE), savedPost(sha, ST.other)]).approved, true, 'a record quoted by a number that is not a writer is ignored (no griefing)');
  assert.equal(at([post(approveText(sha), MUSE), savedPost(sha, MUSE), savedPost(sha, REVIEWER)]).approved, true, 'approvers quoting the line are ignored too');
  assert.equal(at([post(approveText(sha), MUSE), savedPost(other)]).approved, true, 'a record for another sha is ignored');
  assert.equal(at([post(approveText(sha), MUSE)], { record: false }).approved, false); assert.equal(approvalFor([savedPost(other, W.pc1), post(approveText(sha), MUSE)], { sha, taskId: id, allowedNumbers: ALLOWED, writerNumbers: W, prefix: 'pc1' }).reason, 'no writer record', 'a record for another sha is no record');
  assert.equal(at([post(approveText(sha), MUSE), { via_number: ST.other, text: `Change for x saved for review blob/${sha}/x.patch` }], { record: false }).reason, 'no writer record', 'a record from a number that is not a writer is no record');
  // the broker's fixed line
  const harness = (via, text = `[HARNESS PC1] SAVED abc123 peteypete-hoodies blob/${sha}/peteypete-hoodies.patch`) => ({ via_number: via, text });
  assert.equal(at([post(approveText(sha), MUSE), harness(W.pc1)], { record: false }).approved, true, 'the fixed [HARNESS PCn] SAVED line');
  assert.equal(at([post(approveText(sha), MUSE), harness(W.pc1, `[HARNESS PC2] SAVED abc123 peteypete-hoodies blob/${sha}/x.patch`)], { record: false }).approved, true, 'either PC label, the number decides');
  assert.equal(at([post(approveText(sha), MUSE), harness(W.pc1, `note\n[HARNESS PC1] SAVED abc123 peteypete-hoodies blob/${sha}/x.patch`)], { record: false }).reason, 'no writer record', 'anchored on the first line');
  assert.equal(at([post(approveText(sha), MUSE), harness(W.pc1, `[HARNESS PC1] SAVED abc123 peteypete-hoodies blob/${other}/x.patch`)], { record: false }).reason, 'no writer record', 'another sha');
  assert.equal(at([post(approveText(sha), MUSE), harness(W.pc1, `[HARNESS PC3] SAVED abc123 peteypete-hoodies blob/${sha}/x.patch`), harness(W.pc1, `[HARNESS PC1] SAVED ABC123 x blob/${sha}/x.patch`)], { record: false }).reason, 'no writer record', 'only the fixed shape');
  const mism = at([post(approveText(sha), MUSE), harness(W.pc2)], { record: false, prefix: 'pc1' }); assert.deepEqual([mism.refused, mism.reason], [true, 'writer mismatch'], 'a record from the OTHER PC writer number is a final mismatch');
  assert.equal(at([post(approveText(sha), MUSE)]).approved, true, 'correct cross approval');
  assert.equal(at([post(approveText(sha), W.pc1), { via_number: W.pc2, text: approveText(sha), when: '2026-12-18T10:00:00Z' }]).approved, true, 'the other PC approves');
  assert.equal(at([post(approveText(sha), W.pc1), post(`Position REVISION REQUIRED ${sha} ${id}`, W.pc1, '2026-12-18T11:00:00Z')]).approved, false, 'nothing approved at all');
  assert.equal(at([post(`Claude Code PC1 session 1234 (reviewer): ${approveText(sha)}`, ST.other)]).approved, false, 'label spoof: a name in the text is never an identity');
  assert.equal(at([post(`Reviewer: Muse\n${approveText(sha)}`, ST.other), { text: approveText(sha), agent: 'Muse' }]).approved, false, 'label spoof 2');
  for (const t of [`${approveText(sha)} please`, `I would not say Position APPROVE ${sha} ${id}`, `position approve ${sha} ${id}`, `Position APPROVE ${sha.toUpperCase()} ${id}`, `Position APPROVE ${sha}`, `Position APPROVE  ${sha} ${id}`]) assert.equal(at([post(t)]).approved, false, t);
  assert.equal(at([post(`  ${approveText(sha)}\n`)]).approved, true, 'surrounding white space only');
  assert.equal(at([post(approveText(sha))], { allowedNumbers: [] }).approved, false, 'empty allowlist');
  assert.equal(at([post(approveText(sha))], { allowedNumbers: undefined }).approved, false);
  assert.equal(at(null).approved, false); assert.equal(at([null, 7, 'x']).approved, false);
  assert.equal(at([post(approveText(sha))], { sha: 'nope' }).approved, false);
  // approve then revision
  const rev = (s2 = sha, when = '2026-12-18T11:00:00Z') => post(`Position REVISION REQUIRED ${s2} ${id}\nfindings...`, REVIEWER, when);
  assert.equal(at([post(approveText(sha)), rev()]).approved, false, 'approve then revision');
  assert.equal(at([rev(), post(approveText(sha), REVIEWER, '2026-12-18T12:00:00Z')]).approved, true, 'revision, then a newer approve');
  assert.equal(at([rev(sha, '2026-12-18T09:00:00Z'), post(approveText(sha))]).approved, true, 'order comes from the time, not the list position');
  assert.equal(at([post(approveText(sha)), post(`Position REVISION REQUIRED ${id}: fix the title`, REVIEWER, '2026-12-18T11:00:00Z')]).approved, false, 'a revision that names only the task also cancels');
  assert.equal(at([post(approveText(sha)), rev(other)]).approved, true, 'a revision of another version leaves this approval alone');
  assert.equal(at([post(approveText(sha)), post(`Position REVISION REQUIRED ${sha} ${id}`, ST.other, '2026-12-18T11:00:00Z')]).approved, true, 'a revision from a number that is not allowed changes nothing');
  assert.equal(at([{ via_number: REVIEWER, text: approveText(sha) }, { via_number: REVIEWER, text: `Position REVISION REQUIRED ${sha} ${id}` }]).approved, false, 'unknown order + a revision = refused');
  assert.equal(at([post(approveText(sha)), { via_number: MUSE, when: '2026-12-18T11:00:00', text: `Position REVISION REQUIRED ${sha} ${id}` }]).approved, false, 'a revision with a time without a zone: order unknown, refused');
  assert.equal(at([{ via_number: REVIEWER, when: 'yesterday', text: `Position REVISION REQUIRED ${sha} ${id}` }, { via_number: REVIEWER, when: 'today', text: approveText(sha) }]).approved, false, 'unreadable times fail closed');
});

test('two versions of one task: the second needs its own recorded approval, a third is never applied, every refusal is logged once', async () => {
  const s = sandbox(); const c = await s.start(); fs.writeFileSync(path.join(c.dir, 'a.txt'), 'two\n'); const v1 = (await s.finish(c)).sha;
  const v2 = 'c'.repeat(40); const v3 = 'd'.repeat(40); let head = v1;
  const stateFile = path.join(s.d, 'state'); const log = []; const prs = []; let board = [];
  const run = (exe, a, o) => {
    const p = String(a.at(-1)); if (exe !== 'gh') return s.run(exe, a, o);
    if (a[1] === 'create') { prs.push(a[a.indexOf('--head') + 1]); return Promise.resolve(`PR-${prs.length}`); }
    if (a[1] === 'list') return Promise.resolve('[]');
    if (p.includes('matching-refs')) return Promise.resolve(JSON.stringify([{ ref: 'refs/heads/pc1/abc123', object: { sha: head } }]));
    if (p.includes('contents/?')) return Promise.resolve(JSON.stringify([{ name: 'peteypete-hoodies.patch' }]));
    if (p.includes('contents/peteypete-hoodies.patch')) return s.owner(exe, ['api', '--method', 'GET', '-H', 'x', `repos/x/contents/peteypete-hoodies.patch?ref=${v1}`], o);
    return ghFake(clean())(p) || s.owner(exe, a, o);
  };
  const saved = [savedPost(v1), savedPost(v2), savedPost(v3)];
  const pass = async () => { await applyAll({ list: ['peteypete-hoodies'], stateFile, run, log: (l) => log.push(l), readPosts: async () => [...saved, ...board], allowedNumbers: ALLOWED, writerNumbers: W, trialUntil: TRIAL }); return log.splice(0).join('|'); };
  const post = (sha, when) => ({ via_number: REVIEWER, when, text: approveText(sha) });
  assert.match(await pass(), /no recorded review approval/, 'no approval: refused and logged'); assert.equal(await pass(), '', 'the same refusal is not repeated');
  assert.equal(prs.length, 0);
  board = [post(v2, '2026-12-18T09:00:00Z')]; assert.equal(await pass(), '', 'an approval for another sha does not count (same refusal, already logged)'); assert.equal(prs.length, 0);
  board = [post(v1, '2026-12-18T10:00:00Z')]; assert.match(await pass(), /PR-1$/); assert.deepEqual(prs, ['worker/abc123']);
  head = v2; assert.match(await pass(), /no recorded review approval/, 'a new version without its own approval waits');
  board = [post(v1, '2026-12-18T10:00:00Z'), post(v2, '2026-12-18T12:00:00Z')];
  head = v1; assert.equal(await pass(), '', 'the first version is not applied twice');
  head = v2; assert.match(await pass(), /PR-2$/); assert.deepEqual(prs, ['worker/abc123', 'worker/abc123-v2'], 'the bump gets its own branch');
  board.push(post(v3, '2026-12-18T13:00:00Z')); head = v3; assert.match(await pass(), /needs owner apply: task already had 2 versions/); assert.equal(await pass(), ''); assert.equal(prs.length, 2);
  // a board that cannot be read applies nothing and says so
  const s2 = sandbox(); const c2 = await s2.start(); fs.writeFileSync(path.join(c2.dir, 'a.txt'), 'two\n'); const sha = (await s2.finish(c2)).sha;
  const log2 = []; const run2 = (exe, a) => Promise.resolve(JSON.stringify(String(a.at(-1)).includes('matching-refs') ? [{ ref: 'refs/heads/pc2/abc123', object: { sha } }] : []));
  await applyAll({ list: ['peteypete-hoodies'], stateFile: path.join(s2.d, 'st'), run: run2, log: (l) => log2.push(l), readPosts: async () => { throw new Error('board down'); }, allowedNumbers: ALLOWED, writerNumbers: W, trialUntil: TRIAL });
  assert.match(log2.join('|'), /board read failed/);
  await applyAll({ list: ['peteypete-hoodies'], stateFile: path.join(s2.d, 'st'), run: run2, log: (l) => log2.push(l), allowedNumbers: ALLOWED, writerNumbers: W, trialUntil: TRIAL });
  assert.match(log2.join('|'), /no board reader configured/);
});

test('approvers.json and the board export: no cross-approver, a stale, undated or unzoned export, all refuse and say why', async () => {
  assert.equal(approversProblem({ allowedNumbers: ALLOWED, writerNumbers: W }), '');
  assert.equal(approversProblem({ allowedNumbers: [W.pc2, W.pc1], writerNumbers: W }), '', 'each PC has the other PC as approver');
  assert.match(approversProblem({ allowedNumbers: [W.pc1, W.pc1], writerNumbers: W }), /no valid cross-approver exists for pc1/, 'only pc1 writer allowed');
  assert.match(approversProblem({ allowedNumbers: [W.pc2], writerNumbers: W }), /cross-approver exists for pc2/);
  assert.match(approversProblem({ allowedNumbers: ALLOWED, writerNumbers: { pc1: W.pc1 } }), /writerNumbers.pc2 is missing/);
  assert.match(approversProblem({ allowedNumbers: ALLOWED, writerNumbers: undefined }), /writerNumbers.pc1 is missing/);
  assert.match(approversProblem({ allowedNumbers: [], writerNumbers: W }), /no valid cross-approver/);
  assert.match(approversProblem({ allowedNumbers: ALLOWED, writerNumbers: { pc1: ' ', pc2: W.pc2 } }), /pc1 is missing/);
  // applyAll refuses to start and logs it, before any GitHub call
  const log = []; await applyAll({ list: [], stateFile: path.join(tmp('st-'), 's'), run: () => { throw new Error('no call expected'); }, log: (l) => log.push(l), readPosts: async () => [], allowedNumbers: [W.pc1], writerNumbers: W, trialUntil: TRIAL });
  assert.match(log.join('|'), /^refused to run: no valid cross-approver exists for pc1/);
  // the export
  const d = tmp('export-'); const f = path.join(d, 'board-posts.json'); const copy = path.join(d, 'own', 'copy.json'); fs.mkdirSync(path.dirname(copy));
  const now = Date.parse('2026-12-18T12:00:00Z'); const write = (o) => fs.writeFileSync(f, JSON.stringify(o));
  write({ exportedAt: '2026-12-18T11:45:00Z', posts: [{ via_number: MUSE }] });
  assert.deepEqual(loadExport(f, { copyTo: copy, now }), [{ via_number: MUSE }]); assert.equal(JSON.parse(fs.readFileSync(copy, 'utf8')).exportedAt, '2026-12-18T11:45:00Z', 'read from, and copied to, our own folder');
  write({ exportedAt: '2026-12-18T06:45:00-05:00', posts: [] }); assert.deepEqual(loadExport(f, { now }), [], 'a numeric zone is fine');
  for (const [o, why] of [[{ exportedAt: '2026-12-18T11:29:00Z', posts: [] }, /older than 30 minutes/], [{ posts: [] }, /exportedAt missing/], [{ exportedAt: '2026-12-18T11:50:00', posts: [] }, /exportedAt missing or not ISO-8601 with a zone/],
    [{ exportedAt: '2026-12-18', posts: [] }, /not ISO/], [{ exportedAt: 'now', posts: [] }, /not ISO/], [{ exportedAt: '2026-12-18T12:30:00Z', posts: [] }, /future/], [{ exportedAt: '2026-12-18T11:50:00Z', posts: {} }, /not a list/], [[], /exportedAt missing/]]) {
    write(o); assert.throws(() => loadExport(f, { now }), why, JSON.stringify(o));
  }
  write({ exportedAt: '2026-12-18T11:00:00Z', posts: [] }); assert.doesNotThrow(() => loadExport(f, { now, maxAgeMinutes: 90 }), 'the age limit is configurable');
  fs.writeFileSync(f, '{nope'); assert.throws(() => loadExport(f, { now }), /not JSON/); assert.throws(() => loadExport(path.join(d, 'missing.json'), { now }), /cannot read/); assert.throws(() => loadExport('', { now }), /no postsFile/);
  // a stale export through applyAll: logged as a board read failure, nothing applied
  write({ exportedAt: '2026-12-18T08:00:00Z', posts: [] }); const log2 = [];
  await applyAll({ list: ['peteypete-hoodies'], stateFile: path.join(d, 'st'), run: (e, a) => Promise.resolve(JSON.stringify([{ ref: 'refs/heads/pc1/abc123', object: { sha: 'a'.repeat(40) } }])), log: (l) => log2.push(l), readPosts: async () => loadExport(f, { now }), allowedNumbers: ALLOWED, writerNumbers: W, trialUntil: TRIAL });
  assert.match(log2.join('|'), /board read failed, nothing applied this pass: board export refused: older than 30 minutes/);
});

test('apply --auto: a check that cannot run is retried (never stored), noted refusals are capped, a lock and atomic writes protect the state', async () => {
  const m = await make2({ gh: { secrets: new Error('gh: HTTP 403') } });
  assert.match(await m.pass(), /abc123 \w{7} not applied: retry later, cannot check actions\/secrets: .*403/); assert.equal(m.pushed(), '');
  assert.equal(await m.pass(), '', 'the same reason is logged once');
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(m.stateFile, 'utf8'))).filter((k) => k !== '_noted'), ['abc123'], 'only the empty task entry');
  assert.deepEqual(JSON.parse(fs.readFileSync(m.stateFile, 'utf8')).abc123.versions, [], 'not stored as handled');
  m.g.secrets = 0; assert.match(await m.pass(), /PR-7$/, 'the next run asks again and applies'); assert.equal(m.pushed(), 'worker/abc123');
  assert.deepEqual(fs.readdirSync(path.dirname(m.stateFile)).filter((f) => /\.tmp$|\.lock$/.test(f)), [], 'no temp or lock file is left');
  // cap
  const c = await make2({ approve: false }); const many = {}; for (let i = 0; i < 600; i += 1) many[`t${String(i).padStart(5, '0')}:${'f'.repeat(40)}`] = 'old';
  fs.writeFileSync(c.stateFile, JSON.stringify({ _noted: many })); assert.match(await c.pass(), /no recorded review approval/);
  const keys = Object.keys(JSON.parse(fs.readFileSync(c.stateFile, 'utf8'))._noted); assert.equal(keys.length, 500); assert.ok(keys.at(-1).startsWith('abc123:'), 'newest kept'); assert.ok(!keys.includes(`t00000:${'f'.repeat(40)}`), 'oldest out');
  // H1 through applyAll: the writer comes from the board's record, not from the ref name
  const forged = await make2({ prefix: 'pc2', writer: W.pc1 }); assert.match(await forged.pass(), /refused: writer mismatch/); assert.equal(forged.pushed(), ''); assert.equal(await forged.pass(), '', 'a mismatch is final and logged once');
  const none = await make2({ record: false }); assert.match(await none.pass(), /no recorded review approval: no writer record/); assert.equal(none.pushed(), '');
  const cross = await make2({ prefix: 'pc2', writer: W.pc2 }); assert.match(await cross.pass(), /PR-7$/, 'a pc2 change, written by the pc2 number, approved by the review worker'); assert.equal(cross.pushed(), 'worker/abc123');
  const self = await make2({ prefix: 'pc1', writer: W.pc1, posts: null, approve: false }); assert.match(await self.pass(), /no recorded review approval/);
  // L3: refs that were never applied are capped too
  const spam = await make2({ approve: false }); const junk = {}; for (let i = 0; i < 700; i += 1) junk[`s${String(i).padStart(5, '0')}`] = { versions: [] };
  fs.writeFileSync(spam.stateFile, JSON.stringify({ ...junk, _noted: {} })); await spam.pass();
  const after = JSON.parse(fs.readFileSync(spam.stateFile, 'utf8')); const empties = Object.keys(after).filter((k) => k !== '_noted'); assert.ok(empties.length <= 500, String(empties.length)); assert.ok(empties.includes('abc123') && !empties.includes('s00000') && empties.includes('s00699'), 'oldest out, newest kept');
  // L3: the entry of the task being processed is never evicted, even when it is the oldest
  const keep = await make2({ approve: false }); const junk2 = {}; for (let i = 0; i < 700; i += 1) junk2[`k${String(i).padStart(5, '0')}`] = { versions: [] };
  fs.writeFileSync(keep.stateFile, JSON.stringify({ abc123: { versions: [] }, ...junk2, _noted: {} })); await keep.pass();
  const kept = JSON.parse(fs.readFileSync(keep.stateFile, 'utf8')); const ks = Object.keys(kept).filter((k) => k !== '_noted'); assert.ok(ks.includes('abc123'), 'the current task survives'); assert.ok(ks.length <= 500, String(ks.length)); assert.ok(!ks.includes('k00000') && ks.includes('k00699'));
  assert.ok(Object.keys(kept._noted).some((k) => k.startsWith('abc123:')), 'and its note was saved');
  // lock
  const l = await make2(); fs.writeFileSync(`${l.stateFile}.lock`, '1'); assert.equal(await l.pass(), 'another pass is running, nothing done'); assert.equal(l.pushed(), '');
  const old = new Date(Date.now() - 3600000); fs.utimesSync(`${l.stateFile}.lock`, old, old); assert.match(await l.pass(), /PR-7$/, 'a lock left by a dead run is taken over');
  assert.ok(!fs.existsSync(`${l.stateFile}.lock`));
});

test('applying: workflows in flow style or calling another repository are refused, folders in workflows are skipped, an existing branch must carry the same change', async () => {
  for (const [t, why] of [['jobs:\n a:\n  runs-on: [ubuntu-latest]\n', /not a plain label/], ['jobs:\n a:\n  runs-on: { group: g }\n', /not a plain label/], ['jobs:\n a:\n  runs-on:\n   - ubuntu-latest\n', /not a plain label/], ['jobs:\n a:\n  runs-on: ${{ matrix.os }}\n', /GitHub-hosted/],
    ['jobs:\n a:\n  runs-on: my-box\n', /GitHub-hosted/], ['jobs:\n a:\n  { runs-on: my-box }\n', /not a plain label/], ['jobs:\n a:\n  "runs-on": my-box\n', /not a plain label/], ['jobs:\n a: { runs-on: ubuntu-latest }\n', /not a plain label/], ['jobs:\n a:\n  runs-on: ubuntu-latest\n b: {"runs-on": x}\n', /not a plain label/], ['jobs:\n a:\n  runs-on: ubuntu-latest\n  env: [a, \'runs-on\']\n', /not a plain label/], ['jobs:\n a:\n  uses: org/repo/.github/workflows/x.yml@main\n', /reusable workflow/], ['jobs:\n a:\n  uses: "org/repo/.github/workflows/x.yaml@v1"\n', /reusable workflow/], ['jobs:\n a:\n  uses: ${{ vars.W }}\n', /cannot be read/],
    ['jobs:\n a:\n  runs-on: ubuntu-latest\n  steps:\n   - uses: ./.github/workflows/x.yml\n   - uses: org/repo/x.yml\n', /reusable workflow/]]) assert.match(workflowProblem(t), why, t);
  for (const t of ['jobs:\n a:\n  runs-on: ubuntu-22.04\n  steps:\n   - uses: actions/checkout@v4\n   - uses: ./.github/actions/local\n', 'jobs:\n a:\n  uses: ./.github/workflows/x.yml\n  runs-on: "windows-latest" # hosted\n', 'on: push\n']) assert.equal(workflowProblem(t), '', t);
  const automatic = async (workflow, extra) => { const s = sandbox(workflow, extra); const c = await s.start(); fs.writeFileSync(path.join(c.dir, 'a.txt'), 'two\n'); const r = await s.finish(c); return { s, r, at: (p = {}) => applyChange({ repo: 'peteypete-hoodies', sha: r.sha, taskId: 'abc123', run: s.owner, push: true, auto: true, ...p }) }; };
  await assert.rejects((await automatic('on: push\njobs:\n  a:\n    runs-on: [ubuntu-latest]\n')).at(), /extra rights/);
  await assert.rejects((await automatic('on: push\njobs:\n  a:\n    uses: org/other/.github/workflows/x.yml@main\n')).at(), /extra rights/);
  const ok = await automatic('on: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n', { '.github/workflows/sub/y.yml': 'runs-on: [somewhere]\n' });
  assert.equal((await ok.at()).pr, 'https://github.com/x/pull/7', 'a folder inside workflows is not read as a workflow');
  // an earlier try already pushed the branch: the same change goes on, anything else is refused
  const b = await automatic(); await b.at(); assert.equal((await b.at()).pr, 'https://github.com/x/pull/7', 'same tree: carries on to the pull request');
  git(b.s.bare, 'update-ref', 'refs/heads/worker/abc123', 'refs/heads/main');
  await assert.rejects(b.at(), { message: 'refused: branch worker/abc123 already exists on the project with different content' });
  assert.equal(git(b.s.bare, 'rev-parse', 'worker/abc123'), git(b.s.bare, 'rev-parse', 'main'), 'the foreign branch was not touched');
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
  // Since 2026-12-20 the holder's answer carries the claim token (live samples: scq6kh 16:25Z, wvx08i 16:18Z, hi0gcf 16:23Z). Missing it made
  // every claim of an assigned task read as CLAIM_LOST on both PCs (l5ohta, gtbvqf, sjqlej): the claim held on the board, the worker never ran.
  for (text of ['Task #abc123 is already yours (claimed 2026-12-20T16:25:03.495+00:00), lease renewed until 2026-12-20 16:35 UTC: x',
    'Task #abc123 is already yours (claimed 2026-12-20T16:18:03.839Z), lease renewed until 2026-12-20 16:28 UTC: x',
    'Task #abc123 is already yours (claimed 2026-12-20T16:23:25.472Z), lease until 2026-12-20 19:23 UTC: x']) assert.equal(await cw.claimTask('abc123', 75), true, text);
  for (text of ['Task #abc124 is already yours (claimed 2026-12-20T16:25:03.495+00:00), lease renewed until x', // another task
    'Task #abc123 is already yours (claimed by Claude Code PC2), lease until x', // not a time: never read as ours
    'Task #abc123 is held by Claude Code PC2 (claimed 2026-12-20T16:25:03.495+00:00), lease until x']) assert.equal(await cw.claimTask('abc123', 75), false, text);
});

test('U8-1 trial limits, CI/hook/host path denylist and the approver line in the pull request', async () => {
  const now = Date.parse('2026-12-21T00:00:00Z');
  // (c) trial: at most 2 projects, trialUntil required, not past, at most 30 days ahead
  assert.equal(trialProblem({ list: ['a', 'b'], trialUntil: '2027-01-15T00:00:00Z', now }), '');
  for (const [o, why] of [[{ list: ['a', 'b', 'c'] }, /more than 2 projects/], [{ list: 'a' }, /more than 2 projects/], [{ trialUntil: undefined }, /trialUntil is missing/],
    [{ trialUntil: '2027-01-15' }, /trialUntil is missing/], [{ trialUntil: '2026-12-20T23:59:59Z' }, /trial ended/], [{ trialUntil: '2027-01-21T00:00:01Z' }, /more than 30 days ahead/]]) {
    assert.match(trialProblem({ list: ['a'], trialUntil: '2027-01-15T00:00:00Z', now, ...o }), why, JSON.stringify(o));
  }
  const log = []; await applyAll({ list: ['peteypete-hoodies'], stateFile: path.join(tmp('st-'), 's'), run: () => { throw new Error('no call expected'); }, log: (l) => log.push(l), readPosts: async () => [], allowedNumbers: ALLOWED, writerNumbers: W, trialUntil: '2020-01-01T00:00:00Z' });
  assert.match(log.join('|'), /refused to run: the trial ended/, 'an ended trial makes no GitHub call at all');
  // (b) paths: other CI systems, hook managers and host configs, at any depth and however Windows spells them
  for (const f of ['.gitlab-ci.yml', 'Jenkinsfile', 'ci/azure-pipelines.yml', '.circleci/config.yml', '.githooks/pre-commit', 'lefthook.yml', '.pre-commit-config.yaml', 'apps/web/vercel.json', 'wrangler.toml', '.lintstagedrc.json', 'sub\\.buildkite\\pipeline.yml', 'netlify.toml. ', 'Procfile']) assert.equal(autoPathProblem(['src/a.js', f]), f, f);
  for (const f of ['src/ci.js', 'docs/jenkinsfile-notes.md', 'vercel.json.md', 'lib/lefthook-helper.js', 'README.md']) assert.equal(autoPathProblem([f]), '', f);
  // approver line: numbers and ISO times only
  const sha = 'b'.repeat(40);
  assert.equal(approvalLine({ approved: true, approver: REVIEWER, approvedAt: '2026-12-18T10:00:00Z' }, sha, 'abc123'), ` Approved on the board by poster ${REVIEWER} at 2026-12-18T10:00:00Z ("Position APPROVE ${sha} abc123").`);
  for (const a of [null, { approved: false }, { approved: true, approver: 'Muse', approvedAt: '2026-12-18T10:00:00Z' }, { approved: true, approver: REVIEWER, approvedAt: 'yesterday' }]) assert.equal(approvalLine(a, sha, 'abc123'), '', JSON.stringify(a));
  const ap = approvalFor([savedPost(sha, W.pc1), { via_number: REVIEWER, when: '2026-12-18T10:00:00Z', text: approveText(sha) }], { sha, taskId: 'abc123', allowedNumbers: ALLOWED, writerNumbers: W, prefix: 'pc1' });
  assert.deepEqual([ap.approved, ap.approver, ap.approvedAt], [true, REVIEWER, '2026-12-18T10:00:00Z']);
  // end to end: the draft pull request names the approver; a change to a CI file is refused before anything is pushed
  const ok = await make2(); assert.match(await ok.pass(), /PR-7$/);
  assert.ok(ok.calls.some((c) => c.startsWith('pr create') && c.includes(`Approved on the board by poster ${REVIEWER} at 2026-12-18T10:00:00Z`)), 'approver line in the body');
  const s = sandbox(); const c = await s.start(); fs.writeFileSync(path.join(c.dir, '.gitlab-ci.yml'), 'job:\n  script: echo hi\n'); const r = await s.finish(c);
  await assert.rejects(applyChange({ repo: 'peteypete-hoodies', sha: r.sha, taskId: 'abc123', run: s.owner, push: true, auto: true }), /needs owner apply, \.gitlab-ci\.yml is a CI, git hook or hosting file/);
  assert.equal(git(s.bare, 'branch', '--list', 'worker/*').trim(), '', 'nothing pushed');
  const manual = await applyChange({ repo: 'peteypete-hoodies', sha: r.sha, taskId: 'abc123', run: s.owner });
  assert.match(manual.files, /\.gitlab-ci\.yml/, 'the owner\'s own manual check of the same change still works');
});
