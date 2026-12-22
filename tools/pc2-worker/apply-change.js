// Puts ONE reviewed worker change on a branch of the real project. Run by the owner's own session after the independent review approved it.
//   node apply-change.js <repo> <full sha from the review task> <task id>            checks it in a throwaway copy, changes nothing else
//   node apply-change.js <repo> <full sha from the review task> <task id> --push     also pushes worker/<task id> and opens the pull request
//   node apply-change.js --auto <list.json>    no AI, for a scheduled check: a saved change becomes a DRAFT pull request only when ALL hold:
//     1. its project is in the owner's list (<list.json>, projects.json);
//     2. an APPROVE for that EXACT full commit sha is recorded: a board post from a poster NUMBER (via_number, set by the board, never read from
//        the text) on the allowlist in approvers.json AND NOT the number of the worker that wrote the change, whose whole text is `Position APPROVE <40-char sha> <task id>` (approvalFor).
//        `Position REVISION REQUIRED ...` for it cancels. The WRITER is never taken from the ref name (anything that can name refs could forge
//        it): it is the via_number of the broker's own "saved" post for this sha, either "Change for <repo> saved for review ... blob/<sha>/" or the
//        fixed first line "[HARNESS PC<n>] SAVED <task id> <repo> blob/<sha>/...", counted ONLY when that number is one of writerNumbers' two values
//        (a post from any other number quoting the line is ignored). All of:
//        that post exists in the export (else not approved: 'no writer record'), its via_number equals writerNumbers[ref prefix pc1/pc2] (else
//        refused: 'writer mismatch'), and the approver is allowed and is not that writer. The posts come from a board export, at most 30 min old;
//     3. eligible() passes: read-only default token that cannot approve pull requests; no Actions secrets or environments; no webhooks; no
//        self-hosted runners; no deployments; no vercel.json, netlify.toml, wrangler.toml, wrangler.jsonc or .vercel at the root; and on the
//        default-branch HEAD no commit statuses and only github-actions check runs (host Git integrations such as Vercel, Cloudflare or Netlify
//        build a preview of ANY pushed branch); and (U8-1 a) the default branch is covered by an ACTIVE ruleset with a pull_request rule
//        and no bypass actors. A check that cannot run (403, odd answer) means NOT eligible and is tried again next run;
//     4. its workflows (checked again in the copy) use only GitHub-hosted runners in plain `runs-on: <label>` form, no write rights, no
//        pull_request_target / workflow_run, and no reusable workflow from another repository;
//     5. a branch worker/<id> that already exists on the project has exactly the same tree as the change (else refused);
//     6. (U8-1 b) the change touches no file of another CI system, git hook manager or host config (autoPathProblem), on top of
//        forbiddenPath's .github/**, .husky, .git ...;
//     7. (U8-1 c) the trial is running: at most 2 projects in the list and approvers.json "trialUntil" (ISO-8601 with a zone) not passed
//        and at most 30 days ahead; otherwise the whole run refuses to start. The pull request text names the approving poster and time.
//     A task may be applied again once (version 2, branch worker/<id>-v2) only if the new sha has its own APPROVE. Never more than 2 versions.
//     Every refusal is printed (apply.log), none is silent.
// approvers.json (next to the list, owner-only folder): { "allowedNumbers": ["<review worker or Muse poster number>", ...],
//   "writerNumbers": { "pc1": "<number of the PC1 worker>", "pc2": "<number of the PC2 worker>" },
//   "postsFile": "C:\\ProgramData\\MuseOps\\<PC>-apply\\board-posts.json", "maxAgeMinutes": 30, "trialUntil": "<ISO-8601 with zone, <= 30 days ahead>" }.
//   The board export is written by the broker (folder: broker write, owner read, Administrators/SYSTEM full, nobody else) as
//   { "exportedAt": "<ISO-8601 with zone>", "posts": [ { "via_number": "...", "when": "<ISO-8601 with zone>", "text": "..." } ] }.
//   THE EXPORT MUST INCLUDE two kinds of post: (1) every post from an allowed number whose text mentions APPROVE or REVISION REQUIRED, and
//   (2) the broker's "Change for <repo> saved for review" posts, selected by the regex  blob/[0-9a-f]{40}/  in the text (the worker-changes link).
//   It is COPIED into this folder before it is read. An older or undated export applies nothing. A config in which a PC's changes have no
//   possible approver other than their own writer applies nothing (logged at start).
// THE TOKEN (GH_TOKEN, the only sign-in; ONE fine-grained personal access token, resource owner mslugga35):
//   Repository access: "Only select repositories" = exactly the projects in projects.json plus mslugga35/worker-changes.
//   Repository permissions (Read and write only where stated): Contents Read and write, Pull requests Read and write, Metadata Read,
//   Secrets Read, Administration Read, Webhooks Read, Actions Read, Commit statuses Read, Checks Read, Deployments Read. Nothing else.
//   HONEST LIMITS: a fine-grained token has the SAME permissions on every selected repository, so it also has Contents Read and write on
//   worker-changes, and it acts as the owner: GitHub itself would let it push a default branch or merge. What stops that is this code, which
//   pushes only worker/<id>[-vN], opens only --draft pull requests and has no merge or deploy path, and the way the token is held: only by
//   the owner-user scheduled task that runs this file (no AI ever runs there; the AI workers have their own Windows users and cannot read it).
//   STRONGER LATER OPTION: a dedicated GitHub App installed on those repositories only, which can be given exactly these permissions with a
//   short-lived token and its own identity in the audit log instead of the owner's.
// The change is AI-written, untrusted data: it is read at the exact reviewed commit (never a branch tip), every file is checked again,
// hooks and filters are off, the commit text is fixed here, and nothing from it is installed, built or run on this PC. The project's own
// GitHub checks test it. Never merges, never deploys.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { SAFE, AUTHOR, CHANGES, tool, changeProblem } from './dev-run.js';
import { repoOk } from './isolation.js';

