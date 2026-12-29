// The privileged side's own approval check. The JEA module (Windows) and maint-op (Linux) run this from their admin-only
// install, against a bundle they have already copied into admin-only staging, with their OWN read-only board key. They never
// trust the broker's verdict: a compromised broker can hand them anything, and this check still has to pass.
//   node gate-cli.js verify  --bundle <staged.json> --policy <policy.json> --op <Name> --hash <sha256>
//   node gate-cli.js prepare --bundle <staged.json> --policy <policy.json> --hash <sha256> --out <runDir>
//        (script jobs: the same check for op Start-ApprovedJob, then the approved scripts are fetched, hash-checked,
//         employer-scanned and written into <runDir>\steps with <runDir>\spec.json for job-host.js)
//   node gate-cli.js scan --file <path>      (employer check of a fetched file; exit 0 = clean)
// Prints one JSON line { ok, state, reason, hash, cls, params | secrets }. Exit 0 only when ok.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseJson, manifestHash, isHash } from './canon.js';
import { checkJob } from './gate.js';
import { mentionsEmployer } from '../pc2-worker/isolation.js';
import { strictText } from './runner.js';

export const SCRIPT_OP = 'Start-ApprovedJob';

export async function verifyBundle({ bundleText, policy, op, hash, getTask, readVerdictFile, now = new Date() }) {
  if (!isHash(hash)) return { ok: false, state: 'refused', reason: 'bad hash argument' };
  let b;
  try { b = parseJson(bundleText); } catch (e) { return { ok: false, state: 'refused', reason: `bundle is not strict JSON (${String(e.message).slice(0, 80)})` }; }
  if (!b || typeof b !== 'object' || !b.manifest || typeof b.manifest !== 'object') return { ok: false, state: 'refused', reason: 'bundle has no manifest' };
  let h;
  try { h = manifestHash(b.manifest); } catch { return { ok: false, state: 'refused', reason: 'manifest not hashable' }; }
  if (h !== hash) return { ok: false, state: 'refused', reason: 'bundle manifest does not match the requested hash (tampered)' };
  const wanted = op === SCRIPT_OP ? b.manifest.kind === 'script' : b.manifest.kind === 'operation' && b.manifest.operation?.name === op;
  if (!wanted) return { ok: false, state: 'refused', reason: `manifest is not for ${op}` };
  const g = await checkJob({ manifest: b.manifest, record: b.approval || null, policy, now, getTask, readVerdictFile });
  return { ok: g.ok, state: g.ok ? 'ready' : g.state, reason: g.reason || 'approved', hash, cls: g.cls, agents: g.agents, owner: g.owner, params: g.ok && b.manifest.kind === 'operation' ? b.manifest.operation.params : undefined, id: b.manifest.id, manifest: g.ok ? b.manifest : undefined };
}

/** Verified script job -> <runDir>\steps + spec.json. Returns the verify result plus the secret names the job needs. */
export async function prepareRun({ verified, outDir, fetchRepo, interp, attempt = 1, recover = false }) {
  const { materialize } = await import('./runner.js');
  const m = verified.manifest;
  const { files } = await materialize(m, outDir, fetchRepo); // writes <outDir>\steps\<name>.<ext>, employer-scans the bytes
  fs.writeFileSync(path.join(outDir, 'spec.json'), JSON.stringify({ manifest: m, hash: verified.hash, files, interp, attempt, recover }));
  return { ok: true, state: 'prepared', hash: verified.hash, id: m.id, secrets: m.secrets || [], max_attempts: m.retry_on_interrupt ? (m.max_attempts || 2) : 1 };
}

async function main(argv) {
  const arg = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  if (argv[0] === 'scan') {
    let text;
    try { text = strictText(fs.readFileSync(arg('--file'))); } catch (e) { console.log(JSON.stringify({ ok: false, reason: e.message })); return 3; }
    const hit = mentionsEmployer(text);
    console.log(JSON.stringify({ ok: !hit, reason: hit ? 'employer-isolated: the file names employer / job-search resources' : 'clean' }));
    return hit ? 3 : 0;
  }
  if (argv[0] !== 'verify' && argv[0] !== 'prepare') { console.log(JSON.stringify({ ok: false, reason: 'usage' })); return 2; }
  const policy = parseJson(fs.readFileSync(arg('--policy')));
  const { MaintBoard } = await import('./board.js');
  const { dpapiSecrets, fileSecrets, fetchRepoFile } = await import('./broker.js');
  const { defaultInterpreters } = await import('./runner.js');
  const secrets = policy.secret_store_type === 'files' ? fileSecrets(policy.system_secret_store) : dpapiSecrets({ store: policy.system_secret_store });
  const { MAINT_BOARD_READ_KEY: key } = await secrets(['MAINT_BOARD_READ_KEY']);
  const board = new MaintBoard({ key, agent: `Maintenance Endpoint (${policy.machine})`, crosswalk: policy.crosswalk });
  await board.connect();
  const op = argv[0] === 'prepare' ? SCRIPT_OP : arg('--op');
  const r = await verifyBundle({
    bundleText: fs.readFileSync(arg('--bundle')), policy, op, hash: arg('--hash'),
    getTask: (id) => board.getTask(id), readVerdictFile: async (n) => fs.readFileSync(path.join(policy.verdict_dir, path.basename(n))),
  });
  if (!r.ok || argv[0] === 'verify') { delete r.manifest; console.log(JSON.stringify(r)); return r.ok ? 0 : 3; }
  try {
    const attempt = Number.parseInt(arg('--attempt') || '1', 10);
    const p = await prepareRun({ verified: r, outDir: arg('--out'), fetchRepo: (a, b, c) => fetchRepoFile(a, b, c), interp: { ...defaultInterpreters(), ...(policy.interpreters || {}) }, attempt: Number.isSafeInteger(attempt) && attempt > 0 && attempt < 10 ? attempt : 1, recover: argv.includes('--recover') });
    console.log(JSON.stringify(p)); return 0;
  } catch (e) { console.log(JSON.stringify({ ok: false, state: 'failed', reason: `prepare: ${String(e.message).slice(0, 200)}; nothing ran`, hash: r.hash })); return 3; }
}
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main(process.argv.slice(2)).then((c) => { process.exitCode = c; }, (e) => { console.log(JSON.stringify({ ok: false, state: 'refused', reason: `gate error: ${String(e.message).slice(0, 160)}` })); process.exitCode = 3; });
}
