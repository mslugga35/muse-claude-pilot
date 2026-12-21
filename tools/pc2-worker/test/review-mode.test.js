import { probed } from '../testkit/billing.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { WORKER_DEFAULTS as D, MACHINE_PROFILES, harnessTasks, runPrompt, resolveProfile } from '../lib.js';
import { checkOnce as checkOnceGated, reviewToolArgs, reviewReader, taskPointers, readOpenTasks, hideUnreachable, ghVerdict } from '../worker.js';
const checkOnce = probed(checkOnceGated); // billing probe answers "extra usage off" (testkit/billing.mjs)
import { guardDecision, reviewRepo, reviewReaderPath } from '../isolation.js';
import { ghArgs } from '../gh-file.js';
import { Crosswalk } from '../../wake-poller/poller.js';

const row = (id, title) => ({ id, title, status: 'open', by: 'you', via: 'Claude', for: 'Claude Code PC1', created_at: '2026-12-04T14:06:40Z' });
const REVIEW = row('r1', '[REVIEW] mslugga35/x#1 @abcdef1');
const DEPLOY = row('d1', 'DEPLOY x (owner-approved)');

test('reviews-only mode picks only [REVIEW] tasks; other modes are unchanged', () => {
  const pc1 = { ...D, ...MACHINE_PROFILES.PC1 };
  assert.deepEqual(harnessTasks([DEPLOY, REVIEW], { ...pc1, reviewOnly: true, repos: ['x', 'peteypete-hoodies', 'muse-claude-pilot'] }).map((t) => t.id), ['r1']);
  assert.equal(harnessTasks([DEPLOY, REVIEW], pc1).length, 2);
});

test('the tool list grants no edit, write or general shell permission', () => {
  const a = reviewToolArgs();
  assert.equal(a[a.indexOf('--permission-mode') + 1], 'default');
  assert.deepEqual(a[a.indexOf('--tools') + 1].split(','), ['Read', 'Glob', 'Grep', 'Bash', 'ToolSearch']);
  const allowed = a[a.indexOf('--allowedTools') + 1].split(',');
  assert.deepEqual(allowed, ['mcp__crosswalk__tasks', 'mcp__crosswalk__tasks_assign_and_check_off_work',
    'mcp__crosswalk__read', 'mcp__crosswalk__read_messages_notes_and_calendar',
    'mcp__crosswalk__post', 'mcp__crosswalk__post_a_message_or_note',
    'Bash(gh pr view *)', 'Bash(gh pr diff *)', 'Bash(gh pr checks *)', `Bash(node ${reviewReader()} *)`]);
});

test('a dedicated-identity run gets the review tools and keeps the env scrub, guard and board-only MCP; config.json cannot switch it off', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'review-mode-'));
  fs.writeFileSync(path.join(home, 'worker-prompt.md'), 'x'); fs.writeFileSync(path.join(home, 'repos.json'), '["x","peteypete-hoodies"]');
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ reviewOnly: false }));
  const calls = [];
  const spawnImpl = (exe, args, opts) => { const c = new EventEmitter(); c.pid = 1; c.kill = () => {}; calls.push({ args, opts }); setImmediate(() => c.emit('exit', 0, null)); return c; };
  Object.assign(process.env, { CROSSWALK_WORKER_KEY: 'dummy', CROSSWALK_EXEC_KEY: 'dummy-exec', MUSE_WORKER_CONFIG_DIR: home });
  try {
    await checkOnce({ home, now: new Date('2026-12-04T17:00:00Z'), env: { CROSSWALK_POLLER_KEY: 'k' }, spawnImpl, readTasks: async () => [DEPLOY, REVIEW], freeMemImpl: () => 8e9, cleanupImpl: async () => {}, cpuImpl: async () => 10, devImpl: { board: async () => ({ claimTask: async () => true, postNotice: async () => true, getTask: async () => ({ claimed_at: '2026-12-15T14:29:42.143+00:00' }) }) }, canSee: async () => true, profile: resolveProfile('PC1') });
  } finally { delete process.env.CROSSWALK_WORKER_KEY; delete process.env.CROSSWALK_EXEC_KEY; delete process.env.MUSE_WORKER_CONFIG_DIR; }
  assert.equal(calls.length, 1);
  const { args, opts } = calls[0];
  assert.match(args[1], /task id is r1 /);
  assert.match(args[1], /REVIEWS-ONLY MODE/);
  assert.ok(!args.includes('auto'));
  for (const f of ['--allowedTools', '--tools', '--settings', '--strict-mcp-config']) assert.ok(args.includes(f), f);
  assert.equal(opts.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, '1');
  assert.match(fs.readFileSync(args[args.indexOf('--settings') + 1], 'utf8'), / --task r1 --repo x --self \\"claude code pc1\\""/);
  assert.equal(opts.env.CROSSWALK_WORKER_KEY, undefined);
  assert.equal(opts.env.CROSSWALK_EXEC_KEY, undefined, 'the exec role\'s board key never reaches a review run');
});

