// Puts ONE reviewed worker change on a branch of the real project. Run by the owner's own session after the independent review approved it.
//   node apply-change.js <repo> <full sha from the review task> <task id>            checks it in a throwaway copy, changes nothing else
//   node apply-change.js <repo> <full sha from the review task> <task id> --push     also pushes worker/<task id> and opens the pull request
//   node apply-change.js --auto <list.json>    no AI, for a scheduled check: a saved change becomes a DRAFT pull request only when ALL hold:
//     1. its project is in the owner's list (<list.json>, projects.json);
//     2. an APPROVE for that EXACT full commit sha is recorded: a board post from a poster NUMBER on the allowlist (approvers.json, next to the
//        list), whose whole text is `Position APPROVE <40-char sha> <task id>` (approvalFor). `Position REVISION REQUIRED ...` for it cancels;
//     3. eligible() passes: no Actions secrets or environments, read-only default token, no webhooks, no self-hosted runners, and nothing but
//        github-actions check runs and no commit statuses on the default branch HEAD (that is how Vercel/Cloudflare/Netlify Git integrations,
//        which build a preview of any pushed branch, show up). A check that cannot run (403, odd answer) means NOT eligible.
//     A task may be applied again once (version 2, branch worker/<id>-v2) only if the new sha has its own APPROVE. Never more than 2 versions.
//     Every refusal is printed (apply.log), none is silent.
// THE TOKEN (GH_TOKEN, the only sign-in; ONE fine-grained personal access token, owner = mslugga35, never the owner's login):
//   Repository access: "Only select repositories" = exactly the projects in projects.json, plus read access to mslugga35/worker-changes.
//   Repository permissions: Contents Read and write, Pull requests Read and write, Metadata Read, Secrets Read, Administration Read,
//   Webhooks Read, Actions Read, Commit statuses Read. Nothing else (no Workflows, no Environments write, no Deployments, no Checks write).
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
const SHA = /^[0-9a-f]{40}$/;

/**
 * Is there a recorded review APPROVE for exactly this sha? Pure: the posts are handed in (already read from the board by the caller).
 * Record: the whole post text is `Position APPROVE <40-char sha> <task id>`, posted by a poster NUMBER on the allowlist (via_number, never a
 * label written in the text). A post from a REVISION REQUIRED reviewer that names this task and this sha (or no sha) cancels an earlier APPROVE.
 * Order comes from the post timestamps; if any is missing or unreadable the order is unknown, and then any such revision blocks (fail closed).
 * @returns {{approved: boolean, reason: string}}
 */
export function approvalFor(posts, { sha, taskId, allowedNumbers } = {}) {
  if (!SHA.test(sha || '') || !/^[a-z0-9]{6}$/.test(taskId || '')) return { approved: false, reason: 'bad sha or task id' };
  const allowed = new Set((Array.isArray(allowedNumbers) ? allowedNumbers : []).map((n) => String(n).trim()).filter(Boolean));
  if (!allowed.size) return { approved: false, reason: 'no approver numbers configured' };
  const mine = (Array.isArray(posts) ? posts : []).filter((p) => p && typeof p === 'object' && allowed.has(String(p.via_number ?? '').trim()));
  const times = mine.map((p) => Date.parse(p.when ?? p.created_at ?? ''));
  const ordered = times.every((t) => Number.isFinite(t));
  const seq = mine.map((p, i) => ({ p, i, t: times[i] })); if (ordered) seq.sort((x, y) => x.t - y.t || x.i - y.i);
  const approve = new RegExp(`^Position APPROVE ${sha} ${taskId}$`);
  let approved = false; let revised = false;
  for (const { p } of seq) {
    const text = String((typeof p.text === 'string' ? p.text : p.brief) ?? '').trim();
    if (approve.test(text)) approved = true;
    else if (/REVISION REQUIRED/.test(text) && text.includes(taskId) && (text.includes(sha) || !/\b[0-9a-f]{40}\b/.test(text))) { approved = false; revised = true; }
  }
  if (revised && !ordered) return { approved: false, reason: 'a REVISION REQUIRED is recorded and the post order is unknown' };
  return approved ? { approved: true, reason: '' } : { approved: false, reason: revised ? 'revision required after the approval' : 'no recorded APPROVE for this exact sha' };
}