const MAX_VERSIONS = 2;
const MAX_NOTED = 500;
const SHA = /^[0-9a-f]{40}$/;
/** ISO-8601 date and time WITH a zone. Anything else (no zone, a date only, "yesterday") is not a time we trust. */
const ISO_ZONE = /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/;
const isoMs = (v) => (typeof v === 'string' && ISO_ZONE.test(v) ? Date.parse(v) : NaN);

/**
 * Is there a recorded review APPROVE for exactly this sha? Pure: the posts are handed in (already read from the board by the caller).
 * Record: the whole post text is `Position APPROVE <40-char sha> <task id>`, posted by a poster NUMBER (via_number) on the allowlist that is
 * NOT the writer of this change (taken from the board's "saved for review" record for this sha, see the header; nobody approves their own work). Never a label written in the text. A post from an
 * allowed number that says REVISION REQUIRED and names this task and this sha (or no sha) cancels an earlier APPROVE.
 * Order comes from the post timestamps, which must be ISO-8601 with a zone: a post without one never counts as an approval, and if any
 * is missing the order is unknown and then any such revision blocks (fail closed).
 * @returns {{approved: boolean, reason: string}}
 */
export function approvalFor(posts, { sha, taskId, allowedNumbers, writerNumbers, prefix } = {}) {
  if (!SHA.test(sha || '') || !/^[a-z0-9]{6}$/.test(taskId || '')) return { approved: false, reason: 'bad sha or task id' };
  const all = Array.isArray(posts) ? posts.filter((p) => p && typeof p === 'object') : [];
  const textOf = (p) => String((typeof p.text === 'string' ? p.text : p.brief) ?? '').trim();
  // The writer: who posted "Change for <repo> saved for review" with this exact sha's link. Never the ref name.
  // Only a post from one of the two configured writer numbers counts (anyone else quoting the line is ignored). Two accepted shapes: the broker's
  // "Change for <repo> saved for review ... blob/<sha>/" notice, and its fixed first line "[HARNESS PC<n>] SAVED <task> <repo> blob/<sha>/...".
  const writerSet = new Set(['pc1', 'pc2'].map((k) => (writerNumbers && typeof writerNumbers[k] === 'string' ? writerNumbers[k].trim() : '')).filter(Boolean));
  const fixedLine = new RegExp(`^\\[HARNESS PC[12]\\] SAVED [a-z0-9]{6} \\S+ blob/${sha}/`);
  const isRecord = (p) => { const t = textOf(p); return (/\bChange for \S+ saved for review\b/.test(t) && t.includes(`blob/${sha}/`)) || fixedLine.test(t.split('\n')[0]); };
  const records = [...new Set(all.filter((p) => typeof p.via_number === 'string' && writerSet.has(p.via_number.trim()) && isRecord(p)).map((p) => p.via_number.trim()))];
  if (!records.length) return { approved: false, reason: 'no writer record' };
  const expected = writerNumbers && typeof writerNumbers === 'object' && typeof writerNumbers[prefix] === 'string' ? writerNumbers[prefix].trim() : '';
  if (!expected) return { approved: false, reason: 'the writer number for this ref prefix is not configured' };
  if (records.length !== 1 || records[0] !== expected) return { approved: false, refused: true, reason: 'writer mismatch' };
  const writer = records[0];
  const allowed = new Set((Array.isArray(allowedNumbers) ? allowedNumbers : []).map((n) => String(n).trim()).filter((n) => n && n !== writer));
  if (!allowed.size) return { approved: false, reason: 'no approver numbers configured (other than the writer)' };
  const approve = new RegExp(`^Position APPROVE ${sha} ${taskId}$`);
  const isRevision = (text) => /REVISION REQUIRED/.test(text) && text.includes(taskId) && (text.includes(sha) || !/\b[0-9a-f]{40}\b/.test(text));
  // Only the posts that can change the answer are ordered, so an unrelated post without a time never matters.
  const mine = all.filter((p) => typeof p.via_number === 'string' && allowed.has(p.via_number.trim()) && (approve.test(textOf(p)) || isRevision(textOf(p))));
  const times = mine.map((p) => isoMs(p.when ?? p.created_at));
  const ordered = times.every((t) => Number.isFinite(t));
  const seq = mine.map((p, i) => ({ p, i, t: times[i] })); if (ordered) seq.sort((x, y) => x.t - y.t || x.i - y.i);
  let approved = false; let revised = false; let by = null;
  for (const { p, t } of seq) {
    const text = textOf(p);
    if (approve.test(text)) { if (Number.isFinite(t)) { approved = true; by = p; } } else { approved = false; revised = true; by = null; }
  }
  if (revised && !ordered) return { approved: false, reason: 'a REVISION REQUIRED is recorded and the post order is unknown' };
  // U8-1: who approved and when goes into the pull request text, so the owner sees the approval the runner relied on.
  return approved ? { approved: true, reason: '', approver: by.via_number.trim(), approvedAt: String(by.when ?? by.created_at) } : { approved: false, reason: revised ? 'revision required after the approval' : 'no recorded APPROVE for this exact sha' };
}

