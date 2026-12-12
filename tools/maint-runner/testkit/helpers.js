// Shared fixtures for the runner v2 tests: REAL ed25519 keys and SSH signatures (Windows OpenSSH ssh-keygen), a pinned
// allowed_signers, signed job statements, a fake GitHub, and a host harness on temp folders. No network, no board, no
// account, no task, no ACL change. Keys exist only in a temp folder for the duration of the run.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { sha256 } from '../canon.js';
import { defaultKeygen, sshVerify, verifyOwnerStatement } from '../trust.js';
import { processExecutor } from '../executor.js';
import { REQUEST_SCHEMA } from '../approvals.js';

export const IS_WIN = process.platform === 'win32';
export const KEYGEN = defaultKeygen();
export const canSign = IS_WIN && fs.existsSync(KEYGEN);
export const NOW = Date.parse('2026-12-12T12:00:00Z');
export const COMMIT = '0123456789abcdef0123456789abcdef01234567';
export const REPO = 'mslugga35/muse-claude-pilot';
export const JOB_SID = 'S-1-5-21-1000000000-1000000000-1000000000-1999';

export function tmpDir(tag) { return fs.mkdtempSync(path.join(os.tmpdir(), `runner-${tag}-`)); }

/** One temp keyring: owner, reviewer-pc1, reviewer-pc2, reviewer-codex (pinned) and rogue (NOT pinned). */
export function keyring() {
  const dir = tmpDir('keys');
  const keys = {};
  for (const n of ['owner', 'reviewer-pc1', 'reviewer-pc2', 'reviewer-codex', 'reviewer-pc2b', 'rogue']) {
    const f = path.join(dir, n);
    const r = spawnSync(KEYGEN, ['-q', '-t', 'ed25519', '-N', '', '-C', n, '-f', f], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`ssh-keygen: ${r.stderr}`);
    keys[n] = { priv: f, pub: fs.readFileSync(`${f}.pub`, 'utf8').trim().split(/\s+/).slice(0, 2).join(' ') };
  }
  const signersText = (lines) => `${lines.join('\n')}\n`;
  const standard = [
    `museops-owner namespaces="museops-job,museops-release,museops-credential,museops-policy" ${keys.owner.pub} museops-owner`,
    ...['reviewer-pc1', 'reviewer-pc2', 'reviewer-codex', 'reviewer-pc2b'].map((n) => `${n} namespaces="museops-review,museops-author" ${keys[n].pub} ${n}`),
  ];
  const allowedSigners = path.join(dir, 'allowed_signers');
  fs.writeFileSync(allowedSigners, signersText(standard));
  let n = 0;
  /** Armored SSH signature of `bytes` by key `who` in namespace `ns`. */
  const sign = (who, ns, bytes) => {
    n += 1;
    const f = path.join(dir, `msg-${n}`);
    fs.writeFileSync(f, bytes);
    const r = spawnSync(KEYGEN, ['-Y', 'sign', '-f', keys[who].priv, '-n', ns, f], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`sign: ${r.stderr}`);
    return fs.readFileSync(`${f}.sig`, 'utf8');
  };
  return { dir, keys, allowedSigners, standard, sign, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

/** A fake GitHub: { path: text } at COMMIT. Returns { files (sha map), fetchRepo, set(path, text) }. */
export function fakeRepo(scripts) {
  const store = { ...scripts };
  let down = 0;
  const api = {
    files: () => Object.fromEntries(Object.entries(scripts).map(([p, t]) => [p, sha256(Buffer.from(t))])),
    set: (p, t) => { store[p] = t; },
    failNext: (n) => { down = n; },
    calls: 0,
    fetchRepo: async (repo, commit, rel) => {
      api.calls += 1;
      if (down > 0) { down -= 1; throw new Error('HTTP 503'); }
      if (repo !== REPO || commit !== COMMIT || !(rel in store)) throw new Error('HTTP 404');
      return Buffer.from(store[rel]);
    },
  };
  return api;
}

export function statement(files, over = {}) {
  return {
    kind: 'job', id: 'rotate-logs', seq: 5, pcs: ['PC2'], repo: REPO, commit: COMMIT,
    entry: 'jobs/entry.js', args: [], preflight: null, verify: 'jobs/verify.js', rollback: 'jobs/rollback.js',
    files, timeout_min: 10, max_runs: 50, period_days: 0, not_before: '2026-12-11T00:00:00Z', expires: '2026-12-31T00:00:00Z',
    run_as: 'job', secrets: [], ...over,
  };
}

const h = (t) => sha256(Buffer.from(t));
/** The narrow argument schema of rotate-logs: one absolute Windows folder path (no wildcards in the pattern). */
export const DIR_ARG = '[A-Za-z]:(\\\\[A-Za-z0-9 ._-]{1,64}){1,16}';
/**
 * The owner-signed standing policy (round 4 schema). Identities: pc1 on host PC1, pc2 (two keys: reviewer-pc2 and
 * reviewer-pc2b) on host PC2, codex on host CODEX1. One operation, each step pinned by its own sha256:
 *   rotate-logs  node, the SCRIPTS entry/verify/rollback, one folder argument (always the job account)
 */
export function standingPolicy(over = {}, { scripts = SCRIPTS } = {}) {
  return {
    kind: 'standing-policy', seq: 1, pcs: ['PC2'], not_before: '2026-12-01T00:00:00Z', expires: '2027-06-01T00:00:00Z',
    reviewers: { 'reviewer-pc1': { identity: 'pc1', host: 'PC1' }, 'reviewer-pc2': { identity: 'pc2', host: 'PC2' }, 'reviewer-pc2b': { identity: 'pc2', host: 'PC2' }, 'reviewer-codex': { identity: 'codex', host: 'CODEX1' } },
    reviewers_required: 1, allowed_repos: [REPO], max_runs: 1000, max_validity_days: 90,
    operations: {
      'rotate-logs': { interpreter: 'node', steps: { preflight: null, entry: h(scripts.entry), verify: h(scripts.verify), rollback: h(scripts.rollback) }, args: [{ pattern: DIR_ARG }], max_timeout_min: 30 },
    },
    ...over,
  };
}
export function signedStanding(kr, sp, signer = 'owner') {
  const bytes = Buffer.from(JSON.stringify(sp));
  return { bytes, signature: kr.sign(signer, 'museops-policy', bytes) };
}
/** A ROUTINE statement (no owner signature): the job fields plus the operation it is. */
export function routineStatement(files, over = {}) {
  return statement(files, { operation: 'rotate-logs', ...over });
}

/** A complete museops.request/2 (owner + author + reviews), all signed over the same statement bytes. ownerKey null = ROUTINE. */
export function request(kr, st, { id = 'req-000001', author = 'reviewer-pc2', reviews = ['reviewer-pc1'], ownerKey = 'owner', bytes = null, mutate = null } = {}) {
  const b = bytes || Buffer.from(JSON.stringify(st));
  const r = {
    schema: REQUEST_SCHEMA, request_id: id, statement: b.toString('base64'), owner_signature: ownerKey === null ? null : kr.sign(ownerKey, 'museops-job', b),
    author: { principal: author, signature: kr.sign(author === 'museops-owner' ? 'owner' : author, 'museops-author', b) },
    reviews: reviews.map((p) => (typeof p === 'string' ? { principal: p, signature: kr.sign(p, 'museops-review', b) } : p)),
  };
  if (mutate) mutate(r, b);
  return r;
}

export const policy = (over = {}) => ({
  schema: 'museops.runner-policy/2', machine: 'PC2', reviewers_required: 1, allowed_repos: [REPO],
  secrets: { DEMO_TOKEN: {}, OTHER_SECRET: {} }, retry: { base_sec: 60, max_sec: 600, max_retries: 3 }, max_attempts: 2, ...over,
});

/** A host on temp folders with the real verifiers, the process executor and a fake clock. */
export function harness(kr, repo, { policyOver = {}, executor = null, standing = null, secretValues = { DEMO_TOKEN: 'demo-value-0123456789', OTHER_SECRET: 'other-value-0123456789' } } = {}) {
  const root = tmpDir('host');
  const dirs = { secure: path.join(root, 'secure'), runs: path.join(root, 'runs'), inbox: path.join(root, 'inbox'), outbox: path.join(root, 'outbox') };
  for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
  const clock = { t: NOW };
  const acl = [];
  const secretReads = [];
  const postCheck = { calls: [], result: { ok: true } };
  const deps = {
    policy: policy(policyOver), dirs, allowedSigners: kr.allowedSigners, jobSid: JOB_SID, standing,
    verify: { ssh: sshVerify, owner: verifyOwnerStatement },
    executor: executor || processExecutor({ evidenceDir: path.join(dirs.secure, 'evidence') }),
    fetchRepo: repo.fetchRepo,
    secrets: async (names) => { secretReads.push(names); return Object.fromEntries(names.map((n) => { if (!(n in secretValues)) throw new Error('missing'); return [n, secretValues[n]]; })); },
    applyAcl: (plan) => { acl.push(plan); },
    // the mandatory post-check (N8), faked: tests set h.postCheck.result to make it fail
    postCheck: (run) => { postCheck.calls.push(run.run_id); return typeof postCheck.result === 'function' ? postCheck.result(run) : postCheck.result; },
    now: () => new Date(clock.t), budgetMs: 15000, tickMs: 40,
  };
  /** Put a finished request in the inbox (aged past the host's settle time, as a file written earlier would be). */
  const drop = (req, name = req.request_id, { fresh = false } = {}) => {
    const f = path.join(dirs.inbox, `${name}.json`);
    fs.writeFileSync(f, JSON.stringify(req));
    if (!fresh) { const t = new Date(Date.now() - 60000); fs.utimesSync(f, t, t); }
    return f;
  };
  const outbox = (id) => { try { return JSON.parse(fs.readFileSync(path.join(dirs.outbox, `${id}.json`), 'utf8')); } catch { return null; } };
  const audit = () => { try { return fs.readFileSync(path.join(dirs.secure, 'audit.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)); } catch { return []; } };
  return { root, dirs, deps, clock, acl, secretReads, postCheck, drop, outbox, audit, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

/** Node step scripts that act on a "machine state" folder passed as args[0]. */
export const SCRIPTS = {
  entry: "const fs=require('fs'),p=require('path');const d=process.argv[2];fs.appendFileSync(p.join(d,'entry.count'),'x');fs.writeFileSync(p.join(d,'state'),'new');",
  verify: "const fs=require('fs'),p=require('path');const d=process.argv[2];fs.appendFileSync(p.join(d,'verify.count'),'x');process.exit(fs.readFileSync(p.join(d,'state'),'utf8')==='new'?0:1);",
  rollback: "const fs=require('fs'),p=require('path');const d=process.argv[2];fs.appendFileSync(p.join(d,'rollback.count'),'x');fs.writeFileSync(p.join(d,'state'),'old');",
  preflight: "const fs=require('fs'),p=require('path');const d=process.argv[2];fs.appendFileSync(p.join(d,'preflight.count'),'x');",
};
export const count = (dir, name) => { try { return fs.readFileSync(path.join(dir, `${name}.count`), 'utf8').length; } catch { return 0; } };
