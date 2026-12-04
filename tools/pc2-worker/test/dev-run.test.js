import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { prepare, publish, looksSecret, ALREADY, tool, parseDevTask, DEV_REPOS } from '../dev-run.js';
import { guardDecision, forbiddenPath, editableFile } from '../isolation.js';
import { WORKER_DEFAULTS as D, MACHINE_PROFILES, harnessTasks, resolveProfile } from '../lib.js';
import { checkOnce, devToolArgs } from '../worker.js';
import { Crosswalk } from '../../wake-poller/poller.js';

const row = (id, title, extra = {}) => ({ id, title, status: 'open', by: 'you', via: 'Claude', for: 'Claude Code PC1', created_at: '2026-12-04T14:06:40Z', ...extra });
const tmp = (n) => fs.mkdtempSync(path.join(os.tmpdir(), n));
const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });

test('only [DEV] tasks for the three approved repos are development work', () => {
  assert.deepEqual([...DEV_REPOS], ['muse-claude-pilot', 'peteypete-hoodies']);
  assert.deepEqual(parseDevTask('[DEV] mslugga35/peteypete-hoodies: Fix the title'), { repo: 'peteypete-hoodies', title: 'Fix the title' });
  for (const t of ['[DEV] mslugga35/thehiddenbag: x', '[DEV] mslugga35/pickleballcourts-app: x', '[DEV] other/peteypete-hoodies: x', '[DEV] mslugga35/peteypete-hoodies/../x: y', 'DEPLOY x', '[DEV] mslugga35/peteypete-hoodies', undefined]) assert.equal(parseDevTask(t), null, String(t));
  const cfg = { ...D, ...MACHINE_PROFILES.PC1, reviewOnly: true };
  assert.deepEqual(harnessTasks([row('a1', '[DEV] mslugga35/peteypete-hoodies: x'), row('b1', '[DEV] mslugga35/rv-dump-stations: x'), row('c1', '[DEV] mslugga35/peteypete-hoodies: x', { via: 'Grok Bot' })], cfg).map((t) => t.id), ['a1']);
});

test('protected files can never be changed, under any Windows spelling', () => {
  for (const f of ['.github/workflows/x.yml', '.GIT/config', 'a/.git/hooks/pre-commit', '.git./config', '.git /config', 'git~1/config', '.git::$INDEX_ALLOCATION/config', '.claude/settings.json', 'CLAUDE.md', 'CODEOWNERS', 'docs/CODEOWNERS', 'sub/claude.md', '.env', '.env.local', '.husky/pre-commit', '.gitattributes', 'node_modules/x.js', '.npmrc', 'a//b']) assert.equal(forbiddenPath(f), true, f);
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
  assert.equal(g('mcp__crosswalk__tasks', { action: 'claim', id: 'a1' }), false);
  for (const [t, i] of [['tasks', { action: 'done', id: 'a1' }], ['tasks', { action: 'list' }], ['tasks', { action: 'get', id: 'b1' }], ['read', { action: 'all', crosswalk: 'museclaudepilot' }], ['post', { crosswalk: 'museclaudepilot', brief: 'x' }]]) assert.equal(g(`mcp__crosswalk__${t}`, i), true, JSON.stringify(i));
  assert.equal(g('mcp__crosswalk__tasks', { action: 'get', id: 'a1' }), false);
  assert.equal(g('Edit', { file_path: `${devRoot}\\src\\a.ts` }, { taskId: 'a1' }), true, 'review run');
  for (const [t, i, blocked] of [['Read', { file_path: `${devRoot}\\src\\a.ts` }, false], ['Read', { file_path: 'C:\\Users\\w\\state.json' }, true], ['Read', { file_path: `${devRoot}\\..\\b1\\x` }, true], ['Read', {}, true],
    ['Grep', { pattern: 'a.*b' }, false], ['Grep', { pattern: 'x', path: 'src' }, false], ['Grep', { pattern: 'x', path: '..' }, true], ['Grep', { pattern: 'x', path: 'C:\\Users\\w' }, true], ['Grep', { pattern: 'x', path: '\\\\?\\C:\\Users' }, true],
    ['Glob', { pattern: '**/*.ts' }, false], ['Glob', { pattern: '../**' }, true], ['Glob', { pattern: 'C:/Users/**' }, true], ['Glob', { pattern: '*', path: `${devRoot}2` }, true]]) assert.equal(g(t, i), blocked, `${t} ${JSON.stringify(i)}`);
  for (const i of [{ brief: '[DAILY PC1 2026-12-04] x' }, { brief: 'x', body: '{"kind":"daily-worker-summary"}' }, { brief: 'x', idempotency_key: 'daily-PC1-2026-12-04' }]) assert.equal(g('mcp__crosswalk__post', { crosswalk: 'museclaudepilot', body: 'y', ...i }, { taskId: 'a1' }), true, JSON.stringify(i));
  assert.equal(g('mcp__crosswalk__post', { crosswalk: 'museclaudepilot', brief: 'x', body: 'y' }, { taskId: 'a1' }), false);
  const a = devToolArgs();
  assert.equal(a[a.indexOf('--tools') + 1], 'Read,Glob,Grep,Edit,Write,ToolSearch');
  assert.ok(!a.join(' ').includes('Bash'));
});

