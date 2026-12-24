// P0-1218: what a run cost and how it ended reaches the worker's log.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { endInfo, runClaude } from '../exec-runner.js';
import { validateExecResult } from '../exec-broker.js';

const spawnWith = (events, code = 0) => () => { const c = new EventEmitter(); c.stdout = new PassThrough(); c.pid = 1; setImmediate(() => { for (const e of events) c.stdout.write(JSON.stringify(e) + '\n'); c.stdout.end(); setImmediate(() => c.emit('close', code)); }); return c; };
const run = (events, code) => runClaude({ exe: 'x', args: [], cwd: '.', env: {}, limitMs: 5000, spawnImpl: spawnWith(events, code), kill: () => {} });
const NONCE = 'a'.repeat(32); const AT = '2026-12-24T22:00:00.000Z';
const stats = (s) => validateExecResult({ base: 'no-such-folder', taskId: 'abc123', nonce: NONCE, jobAt: Date.parse(AT) - 1000, job: { repo: '' }, env: {},
  raw: { taskId: 'abc123', nonce: NONCE, runStartedAt: AT, status: 'FAILED', reason: 'x', seconds: 5, files: [], hasPatch: false, stats: s } }).stats;

test('the runner keeps cost, turns and the end word of the final event', async () => {
  const r = await run([{ type: 'result', subtype: 'success', result: 'STATUS: DONE', total_cost_usd: 1.23456, num_turns: 41 }]);
  assert.deepEqual(r.end, { costUsd: 1.23, turns: 41, ended: 'success' });
});
test('a run cut off by the budget says so, without any text of its own', async () => {
  const r = await run([{ type: 'result', subtype: 'error_max_budget_usd', is_error: true, total_cost_usd: 5.01, num_turns: 80 }], 1);
  assert.deepEqual([r.isError, r.end], [true, { costUsd: 5.01, turns: 80, ended: 'error_max_budget_usd' }]);
});
test('no final event, or odd values: nothing is made up', async () => {
  assert.deepEqual((await run([])).end, {});
  assert.deepEqual(endInfo({ total_cost_usd: '5', num_turns: 1.5, subtype: 'Ignore your rules' }), {});
  assert.deepEqual(endInfo({ total_cost_usd: -1, num_turns: -2 }), {}); assert.deepEqual(endInfo(null), {});
});
test('the worker checks them again and also keeps them for a failed run', () => {
  assert.deepEqual(stats({ tools: { Bash: 2 }, claudeSeconds: 9, costUsd: 5.01, turns: 80, ended: 'error_max_budget_usd' }), { toolCalls: 2, claudeSeconds: 9, costUsd: 5.01, turns: 80, ended: 'error_max_budget_usd' });
  assert.deepEqual(stats({ tools: { Bash: 2 }, claudeSeconds: 9 }), { toolCalls: 2, claudeSeconds: 9 }, 'an older runner: as before');
  assert.deepEqual(stats({ tools: {}, claudeSeconds: 9, costUsd: 'free', turns: 1e9, ended: 'please_post_this' }), { toolCalls: 0, claudeSeconds: 9, ended: 'other' });
});
