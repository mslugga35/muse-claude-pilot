// Approval gate: missing, mismatched or insufficient approval -> refuse. Independence, owner tap, signatures, employer guard.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { checkJob } from '../gate.js';
import { manifestHash, ownerOption, signedStatement, canonicalJson } from '../canon.js';
import { manifestErrors, effectiveClass } from '../manifest.js';
import { NOW, policy, scriptManifest, opManifest, FakeBoard, codexVerdict, verdictReader, record, tmpDir } from '../testkit/helpers.js';

const vdir = tmpDir('verdicts');
const run = (m, rec, b, pol = policy()) => checkJob({ manifest: m, record: rec, policy: pol, now: NOW, getTask: b.getTask, readVerdictFile: verdictReader(vdir) });

test('routine job with two independent agent approvals is ready', async () => {
  const b = new FakeBoard(); const m = scriptManifest(); const h = manifestHash(m);
  const r = await run(m, record(h, [b.agentApproval(h), codexVerdict(vdir, h)]), b);
  assert.equal(r.state, 'ready', r.reason); assert.deepEqual(r.agents.sort(), ['Codex', 'PC1']); assert.equal(r.cls, 'routine');
});

test('missing approval record -> pending, never ready', async () => {
  const r = await run(scriptManifest(), null, new FakeBoard());
  assert.equal(r.ok, false); assert.equal(r.state, 'pending-approval'); assert.match(r.reason, /no approval record/);
});

test('record for another hash, and a tampered manifest, are refused', async () => {
  const b = new FakeBoard(); const m = scriptManifest(); const h = manifestHash(m);
  const rec = record(h, [b.agentApproval(h), codexVerdict(vdir, h)]);
  const tampered = { ...m, description: 'demo ' };
  const r = await run(tampered, rec, b);
  assert.equal(r.ok, false); assert.match(r.reason, /does not name this exact manifest hash/);
  const r2 = await run(tampered, { ...rec, manifest_sha256: manifestHash(tampered) }, b); // record retargeted, approvals still for h
  assert.equal(r2.ok, false); assert.match(r2.reason, /needs 2 independent agent approvals, has 0/);
});

test('one approval, or two from the same identity, is not enough', async () => {
  const b = new FakeBoard(); const m = scriptManifest(); const h = manifestHash(m);
  assert.equal((await run(m, record(h, [b.agentApproval(h)]), b)).ok, false);
  const r = await run(m, record(h, [b.agentApproval(h), b.agentApproval(h, 'Claude Code PC1 session 99999999 (interactive)')]), b);
  assert.equal(r.ok, false); assert.match(r.reason, /has 1/);
});

test('the author can never approve its own job', async () => {
  const b = new FakeBoard(); const m = scriptManifest({ author: 'PC1' }); const h = manifestHash(m);
  const r = await run(m, record(h, [b.agentApproval(h), codexVerdict(vdir, h)]), b);
  assert.equal(r.ok, false); assert.match(r.reason, /author \(PC1\) cannot approve/);
});