const repoOf = (c) => (/mslugga35\/([\w.-]+)/.exec(c || '') || /gh-file\.js ([\w.-]+) /.exec(c || '') || [])[1] || 'x';
const g = (tool_name, tool_input, o = { taskId: 'r1', repo: repoOf(tool_input?.command) }) => guardDecision({ tool_name, tool_input }, o).block;

test('a review run reads only the repo its own task names', () => {
  assert.equal(guardDecision({ tool_name: 'Bash', tool_input: { command: `node ${reviewReaderPath()} secret-repo a32697b "x -R mslugga35/allowed"` } }, { taskId: 'r1', repo: 'allowed' }).block, true, 'a path cannot pose as the repo');
  assert.equal(reviewRepo('[REVIEW] mslugga35/peteypete-hoodies#1 @a32697b'), 'peteypete-hoodies');
  for (const t of ['[REVIEW] other/x#1', '[REVIEW] something', undefined]) assert.equal(reviewRepo(t), '');
  const run = (command, repo) => g('Bash', { command }, { taskId: 'r1', repo });
  for (const c of ['gh pr view 1 -R mslugga35/peteypete-hoodies', 'gh pr diff 1 -R mslugga35/peteypete-hoodies', `node ${reviewReaderPath()} peteypete-hoodies a32697b package.json`]) {
    assert.equal(run(c, 'peteypete-hoodies'), false, c);
    for (const other of ['thehiddenbag', 'peteypete', 'undefined', '']) assert.equal(run(c, other), true, `${c} / ${other}`);
  }
});

test('the guard lets a run change only its own task, whatever a pull request says', () => {
  for (const action of ['get', 'list', 'status']) assert.equal(g('mcp__crosswalk__tasks', { action, id: 'other' }), false, action);
  for (const action of ['claim', 'done', 'block']) {
    assert.equal(g('mcp__crosswalk__tasks', { action, id: 'r1' }), false, action);
    for (const id of ['other', undefined, ['r1'], 'R1', '']) assert.equal(g('mcp__crosswalk__tasks', { action, id }), true, `${action} ${id}`);
    assert.equal(g('mcp__crosswalk__tasks', { action, id: '' }, {}), true, 'no task id given to the guard: nothing can be changed');
  }
  for (const action of ['add', 'update', 'drop', 'unblock', 'fail', undefined]) assert.equal(g('mcp__crosswalk__tasks', { action, id: 'r1' }), true, String(action));
  for (const tool of ['open', 'files', 'mail', 'secrets', 'remove', 'tune', 'account', 'crosswalks']) assert.equal(g(`mcp__crosswalk__${tool}`, {}), true, tool);
  assert.equal(g('mcp__claude_ai_crosswalk__tasks', { action: 'add' }, { legacy: true }), false, 'legacy PC2 worker unchanged');
});