/**
 * May AI-written code reach this project's automation without a person first? Asked from GitHub every time. '' = yes, else the reason.
 * Checked: read-only default token, no Actions secrets, no environments, no webhooks, no self-hosted runners, and on the default-branch HEAD
 * no commit statuses and no check run from an app other than github-actions (a Vercel/Cloudflare/Netlify Git integration builds a preview of
 * ANY pushed branch and shows up there). Fails CLOSED: an error (403: token lacks Secrets/Administration read), a non-JSON answer or an
 * unexpected shape is "not eligible", with the reason. (The owner's list adds: a dated attestation of no host integration.)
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
    if (typeof perm.default_workflow_permissions !== 'string') throw new Problem('cannot check default token: unexpected answer');
    if (perm.default_workflow_permissions !== 'read') return 'default token can write';
    if (count(await get('actions/secrets'), 'secrets') !== 0) return 'has secrets';
    if (count(await get('environments'), 'environments') !== 0) return 'has environments';
    const list = await get('hooks?per_page=100');
    if (!Array.isArray(list)) throw new Problem('cannot check webhooks: unexpected answer');
    if (list.length) return 'has webhooks';
    if (count(await get('actions/runners?per_page=1'), 'runners') !== 0) return 'has self-hosted runners';
    const branch = (await get('')).default_branch;
    if (typeof branch !== 'string' || !/^[\w./-]{1,200}$/.test(branch)) throw new Problem('cannot check default branch: unexpected answer');
    const ref = encodeURIComponent(branch).replace(/%2F/gi, '/');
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
/** A workflow that names a runner label other than a GitHub-hosted one (or one we cannot read) may run on an own machine. */
function selfHostedRunner(text) {
  for (const m of text.matchAll(/^[ \t-]*runs-on\s*:(.*)$/gm)) {
    const rest = m[1].replace(/#.*$/, '').trim();
    if (!rest) return true; // a block list or a group: not read
    const labels = rest.replace(/^\[|\]$/g, '').split(',').map((x) => x.trim().replace(/^['"]|['"]$/g, ''));
    if (labels.some((l) => !HOSTED.test(l))) return true;
  }
  return false;
}

/** One pass over the saved changes. Each saved version is handled once; a check that could not run is tried again next time. */
export async function applyAll({ list, stateFile, run = tool, log = console.log, readPosts, allowedNumbers = [] }) {
  let done = {}; try { done = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { /* first run */ }
  // Older state: done[task] = { sha, result }. Now: done[task] = { versions: [{ sha, result, pr? }], noted: { sha: reason } }.
  for (const [k, v] of Object.entries(done)) if (v && !Array.isArray(v.versions)) done[k] = { versions: [{ sha: v.sha, result: v.result, ...(v.result && !/^(needs owner|already has|refused|not exactly)/.test(v.result) ? { pr: true } : {}) }], noted: {} };
  const save = () => fs.writeFileSync(stateFile, JSON.stringify(done, null, 1));
  const refs = JSON.parse(await run('gh', ['api', '--method', 'GET', `repos/${CHANGES}/git/matching-refs/heads/pc`]));
  let posts = null;
  for (const { ref, object } of refs) {
    const taskId = (/^refs\/heads\/pc[12]\/([a-z0-9]{6})$/.exec(ref) || [])[1]; const sha = object?.sha;
    if (!taskId || !SHA.test(sha || '')) continue;
    const st = (done[taskId] ||= { versions: [], noted: {} }); st.noted ||= {};
    if (st.versions.some((v) => v.sha === sha)) continue; // this exact version was handled
    // A refusal that can change later (no approval yet) is printed once per reason, not every 15 minutes.
    const note = (reason) => { if (st.noted[sha] !== reason) { st.noted[sha] = reason; save(); log(`${taskId} ${sha.slice(0, 7)} not applied: ${reason}`); } };
    const applied = st.versions.filter((v) => v.pr).length;
    if (applied >= MAX_VERSIONS) { const r = `needs owner apply: task already had ${MAX_VERSIONS} versions applied`; st.versions.push({ sha, result: r }); save(); log(`${taskId} ${sha.slice(0, 7)} ${r}`); continue; }
    if (typeof readPosts !== 'function') { note('no board reader configured, nothing can be approved'); continue; }
    if (!posts) { try { posts = await readPosts(); } catch (e) { log(`board read failed, nothing applied this pass: ${String(e.message).split('\n')[0].slice(0, 120)}`); return; } }
    const ap = approvalFor(posts, { sha, taskId, allowedNumbers });
    if (!ap.approved) { note(`no recorded review approval: ${ap.reason}`); continue; }
    let result; let pr = false;
    try {
      const names = JSON.parse(await run('gh', ['api', '--method', 'GET', `repos/${CHANGES}/contents/?ref=${sha}`])).map((f) => f.name);
      const repo = names.length === 1 && names[0].endsWith('.patch') ? names[0].slice(0, -6) : '';
      const why = !repoOk(repo) ? 'not one patch for one project' : !list.includes(repo) ? 'project not in the automatic list' : await eligible(repo, run);
      const version = applied + 1; const branch = version > 1 ? `worker/${taskId}-v${version}` : `worker/${taskId}`;
      if (why) result = `needs owner apply: ${why}`;
      else if (JSON.parse(await run('gh', ['pr', 'list', '-R', `mslugga35/${repo}`, '--head', branch, '--state', 'all', '--json', 'number'])).length) result = 'already has a pull request';
      else { result = (await applyChange({ repo, sha, taskId, push: true, auto: true, run, version })).pr; pr = true; }
    } catch (e) {
      if (!/^(refused|not exactly)/.test(e.message)) { log(`${taskId} try again later: ${e.message}`); continue; }
      result = e.message;
    }
    st.versions.push({ sha, result, ...(pr ? { pr: true } : {}) }); save(); log(`${taskId} ${sha.slice(0, 7)} ${result}`);
  }
}

export async function applyChange({ repo, sha, taskId, push = false, auto = false, run = tool, version = 1 }) {
  if (!repoOk(repo) || !/^[0-9a-f]{40}$/.test(sha || '') || !/^[a-z0-9]{6}$/.test(taskId || '')) throw new Error('usage: apply-change.js <repo> <full 40-character sha> <task id> [--push]');
  const patch = await run('gh', ['api', '--method', 'GET', '-H', 'Accept: application/vnd.github.raw+json', `repos/${CHANGES}/contents/${repo}.patch?ref=${sha}`]);
  if ((patch.match(/^From /gm) || []).length !== 1 || !patch.includes(`(${taskId})`)) throw new Error('not exactly one change for this task');
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-change-')); const dir = path.join(top, 'copy'); const file = path.join(top, 'change.patch');
  fs.writeFileSync(file, patch);
  try {
    return await applyIn({ repo, sha, taskId, push, auto, run, dir, file, version });
  } finally { if (push) fs.rmSync(top, { recursive: true, force: true, maxRetries: 3 }); }
}

async function applyIn({ repo, sha, taskId, push, auto, run, dir, file, version }) {
  const url = `https://github.com/mslugga35/${repo}.git`;
  // Line endings stay exactly as committed, so the patch fits and nothing else changes.
  // Sign-in only through gh, so with GH_TOKEN set git can never fall back to the owner's own stored login.
  const G = [...SAFE, '-c', 'core.autocrlf=false', '-c', 'credential.helper=', '-c', 'credential.https://github.com.helper=', '-c', 'credential.https://github.com.helper=!gh auth git-credential'];
  await run('git', [...G, 'clone', '--quiet', '--depth', '1', '--no-recurse-submodules', url, dir]);
  const git = (...a) => run('git', [...G, '-C', dir, ...a]);
  // A workflow can give itself more than the default token or run on an own machine: then a person applies the change.
  const wf = path.join(dir, '.github', 'workflows');
  if (auto && fs.existsSync(wf) && fs.readdirSync(wf).some((f) => { const t = fs.readFileSync(path.join(wf, f), 'utf8'); return /\bwrite\b|write-all|self-hosted|pull_request_target|workflow_run/i.test(t) || selfHostedRunner(t); })) throw new Error('refused: needs owner apply, its automation has extra rights');
  try { await git('apply', '--index', '--whitespace=nowarn', file); } catch { throw new Error('refused: the patch does not fit the project'); }
  const bad = await changeProblem(git);
  if (bad) throw new Error(`refused: ${bad}`);
  await git(...AUTHOR, 'commit', '--quiet', '--no-verify', '-m', `Worker change ${taskId}`);
  const files = (await git('show', '--stat', '--format=', 'HEAD')).trim();
  if (!push) return { dir, files };
  const branch = version > 1 ? `worker/${taskId}-v${version}` : `worker/${taskId}`;
  const base = (await git('rev-parse', '--abbrev-ref', 'HEAD')).trim();
  // An earlier try may have pushed the branch and then failed to open the pull request.
  if (!(await git('ls-remote', '--heads', url, `refs/heads/${branch}`)).trim()) await git('push', '--quiet', url, `HEAD:refs/heads/${branch}`);
  const pr = (await run('gh', ['pr', 'create', '--draft', '-R', `mslugga35/${repo}`, '--head', branch, '--base', base, '--title', `Worker change ${taskId}${version > 1 ? ` (version ${version})` : ''}`,
    '--body', `Written by an automated worker for board task ${taskId}, from ${CHANGES}@${sha}. Merge only after an independent review and passing checks.`])).trim();
  return { dir, files, pr };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [repo, sha, taskId, flag] = process.argv.slice(2);
  if (repo === '--auto') {
    if (!process.env.GH_TOKEN) throw new Error('--auto needs its own GH_TOKEN, never the owner\'s login');
    // approvers.json next to the list: { "allowedNumbers": ["<review worker / Muse poster number>", ...], "postsFile": "<board posts, a JSON array exported by a reader that has the board key>" }.
    // Missing or unreadable = nothing is approved = nothing is applied (each refusal is printed).
    const cfg = (() => { try { return JSON.parse(fs.readFileSync(path.join(path.dirname(sha), 'approvers.json'), 'utf8')); } catch { return {}; } })();
    const readPosts = async () => JSON.parse(fs.readFileSync(path.resolve(path.dirname(sha), String(cfg.postsFile || 'board-posts.json')), 'utf8'));
    applyAll({ list: JSON.parse(fs.readFileSync(sha, 'utf8')), stateFile: `${sha}.state`, readPosts, allowedNumbers: cfg.allowedNumbers || [] }).catch((e) => { console.error(e.message); process.exitCode = 1; });
  } else applyChange({ repo, sha, taskId, push: flag === '--push' }).then((r) => console.log(`${r.files}\n${r.pr || `Checked, nothing pushed. Copy: ${r.dir}`}`), (e) => { console.error(e.message); process.exitCode = 1; });
}
