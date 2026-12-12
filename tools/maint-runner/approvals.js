// The approval gate v2 (DESIGN-v2.md section 4). A request runs only when ALL of these verify, over the EXACT statement bytes:
//   owner      ssh-keygen -Y verify, principal museops-owner, namespace museops-job, plus every rule of PC1's
//              verify-statement.ps1 (expiry, not_before, seq replay per job id, max_runs, PC scope, path/hash/arg rules)
//   author     a pinned reviewer-* principal, namespace museops-author   (who wrote it is a verified identity, not a label)
//   reviews    >= max(1, policy.reviewers_required) pinned reviewer-* principals, namespace museops-review, all distinct and
//              none equal to the author
// No board label, verdict file, tap or file location counts as an approval. Results are typed (outcomes.js).
import fs from 'node:fs';
import path from 'node:path';
import { parseJson, sha256 } from './canon.js';
import { fail, codeForStatementReason } from './outcomes.js';
import { OWNER, REVIEWER, REVIEW_NS, AUTHOR_NS, SIG } from './trust.js';
import { REQUEST_ID } from './journal.js';
import { mentionsEmployer } from '../pc2-worker/isolation.js';

export const REQUEST_SCHEMA = 'museops.request/2';
const REQ_KEYS = ['schema', 'request_id', 'statement', 'owner_signature', 'author', 'reviews'];
const MAX_STATEMENT = 65536;
/** Environment names that change what an interpreter loads or where it looks: never usable as secret names. */
export const LOADER_ENV = /^(PATH|PATHEXT|COMSPEC|SYSTEMROOT|WINDIR|TEMP|TMP|PSMODULEPATH|NODE_[A-Z0-9_]*|PYTHON[A-Z0-9_]*|PERL[A-Z0-9_]*|RUBY[A-Z0-9_]*|BASH_ENV|ENV|LD_[A-Z0-9_]*|DYLD_[A-Z0-9_]*|GIT_[A-Z0-9_]*)$/;

const exactKeys = (o, keys) => !!o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).length === keys.length && keys.every((k) => Object.hasOwn(o, k));
const sigEntry = (e) => exactKeys(e, ['principal', 'signature']) && typeof e.principal === 'string' && typeof e.signature === 'string';

/** Shape of a request file. Returns { request, statementBytes } or a TERMINAL BAD_REQUEST. */
export function parseRequest(bytes, expectedId) {
  let r;
  // No parser message in the reason: it can quote input bytes, and reasons reach the owner-readable outbox.
  try { r = parseJson(bytes); } catch { return fail('BAD_REQUEST', 'request is not strict JSON (UTF-8, no duplicate keys)'); }
  if (!exactKeys(r, REQ_KEYS) || r.schema !== REQUEST_SCHEMA) return fail('BAD_REQUEST', `request must have exactly ${REQ_KEYS.join(', ')} and schema ${REQUEST_SCHEMA}`);
  if (typeof r.request_id !== 'string' || !REQUEST_ID.test(r.request_id) || (expectedId && r.request_id !== expectedId)) return fail('BAD_REQUEST', 'request_id invalid or not the file name');
  if (typeof r.statement !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(r.statement)) return fail('BAD_REQUEST', 'statement must be base64 of the signed bytes');
  const statementBytes = Buffer.from(r.statement, 'base64');
  if (!statementBytes.length || statementBytes.length > MAX_STATEMENT || statementBytes.toString('base64') !== r.statement) return fail('BAD_REQUEST', 'statement base64 is not canonical or too large');
  if (typeof r.owner_signature !== 'string' || !SIG.test(r.owner_signature)) return fail('BAD_REQUEST', 'owner_signature is not an SSH signature');
  if (!sigEntry(r.author)) return fail('BAD_REQUEST', 'author must be {principal, signature}');
  if (!Array.isArray(r.reviews) || r.reviews.length > 8 || !r.reviews.every(sigEntry)) return fail('BAD_REQUEST', 'reviews must be a list (max 8) of {principal, signature}');
  return { ok: true, request: r, statementBytes };
}

function strings(v, out = []) {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => strings(x, out));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { out.push(k); strings(x, out); }
  return out;
}

/**
 * The whole decision for one request.
 * deps: { policy, journal, now, scratch, ssh: (args) => sshVerify result, owner: (args) => verifyOwnerStatement result,
 *         allowedSigners (path) }
 * Returns { ok:true, statement, statementBytes, statementSha, author, reviewers } or a typed failure.
 */
