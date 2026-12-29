// Controlled development (owner v55). The AI run only EDITS FILES inside one fresh copy: no shell, no git, no GitHub, no board.
// The worker's GitHub key is READ-ONLY on every project, so it can never push to one, start its automation or a preview build, or deploy.
// Fixed code here checks the edits and saves them as ONE PATCH FILE on a branch of one private repo that has no automation
// (worker-changes), with a key that works for that repo only. After an independent review, one of the owner's own sessions applies the
// patch to the real project. Merging, deploying and main branches do not exist here.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { forbiddenPath, repoOk } from './isolation.js';

export const CHANGES = 'mslugga35/worker-changes';
export const ALREADY = 'a saved change for this task already exists';
const MAX_FILES = 60; const MAX_BYTES = 1024 * 1024;
const GITHUB_HOST_KEY = 'github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl\n'; // public, from api.github.com/meta
const SECRET = /(eyJ[\w-]{10,}\.[\w-]{10,}|bearer\s+[\w.~+/-]{20}|sk-ant-[\w-]{20}|sk_(live|test)_\w{16}|sb_secret_\w{10}|gh[pousr]_\w{30}|github_pat_\w{20}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY)/i;
/** Known key shapes, this worker's own keys, and any long random-looking string. Checked on added text only. */
export function looksSecret(text, env = process.env) {
  if (SECRET.test(text)) return true;
  if (Object.entries(env).some(([k, v]) => /KEY|TOKEN|SECRET|PASS/i.test(k) && String(v).length >= 12 && text.includes(v))) return true;
  return (text.match(/[A-Za-z0-9_+=-]{32,}/g) || []).some((s) => /[a-z]/.test(s) && /[A-Z]/.test(s) && (s.match(/\d/g) || []).length >= 3);
}
// Nothing a copy contains may run code here: no hooks, no fsmonitor, no symlinks, no submodules, no large-file filters.
export const SAFE = ['-c', 'core.hooksPath=NUL', '-c', 'core.fsmonitor=false', '-c', 'core.symlinks=false', '-c', 'submodule.recurse=false', '-c', 'commit.gpgsign=false',
  '-c', 'filter.lfs.smudge=', '-c', 'filter.lfs.clean=', '-c', 'filter.lfs.process=', '-c', 'filter.lfs.required=false'];
export const AUTHOR = ['-c', 'user.name=mslugga35', '-c', 'user.email=200022958+mslugga35@users.noreply.github.com'];

/**
 * Why gh or git failed, in fixed words only ('HTTP 404', 'not found', 'network', or ''): never the tool's own text, which can hold paths or
 * values. Without it every failure read "gh api failed" and 123 hourly failures on one repo never said whether it was 404, 401 or the network.
 */
export function failReason(stderr) {
  const s = String(stderr || ''); const http = /HTTP (\d{3})\b/.exec(s);
  if (http) return `HTTP ${http[1]}`;
  if (/repository not found|not found/i.test(s)) return 'not found';
  if (/could not resolve|unable to connect|error connecting|timed? ?out/i.test(s)) return 'network';
  return '';
}

export function tool(exe, args, opts = {}) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1' };
  for (const k of Object.keys(env)) if (/CROSSWALK_|OAUTH_TOKEN|ROUTINE_FIRE|ANTHROPIC_API_KEY|^GIT_(DIR|WORK_TREE|CONFIG|SSH)/i.test(k)) delete env[k];
  return new Promise((resolve, reject) => {
    execFile(exe, args, { env, timeout: 180000, windowsHide: true, shell: false, maxBuffer: 20 * 1024 * 1024, ...opts }, (e, out, err) => (e ? reject(Object.assign(new Error(`${exe} ${args.find((a) => !a.startsWith('-') && !a.includes('=')) || ''} failed`), { reason: failReason(err) })) : resolve(String(out))));
  });
}

/**
 * What is wrong with the staged change, or ''. Git's own view of it, used when a change is saved AND again when it is applied:
 * only ordinary text files, no protected names, no new programs, links or submodules, no binaries, no secrets.
 */