/** Real git against a local bare repo; only the GitHub address and gh are replaced. */
function sandbox() {
  const d = tmp('dev-run-'); const bare = path.join(d, 'remote.git'); const seed = path.join(d, 'seed');
  execFileSync('git', ['init', '--quiet', '--bare', '-b', 'main', bare]); execFileSync('git', ['init', '--quiet', '-b', 'main', seed]);
  fs.writeFileSync(path.join(seed, 'a.txt'), 'one\n'); git(seed, 'add', '.'); git(seed, 'commit', '-q', '-m', 'seed'); git(seed, 'push', '-q', bare, 'main');
  const calls = [];
  const run = (exe, args, o) => { calls.push([exe, ...args]); if (exe === 'gh') return Promise.resolve('https://github.com/mslugga35/peteypete-hoodies/pull/7\n'); return tool(exe, args.map((x) => (x.startsWith('https://github.com/') ? bare : x)), o); };
  return { bare, calls, run, start: () => prepare({ workDir: d, taskId: 'abc123', repo: 'peteypete-hoodies', run }), finish: (clone) => publish({ clone, taskId: 'abc123', repo: 'peteypete-hoodies', title: 'Fix @claude `x`', run }) };
}

test('an ordinary edit goes to pc1/<task> as a pull request; main is untouched and repo hooks never run', async () => {
  const s = sandbox(); const clone = await s.start();
  const before = git(s.bare, 'rev-parse', 'main');
  fs.writeFileSync(path.join(clone.dir, 'a.txt'), 'two\n');
  fs.writeFileSync(path.join(clone.dir, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\ntouch HOOKRAN\nexit 1\n');
  const r = await s.finish(clone);
  assert.equal(r.pr, 7);
  assert.equal(git(s.bare, 'rev-parse', 'main'), before);
  assert.equal(git(s.bare, 'rev-parse', 'pc1/abc123').trim(), r.sha);
  assert.ok(!fs.existsSync(path.join(clone.dir, 'HOOKRAN')));
  const push = s.calls.filter((c) => c.includes('push'));
  assert.equal(push.length, 1);
  assert.ok(push[0].at(-1) === 'HEAD:refs/heads/pc1/abc123' && !push[0].some((x) => /force|^\+/.test(x)));
  assert.ok(!JSON.stringify(s.calls.find((c) => c[0] === 'gh')).includes('@claude'), 'no mention can start a paid GitHub run');
});

test('secrets are refused in any added text, ordinary code is not; a task that already has a branch is not run again', async () => {
  for (const t of ['authorization: Bearer abcdefghijklmnopqrstuv', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.x', 'k = "aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY"']) assert.equal(looksSecret(t, {}), true, t);
  assert.equal(looksSecret('value plain-own-key-value', { MY_KEY: 'plain-own-key-value' }), true);
  for (const t of ['export function aVeryLongCamelCaseFunctionNameWithoutAnyDigits() {}', 'sha 0123456789abcdef0123456789abcdef01234567', 'docs/engineering-notes/2026-12-04-some-longer-file-name.md']) assert.equal(looksSecret(t, {}), false, t);
  const s = sandbox(); const c = await s.start(); fs.writeFileSync(path.join(c.dir, 'a.txt'), 'two\n'); await s.finish(c);
  await assert.rejects(s.start(), { message: ALREADY });
});

test('a run that touches anything protected, adds a secret, commits by itself or changes git settings pushes nothing', async () => {
  const tries = {
    'protected file changed': (d) => { fs.mkdirSync(path.join(d, '.github/workflows'), { recursive: true }); fs.writeFileSync(path.join(d, '.github/workflows/x.yml'), 'on: push'); },
    'looks like a secret': (d) => fs.writeFileSync(path.join(d, 'k.txt'), `key ghp_${'a'.repeat(36)}`),
    'unexpected commits': (d) => { fs.writeFileSync(path.join(d, 'a.txt'), 'x'); git(d, 'commit', '-qam', 'own'); },
    'git settings changed': (d) => fs.appendFileSync(path.join(d, '.git/config'), '\n[core]\n\tfsmonitor = calc\n'),
    'file too large or not a plain file': (d) => fs.writeFileSync(path.join(d, 'big.bin'), Buffer.alloc(1024 * 1024 + 1)),
    'no changes': () => {},
  };
  for (const [reason, change] of Object.entries(tries)) {
    const s = sandbox(); const clone = await s.start(); change(clone.dir);
    assert.deepEqual(await s.finish(clone), { refused: reason });
    assert.equal(s.calls.some((c) => c.includes('push') || c[0] === 'gh'), false, reason);
  }
  await assert.rejects(prepare({ workDir: tmp('x-'), taskId: 'abc123', repo: 'rv-dump-stations', run: () => { throw new Error('must not run'); } }));
});

test('the worker runs a development task end to end: copy, edit run in that folder, pull request, review request, done', async () => {
  const home = tmp('dev-e2e-'); fs.writeFileSync(path.join(home, 'worker-prompt.md'), 'x');
  const log = []; const spawned = [];
  const go = (result, min = 0, id = 'abc123') => checkOnce({ home, now: new Date(Date.parse('2026-12-04T17:00:00Z') + min * 60000), env: { CROSSWALK_POLLER_KEY: 'k' }, readTasks: async () => [row(id, '[DEV] mslugga35/peteypete-hoodies: Fix it')],
    freeMemImpl: () => 8e9, cpuImpl: async () => 1, canSee: async () => true, cleanupImpl: async () => 0, profile: resolveProfile('PC1'),
    devImpl: { prepare: async (p) => { log.push(['prepare', p.repo]); return { dir: home }; }, publish: async (p) => { log.push(['publish', p.title]); return result; }, board: async () => ({ reportPr: async (p) => log.push(['report', p.pr]), blockTask: async (i, r) => log.push(['block', r]) }) },
    spawnImpl: (exe, args, opts) => { spawned.push({ args, opts }); const c = new EventEmitter(); c.pid = 1; c.kill = () => {}; setImmediate(() => c.emit('exit', 0, null)); return c; } });
  process.env.CROSSWALK_WORKER_KEY = 'dummy';
  try {
    await go({ pr: 7, sha: 'a'.repeat(40) });
    assert.deepEqual(log, [['prepare', 'peteypete-hoodies'], ['publish', 'Fix it'], ['report', 7]]);
    assert.equal(spawned[0].opts.cwd, home);
    assert.equal(spawned[0].opts.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, '1');
    assert.match(spawned[0].args[1], /DEVELOPMENT MODE/);
    assert.match(fs.readFileSync(spawned[0].args[spawned[0].args.indexOf('--settings') + 1], 'utf8'), /--task abc123 --dev/);
  } finally { delete process.env.CROSSWALK_WORKER_KEY; }
});

test('board reports have a fixed shape', async () => {
  const sent = [];
  const cw = new Crosswalk({ url: 'x', key: 'k', agent: 'a', fetchImpl: async (u, { body }) => { const m = JSON.parse(body); sent.push([m.params.name, m.params.arguments]); return { status: 200, headers: new Map(), text: async () => JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: 'Task #rev123 for x' }] } }) }; } });
  assert.equal(await cw.reportPr({ taskId: 'abc123', repo: 'peteypete-hoodies', pr: 7, sha: 'a'.repeat(40) }), 'rev123');
  assert.deepEqual(sent.map(([n, a]) => [n, a.action || 'post']), [['tasks', 'add'], ['post', 'post'], ['tasks', 'done']]);
  assert.match(sent[1][1].brief, /\[TASK rev123\]/);
  assert.doesNotMatch(sent[1][1].brief, /RESULT|\bDONE\b|BLOCKED|READY FOR REVIEW|IN PROGRESS/);
  await assert.rejects(cw.reportPr({ taskId: 'abc123', repo: 'a/b', pr: 7, sha: 'a'.repeat(40) }));
});
