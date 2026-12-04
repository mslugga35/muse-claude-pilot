import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { WORKER_DEFAULTS as D, MACHINE_PROFILES, harnessTasks, runPrompt, resolveProfile } from '../lib.js';
import { checkOnce, reviewToolArgs, reviewReader } from '../worker.js';
import { guardDecision } from '../isolation.js';
import { ghArgs } from '../gh-file.js';

const row = (id, title) => ({ id, title, status: 'open', by: 'you', via: 'Claude', for: 'Claude Code PC1', created_at: '2026-12-04T14:06:40Z' });
const REVIEW = row('r1', '[REVIEW] mslugga35/x#1 @abcdef1');
const DEPLOY = row('d1', 'DEPLOY x (owner-approved)');

test('reviews-only mode picks only [REVIEW] tasks; other modes are unchanged', () => {
  const pc1 = { ...D, ...MACHINE_PROFILES.PC1 };
  assert.deepEqual(harnessTasks([DEPLOY, REVIEW], { ...pc1, reviewOnly: true }).map((t) => t.id), ['r1']);
  assert.equal(harnessTasks([DEPLOY, REVIEW], pc1).length, 2);
});

test('the tool list grants no edit, write or general shell permission', () => {
  const a = reviewToolArgs();
  assert.equal(a[a.indexOf('--permission-mode') + 1], 'default');
  assert.deepEqual(a[a.indexOf('--tools') + 1].split(','), ['Read', 'Glob', 'Grep', 'Bash', 'ToolSearch']);
  const allowed = a[a.indexOf('--allowedTools') + 1].split(',');
  assert.deepEqual(allowed, ['mcp__crosswalk__tasks', 'mcp__crosswalk__read', 'mcp__crosswalk__open', 'mcp__crosswalk__post',
    'Bash(gh pr view *)', 'Bash(gh pr diff *)', 'Bash(gh pr checks *)', `Bash(node ${reviewReader()} *)`]);
});

test('a dedicated-identity run gets the review tools and keeps the env scrub, guard and board-only MCP; config.json cannot switch it off', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'review-mode-'));
  fs.writeFileSync(path.join(home, 'worker-prompt.md'), 'x');
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ reviewOnly: false }));
  const calls = [];
  const spawnImpl = (exe, args, opts) => { const c = new EventEmitter(); c.pid = 1; c.kill = () => {}; calls.push({ args, opts }); setImmediate(() => c.emit('exit', 0, null)); return c; };
  process.env.CROSSWALK_WORKER_KEY = 'dummy';
  try {
    await checkOnce({ home, now: new Date('2026-12-04T17:00:00Z'), env: { CROSSWALK_POLLER_KEY: 'k' }, spawnImpl, readTasks: async () => [DEPLOY, REVIEW], freeMemImpl: () => 8e9, cleanupImpl: async () => {}, profile: resolveProfile('PC1') });
  } finally { delete process.env.CROSSWALK_WORKER_KEY; }
  assert.equal(calls.length, 1);
  const { args, opts } = calls[0];
  assert.match(args[1], /task id is r1 /);
  assert.match(args[1], /REVIEWS-ONLY MODE/);
  assert.ok(!args.includes('auto'));
  for (const f of ['--allowedTools', '--tools', '--settings', '--strict-mcp-config']) assert.ok(args.includes(f), f);
  assert.equal(opts.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, '1');
  assert.match(fs.readFileSync(args[args.indexOf('--settings') + 1], 'utf8'), / --task r1"/);
  assert.equal(opts.env.CROSSWALK_WORKER_KEY, undefined);
});

const g = (tool_name, tool_input, o = { taskId: 'r1' }) => guardDecision({ tool_name, tool_input }, o).block;

test('the guard lets a run change only its own task, whatever a pull request says', () => {
  for (const action of ['get', 'list', 'status']) assert.equal(g('mcp__crosswalk__tasks', { action, id: 'other' }), false, action);
  for (const action of ['claim', 'release', 'done', 'block']) {
    assert.equal(g('mcp__crosswalk__tasks', { action, id: 'r1' }), false, action);
    for (const id of ['other', undefined, ['r1'], 'R1', '']) assert.equal(g('mcp__crosswalk__tasks', { action, id }), true, `${action} ${id}`);
    assert.equal(g('mcp__crosswalk__tasks', { action, id: '' }, {}), true, 'no task id given to the guard: nothing can be changed');
  }
  for (const action of ['add', 'update', 'drop', 'unblock', 'fail', undefined]) assert.equal(g('mcp__crosswalk__tasks', { action, id: 'r1' }), true, String(action));
  for (const tool of ['files', 'mail', 'secrets', 'remove', 'tune', 'account', 'crosswalks']) assert.equal(g(`mcp__crosswalk__${tool}`, {}), true, tool);
  assert.equal(g('mcp__claude_ai_crosswalk__tasks', { action: 'add' }, { legacy: true }), false, 'legacy PC2 worker unchanged');
});