export async function changeProblem(git, title = '') {
  const raw = (await git('diff', '--cached', '--raw', '-z', '--no-renames', '--no-abbrev')).split('\0').filter(Boolean);
  if (!raw.length) return 'no changes';
  if (raw.length / 2 > MAX_FILES) return 'too many files';
  for (let i = 0; i < raw.length; i += 2) {
    const [from, to] = raw[i].slice(1).split(' ');
    if (forbiddenPath(raw[i + 1])) return 'protected file changed';
    if (to !== '000000' && to !== '100644' && !(to === '100755' && from === to)) return 'not a plain file';
  }
  const stat = (await git('diff', '--cached', '--numstat', '-z', '--no-renames', '--no-ext-diff', '--no-textconv')).split('\0');
  if (stat.some((l) => l.startsWith('-\t-\t'))) return 'binary file changed';
  const files = raw.filter((_, i) => i % 2);
  if (files.every((f) => /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?)$/i.test(f))) return 'only a lock file changed';
  const added = (await git('diff', '--cached', '-U0', '--no-renames', '--no-ext-diff', '--no-textconv', '--text')).split('\n').filter((l) => l.startsWith('+')).join('\n');
  return looksSecret(`${files.join('\n')}\n${title}\n${added}`) ? 'looks like a secret' : '';
}

/** The worker makes its own key for worker-changes. Only the public half (changes-key.pub) ever leaves this Windows user. */
export async function ensureKey({ home, machine = 'PC1', run = tool }) {
  const file = path.join(home, 'creds', 'changes-key');
  if (fs.existsSync(file)) return file;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', `museops-${machine.toLowerCase()}`, '-f', file]);
  fs.copyFileSync(`${file}.pub`, path.join(home, 'changes-key.pub'));
  fs.writeFileSync(path.join(home, 'creds', 'known_hosts'), GITHUB_HOST_KEY);
  return file;
}
function changesGit(home) {
  const p = (f) => path.join(home, 'creds', f).replace(/\\/g, '/');
  return [...SAFE, '-c', `core.sshCommand=ssh -F none -i "${p('changes-key')}" -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=15 -o ServerAliveInterval=10 -o ServerAliveCountMax=2 -o StrictHostKeyChecking=yes -o "UserKnownHostsFile=${p('known_hosts')}"`];
}

/** True when a file of the copy holds a known key shape, or is an env or key file by name. Links are not followed; an unreadable or huge file counts as a hit. */
export function holdsSecret(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === '.git' && e.isDirectory()) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (holdsSecret(p)) return true; continue; }
    if (!e.isFile()) continue;
    if (/^\.env(\..+)?$|\.(pem|p12|pfx|key)$/i.test(e.name) && !/\.(example|sample|template)$/i.test(e.name)) return true;
    try { if (fs.statSync(p).size > 50 * 1024 * 1024 || SECRET.test(fs.readFileSync(p, 'latin1'))) return true; } catch { return true; }
  }
  return false;
}

/** Throws unless GitHub lets this worker's own key WRITE to worker-changes. A dry run: GitHub checks the right to push, nothing is sent. */
export async function changesWritable({ home, run = tool }) {
  const dir = path.join(home, 'push-check');
  if (!fs.existsSync(path.join(dir, '.git', 'refs', 'heads', 'check'))) {
    fs.mkdirSync(dir, { recursive: true });
    await run('git', [...SAFE, '-C', dir, 'init', '--quiet', '-b', 'check']);
    await run('git', [...SAFE, ...AUTHOR, '-C', dir, 'commit', '--quiet', '--no-verify', '--allow-empty', '-m', 'push check']);
  }
  await run('git', [...changesGit(home), '-C', dir, 'push', '--dry-run', '--quiet', `git@github.com:${CHANGES}.git`, 'HEAD:refs/heads/push-check']);
}

