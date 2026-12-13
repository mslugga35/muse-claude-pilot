// Puts ONE reviewed worker change on a branch of the real project. Run by the owner's own session after the independent review approved it.
//   node apply-change.js <repo> <full sha from the review task> <task id>            checks it in a throwaway copy, changes nothing else
//   node apply-change.js <repo> <full sha from the review task> <task id> --push     also pushes worker/<task id> and opens the pull request
//   node apply-change.js --auto <list.json>    no AI, for a scheduled check: every saved change whose project is in the owner's list AND passes
//                                              eligible() becomes a DRAFT pull request. GH_TOKEN = a key for those projects only.
// The change is AI-written, untrusted data: it is read at the exact reviewed commit (never a branch tip), every file is checked again,
// hooks and filters are off, the commit text is fixed here, and nothing from it is installed, built or run on this PC. The project's own
// GitHub checks test it. Never merges, never deploys.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { SAFE, AUTHOR, CHANGES, tool, changeProblem } from './dev-run.js';
import { repoOk } from './isolation.js';

/**
 * May AI-written code reach this project's automation without a person first? Asked from GitHub every time: no secrets, no environments,
 * a read-only default token. (The owner's list adds: no preview builds for worker/* branches, which GitHub cannot tell.) '' = yes.
 */
export async function eligible(repo, run = tool) {
  const get = async (p) => JSON.parse(await run('gh', ['api', '--method', 'GET', `repos/mslugga35/${repo}/${p}`]));
  if ((await get('actions/permissions/workflow')).default_workflow_permissions !== 'read') return 'default token can write';
  if ((await get('actions/secrets')).total_count !== 0) return 'has secrets';
  if ((await get('environments')).total_count !== 0) return 'has environments';
  return '';
}

