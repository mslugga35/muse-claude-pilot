// Trust roots and ACL rules (findings H1, M2, M4, M5). Read-only against the real system: Get-Acl on temp files, SID
// lookups of existing accounts. Nothing here changes an ACL, an account or a task.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { keyFileProblems, parseAllowedSigners, allowedSignersProblems, aclProblems, employerDenyProblems, readAcl, runAclPlan, runRevokePlan, icaclsArgs, SID } from '../trust.js';
import { tmpDir, IS_WIN, JOB_SID } from '../testkit/helpers.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const K = (c) => `AAAAC3NzaC1lZDI1NTE5AAAAI${c.repeat(43)}`;
const line = (p, ns, k) => `${p} namespaces="${ns}" ssh-ed25519 ${k}`;
const OWN = 'museops-job,museops-release,museops-credential'; const REV = 'museops-review,museops-author';

test('H1: allowed_signers: one owner, reviewer-* only, namespaces per role, one key = one principal', () => {
  const ok = [line('museops-owner', OWN, K('A')), line('reviewer-pc1', REV, K('B')), line('reviewer-pc2', REV, K('C'))];
  assert.deepEqual(allowedSignersProblems(parseAllowedSigners(ok.join('\n'))), []);
  const bad = (lines) => allowedSignersProblems(parseAllowedSigners(lines.join('\n'))).join(' | ');
  assert.match(bad([ok[1], ok[2]]), /exactly one museops-owner/);
  assert.match(bad([...ok, line('reviewer-pc3', REV, K('B'))]), /one key is listed for both reviewer-pc1 and reviewer-pc3/);
  assert.match(bad([ok[0], line('reviewer-pc1', REV, K('A')), ok[2]]), /one key is listed for both museops-owner and reviewer-pc1/);
  assert.match(bad([...ok, line('Muse', REV, K('D'))]), /unknown principal Muse/);
  assert.match(bad([ok[0], line('reviewer-pc1', 'museops-job', K('B')), ok[2]]), /reviewer-pc1: namespaces/);
  assert.match(bad([line('museops-owner', 'museops-review', K('A')), ok[1], ok[2]]), /museops-owner: namespaces/);
  assert.match(bad([...ok, line('reviewer-pc1', REV, K('E'))]), /listed twice/);
  assert.throws(() => parseAllowedSigners(`reviewer-pc1 ssh-ed25519 ${K('B')}`), /namespaces/, 'a key line without namespaces= could sign as anything');
});

test('H1: trust-file ACL rule: admin/SYSTEM owned and not writable by anyone else', () => {
  const safe = { owner: SID.ADMINS, rules: [{ sid: SID.ADMINS, type: 'Allow', rights: 2032127 }, { sid: SID.SYSTEM, type: 'Allow', rights: 2032127 }, { sid: 'S-1-5-11', type: 'Allow', rights: 1179817 }] };
  assert.deepEqual(aclProblems(safe), []);
  assert.match(aclProblems({ ...safe, owner: 'S-1-5-21-1-2-3-1001' }).join(), /owned by/);
  assert.match(aclProblems({ ...safe, rules: [...safe.rules, { sid: 'S-1-5-21-1-2-3-1001', type: 'Allow', rights: 0x116 }] }).join(), /can write it/);
  assert.match(aclProblems({ ...safe, rules: [...safe.rules, { sid: 'S-1-5-11', type: 'Allow', rights: 0x40000 }] }).join(), /can write it/, 'WRITE_DAC counts as write');
  assert.deepEqual(aclProblems({ ...safe, rules: [...safe.rules, { sid: 'S-1-5-21-1-2-3-1001', type: 'Deny', rights: 2032127 }] }), []);
  assert.match(aclProblems(null).join(), /unreadable/);
});

test('H1: the real ACL of a file an agent created fails the trust check (the check is not vacuous)', { skip: !IS_WIN && 'Windows' }, () => {
  const d = tmpDir('acl'); const f = path.join(d, 'allowed_signers'); fs.writeFileSync(f, 'x');
  const acl = readAcl(f);
  assert.ok(acl && acl.rules.length, 'Get-Acl answered');
  assert.ok(aclProblems(acl).length > 0, JSON.stringify(acl));
  fs.rmSync(d, { recursive: true, force: true });
});