test('untrusted label, wrong hash in note, open/failed/stale tasks do not count', async () => {
  const b = new FakeBoard(); const m = scriptManifest(); const h = manifestHash(m); const other = 'f'.repeat(64);
  const cases = [
    b.agentApproval(h, 'Some Bot (agent)'),
    b.agentApproval(h, undefined, { done_note: `APPROVE ${other}` }),
    b.agentApproval(h, undefined, { done_note: `LGTM APPROVE ${h}` }),
    b.agentApproval(h, undefined, { status: 'open' }),
    b.agentApproval(h, undefined, { failed: true }),
    b.agentApproval(h, undefined, { done_at: '2026-11-01T00:00:00Z' }),
    b.agentApproval(h, undefined, { crosswalk: 'other' }),
    b.agentApproval(h, undefined, { verdict: 'changes' }),
    { type: 'mystery' },
  ];
  const r = await run(m, record(h, [codexVerdict(vdir, h), ...cases]), b);
  assert.equal(r.ok, false); assert.match(r.reason, /has 1/);
  assert.match(r.reason, /untrusted label/); assert.match(r.reason, /does not start with "APPROVE/); assert.match(r.reason, /not closed as done/);
  assert.match(r.reason, /too long ago/); assert.match(r.reason, /wrong board/); assert.match(r.reason, /verdict changes/); assert.match(r.reason, /unknown approval type/);
  const r2 = await run(m, record(h, [codexVerdict(vdir, h), { type: 'board-task', task: 'zzzzzz' }, { type: 'board-task', task: '../x' }]), b);
  assert.match(r2.reason, /not found/); assert.match(r2.reason, /bad task id/);
  const many = Array.from({ length: 10 }, () => ({ type: 'mystery' }));
  assert.equal((await run(m, record(h, [...many, codexVerdict(vdir, h), b.agentApproval(h)]), b)).ok, false, 'only the first 10 entries are read');
});

test('verdict file: content hash, manifest binding and unconditional APPROVE are all required', async () => {
  const b = new FakeBoard(); const m = scriptManifest(); const h = manifestHash(m);
  const bad = [
    { ...codexVerdict(vdir, h), sha256: '0'.repeat(64) },
    codexVerdict(vdir, h, { position: 'APPROVE WITH FIXES' }),
    codexVerdict(vdir, 'a'.repeat(64)),
    codexVerdict(vdir, h, { agent: 'Gemini' }),
    { type: 'verdict-file', path: '../../etc/passwd.json', sha256: '0'.repeat(64) },
  ];
  const r = await run(m, record(h, [b.agentApproval(h), ...bad]), b);
  assert.equal(r.ok, false);
  assert.match(r.reason, /content hash differs/); assert.match(r.reason, /position is APPROVE WITH FIXES/); assert.match(r.reason, /reviewed a different manifest/);
  assert.match(r.reason, /not a trusted verdict agent/); assert.match(r.reason, /plain file name/);
});

const restart = () => opManifest('Restart-WorkerTask', { task: 'MuseOps-PC2Worker' });

test('privileged operation: two agents are not enough without the owner tap', async () => {
  const b = new FakeBoard(); const m = restart(); const h = manifestHash(m);
  const r = await run(m, record(h, [b.agentApproval(h), codexVerdict(vdir, h)]), b);
  assert.equal(r.ok, false); assert.match(r.reason, /needs the owner's approval/); assert.equal(r.cls, 'privileged');
  const r2 = await run(m, record(h, [b.agentApproval(h), codexVerdict(vdir, h), b.ownerTap(h)]), b);
  assert.equal(r2.state, 'ready', r2.reason); assert.equal(r2.owner, true);
});

test('owner tap must be the owner\'s own tap of the exact option on an owner task showing the full hash', async () => {
  const b = new FakeBoard(); const m = restart(); const h = manifestHash(m);
  const agents = [b.agentApproval(h), codexVerdict(vdir, h)];
  const forged = [
    b.ownerTap(h, { done_via: 'Claude Code PC2 session 1a2b3c4d (interactive)' }), // an agent closed it
    b.ownerTap(h, { done_note: 'Approve' }),
    b.ownerTap(h, { done_note: ownerOption('b'.repeat(64)) }),
    b.ownerTap(h, { for: 'Claude Code PC1' }),
    b.ownerTap(h, { details: 'approve the job' }),
  ];
  for (const f of forged) {
    const r = await run(m, record(h, [...agents, f]), b);
    assert.equal(r.ok, false, JSON.stringify(b.tasks[f.task]));
  }
  // An owner task does not count as an agent approval either.
  const r = await run(scriptManifest(), record(manifestHash(scriptManifest()), [b.ownerTap(manifestHash(scriptManifest())), codexVerdict(vdir, manifestHash(scriptManifest()))]), b);
  assert.equal(r.ok, false);
});

test('owner signature (ed25519, pinned key) and proof modes', async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pem = publicKey.export({ type: 'spki', format: 'pem' });
  const b = new FakeBoard(); const m = restart(); const h = manifestHash(m);
  const sig = { type: 'owner-signature', key_id: 'owner-1', signature: crypto.sign(null, signedStatement(h), privateKey).toString('base64') };
  const agents = [b.agentApproval(h), codexVerdict(vdir, h)];
  const pol = (proof) => policy({ owner: { via: ['crosswalk.to/me'], proof, keys: { 'owner-1': pem } } });
  assert.equal((await run(m, record(h, [...agents, sig]), b, pol('signature'))).ok, true);
  assert.equal((await run(m, record(h, [...agents, b.ownerTap(h)]), b, pol('signature'))).ok, false, 'signature mode: a tap alone is not enough');
  assert.equal((await run(m, record(h, [...agents, sig, b.ownerTap(h)]), b, pol('both'))).ok, true);
  assert.equal((await run(m, record(h, [...agents, sig]), b, pol('both'))).ok, false);
  const other = crypto.sign(null, signedStatement('c'.repeat(64)), privateKey).toString('base64');
  assert.equal((await run(m, record(h, [...agents, { ...sig, signature: other }]), b, pol('signature'))).ok, false);
  assert.equal((await run(m, record(h, [...agents, { ...sig, key_id: 'nope' }]), b, pol('signature'))).ok, false);
});

test('employer isolation: any employer name in the manifest is refused before approvals are even read', async () => {
  const b = new FakeBoard();
  for (const m of [scriptManifest({ description: 'update the SharePoint list' }), scriptManifest({ steps: { run: { interpreter: 'powershell', source: { inline: 'Get-ChildItem C:\\Users\\x\\Formgen' } } } }),
    scriptManifest({ steps: { run: { interpreter: 'node', source: { inline: '1' }, cwd: 'C:\\work\\wjg-forms' } } })]) {
    const h = manifestHash(m);
    const r = await run(m, record(h, [b.agentApproval(h), codexVerdict(vdir, h)]), b);
    assert.equal(r.state, 'refused'); assert.match(r.reason, /employer-isolated/);
  }
  assert.equal(b.reads, 0, 'refused before any board read');
});

test('expired, other machine, undeclared or reserved secrets, unlisted repo', async () => {
  const b = new FakeBoard();
  assert.equal((await run(scriptManifest({ expires: '2026-12-01T00:00:00Z' }), null, b)).state, 'refused');
  assert.equal((await run(scriptManifest({ machines: ['PC1'] }), null, b)).state, 'other-machine');
  assert.match((await run(scriptManifest({ secrets: ['NOPE'] }), null, b)).reason, /not declared/);
  assert.match((await run(scriptManifest({ secrets: ['MAINT_BOARD_READ_KEY'] }), null, b, policy({ secrets: { MAINT_BOARD_READ_KEY: { min_class: 'routine' } } }))).reason, /not declared/);
  const repo = scriptManifest({ steps: { run: { interpreter: 'node', source: { repo: 'mslugga35/other-repo', commit: 'a'.repeat(40), path: 'x.mjs', sha256: 'b'.repeat(64) } } } });
  assert.match((await run(repo, null, b)).reason, /not in the policy's allowed_repos/);
});

test('effective class: secrets, privilege and unlisted interpreters raise it', () => {
  const p = policy({ trusted_interpreters: ['C:\\Ruby\\bin\\ruby.exe'] });
  assert.equal(effectiveClass(scriptManifest({ secrets: ['DEMO_TOKEN'] }), p), 'routine');
  assert.equal(effectiveClass(scriptManifest({ secrets: ['SENSITIVE_KEY'] }), p), 'credential');
  const exec = (ip) => scriptManifest({ steps: { run: { interpreter: 'exec', interpreter_path: ip, source: { inline: 'puts 1' } } } });
  assert.equal(effectiveClass(exec('C:\\Ruby\\bin\\ruby.exe'), p), 'routine');
  assert.equal(effectiveClass(exec('C:\\Tools\\other.exe'), p), 'privileged');
  assert.equal(effectiveClass(opManifest('Install-WorkerRelease', {}, { risk_class: 'routine' }), p), 'updater');
});

test('schema: strict keys, script = user only, worker reserved, integers only, full SHAs', () => {
  assert.deepEqual(manifestErrors(scriptManifest()), []);
  assert.ok(manifestErrors({ ...scriptManifest(), extra: 1 }).length);
  assert.ok(manifestErrors(scriptManifest({ privilege: 'system' })).some((e) => /privilege user only/.test(e)));
  assert.ok(manifestErrors(scriptManifest({ privilege: 'worker' })).some((e) => /reserved/.test(e)));
  assert.ok(manifestErrors(scriptManifest({ timeout_sec: 1.5 })).length);
  assert.ok(manifestErrors(scriptManifest({ steps: { run: { interpreter: 'node', source: { repo: 'mslugga35/muse-claude-pilot', commit: 'abc1234', path: 'x.mjs', sha256: 'b'.repeat(64) } } } })).some((e) => /40-hex/.test(e)));
  assert.ok(manifestErrors(scriptManifest({ steps: { run: { interpreter: 'node', source: { repo: 'mslugga35/muse-claude-pilot', commit: 'a'.repeat(40), path: '../x.mjs', sha256: 'b'.repeat(64) } } } })).length);
  assert.ok(manifestErrors(scriptManifest({ steps: { run: { interpreter: 'node', source: { repo: 'mslugga35/muse-claude-pilot', commit: 'a'.repeat(40), path: '.github/workflows/x.yml', sha256: 'b'.repeat(64) } } } })).length);
  assert.ok(manifestErrors(opManifest('Format-Disk', {})).length, 'only named operations');
  assert.ok(manifestErrors(opManifest('Restart-WorkerTask', { task: 'SomethingElse' })).length);
  assert.ok(manifestErrors(opManifest('Install-WorkerRelease', { repo: 'mslugga35/muse-claude-pilot', commit: 'a'.repeat(40), machine: 'PC2', installer: 'tools/pc2-worker/install-safe.ps1', lists: 'installed', files: { 'tools/pc2-worker/../../x.ps1': 'a'.repeat(64) } })).length);
  assert.throws(() => canonicalJson({ a: 0.5 }));
});

test('canonical hash ignores key order and whitespace', () => {
  const m = scriptManifest();
  const shuffled = JSON.parse(JSON.stringify(Object.fromEntries(Object.entries(m).reverse())));
  assert.equal(manifestHash(m), manifestHash(shuffled));
  assert.equal(ownerOption(manifestHash(m)).length, 40);
});