test('posts go to the one board, to council agents, about the own task', () => {
  const ok = { crosswalk: 'museclaudepilot', brief: 'x', body: 'mentions gh auth and hosts.yml', task: 'r1', for: 'Muse', agent: 'Claude Code PC1' };
  assert.equal(g('mcp__crosswalk__post', ok), false);
  assert.equal(g('mcp__crosswalk__post', { ...ok, follows_write_rules: true }), false);
  for (const crosswalk of ['museclaudepilot', 'museclaudepilot/tasks']) assert.equal(g('mcp__crosswalk__read', { action: 'all', crosswalk }), false);
  assert.equal(g('mcp__crosswalk__read', { action: 'new', crosswalk: 'museclaudepilot', triggers: [] }), true, 'unlisted read option');
  assert.equal(g('mcp__crosswalk__read', { action: 'notifications', crosswalk: 'museclaudepilot' }), true, 'unlisted read action');
  for (const crosswalk of [undefined, 'notes', 'inbox', 'museclaudepilot2', ['museclaudepilot']]) assert.equal(g('mcp__crosswalk__read', { action: 'all', crosswalk }), true, String(crosswalk));
  assert.equal(g('mcp__crosswalk__post', { ...ok, for: ['Pilot Harness (Claude Code PC2)', 'Muse'] }), false);
  for (const bad of [{ crosswalk: 'notes' }, { crosswalk: undefined }, { to: '1111-2222-3333-4444' }, { url: 'https://x' }, { when: { start: '2026-12-05' } }, { replaces: 'a' },
    { task: 'other' }, { for: 'owner' }, { for: '@someone' }, { for: ['Muse', 'owner'] }, { for: 'Claude' }, { for: 'CC Engineer' }, { agent: 'Muse' }, { agent: ['Claude Code PC1'] }, { follows_write_rules: 'x' }]) assert.equal(g('mcp__crosswalk__post', { ...ok, ...bad }), true, JSON.stringify(bad));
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
  assert.equal(g('Read', { file_path: 'C:/x/src/a.js' }), true);
});