/** No sign-in at all: only a public project can be cloned, whatever this account's git has stored. */
const ANONYMOUS = ['-c', 'credential.helper=', '-c', 'credential.https://github.com.helper='];
/** The sign-in of this one git command, through gh. No key in an argument, in the address or in the copy's .git\config (`git -c` is not saved). */
const SIGNED_IN = [...ANONYMOUS, '-c', 'credential.https://github.com.helper=!gh auth git-credential'];

/**
 * A fresh copy of the project, with the task text where only this run can read it. Returns what publish() needs.
 * privateOk (P0-1218): true only from the [DEV] caller, for a project in config.json "privateDev". A [DEV] run has no shell and no web. The [EXEC]
 * sandbox has both, and exec-broker.js uses this function too, so it never passes privateOk: without it the clone is anonymous.
 */
export async function prepare({ home, workDir, taskId, repo, details = '', machine = 'PC1', run = tool, privateOk = false }) {
  if (!repoOk(repo) || !/^PC[12]$/.test(machine) || !/^\w{2,20}$/.test(taskId)) throw new Error('repo not allowed');
  const head = `${machine.toLowerCase()}/${taskId}`;
  const dir = path.join(workDir, 'dev', taskId);
  // An earlier run already saved a change for this task: never spend a second AI run on it.
  await ensureKey({ home, machine, run });
  const taken = await run('git', [...changesGit(home), 'ls-remote', '--heads', `git@github.com:${CHANGES}.git`, `refs/heads/pc1/${taskId}`, `refs/heads/pc2/${taskId}`]);
  if (taken.trim()) throw new Error(ALREADY);
  for (const d of [dir, `${dir}-out`]) fs.rmSync(d, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  await run('git', [...SAFE, ...(privateOk === true ? SIGNED_IN : ANONYMOUS), 'clone', '--quiet', '--depth', '1', '--no-recurse-submodules', `https://github.com/mslugga35/${repo}.git`, dir]);
  // A key that is committed in a private project would be read by the AI run: such a project is not worked on until it is cleaned.
  if (privateOk === true && holdsSecret(dir)) { fs.rmSync(dir, { recursive: true, force: true }); throw new Error('a committed file looks like a secret'); }
  const base = (await run('git', [...SAFE, '-C', dir, 'rev-parse', 'HEAD'])).trim();
  fs.writeFileSync(path.join(dir, '.git', 'TASK.md'), String(details).slice(0, 20000));
  return { home, dir, base, head, ...(privateOk === true ? { private: true } : {}), config: fs.readFileSync(path.join(dir, '.git', 'config'), 'utf8') };
}

const clean = (s, n) => String(s || '').replace(/[@<>`]/g, '').replace(/[^\x20-\x7E]/g, ' ').slice(0, n).trim();
/**
 * A path segment Windows treats as a device or rewrites (L2): CON, PRN, AUX, NUL, COM0-9, LPT0-9 (also the superscript digits), CONIN$,
 * CONOUT$, CLOCK$, with or without an extension, and any name that ends in a dot or a space (Windows drops those, so two names meet).
 */
export const windowsBadName = (seg) => {
  const s = String(seg);
  return !s || /[. ]$/.test(s) || /^(con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3]|conin\$|conout\$|clock\$)$/i.test(s.split('.')[0].trimEnd());
};

/**
 * Exec results (P0-1218 Phase B): summary.md + files/** of one exec run, already validated by exec-broker.js, saved on worker-changes
 * ref results/<pc>/<taskId> (never pc[12]/<id>: apply --auto reads those, and they hold one <repo>.patch only). Same key and SAFE git config
 * as publish(). The content comes from memory, so nothing on disk is followed. Returns { sha, ref }.
 */
export async function publishResults({ home, workDir, taskId, machine, summary = '', files = [], run = tool }) {
  if (!/^PC[12]$/.test(machine) || !/^[a-z0-9]{6}$/.test(taskId)) throw new Error('bad results request');
  const ref = `results/${machine.toLowerCase()}/${taskId}`;
  if (!/^results\/pc[12]\/[a-z0-9]{6}$/.test(ref)) throw new Error('bad results ref');
  const dir = path.join(workDir, 'results', taskId);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const write = (rel, text) => {
    if (forbiddenPath(rel) || rel.split('/').some((p) => p === '..' || p === '.' || windowsBadName(p))) throw new Error('bad results path');
    const to = path.join(dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.writeFileSync(to, text, { flag: 'wx' });
  };
  write('summary.md', String(summary || '(no summary)'));
  for (const f of files) write(`files/${f.rel}`, f.content);
  const save = (...a) => run('git', [...changesGit(home), '-c', 'core.autocrlf=false', ...AUTHOR, '-C', dir, ...a]);
  await save('init', '--quiet', '-b', 'result');
  await save('add', '--all');
  await save('commit', '--quiet', '--no-verify', '-m', `exec result ${machine} ${taskId}`);
  const sha = (await save('rev-parse', 'HEAD')).trim();
  // Retry-safe (L4): a retry of the same task makes a new root commit, which a plain push refuses as non-fast-forward. The push replaces
  // the ref only when it still holds what ls-remote saw just now (or is absent), and only this worker's own results/pc<n>/<id> ref
  // (checked above): never a pc[12]/ patch ref, never another worker's ref.
  const seen = (await save('ls-remote', '--heads', `git@github.com:${CHANGES}.git`, `refs/heads/${ref}`)).trim().split(/\s+/)[0] || '';
  if (seen && !/^[0-9a-f]{40}$/.test(seen)) throw new Error('bad results ref state');
  await save('push', '--quiet', `--force-with-lease=refs/heads/${ref}:${seen}`, `git@github.com:${CHANGES}.git`, `HEAD:refs/heads/${ref}`);
  return { sha, ref };
}

/** Checks the edits and saves them as <repo>.patch on this task's branch of worker-changes. Returns { sha } or { refused: reason }. */
export async function publish({ clone, taskId, repo, title, run = tool }) {
  const { home, dir, base, head } = clone;
  if (!repoOk(repo) || !/^pc[12]\/\w{2,20}$/.test(head)) return { refused: 'repo not allowed' };
  const git = (...a) => run('git', [...SAFE, '-C', dir, ...a]);
  if (fs.readFileSync(path.join(dir, '.git', 'config'), 'utf8') !== clone.config) return { refused: 'git settings changed' };
  if ((await git('rev-parse', 'HEAD')).trim() !== base) return { refused: 'unexpected commits' };
  await git('add', '--all');
  const files = (await git('diff', '--cached', '--name-only', '--no-renames', '-z')).split('\0').filter(Boolean);
  const bad = await changeProblem(git, title);
  if (bad) return { refused: bad };
  for (const f of files) {
    const p = path.join(dir, f);
    if (!fs.existsSync(p)) continue; // deleted
    const st = fs.lstatSync(p);
    if (!st.isFile() || st.size > MAX_BYTES) return { refused: 'file too large or not a plain file' };
  }
  const name = `${clean(title, 80) || 'change'} (${taskId})`;
  await git(...AUTHOR, 'commit', '--quiet', '--no-verify', '-m', name);
  const out = `${dir}-out`;
  fs.mkdirSync(out, { recursive: true });
  await git('format-patch', '-1', '--quiet', '--no-renames', '--no-ext-diff', '--no-textconv', `--base=${base}`, `--output=${path.join(out, `${repo}.patch`)}`);
  const save = (...a) => run('git', [...changesGit(home), '-c', 'core.autocrlf=false', ...AUTHOR, '-C', out, ...a]);
  await save('init', '--quiet', '-b', 'change');
  await save('add', `${repo}.patch`);
  await save('commit', '--quiet', '--no-verify', '-m', `${repo}: ${name}`);
  const sha = (await save('rev-parse', 'HEAD')).trim();
  await save('push', '--quiet', `git@github.com:${CHANGES}.git`, `HEAD:refs/heads/${head}`);
  return { sha };
}
