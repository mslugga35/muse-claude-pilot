// Test stand-in for gate-cli.js: the SAME verifyBundle() / prepareRun() / employer scan, but board tasks come from FAKE_TASKS
// (a JSON file) and repo files from FAKE_GITHUB (<dir>/<commit>/<path>), so the privileged side's own re-check is exercised
// without network or keys.
import fs from 'node:fs';
import path from 'node:path';
import { verifyBundle, prepareRun, SCRIPT_OP } from '../gate-cli.js';
import { mentionsEmployer } from '../../pc2-worker/isolation.js';
import { defaultInterpreters } from '../runner.js';

const argv = process.argv.slice(2);
const arg = (n) => argv[argv.indexOf(n) + 1];
if (argv[0] === 'scan') {
  const hit = mentionsEmployer(fs.readFileSync(arg('--file'), 'utf8'));
  console.log(JSON.stringify({ ok: !hit }));
  process.exit(hit ? 3 : 0);
}
const policy = JSON.parse(fs.readFileSync(arg('--policy'), 'utf8').replace(/^﻿/, ''));
const tasks = JSON.parse(fs.readFileSync(process.env.FAKE_TASKS, 'utf8'));
const r = await verifyBundle({
  bundleText: fs.readFileSync(arg('--bundle')), policy, op: argv[0] === 'prepare' ? SCRIPT_OP : arg('--op'), hash: arg('--hash'),
  getTask: async (id) => tasks[id] || null, readVerdictFile: async (n) => fs.readFileSync(path.join(policy.verdict_dir, path.basename(n))),
  now: new Date('2026-12-11T12:00:00Z'),
});
if (argv[0] === 'prepare' && r.ok) {
  try {
    const fetchRepo = async (repo, commit, file) => fs.readFileSync(path.join(process.env.FAKE_GITHUB, commit, ...file.split('/')));
    console.log(JSON.stringify(await prepareRun({ verified: r, outDir: arg('--out'), fetchRepo, interp: defaultInterpreters(), attempt: Number.parseInt(arg('--attempt') || '1', 10), recover: argv.includes('--recover') })));
    process.exitCode = 0;
  } catch (e) { console.log(JSON.stringify({ ok: false, state: 'failed', reason: `prepare: ${e.message}` })); process.exitCode = 3; }
} else {
  delete r.manifest;
  console.log(JSON.stringify(r));
  process.exitCode = r.ok ? 0 : 3;
}
