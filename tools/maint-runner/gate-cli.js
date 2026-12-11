// The privileged side's own approval check. The JEA module (Windows) and maint-op (Linux) run this from their admin-only
// install, against a bundle they have already copied into admin-only staging, with their OWN read-only board key. They never
// trust the broker's verdict: a compromised broker can hand them anything, and this check still has to pass.
//   node gate-cli.js verify --bundle <staged.json> --policy <policy.json> --op <Name> --hash <sha256>
// Prints one JSON line { ok, state, reason, hash, cls, params }. Exit 0 only when ok.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseJson, manifestHash, isHash } from './canon.js';
import { checkJob } from './gate.js';

export async function verifyBundle({ bundleText, policy, op, hash, getTask, readVerdictFile, now = new Date() }) {
  if (!isHash(hash)) return { ok: false, state: 'refused', reason: 'bad hash argument' };
  let b;
  try { b = parseJson(bundleText); } catch { return { ok: false, state: 'refused', reason: 'bundle is not JSON' }; }
  if (!b || typeof b !== 'object' || !b.manifest) return { ok: false, state: 'refused', reason: 'bundle has no manifest' };
  let h;
  try { h = manifestHash(b.manifest); } catch { return { ok: false, state: 'refused', reason: 'manifest not hashable' }; }
  if (h !== hash) return { ok: false, state: 'refused', reason: 'bundle manifest does not match the requested hash (tampered)' };
  if (b.manifest.kind !== 'operation' || b.manifest.operation?.name !== op) return { ok: false, state: 'refused', reason: `manifest is not the ${op} operation` };
  const g = await checkJob({ manifest: b.manifest, record: b.approval || null, policy, now, getTask, readVerdictFile });
  return { ok: g.ok, state: g.ok ? 'ready' : g.state, reason: g.reason || 'approved', hash, cls: g.cls, agents: g.agents, owner: g.owner, params: g.ok ? b.manifest.operation.params : undefined, id: b.manifest.id };
}

async function main(argv) {
  const arg = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  if (argv[0] !== 'verify') { console.log(JSON.stringify({ ok: false, reason: 'usage' })); return 2; }
  const policy = parseJson(fs.readFileSync(arg('--policy'), 'utf8'));
  const { MaintBoard } = await import('./board.js');
  const { dpapiSecrets, fileSecrets } = await import('./broker.js');
  const secrets = policy.secret_store_type === 'files' ? fileSecrets(policy.system_secret_store) : dpapiSecrets({ store: policy.system_secret_store });
  const { MAINT_BOARD_READ_KEY: key } = await secrets(['MAINT_BOARD_READ_KEY']);
  const board = new MaintBoard({ key, agent: `Maintenance Endpoint (${policy.machine})`, crosswalk: policy.crosswalk });
  await board.connect();
  const r = await verifyBundle({
    bundleText: fs.readFileSync(arg('--bundle'), 'utf8'), policy, op: arg('--op'), hash: arg('--hash'),
    getTask: (id) => board.getTask(id), readVerdictFile: async (n) => fs.readFileSync(path.join(policy.verdict_dir, path.basename(n))),
  });
  console.log(JSON.stringify(r));
  return r.ok ? 0 : 3;
}
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main(process.argv.slice(2)).then((c) => { process.exitCode = c; }, (e) => { console.log(JSON.stringify({ ok: false, state: 'refused', reason: `gate error: ${String(e.message).slice(0, 160)}` })); process.exitCode = 3; });
}