/**
 * Startup check of approvers.json. '' = fine. Every PC prefix (pc1, pc2) needs a writer number, and for each at least one allowed number
 * that is not that writer; otherwise nothing could ever be approved legitimately and the run refuses to start.
 */
export function approversProblem({ allowedNumbers, writerNumbers } = {}) {
  const allowed = (Array.isArray(allowedNumbers) ? allowedNumbers : []).map((n) => String(n).trim()).filter(Boolean);
  const w = writerNumbers && typeof writerNumbers === 'object' ? writerNumbers : {};
  for (const prefix of ['pc1', 'pc2']) {
    const num = typeof w[prefix] === 'string' ? w[prefix].trim() : '';
    if (!num) return `writerNumbers.${prefix} is missing`;
    if (!allowed.some((n) => n !== num)) return `no valid cross-approver exists for ${prefix} changes (allowedNumbers has nobody except its writer)`;
  }
  return '';
}

/**
 * The board export the broker wrote, copied into our own folder first and read from the copy. Must carry `exportedAt` (ISO-8601 with zone),
 * not older than maxAgeMinutes (default 30) and not from the future; `posts` is the array. Throws with the reason, which the caller logs.
 */
export function loadExport(file, { copyTo, now = Date.now(), maxAgeMinutes = 30 } = {}) {
  const src = String(file || '');
  if (!src) throw new Error('board export refused: no postsFile configured');
  let raw; try { raw = fs.readFileSync(src, 'utf8'); } catch { throw new Error('board export refused: cannot read it'); }
  if (copyTo) fs.writeFileSync(copyTo, raw); // from here on only our own copy is used
  let j; try { j = JSON.parse(raw.replace(/^\uFEFF/, '')); } catch { throw new Error('board export refused: not JSON'); }
  const at = isoMs(j?.exportedAt);
  if (!Number.isFinite(at)) throw new Error('board export refused: exportedAt missing or not ISO-8601 with a zone');
  const max = Number.isFinite(maxAgeMinutes) && maxAgeMinutes > 0 ? maxAgeMinutes : 30;
  if (now - at > max * 60000) throw new Error(`board export refused: older than ${max} minutes (exported ${j.exportedAt})`);
  if (at - now > 5 * 60000) throw new Error('board export refused: exportedAt is in the future');
  if (!Array.isArray(j.posts)) throw new Error('board export refused: posts is not a list');
  return j.posts;
}