/** One pass over the saved changes. Each saved version is handled once; a check that could not run is tried again next time. */
export async function applyAll({ list, stateFile, run = tool, log = console.log }) {
  let done = {}; try { done = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { /* first run */ }
  const refs = JSON.parse(await run('gh', ['api', '--method', 'GET', `repos/${CHANGES}/git/matching-refs/heads/pc`]));
  for (const { ref, object } of refs) {
    const taskId = (/^refs\/heads\/pc[12]\/([a-z0-9]{6})$/.exec(ref) || [])[1]; const sha = object?.sha;
    if (!taskId || !/^[0-9a-f]{40}$/.test(sha || '') || done[taskId]) continue; // a second version for the same task is never applied by itself
    let result;
    try {
      const names = JSON.parse(await run('gh', ['api', '--method', 'GET', `repos/${CHANGES}/contents/?ref=${sha}`])).map((f) => f.name);
      const repo = names.length === 1 && names[0].endsWith('.patch') ? names[0].slice(0, -6) : '';
      const why = !repoOk(repo) ? 'not one patch for one project' : !list.includes(repo) ? 'project not in the automatic list' : await eligible(repo, run);
      if (why) result = `needs owner apply: ${why}`;
      else if (JSON.parse(await run('gh', ['pr', 'list', '-R', `mslugga35/${repo}`, '--head', `worker/${taskId}`, '--state', 'all', '--json', 'number'])).length) result = 'already has a pull request';
      else result = (await applyChange({ repo, sha, taskId, push: true, auto: true, run })).pr;
    } catch (e) {
      if (!/^(refused|not exactly)/.test(e.message)) { log(`${taskId} try again later: ${e.message}`); continue; }
      result = e.message;
    }
    done[taskId] = { sha, result }; fs.writeFileSync(stateFile, JSON.stringify(done, null, 1)); log(`${taskId} ${sha.slice(0, 7)} ${result}`);
  }
}

export async function applyChange({ repo, sha, taskId, push = false, auto = false, run = tool }) {
  if (!repoOk(repo) || !/^[0-9a-f]{40}$/.test(sha || '') || !/^[a-z0-9]{6}$/.test(taskId || '')) throw new Error('usage: apply-change.js <repo> <full 40-character sha> <task id> [--push]');
  const patch = await run('gh', ['api', '--method', 'GET', '-H', 'Accept: application/vnd.github.raw+json', `repos/${CHANGES}/contents/${repo}.patch?ref=${sha}`]);
  if ((patch.match(/^From /gm) || []).length !== 1 || !patch.includes(`(${taskId})`)) throw new Error('not exactly one change for this task');
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-change-')); const dir = path.join(top, 'copy'); const file = path.join(top, 'change.patch');
  fs.writeFileSync(file, patch);
  try {
    return await applyIn({ repo, sha, taskId, push, auto, run, dir, file });
  } finally { if (push) fs.rmSync(top, { recursive: true, force: true, maxRetries: 3 }); }
}

async function applyIn({ repo, sha, taskId, push, auto, run, dir, file }) {
  const url = `https://github.com/mslugga35/${repo}.git`;
  // Line endings stay exactly as committed, so the patch fits and nothing else changes.
  // Sign-in only through gh, so with GH_TOKEN set git can never fall back to the owner's own stored login.
  const G = [...SAFE, '-c', 'core.autocrlf=false', '-c', 'credential.helper=', '-c', 'credential.https://github.com.helper=', '-c', 'credential.https://github.com.helper=!gh auth git-credential'];
  await run('git', [...G, 'clone', '--quiet', '--depth', '1', '--no-recurse-submodules', url, dir]);
  const git = (...a) => run('git', [...G, '-C', dir, ...a]);
  // A workflow can give itself more than the default token or run on an own machine: then a person applies the change.
  const wf = path.join(dir, '.github', 'workflows');
  if (auto && fs.existsSync(wf) && fs.readdirSync(wf).some((f) => /\bwrite\b|write-all|self-hosted|pull_request_target|workflow_run/i.test(fs.readFileSync(path.join(wf, f), 'utf8')))) throw new Error('refused: needs owner apply, its automation has extra rights');
  try { await git('apply', '--index', '--whitespace=nowarn', file); } catch { throw new Error('refused: the patch does not fit the project'); }
  const bad = await changeProblem(git);
  if (bad) throw new Error(`refused: ${bad}`);
  await git(...AUTHOR, 'commit', '--quiet', '--no-verify', '-m', `Worker change ${taskId}`);
  const files = (await git('show', '--stat', '--format=', 'HEAD')).trim();
  if (!push) return { dir, files };
  const branch = `worker/${taskId}`;
  const base = (await git('rev-parse', '--abbrev-ref', 'HEAD')).trim();
  // An earlier try may have pushed the branch and then failed to open the pull request.
  if (!(await git('ls-remote', '--heads', url, `refs/heads/${branch}`)).trim()) await git('push', '--quiet', url, `HEAD:refs/heads/${branch}`);
  const pr = (await run('gh', ['pr', 'create', '--draft', '-R', `mslugga35/${repo}`, '--head', branch, '--base', base, '--title', `Worker change ${taskId}`,
    '--body', `Written by an automated worker for board task ${taskId}, from ${CHANGES}@${sha}. Merge only after an independent review and passing checks.`])).trim();
  return { dir, files, pr };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [repo, sha, taskId, flag] = process.argv.slice(2);
  if (repo === '--auto') {
    if (!process.env.GH_TOKEN) throw new Error('--auto needs its own GH_TOKEN, never the owner\'s login');
    applyAll({ list: JSON.parse(fs.readFileSync(sha, 'utf8')), stateFile: `${sha}.state` }).catch((e) => { console.error(e.message); process.exitCode = 1; });
  } else applyChange({ repo, sha, taskId, push: flag === '--push' }).then((r) => console.log(`${r.files}\n${r.pr || `Checked, nothing pushed. Copy: ${r.dir}`}`), (e) => { console.error(e.message); process.exitCode = 1; });
}