test('a review or general run reads only its own saved tool results, never the worker account\'s files', () => {
  const id = 'bc43a0a1-1111-4222-8333-444455556666'; const P = 'C:\\Users\\w\\.claude\\projects\\C--Users-w-src\\'; const own = `${P}${id}\\tool-results`;
  const payload = { session_id: id, transcript_path: `${P}${id}.jsonl` };
  const d = (tool_name, tool_input, extra = payload, o = { taskId: 'r1' }) => guardDecision({ tool_name, tool_input, ...extra }, o).block;
  for (const [t, i] of [['Read', { file_path: `${own}\\mcp-1.txt` }], ['Read', { file_path: `${own.replace(/\\/g, '/')}/b.txt` }], ['Grep', { pattern: 'creds|muse', path: `${own}\\b.txt` }],
    ['Grep', { pattern: 'x', path: own, glob: '*.txt' }], ['Glob', { pattern: '*', path: own }]]) assert.equal(d(t, i), false, JSON.stringify(i));
  const home = 'C:\\Users\\w\\AppData\\Local\\muse-ops-worker';
  for (const [t, i] of [['Grep', { pattern: 'PRIVATE', path: home }], ['Grep', { pattern: 'PRIVATE', path: 'C:\\Users\\w' }], ['Grep', { pattern: 'PRIVATE' }], ['Glob', { pattern: '**/*' }], ['Glob', { pattern: `${home}/**`, path: own }],
    ['Grep', { pattern: 'x', path: own, glob: '../../**' }], ['Read', { file_path: `${home}\\config.json` }], ['Read', { file_path: `${own}\\..\\..\\x.jsonl` }], ['Read', { file_path: `${own}2\\x` }], ['Read', { file_path: 'b.txt' }], ['Read', { file_path: 'C:b.txt' }],
    ['Read', { file_path: `\\\\?\\${own}\\x` }], ['Read', { file_path: [own] }], ['Read', {}], ['Grep', { pattern: 'x', path: '.' }], ['Read', { file_path: `${P}${id}.jsonl` }], ['Read', { file_path: `${P}${id.replace('b', 'c')}\\tool-results\\x` }]]) assert.equal(d(t, i), true, JSON.stringify(i));
  const file = { file_path: `${own}\\mcp-1.txt` };
  for (const bad of [{}, { session_id: id }, { ...payload, session_id: id.replace('b', 'c') }, { ...payload, transcript_path: 'x.jsonl' }, { session_id: undefined, transcript_path: `${P}x.jsonl` }]) assert.equal(d('Read', file, bad), true, 'unknown session: nothing readable');
  assert.equal(d('Read', file, payload, { taskId: 'r1', devRoot: 'C:\\w\\a1' }), true, 'a development run keeps to its own copy');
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

test('the review brief tag follows the machine, never a fixed PC', () => {
  assert.match(runPrompt('abc123', { reviewReader: 'r.js', machine: 'PC2' }), /brief "\[HARNESS PC2\] \[REVIEW\]/);
  assert.match(runPrompt('abc123', { reviewReader: 'r.js', machine: 'PC1' }), /brief "\[HARNESS PC1\] \[REVIEW\]/);
  assert.match(runPrompt('abc123', { reviewReader: 'r.js' }), /brief "\[HARNESS PC2\] \[REVIEW\]/, 'default is PC2');
  assert.match(runPrompt('abc123', { reviewReader: 'r.js', machine: 'x"; evil' }), /brief "\[HARNESS PC2\] \[REVIEW\]/, 'bad value falls back');
});

test('a task past the 100-row cap is found through a [TASK id] post, and only its own board record counts', async () => {
  const post = (brief, author = 'you') => ({ author, brief });
  assert.deepEqual(taskPointers([post('see [TASK yz2ltu] and [TASK yz2ltu]'), post('[TASK aaaaaa]', 'someone'), post('[TASK known1] [TASK BAD] task zzzzzz')], [{ id: 'known1' }]), ['yz2ltu']);
  assert.equal(taskPointers(Array.from({ length: 30 }, (_, i) => post(`[TASK aaaa${10 + i}]`)), []).length, 25);
  const board = { yz2ltu: { ...REVIEW, id: 'yz2ltu', crosswalk: 'museclaudepilot' }, closed: { ...REVIEW, id: 'closed', status: 'done', crosswalk: 'museclaudepilot' },
    strang: { ...REVIEW, id: 'strang', via: 'Grok Bot', crosswalk: 'museclaudepilot' }, elsewh: { ...REVIEW, id: 'elsewh', crosswalk: 'notes' } };
  const calls = []; let down = false; let list = [DEPLOY];
  const fetchImpl = async (url, { body }) => {
    const m = JSON.parse(body); let text = '{}';
    if (down && m.params?.name === 'tasks') { calls.push(['tasks', 'get']); throw new Error('network'); }
    if (m.method === 'tools/call') {
      const a = m.params.arguments; calls.push([m.params.name, a.action]);
      text = m.params.name === 'tasks' ? JSON.stringify({ kind: 'task', task: board[a.id] }) : a.crosswalk.endsWith('/tasks') ? JSON.stringify({ open: list })
        : JSON.stringify({ feed: [post('[TASK yz2ltu] [TASK closed] [TASK strang] [TASK elsewh]')] });
    }
    return { status: 200, headers: new Map(), text: async () => JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text }] } }) };
  };
  const { open } = await readOpenTasks({ key: 'k', fetchImpl });
  assert.deepEqual(open.map((x) => x.id), ['d1', 'yz2ltu', 'strang']);
  assert.deepEqual(harnessTasks(open, { ...D, ...MACHINE_PROFILES.PC1, reviewOnly: true, repos: ['x', 'peteypete-hoodies', 'muse-claude-pilot'] }).map((x) => x.id), ['yz2ltu'], 'the trust filter still refuses the untrusted creator');
  assert.ok(calls.every(([n, a]) => n === 'read' || (n === 'tasks' && a === 'get')), 'reads only');
  list = Array(100).fill(null); // a capped list with no usable row still leads to the pointers
  assert.deepEqual((await readOpenTasks({ key: 'k', fetchImpl })).open.map((x) => x.id), ['yz2ltu', 'strang']);
  down = true; list = [DEPLOY]; calls.length = 0;
  assert.deepEqual((await readOpenTasks({ key: 'k', fetchImpl })).open.map((x) => x.id), ['d1']);
  assert.equal(calls.filter(([n]) => n === 'tasks').length, 1, 'stops at the first failed lookup');
  for (const id of ['x', 'ABCDEF', 'abc-ef', ['yz2ltu'], undefined]) assert.equal(await new Crosswalk({ url: 'x', key: 'k', agent: 'a', fetchImpl: () => { throw new Error('must not call'); } }).getTask(id), null);
});

test('a GitHub lookup that timed out is not reported as missing access, and later lookups are not waited for', async () => {
  const cfg = { ...D, ...MACHINE_PROFILES.PC1, reviewOnly: true, repos: ['x', 'y', 'peteypete-hoodies', 'muse-claude-pilot'] };
  const seen = [];
  const r = await hideUnreachable([DEPLOY, REVIEW, row('r2', '[REVIEW] mslugga35/y#2 @abcdef1')], cfg, async (repo) => { seen.push(repo); return 'timeout'; });
  assert.deepEqual([r.hidden, r.slow, seen], [[], ['r1', 'r2'], ['x']]);
  assert.ok(!r.rows.some((t) => ['r1', 'r2'].includes(t.id)), 'not started while access is unknown');
  const many = Array.from({ length: 8 }, (_, i) => row(`m${i}`, `[REVIEW] mslugga35/y#${i + 1} @abcdef1`));
  const all = await hideUnreachable(many, cfg, async () => 'timeout');
  assert.equal(all.slow.length, 8, 'also the ones past the five lookups'); assert.equal(all.rows.length, 0);
  assert.deepEqual([ghVerdict(null), ghVerdict({ killed: true }), ghVerdict({ killed: false, code: 1 })], [true, 'timeout', false]);
});

test('run-worker.ps1 raises itself to normal priority before any other work', () => {
  const s = fs.readFileSync(new URL('../run-worker.ps1', import.meta.url), 'utf8');
  const at = s.search(/^try \{ \[Diagnostics\.Process\]::GetCurrentProcess\(\)\.PriorityClass = 'Normal' \} catch/m);
  assert.ok(at > 0 && at < s.indexOf('identity-proof.ps1') && at < s.indexOf('Get-WorkerGateVerdict'));
});

test('a review whose pull request GitHub does not show is skipped without a run or an attempt, and resumes by itself', async () => {
  const cfg = { ...D, ...MACHINE_PROFILES.PC1, reviewOnly: true, repos: ['x', 'y', 'peteypete-hoodies', 'muse-claude-pilot'] };
  const seen = [];
  const r = await hideUnreachable([DEPLOY, REVIEW, row('r2', '[REVIEW] mslugga35/y#2 @abcdef1'), row('r3', '[REVIEW] odd title')], cfg, async (repo, n) => { seen.push(`${repo}#${n}`); return repo === 'y'; });
  assert.deepEqual(r.hidden, ['r1']);
  assert.deepEqual(r.rows.map((x) => x.id), ['d1', 'r2', 'r3']);
  assert.deepEqual(seen, ['x#1', 'y#2'], 'only accepted reviews are looked up');

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'review-reach-'));
  fs.writeFileSync(path.join(home, 'worker-prompt.md'), 'x'); fs.writeFileSync(path.join(home, 'repos.json'), '["x","peteypete-hoodies"]');
  let runs = 0; let access = false;
  const check = (min) => checkOnce({ home, now: new Date(Date.parse('2026-12-04T17:00:00Z') + min * 60000), env: { CROSSWALK_POLLER_KEY: 'k' }, readTasks: async () => [REVIEW], freeMemImpl: () => 8e9, cleanupImpl: async () => {}, cpuImpl: async () => 10,
    devImpl: { board: async () => ({ claimTask: async () => true, postNotice: async () => true, getTask: async () => ({ claimed_at: '2026-12-15T14:29:42.143+00:00' }) }) }, canSee: async () => access, profile: resolveProfile('PC1'), spawnImpl: () => { runs += 1; const c = new EventEmitter(); c.pid = 1; c.kill = () => {}; setImmediate(() => c.emit('exit', 0, null)); return c; } });
  Object.assign(process.env, { CROSSWALK_WORKER_KEY: 'dummy', MUSE_WORKER_CONFIG_DIR: home });
  try {
    await check(0); await check(3);
    assert.equal(runs, 0);
    access = true; await check(6);
    assert.equal(runs, 1, 'starts on the first check after access is fixed');
  } finally { delete process.env.CROSSWALK_WORKER_KEY; delete process.env.MUSE_WORKER_CONFIG_DIR; }
});