test('M5: employer folders need an inherited DENY for the job account; the real ACL of a plain folder fails', { skip: !IS_WIN && 'Windows' }, () => {
  const ok = { owner: SID.ADMINS, rules: [{ sid: JOB_SID, type: 'Deny', rights: 2032127, inherit: 'ContainerInherit, ObjectInherit' }] };
  assert.deepEqual(employerDenyProblems(ok, JOB_SID), []);
  assert.match(employerDenyProblems({ ...ok, rules: [{ ...ok.rules[0], inherit: 'None' }] }, JOB_SID).join(), /no inherited DENY/);
  assert.match(employerDenyProblems({ ...ok, rules: [{ ...ok.rules[0], type: 'Allow' }] }, JOB_SID).join(), /no inherited DENY/);
  assert.match(employerDenyProblems({ ...ok, rules: [{ ...ok.rules[0], sid: 'S-1-5-21-9-9-9-9' }] }, JOB_SID).join(), /no inherited DENY/);
  const d = tmpDir('SharePoint');
  assert.match(employerDenyProblems(readAcl(d), JOB_SID).join(), /no inherited DENY/);
  fs.rmSync(d, { recursive: true, force: true });
});

test('M2: per-run ACL plan: the job account gets this run only (steps read, work modify); SYSTEM runs grant it nothing', () => {
  const runDir = 'C:\\PD\\runs\\req-1-a1';
  const plan = runAclPlan({ runDir, runAs: 'job', jobSid: JOB_SID });
  assert.ok(plan.every((e) => e.path.startsWith(runDir)));
  const g = Object.fromEntries(plan.map((e) => [path.basename(e.path), e.grants.filter((x) => x.includes(JOB_SID))]));
  const folder = `*${JOB_SID}:(RD,RA,REA,X,RC,S,WD,AD)`; const kids = `*${JOB_SID}:(OI)(CI)(IO)M`;
  assert.deepEqual(g, { 'req-1-a1': [`*${JOB_SID}:(RX)`], steps: [`*${JOB_SID}:(OI)(CI)RX`], work: [folder, kids], secret: [folder, kids] }, 'C8: the job can never delete or relink work/ itself');
  assert.ok(plan.every((e) => e.grants.some((x) => x.startsWith(`*${SID.ADMINS}`)) && icaclsArgs(e).includes('/inheritance:r')));
  assert.ok(runAclPlan({ runDir, runAs: 'system', jobSid: JOB_SID }).every((e) => !e.grants.some((x) => x.includes(JOB_SID))));
  assert.deepEqual(runRevokePlan({ runDir, jobSid: JOB_SID }).map(icaclsArgs), [[runDir, '/remove:g', `*${JOB_SID}`, '/Q'], [path.join(runDir, 'steps'), '/remove:g', `*${JOB_SID}`, '/Q']], 'no /T: nothing below is followed');
});

test('M4: a task principal matches only by exact SID (steptask.ps1 Test-ExactPrincipal)', { skip: !IS_WIN && 'Windows' }, () => {
  const lib = path.join(HERE, '..', 'steptask.ps1');
  const me = spawnSync('powershell.exe', ['-NoProfile', '-Command', '[Security.Principal.WindowsIdentity]::GetCurrent().User.Value'], { encoding: 'utf8' }).stdout.trim();
  const cases = [
    [`$env:USERDOMAIN + '\\' + $env:USERNAME`, me, true],
    ["'SYSTEM'", 'S-1-5-18', true],
    ["'NT AUTHORITY\\SYSTEM'", 'S-1-5-18', true],
    ["'S-1-5-18'", me, false],
    [`$env:USERDOMAIN + '\\' + $env:USERNAME`, 'S-1-5-18', false],
    ["'*'", me, false],
    ["$env:USERNAME.Substring(0, 3) + '*'", me, false],
    ["'museops-pc2'", JOB_SID, false],
    ["'museops-maint-pc2'", JOB_SID, false],
    ["''", me, false],
  ];
  const script = `. '${lib}'; ${cases.map(([u, s]) => `[string](Test-ExactPrincipal (${u}) '${s}')`).join('; ')}`;
  const out = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { encoding: 'utf8' });
  assert.deepEqual(out.stdout.trim().split(/\r?\n/).map((x) => x.trim()), cases.map((c) => String(c[2]).replace(/^./, (x) => x.toUpperCase())), out.stderr);
});