/**
 * May AI-written code reach this project's automation without a person first? Asked from GitHub every time. '' = yes, else the reason.
 * A reason starting "cannot check" means the question itself failed (network, 403, odd answer): not eligible NOW, ask again next run.
 * Checked: read-only default token that cannot approve pull requests, no Actions secrets, no environments, no webhooks, no self-hosted runners,
 * no deployments, no host config file at the root of the default branch (vercel.json, netlify.toml, wrangler.toml, wrangler.jsonc, .vercel),
 * and on the default-branch HEAD no commit statuses and no check run from an app other than github-actions (a Vercel/Cloudflare/Netlify Git
 * integration builds a preview of ANY pushed branch). Fails CLOSED on an error, a non-JSON answer or an unexpected shape.
 */
export async function eligible(repo, run = tool) {
  const base = `repos/mslugga35/${repo}`;
  const get = async (p) => {
    let out; try { out = JSON.parse(await run('gh', ['api', '--method', 'GET', p ? `${base}/${p}` : base])); } catch (e) { throw new Problem(`cannot check ${p.split('?')[0]}: ${String(e.message).split('\n')[0].slice(0, 120)}`); }
    if (!out || typeof out !== 'object') throw new Problem(`cannot check ${p.split('?')[0]}: unexpected answer`);
    return out;
  };
  const count = (o, what) => { if (!Number.isInteger(o.total_count) || o.total_count < 0) throw new Problem(`cannot check ${what}: unexpected answer`); return o.total_count; };
  try {
    const perm = await get('actions/permissions/workflow');
    if (typeof perm.default_workflow_permissions !== 'string' || typeof perm.can_approve_pull_request_reviews !== 'boolean') throw new Problem('cannot check default token: unexpected answer');
    if (perm.default_workflow_permissions !== 'read') return 'default token can write';
    if (perm.can_approve_pull_request_reviews !== false) return 'workflows can approve pull requests';
    if (count(await get('actions/secrets'), 'secrets') !== 0) return 'has secrets';
    if (count(await get('environments'), 'environments') !== 0) return 'has environments';
    const list = await get('hooks?per_page=100');
    if (!Array.isArray(list)) throw new Problem('cannot check webhooks: unexpected answer');
    if (list.length) return 'has webhooks';
    if (count(await get('actions/runners?per_page=1'), 'runners') !== 0) return 'has self-hosted runners';
    const deployments = await get('deployments?per_page=1');
    if (!Array.isArray(deployments)) throw new Problem('cannot check deployments: unexpected answer');
    if (deployments.length) return 'has deployments (a host integration)';
    const branch = (await get('')).default_branch;
    if (typeof branch !== 'string' || !/^[\w./-]{1,200}$/.test(branch)) throw new Problem('cannot check default branch: unexpected answer');
    const ref = encodeURIComponent(branch).replace(/%2F/gi, '/');
    const tree = await get(`git/trees/${ref}`);
    if (!Array.isArray(tree.tree) || tree.truncated === true) throw new Problem('cannot check root files: unexpected answer');
    if (tree.tree.some((e) => typeof e?.path !== 'string')) throw new Problem('cannot check root files: unexpected answer');
    const host = tree.tree.find((e) => /^(vercel\.json|netlify\.toml|wrangler\.toml|wrangler\.jsonc|\.vercel)$/i.test(e.path));
    if (host) return `has ${host.path} (a host integration)`;
    // U8-1 (a): the default branch must be guarded by an ACTIVE ruleset that requires a pull request and that nobody may bypass. The token
    // acts as the owner, so a bypass entry for the owner or an admin role would let it push the default branch after all.
    const rules = await get(`rules/branches/${ref}`);
    if (!Array.isArray(rules) || rules.some((r) => typeof r?.type !== 'string')) throw new Problem('cannot check branch rules: unexpected answer');
    const prRules = rules.filter((r) => r.type === 'pull_request');
    if (!prRules.length) return 'default branch has no active ruleset that requires a pull request';
    let strict = false;
    for (const id of [...new Set(prRules.map((r) => r.ruleset_id))]) {
      if (!Number.isInteger(id) || id <= 0) throw new Problem('cannot check branch rules: unexpected answer');
      const rs = await get(`rulesets/${id}`);
      if (!Array.isArray(rs.bypass_actors) || rs.enforcement !== 'active') throw new Problem('cannot check ruleset bypass: unexpected answer');
      if (!rs.bypass_actors.length) strict = true;
    }
    if (!strict) return 'the ruleset that requires a pull request can be bypassed';
    const st = await get(`commits/${ref}/status?per_page=100`);
    if (!Array.isArray(st.statuses)) throw new Problem('cannot check commit statuses: unexpected answer');
    if (st.statuses.length || (Number.isInteger(st.total_count) && st.total_count)) return 'has commit status contexts (an outside integration)';
    const cr = await get(`commits/${ref}/check-runs?per_page=100`);
    const runs = cr.check_runs; if (!Array.isArray(runs) || count(cr, 'check runs') !== runs.length) throw new Problem('cannot check check runs: unexpected answer');
    if (runs.some((c) => c?.app?.slug !== 'github-actions')) return 'has check runs from an app other than github-actions (an outside integration)';
    return '';
  } catch (e) {
    if (e instanceof Problem) return e.message;
    throw e;
  }
}
class Problem extends Error {}

