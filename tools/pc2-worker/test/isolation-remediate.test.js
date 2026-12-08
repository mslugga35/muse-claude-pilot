// isolation-remediate.ps1 end to end in a temp tree (test mode: every path under -TestRoot; Guests S-1-5-32-546 stands in
// for the worker and the Codex group). Runs real icacls and real PowerShell; skips only without Windows PowerShell.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const script = join(dirname(fileURLToPath(import.meta.url)), '..', 'isolation-remediate.ps1');
const win = process.platform === 'win32' && spawnSync('powershell', ['-NoProfile', '-Command', 'exit 0']).status === 0;
const skip = win ? false : 'needs Windows PowerShell';
const GUESTS = 'S-1-5-32-546';
// A real account for Windows' own access check (AuthzInitializeContextFromSid needs an account, not a group): the
// built-in Guest (RID 501, disabled), a member of Guests.
const GUEST_USER = win ? spawnSync('powershell', ['-NoProfile', '-Command', "(Get-LocalUser | Where-Object { $_.SID.Value -like '*-501' }).SID.Value"], { encoding: 'utf8' }).stdout.trim() : '';
const run = (args, env = { MUSE_REMEDIATE_TEST: '1' }) => spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Machine', 'PC1', ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
const acl = (p) => spawnSync('icacls', [p], { encoding: 'utf8' }).stdout;
const long = (p) => `\\\\?\\${p}`;

function tree() {
  const root = mkdtempSync(join(tmpdir(), 'remediate-'));
  for (const d of ['secret', 'secret/sub', 'junk', 'cache', 'proj']) mkdirSync(join(root, d), { recursive: true });
  writeFileSync(join(root, 'secret', 'sub', 'k.txt'), 'x');
  writeFileSync(join(root, 'key.pub'), 'ssh-ed25519 AAAA');
  spawnSync('icacls', [join(root, 'key.pub'), '/grant', '*S-1-1-0:(RX)']);
  writeFileSync(long(join(root, 'proj', 'nul')), 'stray output');
  const cfg = {
    machine: "PC1", worker: GUEST_USER, codexGroup: GUESTS, archiveDir: join(root, 'archive'),
    denyWorker: [{ path: join(root, 'junk'), why: 't', kind: 'junk' }],
    denyWorkerFull: [{ path: join(root, 'cache'), why: 't', kind: 'shared-system' }],
    denyCodex: [{ path: join(root, 'secret'), why: 't', kind: 'credentials' }],
    removeEveryone: [{ path: join(root, 'key.pub'), why: 't', kind: 'public-key' }],
    archiveNul: [join(root, 'proj', 'nul')],
  };
  const config = join(root, 'cfg.json'); writeFileSync(config, JSON.stringify(cfg));
  return { root, config };
}

test('plan changes nothing; apply makes exactly the listed changes; rollback restores every ACL and file', { skip }, () => {
  const { root, config } = tree();
  try {
    const before = { secret: acl(join(root, 'secret')), child: acl(join(root, 'secret', 'sub', 'k.txt')), junk: acl(join(root, 'junk')), pub: acl(join(root, 'key.pub')) };
    const plan = run(['-Config', config, '-TestRoot', root]);
    assert.equal(plan.status, 0, plan.stdout + plan.stderr);
    assert.match(plan.stdout, /PLAN \(read-only/);
    assert.match(plan.stdout, /Everyone can read/);
    assert.equal(acl(join(root, 'secret')), before.secret, 'plan changed an ACL');
    assert.ok(existsSync(long(join(root, 'proj', 'nul'))), 'plan moved a file');

    const apply = run(['-Config', config, '-TestRoot', root, '-Apply']);
    assert.equal(apply.status, 0, apply.stdout + apply.stderr);
    assert.match(apply.stdout, /DONE\. 5 changes applied and verified/);
    assert.match(acl(join(root, 'secret')), /Guests:\(OI\)\(CI\)\(DENY\)\(RX\)/);
    assert.match(acl(join(root, 'secret', 'sub', 'k.txt')), /Guests:\(I\)\(DENY\)\(RX\)/, 'deny inherited by children');
    assert.match(acl(join(root, 'cache')), /\\Guest:\(OI\)\(CI\)\(N\)/, 'full deny for the worker account (icacls shows it as N = no access)');
    assert.doesNotMatch(acl(join(root, 'key.pub')), /Everyone/);
    assert.ok(!existsSync(long(join(root, 'proj', 'nul'))), 'nul still in place');
    const archived = readdirSync(join(root, 'archive'));
    assert.equal(archived.length, 1);
    assert.equal(readFileSync(join(root, 'archive', archived[0]), 'utf8'), 'stray output');

    const bak = /-Rollback "([^"]+)"/.exec(apply.stdout)[1];
    const back = run(['-Rollback', bak]);
    assert.equal(back.status, 0, back.stdout + back.stderr);
    assert.match(back.stdout, /ROLLBACK DONE/);
    assert.equal(acl(join(root, 'secret')), before.secret);
    assert.equal(acl(join(root, 'secret', 'sub', 'k.txt')), before.child, 'inherited deny removed from children');
    assert.equal(acl(join(root, 'junk')), before.junk);
    assert.equal(acl(join(root, 'key.pub')), before.pub);
    assert.equal(readFileSync(long(join(root, 'proj', 'nul')), 'utf8'), 'stray output');
  } finally { spawnSync('cmd', ['/c', 'rd', '/s', '/q', long(root)]); rmSync(root, { recursive: true, force: true }); }
});