test('PowerShell files parse (setup, steptask, verifier CLI)', { skip: !IS_WIN && 'Windows' }, () => {
  const dir = path.join(HERE, '..');
  for (const f of ['setup-runner.ps1', 'steptask.ps1', 'verify-statement-cli.ps1', 'verify-statement.ps1', 'secrets.ps1']) {
    const ps = `$e=$null; [void][Management.Automation.Language.Parser]::ParseFile('${path.join(dir, f)}', [ref]$null, [ref]$e); $e.Count`;
    assert.equal(spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8' }).stdout.trim(), '0', f);
  }
});

test('H1: the production host refuses to run when its trust files are writable by an agent (fail closed)', { skip: !IS_WIN && 'Windows' }, async () => {
  const { productionDeps } = await import('../production.js');
  const d = tmpDir('prod'); const pol = path.join(d, 'policy.json');
  const dirs = { secure: path.join(d, 's'), runs: path.join(d, 'r'), inbox: path.join(d, 'i'), outbox: path.join(d, 'o') };
  fs.writeFileSync(path.join(d, 'allowed_signers'), `${line('museops-owner', OWN, K('A'))}\n${line('reviewer-pc1', REV, K('B'))}\n`);
  fs.writeFileSync(pol, JSON.stringify({ schema: 'museops.runner-policy/2', machine: 'PC2', reviewers_required: 1, allowed_repos: ['mslugga35/muse-claude-pilot'], secrets: {}, retry: {}, max_attempts: 2, interpreters: {}, dirs, allowed_signers: path.join(d, 'allowed_signers'), job_user: 'PC\\museops-job-pc2', job_sid: JOB_SID, node: process.execPath, secret_store: path.join(d, 's'), employer_roots: [], post_check: { drift_script: path.join(d, 'drift.mjs'), drift_sha256: 'a'.repeat(64), settings_files: [path.join(d, 'cfg.json')], protected_files: [path.join(d, 'pin.json')], profile: d } }));
  const r = productionDeps(pol);
  assert.equal(r.ok, false); assert.match(r.reason, /policy\.json: owned by|policy\.json: .* can write it/);
  fs.writeFileSync(pol, JSON.stringify({ schema: 'museops.runner-policy/2', machine: 'PC2', reviewers_required: 0 }));
  assert.match(productionDeps(pol).reason, /reviewers_required/);
  fs.rmSync(d, { recursive: true, force: true });
});

test('key protection: a signing key must be owned by its identity and readable by nobody else (fail closed)', { skip: !IS_WIN && 'Windows' }, () => {
  const me = spawnSync('powershell.exe', ['-NoProfile', '-Command', '[Security.Principal.WindowsIdentity]::GetCurrent().User.Value'], { encoding: 'utf8' }).stdout.trim();
  const own = { sid: me, type: 'Allow', rights: 2032127 };
  assert.deepEqual(keyFileProblems({ owner: me, rules: [own] }, me), [], 'owner-only');
  assert.match(keyFileProblems({ owner: me, rules: [own, { sid: SID.SYSTEM, type: 'Allow', rights: 2032127 }] }, me).join(), /S-1-5-18 can access it/, 'N5: SYSTEM refused, no exception (the runner signs nothing)');
  assert.match(keyFileProblems({ owner: me, rules: [own, { sid: SID.SYSTEM, type: 'Allow', rights: 2032127 }] }, me, 'runner key', { runnerKey: true }).join(), /S-1-5-18/, 'the old runner-key exception is gone');
  assert.match(keyFileProblems({ owner: me, rules: [own, { sid: 'S-1-5-21-1-2-3-1001', type: 'Allow', rights: 1179817 }] }, me).join(), /can access it/, 'another agent account');
  assert.match(keyFileProblems({ owner: me, rules: [{ sid: me, type: 'Allow', rights: 2032127 }, { sid: SID.ADMINS, type: 'Allow', rights: 1179817 }] }, me).join(), /S-1-5-32-544 can access it/);
  assert.match(keyFileProblems({ owner: SID.ADMINS, rules: [] }, me).join(), /not by its identity/);
  const d = tmpDir('key'); const f = path.join(d, 'reviewer-pc2'); fs.writeFileSync(f, 'not a real key');
  const r = spawnSync(process.execPath, [path.join(HERE, '..', 'trust.js'), '--check-key', f], { encoding: 'utf8' });
  assert.equal(r.status, 3, r.stdout); assert.match(r.stdout, /UNSAFE/); // a default temp-file ACL also lets Administrators in
  fs.rmSync(d, { recursive: true, force: true });
});
