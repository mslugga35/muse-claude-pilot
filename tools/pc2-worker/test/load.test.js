import { probed } from '../testkit/billing.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { resolveProfile } from '../lib.js';
import { checkOnce as checkOnceGated, cpuPercent } from '../worker.js';
const checkOnce = probed(checkOnceGated); // billing probe answers "extra usage off" (testkit/billing.mjs)

const GB = 1024 ** 3;
const task = { id: 'a1', title: 't', status: 'open', by: 'you', via: 'Claude', for: 'Claude Code PC1', created_at: '2026-12-04T10:00:00Z' };
function setup() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'load-'));
  fs.writeFileSync(path.join(home, 'worker-prompt.md'), 'x');
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ memoryCheckMs: 5 }));
  let runs = 0; let hang = false;
  const spawnImpl = () => {
    runs += 1; const c = new EventEmitter(); c.pid = 1;
    c.kill = () => setImmediate(() => c.emit('exit', null, 'SIGTERM'));
    if (!hang) setImmediate(() => c.emit('exit', 0, null));
    return c;
  };
  const check = (min, { cpu = 10, mem = () => 8 * GB, stuck = false } = {}) => { hang = stuck; return checkOnce({ home, now: new Date(Date.parse('2026-12-04T17:00:00Z') + min * 60000), env: { CROSSWALK_POLLER_KEY: 'k' },
    readTasks: async () => [task], cleanupImpl: async () => 0, cpuImpl: async () => cpu, freeMemImpl: mem, spawnImpl, profile: resolveProfile('PC1') }); };
  return { home, check, runs: () => runs };
}

test('PC1 starts nothing while the owner needs the CPU or the memory, and no attempt is used up', async () => {
  const s = setup();
  assert.equal((await s.check(0, { cpu: 95 })).outcome, 'CPU_BUSY');
  assert.equal((await s.check(3, { mem: () => 1.5 * GB })).outcome, 'LOW_MEMORY');
  assert.equal(s.runs(), 0);
  assert.equal((await s.check(6)).outcome, 'EXITED_OK');
});

test('a run is stopped when memory gets critical, then resumes without the retry delay', async () => {
  const s = setup();
  let n = 0;
  const r = await s.check(0, { stuck: true, mem: () => { n += 1; return n === 1 ? 8 * GB : 0.3 * GB; } });
  assert.equal(r.outcome, 'STOPPED_LOW_MEMORY');
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.home, 'state.json'), 'utf8')).attempts.a1, undefined);
  assert.notEqual((await s.check(30)).outcome, 'ALL_ATTEMPTED_RECENTLY', 'no 6 h wait (the budget probe may still hold it briefly)');
});

test('one short memory spike does not stop a run', async () => {
  const s = setup();
  let n = 0; let stop;
  const p = s.check(0, { stuck: true, mem: () => { n += 1; if (n === 8) stop = true; return n === 3 ? 0.3 * GB : stop ? 0.3 * GB : 8 * GB; } });
  assert.equal((await p).outcome, 'STOPPED_LOW_MEMORY');
  assert.ok(n >= 9, 'survived the single low reading');
});

test('the CPU reading is a percentage', async () => {
  const c = await cpuPercent(200);
  assert.ok(c >= 0 && c <= 100, String(c));
});