export async function verifyRequest({ bytes, requestId, policy, journal, now, scratch, allowedSigners, ssh, owner }) {
  const p = parseRequest(bytes, requestId);
  if (!p.ok) return p;
  const { request: r, statementBytes } = p;
  // Cheap, local refusals first (they are terminal whatever the signatures say).
  let st;
  try { st = parseJson(statementBytes); } catch { return fail('BAD_STATEMENT', 'statement is not strict JSON'); }
  if (!st || st.kind !== 'job' || typeof st.id !== 'string' || !Number.isSafeInteger(st.seq)) return fail('BAD_STATEMENT', 'only job statements run here');
  // case-SENSITIVE here (the PowerShell match is not): one canonical id per job for the seq, run and disable ledgers
  if (!/^[a-z][a-z0-9-]{2,63}$/.test(st.id)) return fail('BAD_STATEMENT', 'job id must be lowercase [a-z][a-z0-9-]{2,63}');
  if (strings(st).some(mentionsEmployer)) return fail('EMPLOYER_ISOLATED', 'the statement names employer / job-search resources');
  if (!(policy.allowed_repos || []).includes(st.repo)) return fail('REPO_NOT_ALLOWED', `repo ${st.repo} is not in the policy's allowed_repos`);
  for (const s of Array.isArray(st.secrets) ? st.secrets : []) {
    if (typeof s !== 'string' || s.startsWith('MAINT_') || LOADER_ENV.test(s) || !Object.hasOwn(policy.secrets || {}, s)) return fail('SECRET_NOT_DECLARED', `secret ${s} is not declared in the policy (or names a loader variable)`);
  }
  if (journal.disabledSeq(st.id) >= st.seq) return fail('JOB_DISABLED', `job ${st.id} is disabled after a failed rollback; a newer signed seq is needed`);

  fs.mkdirSync(scratch, { recursive: true });
  const verify = (principal, namespace, signature) => ssh({ allowedSigners, principal, namespace, data: statementBytes, signature, scratch });

  // Author: a verified pinned reviewer principal.
  if (!REVIEWER.test(r.author.principal)) return fail('AUTHOR_NOT_VERIFIED', 'author must be a pinned reviewer-* principal');
  const a = verify(r.author.principal, AUTHOR_NS, r.author.signature);
  if (a.unavailable) return fail('VERIFIER_UNAVAILABLE', a.reason);
  if (!a.ok) return fail('AUTHOR_NOT_VERIFIED', `author ${r.author.principal}: ${a.reason}`);

  // Reviews: distinct pinned principals, none the author.
  const reviewers = []; const problems = [];
  for (const rv of r.reviews) {
    if (!REVIEWER.test(rv.principal) || rv.principal === OWNER) { problems.push(`${rv.principal}: not a reviewer principal`); continue; }
    if (rv.principal === r.author.principal) { problems.push(`${rv.principal}: the author cannot review its own request`); continue; }
    if (reviewers.includes(rv.principal)) { problems.push(`${rv.principal}: counted once`); continue; }
    const v = verify(rv.principal, REVIEW_NS, rv.signature);
    if (v.unavailable) return fail('VERIFIER_UNAVAILABLE', v.reason);
    if (v.ok) reviewers.push(rv.principal); else problems.push(v.reason);
  }
  const need = Math.max(1, Number.isSafeInteger(policy.reviewers_required) ? policy.reviewers_required : 1);
  if (reviewers.length < need) return fail('INSUFFICIENT_APPROVALS', [`needs ${need} independent review(s) besides the author, has ${reviewers.length}`, ...problems].join('; '));

  // Owner: PC1's verifier over the same bytes, with this host's counters for this job id.
  const stmtFile = path.join(scratch, 'statement.json');
  fs.writeFileSync(stmtFile, statementBytes);
  fs.writeFileSync(`${stmtFile}.sig`, r.owner_signature);
  const o = owner({ statementPath: stmtFile, signaturePath: `${stmtFile}.sig`, allowedSigners, machine: policy.machine, state: journal.verifierState(st.id, st.seq), now, scratch });
  if (o.unavailable) return fail('VERIFIER_UNAVAILABLE', o.reason);
  if (!o.ok) {
    const code = codeForStatementReason(o.reason);
    const f = fail(code, `owner statement: ${o.reason}`);
    if (code === 'NOT_YET_VALID') f.next_at = st.not_before;
    return f;
  }
  return { ok: true, statement: st, statementBytes, statementSha: sha256(statementBytes), author: r.author.principal, reviewers, ignored: problems };
}
