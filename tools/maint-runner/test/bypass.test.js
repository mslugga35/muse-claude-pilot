// Preserve persistent Bypass Permissions (owner rev39g): the runner never reads or writes the Claude settings, the bypass
// setting or the approval pin, and never needs the owner to re-pin. Static (no runner file names them) and dynamic (a full
// job lifecycle with a fake home leaves those files byte-identical).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256 } from '../canon.js';
import { cycle } from '../host.js';
import { canSign, keyring, fakeRepo, statement, request, harness, tmpDir, SCRIPTS } from '../testkit/helpers.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RUNTIME = fs.readdirSync(path.join(HERE, '..')).filter((f) => /\.(js|ps1|json)$/.test(f));

test('no runner file refers to the Claude settings, the bypass setting or the approval pin', () => {
  assert.ok(RUNTIME.includes('host.js') && RUNTIME.includes('setup-runner.ps1'));
  for (const f of RUNTIME) {
    // the one allowed mention: policy.js's pattern that makes any job naming the protected configuration PRIVILEGED
    const t = fs.readFileSync(path.join(HERE, '..', f), 'utf8').split('\n').filter((l) => !l.includes('// protected-config-pattern')).join('\n');
    for (const re of [/\.claude/i, /settings(\.local)?\.json/i, /permissions-approved/i, /bypassPermissions/i, /permissions-drift/i]) assert.ok(!re.test(t), `${f} mentions ${re}`);
  }
});

let kr;
before(() => { if (canSign) kr = keyring(); });
after(() => { if (canSign) kr.cleanup(); });

test('a full job lifecycle leaves ~/.claude/settings.json and permissions-approved.json byte-identical', { skip: !canSign && 'needs ssh-keygen' }, async () => {
  const home = tmpDir('home');
  fs.mkdirSync(path.join(home, '.claude'));
  const files = { 'settings.json': '{"permissions":{"defaultMode":"bypassPermissions"}}', 'settings.local.json': '{}', 'permissions-approved.json': '{"fingerprint":"x"}' };
  for (const [n, t] of Object.entries(files)) fs.writeFileSync(path.join(home, '.claude', n), t);
  const before_ = Object.fromEntries(Object.keys(files).map((n) => [n, sha256(fs.readFileSync(path.join(home, '.claude', n)))]));
  const saved = { USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME };
  process.env.USERPROFILE = home; process.env.HOME = home;
  try {
    const repo = fakeRepo({ 'jobs/entry.js': SCRIPTS.entry, 'jobs/verify.js': SCRIPTS.verify, 'jobs/rollback.js': SCRIPTS.rollback });
    const h = harness(kr, repo); const m = tmpDir('m');
    h.drop(request(kr, statement(repo.files(), { args: [m] }), { id: 'req-bypass-1' }));
    await cycle(h.deps);
    assert.equal(h.outbox('req-bypass-1').state, 'succeeded');
    h.cleanup();
  } finally { process.env.USERPROFILE = saved.USERPROFILE; if (saved.HOME === undefined) delete process.env.HOME; else process.env.HOME = saved.HOME; }
  for (const n of Object.keys(files)) assert.equal(sha256(fs.readFileSync(path.join(home, '.claude', n))), before_[n], n);
  assert.deepEqual(fs.readdirSync(path.join(home, '.claude')).sort(), Object.keys(files).sort(), 'nothing added');
  fs.rmSync(home, { recursive: true, force: true });
});