test('posts go to the one board, to council agents, about the own task', () => {
  const ok = { crosswalk: 'museclaudepilot', brief: 'x', body: 'mentions gh auth and hosts.yml', task: 'r1', for: 'Muse', agent: 'Claude Code PC1' };
  assert.equal(g('mcp__crosswalk__post', ok), false);
  assert.equal(g('mcp__crosswalk__post', { ...ok, for: ['Pilot Harness (Claude Code PC2)', 'Muse'] }), false);
  for (const bad of [{ crosswalk: 'notes' }, { crosswalk: undefined }, { to: '1111-2222-3333-4444' }, { url: 'https://x' }, { when: { start: '2026-12-05' } }, { replaces: 'a' },
    { task: 'other' }, { for: 'owner' }, { for: '@someone' }, { for: ['Muse', 'owner'] }]) assert.equal(g('mcp__crosswalk__post', { ...ok, ...bad }), true, JSON.stringify(bad));
});

test('only the exact read-only commands pass the guard', () => {
  const R = reviewReader(); const P = '-R mslugga35/peteypete-hoodies';
  for (const command of [`gh pr view 1 ${P} --json title,body,headRefOid,files`, `gh pr diff 1 ${P}`, `gh pr diff 1 ${P} --name-only`, `gh pr checks 1 ${P}`,
    `node ${R} peteypete-hoodies a32697b src/lib/auth.ts`, `node ${R} peteypete-hoodies a32697b "src/app/(shop)/[id]/page.tsx"`, `node ${R} peteypete-hoodies a32697b .`]) assert.equal(g('Bash', { command }), false, command);
  for (const command of ['git status', 'cat x', 'ls', 'gh auth token', 'gh api user', `gh pr merge 1 ${P}`, `gh pr view 1 ${P} --web`, `gh pr checks 1 ${P} --watch`, 'gh pr view 1 -R other/repo',
    'gh pr view https://evil.example/o/r/pull/1', `gh pr view 1 ${P} --json title --jq .x`, `gh pr diff 1 ${P} > x`, `gh pr diff 1 ${P}\ngh auth token`, `gh pr diff 1 ${P}; ls`,
    `node ${R} x a32697b "$(ls)"`, `node ${R} x a32697b "\`ls\`"`, `node ${R}x x a32697b y`, 'node -e 1', '', undefined]) assert.equal(g('Bash', { command }), true, String(command));
  assert.equal(g('PowerShell', { command: `gh pr diff 1 ${P}` }), true);
  assert.equal(g('Read', { file_path: 'C:/x/GitHub CLI/hosts.yml' }), true);
  assert.equal(g('Read', { file_path: 'C:/x/src/a.js' }), false);
});

test('gh-file can only GET a file of one of the owner repos', () => {
  const a = ghArgs(['peteypete-hoodies', 'a32697b', 'src/app/[id]/page.tsx']);
  assert.deepEqual(a.slice(0, 3), ['api', '--method', 'GET']);
  assert.equal(a.at(-1), 'repos/mslugga35/peteypete-hoodies/contents/src/app/%5Bid%5D/page.tsx?ref=a32697b');
  for (const bad of [['other/repo', 'a32697b', 'x'], ['..', 'a32697b', 'x'], ['r', 'main', 'x'], ['r', 'a32697b', '../../x'], ['r', 'a32697b', 'x?ref=main&y'],
    ['r', 'a32697b', 'x', '--method=DELETE'], ['--method', 'a32697b', 'x'], ['r', 'a32697b'], []]) assert.throws(() => ghArgs(bad), undefined, JSON.stringify(bad));
});

test('the normal run prompt is unchanged outside reviews-only mode', () => {
  assert.doesNotMatch(runPrompt('a1'), /REVIEWS-ONLY/);
});
