// Controlled development (owner v55, Option A). The AI run only EDITS FILES inside one fresh clone: no shell, no git, no GitHub.
// Everything that reaches GitHub is done here, by fixed code, after the run: check the changed files, commit, push to the run's own
// pc1/<task id> (or pc2/) branch (never another ref, never force), open a pull request. Merging, deploying and main branches do not exist here.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { forbiddenPath, repoOk } from './isolation.js';

export const ALREADY = 'a branch for this task already exists';
export const RISKY = 'automation in this project could expose secrets to new code';
/**
 * Would pushing a branch or opening a pull request run this workflow with secrets, write access or on one of the owner's own
 * machines? Checked on every run, so a project that adds such automation later stops being eligible by itself. Reads text, errs on
 * the side of refusing. Pushes to main/master only are fine: no run can push there.
 */
export function workflowRisk(text) {
  const t = String(text).replace(/(^|\s)#.*$/gm, '$1');
  const on = t.split(/^jobs:/m)[0];
  const has = (k) => new RegExp(`(^|[\\s\\[,'"{])${k}['"]?\\s*(:|,|\\]|\\}|$)`, 'm').test(on);
  const m = /^\s+push:\s*\n\s+branches:\s*\[([^\]]*)\]/m.exec(on);
  const mainOnly = m && m[1].split(',').every((b) => /^\s*['"]?(main|master)['"]?\s*$/.test(b));
  const starts = ['pull_request', 'pull_request_target', 'workflow_run', 'create', 'check_run', 'check_suite', 'status', 'deployment', 'deployment_status'].some(has) || (has('push') && !mainOnly);
  if (!starts) return false;
  const rest = t.replace(/secrets\.(GITHUB_TOKEN|NEXT_PUBLIC_\w+)\b/g, '');
  return /\bsecrets\b|:\s*['"]?write|write-all|self-hosted/i.test(rest);
}
const MAX_FILES = 60; const MAX_BYTES = 1024 * 1024;
const SECRET = /(eyJ[\w-]{10,}\.[\w-]{10,}|bearer\s+[\w.~+/-]{20}|sk-ant-[\w-]{20}|sk_(live|test)_\w{16}|sb_secret_\w{10}|gh[pousr]_\w{30}|github_pat_\w{20}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY)/i;
/** Known key shapes, this worker's own keys, and any long random-looking string. Checked on added text only. */
export function looksSecret(text, env = process.env) {
  if (SECRET.test(text)) return true;
  if (Object.entries(env).some(([k, v]) => /KEY|TOKEN|SECRET|PASS/i.test(k) && String(v).length >= 12 && text.includes(v))) return true;
  return (text.match(/[A-Za-z0-9_+=-]{32,}/g) || []).some((s) => /[a-z]/.test(s) && /[A-Z]/.test(s) && (s.match(/\d/g) || []).length >= 3);
}
// Nothing a clone contains may run code here: no hooks, no fsmonitor, no symlinks, no submodules.
const SAFE = ['-c', 'core.hooksPath=NUL', '-c', 'core.fsmonitor=false', '-c', 'core.symlinks=false', '-c', 'submodule.recurse=false', '-c', 'commit.gpgsign=false'];

export function tool(exe, args, opts = {}) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1' };
  for (const k of Object.keys(env)) if (/CROSSWALK_|OAUTH_TOKEN|ROUTINE_FIRE|ANTHROPIC_API_KEY|^GIT_(DIR|WORK_TREE|CONFIG)/i.test(k)) delete env[k];
  return new Promise((resolve, reject) => {
    execFile(exe, args, { env, timeout: 180000, windowsHide: true, shell: false, maxBuffer: 20 * 1024 * 1024, ...opts }, (e, out) => (e ? reject(new Error(`${exe} ${args.find((a) => !a.startsWith('-') && !a.includes('=')) || ''} failed`)) : resolve(String(out))));
  });
}
export function cloneDir(workDir, taskId) {
  if (!/^\w{2,20}$/.test(taskId)) throw new Error('bad task id');
  return path.join(workDir, 'dev', taskId);
}

/** A fresh clone on the run's own branch. Returns { dir, base, branch, config } for publish(). */
export async function prepare({ workDir, taskId, repo, machine = 'PC1', run = tool }) {
  const head = `${machine.toLowerCase()}/${taskId}`;
  if (!repoOk(repo) || !/^PC[12]$/.test(machine)) throw new Error('repo not allowed');
  const dir = cloneDir(workDir, taskId);
  // An earlier run already pushed for this task: never spend a second AI run on a push that would be refused.
  if ((await run('git', [...SAFE, 'ls-remote', '--heads', `https://github.com/mslugga35/${repo}.git`, `refs/heads/${head}`])).trim()) throw new Error(ALREADY);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  await run('git', [...SAFE, 'clone', '--quiet', '--depth', '1', '--no-recurse-submodules', `https://github.com/mslugga35/${repo}.git`, dir]);
  const wf = path.join(dir, '.github', 'workflows');
  if (fs.existsSync(wf) && fs.readdirSync(wf).some((f) => /\.ya?ml$/i.test(f) && workflowRisk(fs.readFileSync(path.join(wf, f), 'utf8')))) throw new Error(RISKY);
  const branch = (await run('git', [...SAFE, '-C', dir, 'rev-parse', '--abbrev-ref', 'HEAD'])).trim();
  const base = (await run('git', [...SAFE, '-C', dir, 'rev-parse', 'HEAD'])).trim();
  return { dir, base, branch, head, machine, config: fs.readFileSync(path.join(dir, '.git', 'config'), 'utf8') };
}

const clean = (s, n) => String(s || '').replace(/[@<>`]/g, '').replace(/[^\x20-\x7E\n]/g, ' ').slice(0, n).trim();

/** Checks the edits, then pushes them to pc1/<task id> and opens a pull request. Returns { pr, sha } or { refused: reason }. */
export async function publish({ clone, taskId, repo, title, run = tool }) {
  const { dir, base, branch, head, machine } = clone;
  if (!repoOk(repo) || !/^pc[12]\/\w{2,20}$/.test(head)) return { refused: 'repo not allowed' };
  const git = (...a) => run('git', [...SAFE, '-C', dir, ...a]);
  if (fs.readFileSync(path.join(dir, '.git', 'config'), 'utf8') !== clone.config) return { refused: 'git settings changed' };
  if ((await git('rev-parse', 'HEAD')).trim() !== base) return { refused: 'unexpected commits' };
  await git('add', '--all');
  const files = (await git('diff', '--cached', '--name-only', '--no-renames', '-z')).split('\0').filter(Boolean);
  if (!files.length) return { refused: 'no changes' };
  if (files.length > MAX_FILES) return { refused: 'too many files' };
  for (const f of files) {
    if (forbiddenPath(f)) return { refused: 'protected file changed' };
    const p = path.join(dir, f);
    if (!fs.existsSync(p)) continue; // deleted
    const st = fs.lstatSync(p);
    if (!st.isFile() || st.size > MAX_BYTES) return { refused: 'file too large or not a plain file' };
  }
  const added = (await git('diff', '--cached', '-U0', '--no-renames', '--no-ext-diff', '--no-textconv', '--text')).split('\n').filter((l) => l.startsWith('+')).join('\n');
  if (looksSecret(`${files.join('\n')}\n${title}\n${added}`)) return { refused: 'looks like a secret' };
  const name = clean(title, 80).replace(/\n/g, ' ') || taskId;
  await git('-c', 'user.name=mslugga35', '-c', 'user.email=200022958+mslugga35@users.noreply.github.com', 'commit', '--quiet', '--no-verify', '-m', `${name} (${taskId})`);
  const sha = (await git('rev-parse', 'HEAD')).trim();
  await git('push', '--quiet', `https://github.com/mslugga35/${repo}.git`, `HEAD:refs/heads/${head}`);
  const url = await run('gh', ['pr', 'create', '-R', `mslugga35/${repo}`, '--head', head, '--base', branch, '--title', `${name} (${taskId})`,
    '--body', `Built by the ${machine} worker for board task ${taskId}. Needs an independent review. Tests were not run on ${machine}; see the checks on this pull request.`]);
  const pr = Number((/\/pull\/(\d+)/.exec(url) || [])[1]);
  return pr ? { pr, sha } : { refused: 'pull request not created' };
}
