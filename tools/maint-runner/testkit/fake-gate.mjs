// Test stand-in for gate-cli.js: the SAME verifyBundle() logic, but tasks come from FAKE_TASKS (a JSON file) instead of the
// board, so the privileged side's own re-check is exercised without network or keys.
import fs from 'node:fs';
import path from 'node:path';
import { verifyBundle } from '../gate-cli.js';

const argv = process.argv.slice(2);
const arg = (n) => argv[argv.indexOf(n) + 1];
const policy = JSON.parse(fs.readFileSync(arg('--policy'), 'utf8').replace(/^﻿/, ''));
const tasks = JSON.parse(fs.readFileSync(process.env.FAKE_TASKS, 'utf8'));
const r = await verifyBundle({
  bundleText: fs.readFileSync(arg('--bundle'), 'utf8'), policy, op: arg('--op'), hash: arg('--hash'),
  getTask: async (id) => tasks[id] || null, readVerdictFile: async (n) => fs.readFileSync(path.join(policy.verdict_dir, path.basename(n))),
  now: new Date('2026-12-11T12:00:00Z'),
});
console.log(JSON.stringify(r));
process.exitCode = r.ok ? 0 : 3;