const HOSTED = /^(ubuntu|windows|macos)-[\w.-]+$/;
/**
 * Does this workflow text give the change a way to run outside GitHub's own machines or with another repository's code? Simple line patterns
 * that fail closed: `runs-on` must be a plain `runs-on: <hosted label>` (flow style [..] or {..}, a block, an expression or a custom label is
 * refused), and a `uses:` that points at a reusable workflow (a .yml / .github/workflows path) must be ./-local.
 */
export function workflowProblem(text) {
  // Every `runs-on` in the file, however it is quoted or placed, must be one of the plain lines read below (nothing in flow style, quoted or nested).
  const keys = (text.match(/runs-on/g) || []).length; const lines = (text.match(/^[ \t-]*runs-on\s*:/gm) || []).length;
  if (keys !== lines || /["'{,][ \t]*runs-on/.test(text)) return 'runs-on is not a plain label';
  for (const m of text.matchAll(/^[ \t-]*runs-on\s*:(.*)$/gm)) {
    const rest = m[1].replace(/\s#.*$/, '').trim();
    if (!rest || /^[[{|>&*!]/.test(rest)) return 'runs-on is not a plain label'; // block, flow style, anchor: not read
    const label = rest.replace(/^['"]|['"]$/g, '');
    if (!HOSTED.test(label)) return 'runs-on is not a GitHub-hosted label';
  }
  for (const m of text.matchAll(/^[ \t-]*uses\s*:(.*)$/gm)) {
    const v = m[1].replace(/\s#.*$/, '').trim().replace(/^['"]|['"]$/g, '');
    if (!v || /\$\{\{/.test(v)) return 'uses: cannot be read';
    if (!v.startsWith('./') && (/\.github\/workflows\//i.test(v) || /\.ya?ml(@|$)/i.test(v))) return 'uses: a reusable workflow from another repository';
  }
  return '';
}

/**
 * U8-1 (b): files an automatic change may never touch, on top of forbiddenPath (which already covers .github/**, .husky, .git, .claude,
 * .gitattributes, .npmrc, .env ...): other CI systems, git hook managers and hosting configs, anywhere in the tree. '' = fine, else the path.
 */
const AUTO_DENY_DIR = /^(\.githooks|\.circleci|\.buildkite|\.gitlab|\.azure-pipelines|\.woodpecker|\.drone|\.vercel|\.netlify|\.wrangler)$/;
const AUTO_DENY_FILE = /^(\.gitlab-ci\.ya?ml|azure-pipelines\.ya?ml|bitbucket-pipelines\.ya?ml|jenkinsfile|\.travis\.ya?ml|appveyor\.ya?ml|cloudbuild\.ya?ml|\.drone\.ya?ml|\.woodpecker\.ya?ml|\.pre-commit-config\.ya?ml|\.pre-commit-hooks\.ya?ml|\.?lefthook(-local)?\.(ya?ml|json|toml)|\.huskyrc(\..+)?|\.lintstagedrc(\..+)?|lint-staged\.config\..+|\.simple-git-hooks(\..+)?|simple-git-hooks\..+|vercel\.json|netlify\.toml|wrangler\.(toml|json|jsonc)|render\.ya?ml|railway\.(json|toml)|fly\.toml|app\.ya?ml|procfile)$/;
export function autoPathProblem(files) {
  for (const f of files) {
    const parts = String(f).replace(/\\/g, '/').toLowerCase().split('/').map((p) => p.replace(/[ .]+$/, '')); // as forbiddenPath: Windows drops trailing dots/spaces
    if (parts.slice(0, -1).some((p) => AUTO_DENY_DIR.test(p)) || AUTO_DENY_DIR.test(parts[parts.length - 1]) || AUTO_DENY_FILE.test(parts[parts.length - 1])) return String(f);
  }
  return '';
}

/**
 * U8-1 (c): the trial's limits, checked before every pass. At most 2 projects in the list, and approvers.json must carry trialUntil
 * (ISO-8601 with a zone) that has not passed and is at most 30 days ahead, so the trial ends by itself unless the owner renews it.
 */
export const TRIAL_MAX_REPOS = 2; export const TRIAL_MAX_DAYS = 30;
export function trialProblem({ list, trialUntil, now = Date.now() } = {}) {
  if (!Array.isArray(list) || list.length > TRIAL_MAX_REPOS) return `the automatic list has more than ${TRIAL_MAX_REPOS} projects`;
  const end = isoMs(trialUntil);
  if (!Number.isFinite(end)) return 'trialUntil is missing or not ISO-8601 with a zone';
  if (end <= now) return `the trial ended (${trialUntil})`;
  if (end - now > TRIAL_MAX_DAYS * 86400000) return `trialUntil is more than ${TRIAL_MAX_DAYS} days ahead`;
  return '';
}

/** The pull request's approval sentence: the board poster number and time of the APPROVE the runner relied on (numbers and ISO times only). */
export function approvalLine(approval, sha, taskId) {
  if (!approval?.approved || !/^\d{1,20}$/.test(String(approval.approver)) || !Number.isFinite(isoMs(approval.approvedAt))) return '';
  return ` Approved on the board by poster ${approval.approver} at ${approval.approvedAt} ("Position APPROVE ${sha} ${taskId}").`;
}

/** Writes the state in one step (tmp + rename), so a stopped run never leaves half a file. */
function writeAtomic(file, text) { const tmp = `${file}.${process.pid}.tmp`; fs.writeFileSync(tmp, text); fs.renameSync(tmp, file); }
/** One pass at a time: a lock file made with 'wx'. A lock older than 30 minutes is a dead run's and is taken over. */
function takeLock(file) {
  for (let i = 0; i < 2; i += 1) {
    try { fs.writeFileSync(file, String(process.pid), { flag: 'wx' }); return () => { try { fs.rmSync(file, { force: true }); } catch { /* gone */ } }; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let age = 0; try { age = Date.now() - fs.statSync(file).mtimeMs; } catch { continue; }
      if (age < 30 * 60000) return null;
      try { fs.rmSync(file, { force: true }); } catch { return null; }
    }
  }
  return null;
}

/** One pass over the saved changes. Each saved version is handled once; a check that could not run is tried again next time. */
export async function applyAll({ list, stateFile, run = tool, log = console.log, readPosts, allowedNumbers = [], writerNumbers = {}, trialUntil, now = Date.now() }) {
  const bad = approversProblem({ allowedNumbers, writerNumbers }) || trialProblem({ list, trialUntil, now });
  if (bad) { log(`refused to run: ${bad}`); return; }
  const release = takeLock(`${stateFile}.lock`);
  if (!release) { log('another pass is running, nothing done'); return; }
  try { await pass({ list, stateFile, run, log, readPosts, allowedNumbers, writerNumbers }); } finally { release(); }
}

async function pass({ list, stateFile, run, log, readPosts, allowedNumbers, writerNumbers }) {
  let done = {}; try { done = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { /* first run */ }
  // Older state: done[task] = { sha, result }. Now: done[task] = { versions: [{ sha, result, pr? }] }; done._noted = { "<task>:<sha>": reason }.
  for (const [k, v] of Object.entries(done)) if (k !== '_noted' && v && !Array.isArray(v.versions)) done[k] = { versions: [{ sha: v.sha, result: v.result, ...(v.result && !/^(needs owner|already has|refused|not exactly)/.test(v.result) ? { pr: true } : {}) }] };
  const noted = (done._noted = done._noted && typeof done._noted === 'object' ? done._noted : {});
  let current = null; // the task being processed: its entry is never evicted
  const save = () => {
    while (Object.keys(done._noted).length > MAX_NOTED) delete done._noted[Object.keys(done._noted)[0]];
    // Refs that were seen but never applied or decided (spam) are capped too, oldest out.
    const empty = Object.keys(done).filter((k) => k !== '_noted' && k !== current?.id && !done[k]?.versions?.length); for (const k of empty.slice(0, Math.max(0, empty.length - (MAX_NOTED - 1)))) delete done[k];
    if (current) done[current.id] = current.st; // re-attached before every save
    writeAtomic(stateFile, JSON.stringify(done, null, 1)); };
  const refs = JSON.parse(await run('gh', ['api', '--method', 'GET', `repos/${CHANGES}/git/matching-refs/heads/pc`]));
  let posts = null;
  for (const { ref, object } of refs) {
    const m = /^refs\/heads\/(pc[12])\/([a-z0-9]{6})$/.exec(ref); const sha = object?.sha;
    if (!m || !SHA.test(sha || '')) continue;
    const [, prefix, taskId] = m;
    const st = (done[taskId] ||= { versions: [] }); current = { id: taskId, st };
    if (st.versions.some((v) => v.sha === sha)) continue; // this exact version was handled
    // A refusal that can change later (no approval yet, a check that could not run) is printed once per reason, not every 15 minutes.
    const note = (reason) => { const k = `${taskId}:${sha}`; if (noted[k] !== reason) { delete noted[k]; noted[k] = reason; save(); log(`${taskId} ${sha.slice(0, 7)} not applied: ${reason}`); } };
    const applied = st.versions.filter((v) => v.pr).length;
    if (applied >= MAX_VERSIONS) { const r = `needs owner apply: task already had ${MAX_VERSIONS} versions applied`; st.versions.push({ sha, result: r }); save(); log(`${taskId} ${sha.slice(0, 7)} ${r}`); continue; }
    if (typeof readPosts !== 'function') { note('no board reader configured, nothing can be approved'); continue; }
    if (!posts) { try { posts = await readPosts(); } catch (e) { log(`board read failed, nothing applied this pass: ${String(e.message).split('\n')[0].slice(0, 160)}`); return; } }
    const ap = approvalFor(posts, { sha, taskId, allowedNumbers, writerNumbers, prefix });
    if (ap.refused) { const r = `needs owner apply: ${ap.reason}`; st.versions.push({ sha, result: r }); save(); log(`${taskId} ${sha.slice(0, 7)} refused: ${ap.reason} (the board's record of who saved this change does not match ${prefix})`); continue; }
    if (!ap.approved) { note(`no recorded review approval: ${ap.reason}`); continue; }
    let result; let pr = false;
    try {
      const names = JSON.parse(await run('gh', ['api', '--method', 'GET', `repos/${CHANGES}/contents/?ref=${sha}`])).map((f) => f.name);
      const repo = names.length === 1 && names[0].endsWith('.patch') ? names[0].slice(0, -6) : '';
      const why = !repoOk(repo) ? 'not one patch for one project' : !list.includes(repo) ? 'project not in the automatic list' : await eligible(repo, run);
      if (/^cannot check/.test(why || '')) { note(`retry later, ${why}`); continue; } // not stored as handled: asked again next run
      const version = applied + 1; const branch = version > 1 ? `worker/${taskId}-v${version}` : `worker/${taskId}`;
      if (why) result = `needs owner apply: ${why}`;
      else if (JSON.parse(await run('gh', ['pr', 'list', '-R', `mslugga35/${repo}`, '--head', branch, '--state', 'all', '--json', 'number'])).length) result = 'already has a pull request';
      else { result = (await applyChange({ repo, sha, taskId, push: true, auto: true, run, version, approval: ap })).pr; pr = true; }
    } catch (e) {
      if (!/^(refused|not exactly)/.test(e.message)) { log(`${taskId} try again later: ${e.message}`); continue; }
      result = e.message;
    }
    st.versions.push({ sha, result, ...(pr ? { pr: true } : {}) }); save(); log(`${taskId} ${sha.slice(0, 7)} ${result}`);
  }
}

export async function applyChange({ repo, sha, taskId, push = false, auto = false, run = tool, version = 1, approval = null }) {
  if (!repoOk(repo) || !/^[0-9a-f]{40}$/.test(sha || '') || !/^[a-z0-9]{6}$/.test(taskId || '')) throw new Error('usage: apply-change.js <repo> <full 40-character sha> <task id> [--push]');
  const patch = await run('gh', ['api', '--method', 'GET', '-H', 'Accept: application/vnd.github.raw+json', `repos/${CHANGES}/contents/${repo}.patch?ref=${sha}`]);
  if ((patch.match(/^From /gm) || []).length !== 1 || !patch.includes(`(${taskId})`)) throw new Error('not exactly one change for this task');
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-change-')); const dir = path.join(top, 'copy'); const file = path.join(top, 'change.patch');
  fs.writeFileSync(file, patch);
  try {
    return await applyIn({ repo, sha, taskId, push, auto, run, dir, file, version, approval });
  } finally { if (push) fs.rmSync(top, { recursive: true, force: true, maxRetries: 3 }); }
}

async function applyIn({ repo, sha, taskId, push, auto, run, dir, file, version, approval }) {
  const url = `https://github.com/mslugga35/${repo}.git`;
  // Line endings stay exactly as committed, so the patch fits and nothing else changes.
  // Sign-in only through gh, so with GH_TOKEN set git can never fall back to the owner's own stored login.
  const G = [...SAFE, '-c', 'core.autocrlf=false', '-c', 'credential.helper=', '-c', 'credential.https://github.com.helper=', '-c', 'credential.https://github.com.helper=!gh auth git-credential'];
  await run('git', [...G, 'clone', '--quiet', '--depth', '1', '--no-recurse-submodules', url, dir]);
  const git = (...a) => run('git', [...G, '-C', dir, ...a]);
  // A workflow can give itself more than the default token or run on an own machine: then a person applies the change.
  const wf = path.join(dir, '.github', 'workflows');
  if (auto && fs.existsSync(wf)) {
    for (const f of fs.readdirSync(wf)) {
      const full = path.join(wf, f); if (!fs.statSync(full).isFile()) continue; // folders hold no workflow
      const t = fs.readFileSync(full, 'utf8');
      if (/\bwrite\b|write-all|self-hosted|pull_request_target|workflow_run/i.test(t) || workflowProblem(t)) throw new Error('refused: needs owner apply, its automation has extra rights');
    }
  }
  try { await git('apply', '--index', '--whitespace=nowarn', file); } catch { throw new Error('refused: the patch does not fit the project'); }
  const bad = await changeProblem(git);
  if (bad) throw new Error(`refused: ${bad}`);
  if (auto) {
    const deny = autoPathProblem((await git('diff', '--cached', '--name-only', '-z', '--no-renames')).split('\0').filter(Boolean));
    if (deny) throw new Error(`refused: needs owner apply, ${deny} is a CI, git hook or hosting file`);
  }
  await git(...AUTHOR, 'commit', '--quiet', '--no-verify', '-m', `Worker change ${taskId}`);
  const files = (await git('show', '--stat', '--format=', 'HEAD')).trim();
  if (!push) return { dir, files };
  const branch = version > 1 ? `worker/${taskId}-v${version}` : `worker/${taskId}`;
  const base = (await git('rev-parse', '--abbrev-ref', 'HEAD')).trim();
  // An earlier try may have pushed the branch and then failed to open the pull request. But what is there must be THIS change, not anything else.
  if ((await git('ls-remote', '--heads', url, `refs/heads/${branch}`)).trim()) {
    let theirs = ''; try { await git('fetch', '--quiet', '--no-tags', '--depth', '1', url, `refs/heads/${branch}`); theirs = (await git('rev-parse', 'FETCH_HEAD^{tree}')).trim(); } catch { /* unreadable: treated as different */ }
    if (!theirs || theirs !== (await git('rev-parse', 'HEAD^{tree}')).trim()) throw new Error(`refused: branch ${branch} already exists on the project with different content`);
  } else await git('push', '--quiet', url, `HEAD:refs/heads/${branch}`);
  const pr = (await run('gh', ['pr', 'create', '--draft', '-R', `mslugga35/${repo}`, '--head', branch, '--base', base, '--title', `Worker change ${taskId}${version > 1 ? ` (version ${version})` : ''}`,
    '--body', `Written by an automated worker for board task ${taskId}, from ${CHANGES}@${sha}.${approvalLine(approval, sha, taskId)} Merge only after an independent review and passing checks.`])).trim();
  return { dir, files, pr };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [repo, sha, taskId, flag] = process.argv.slice(2);
  if (repo === '--auto') {
    if (!process.env.GH_TOKEN) throw new Error('--auto needs its own GH_TOKEN, never the owner\'s login');
    // Missing or unreadable approvers.json = nothing is approved = nothing is applied (each refusal is printed).
    const dir = path.dirname(sha);
    const cfg = (() => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'approvers.json'), 'utf8')); } catch { return {}; } })();
    const readPosts = async () => loadExport(String(cfg.postsFile || ''), { copyTo: path.join(dir, 'board-posts.copy.json'), maxAgeMinutes: Number(cfg.maxAgeMinutes) || 30 });
    applyAll({ list: JSON.parse(fs.readFileSync(sha, 'utf8')), stateFile: `${sha}.state`, readPosts, allowedNumbers: cfg.allowedNumbers || [], writerNumbers: cfg.writerNumbers || {}, trialUntil: cfg.trialUntil }).catch((e) => { console.error(e.message); process.exitCode = 1; });
  } else applyChange({ repo, sha, taskId, push: flag === '--push' }).then((r) => console.log(`${r.files}\n${r.pr || `Checked, nothing pushed. Copy: ${r.dir}`}`), (e) => { console.error(e.message); process.exitCode = 1; });
}
