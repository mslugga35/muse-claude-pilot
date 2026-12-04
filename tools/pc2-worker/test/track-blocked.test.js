import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { trackBlocked } from '../worker.js';

test('trackBlocked: a changed reason makes a new entry (new since); an unchanged one keeps since and refreshes failures', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-'));
  const t1 = new Date('2026-12-03T10:00:00Z'); const t2 = new Date('2026-12-03T11:00:00Z');
  let s = trackBlocked({}, { a1: { failures: 3 } }, t1, home);
  s = trackBlocked(s, { a1: { failures: 4 } }, t2, home);
  assert.deepEqual(s.blocked.a1, { since: t1.toISOString(), failures: 4, reason: undefined });
  s = trackBlocked(s, { a1: { failures: 0, reason: 'RUNS_PER_DAY' } }, t2, home);
  assert.deepEqual(s.blocked.a1, { since: t2.toISOString(), failures: 0, reason: 'RUNS_PER_DAY' });
});