test('Codex: grant removed, project untrusted (config backed up), Verify judges effective access, rollback restores all', { skip }, () => {
  const { root, config } = tree();
  try {
    for (const d of ['granted', 'repo']) { mkdirSync(join(root, d)); spawnSync('icacls', [join(root, d), '/grant', `*${GUESTS}:(OI)(CI)(RX)`]); }
    const toml = join(root, 'config.toml');
    const tomlText = "model = \"x\"\r\n\r\n[projects.'c:\\users\\me']\r\ntrust_level = \"trusted\"\r\n\r\n[projects.'C:\\work\\repo']\r\ntrust_level = \"trusted\"\r\n";
    writeFileSync(toml, tomlText);
    const cfg = JSON.parse(readFileSync(config, 'utf8'));
    Object.assign(cfg, { removeCodexGrant: [{ path: join(root, 'granted'), why: 't', kind: 'codex-grant' }], codexConfig: { path: toml, untrust: ['C:\\Users\\me'] }, codexKeep: [join(root, 'repo')] });
    writeFileSync(config, JSON.stringify(cfg));
    const before = { granted: acl(join(root, 'granted')) };
    const pre = run(['-Config', config, '-TestRoot', root, '-Verify']);
    assert.equal(pre.status, 1, 'Verify must fail before the fix');
    assert.match(pre.stdout, /granted is OPEN.*must be DENIED/);
    const apply = run(['-Config', config, '-TestRoot', root, '-Apply']);
    assert.equal(apply.status, 0, apply.stdout + apply.stderr);
    assert.doesNotMatch(acl(join(root, 'granted')), /Guests:\(OI\)\(CI\)\(RX\)/);
    const after = readFileSync(toml, 'utf8');
    assert.doesNotMatch(after, /c:\\users\\me'/i, 'profile project untrusted');
    assert.match(after, /\[projects\.'C:\\work\\repo'\]\r\ntrust_level = "trusted"/, 'other projects untouched, CRLF kept');
    assert.ok(!after.startsWith('\ufeff'), 'no BOM');
    const post = run(['-Config', config, '-TestRoot', root, '-Verify']);
    assert.equal(post.status, 0, post.stdout + post.stderr);
    assert.match(post.stdout, /VERIFY \(effective access\): \d+ as required, 0 not/);
    const bak = /-Rollback "([^"]+)"/.exec(apply.stdout)[1];
    const back = run(['-Rollback', bak]);
    assert.equal(back.status, 0, back.stdout + back.stderr);
    assert.equal(acl(join(root, 'granted')), before.granted);
    assert.equal(readFileSync(toml, 'utf8'), tomlText, 'config restored byte for byte');
  } finally { spawnSync('cmd', ['/c', 'rd', '/s', '/q', long(root)]); rmSync(root, { recursive: true, force: true }); }
});

test('a run that stops halfway can be rolled back; a bad plan stops before any change', { skip }, () => {
  const { root, config } = tree();
  try {
    const cfg = JSON.parse(readFileSync(config, 'utf8'));
    const before = acl(join(root, 'junk'));
    // Second archive target collides with an existing archive file: apply stops after the earlier changes.
    mkdirSync(cfg.archiveDir, { recursive: true });
    writeFileSync(join(cfg.archiveDir, `${join(root, 'proj', 'nul').replace(/^[A-Za-z]:\\/, '').replace(/[\\:]/g, '__')}.txt`), 'occupied');
    const half = run(['-Config', config, '-TestRoot', root, '-Apply']);
    assert.equal(half.status, 1);
    assert.match(half.stdout, /FAILED at: archive-file/);
    assert.match(acl(join(root, 'junk')), /DENY/, 'earlier steps were applied');
    const bak = /-Rollback "([^"]+)"/.exec(half.stdout)[1];
    const back = run(['-Rollback', bak]);
    assert.equal(back.status, 0, back.stdout + back.stderr);
    assert.equal(acl(join(root, 'junk')), before);
    assert.ok(existsSync(long(join(root, 'proj', 'nul'))), 'the unmoved file is untouched');

    // Test mode cannot be borrowed for a real run: no flag, or a root that is not a temp remediate-* folder, refuses.
    const noFlag = run(['-Config', config, '-TestRoot', root, '-Apply'], { MUSE_REMEDIATE_TEST: '' });
    assert.notEqual(noFlag.status, 0); assert.match(noFlag.stdout + noFlag.stderr, /only for the automated tests/);
    const driveRoot = run(['-Config', config, '-TestRoot', 'C:\\', '-Apply']);
    assert.notEqual(driveRoot.status, 0); assert.match(driveRoot.stdout + driveRoot.stderr, /only for the automated tests/);
    assert.equal(acl(join(root, 'junk')), before);

    // A missing path or a path outside the test root stops everything before any change.
    cfg.denyWorker.push({ path: join(root, 'does-not-exist'), why: 't', kind: 'junk' });
    writeFileSync(config, JSON.stringify(cfg));
    const bad = run(['-Config', config, '-TestRoot', root, '-Apply']);
    assert.equal(bad.status, 1);
    assert.match(bad.stdout, /STOPPED before any change/);
    assert.equal(acl(join(root, 'junk')), before);
  } finally { spawnSync('cmd', ['/c', 'rd', '/s', '/q', long(root)]); rmSync(root, { recursive: true, force: true }); }
});
