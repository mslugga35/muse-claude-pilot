// Job manifest validation (spec/job-manifest.schema.json). Pure, no I/O. Strict: unknown keys are refused, so a field a
// reviewer never saw can never change what runs. Employer isolation reuses the worker's own guard (pc2-worker/isolation.js).
import path from 'node:path';
import { mentionsEmployer, repoOk, forbiddenPath } from '../pc2-worker/isolation.js';
import { canonicalJson, isHash } from './canon.js';

export const RISK_ORDER = ['routine', 'privileged', 'credential', 'security-boundary', 'updater'];
export const INTERPRETERS = ['powershell', 'pwsh', 'bash', 'python', 'node', 'cmd', 'exec'];
// Privileged work is NOT a script: it is one of these named functions of the JEA endpoint (Windows) or of maint-op (Linux).
// Each takes only the manifest hash; the endpoint re-checks the approval itself before it does anything.
export const OPERATIONS = Object.freeze({
  'Install-WorkerRelease': { minClass: 'updater' },
  'Restart-WorkerTask': { minClass: 'privileged' },
  'Register-ApprovedTask': { minClass: 'security-boundary' },
});
const ID = /^[a-z0-9][a-z0-9-]{2,63}$/;
const MACHINE = /^[A-Za-z0-9-]{2,32}$/;
const SECRET = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?Z$/;
const IDENTITY = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$/;

const keysOk = (o, allowed, req = []) => !!o && typeof o === 'object' && !Array.isArray(o)
  && Object.keys(o).every((k) => allowed.includes(k)) && req.every((k) => o[k] !== undefined);
const re = (r, v) => typeof v === 'string' && r.test(v); // no coercion: an array or number is not a string
const int = (v, min, max) => Number.isSafeInteger(v) && v >= min && v <= max;
const str = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max;

function stepErrors(name, s) {
  const e = [];
  if (!keysOk(s, ['interpreter', 'interpreter_path', 'source', 'args', 'timeout_sec', 'cwd'], ['interpreter', 'source'])) return [`${name}: bad keys`];
  if (!INTERPRETERS.includes(s.interpreter)) e.push(`${name}.interpreter`);
  if (s.interpreter === 'exec' || s.interpreter_path !== undefined) {
    if (!str(s.interpreter_path, 260) || !(path.win32.isAbsolute(s.interpreter_path) || s.interpreter_path.startsWith('/'))) e.push(`${name}.interpreter_path must be absolute`);
  }
  const src = s.source;
  if (keysOk(src, ['inline'], ['inline'])) {
    if (!str(src.inline, 200000)) e.push(`${name}.source.inline`);
  } else if (keysOk(src, ['repo', 'commit', 'path', 'sha256'], ['repo', 'commit', 'path', 'sha256'])) {
    const m = typeof src.repo === 'string' ? /^([A-Za-z0-9-]{1,39})\/([A-Za-z0-9][\w.-]{0,99})$/.exec(src.repo) : null;
    if (!m || !repoOk(m[2])) e.push(`${name}.source.repo`);
    if (!re(/^[0-9a-f]{40}$/, src.commit)) e.push(`${name}.source.commit must be a full 40-hex SHA`);
    if (!str(src.path, 300) || src.path.startsWith('/') || src.path.split('/').some((p) => p === '..' || p === '.' || !p) || forbiddenPath(src.path)) e.push(`${name}.source.path`);
    if (!isHash(src.sha256)) e.push(`${name}.source.sha256`);
  } else e.push(`${name}.source must be {inline} or {repo,commit,path,sha256}`);
  if (s.args !== undefined && !(Array.isArray(s.args) && s.args.length <= 64 && s.args.every((a) => typeof a === 'string' && a.length <= 4000))) e.push(`${name}.args`);
  if (s.timeout_sec !== undefined && !int(s.timeout_sec, 1, 86400)) e.push(`${name}.timeout_sec`);
  if (s.cwd !== undefined && !(str(s.cwd, 260) && (path.win32.isAbsolute(s.cwd) || s.cwd.startsWith('/')))) e.push(`${name}.cwd must be absolute`);
  return e;
}

/** The same parameter rules the endpoint enforces again (jea/MuseOpsMaint.psm1, linux/maint-op). */
export function opParamErrors(name, p, machines) {
  const e = [];
  if (name === 'Restart-WorkerTask') {
    if (!keysOk(p, ['task'], ['task']) || !/^MuseOps-PC[12]Worker$/.test(p.task)) e.push('params.task must be MuseOps-PC1Worker or MuseOps-PC2Worker');
  } else if (name === 'Register-ApprovedTask') {
    if (!keysOk(p, ['name', 'user', 'interpreter', 'script', 'every_minutes'], ['name', 'user', 'interpreter', 'script', 'every_minutes'])) return ['params: name, user, interpreter, script, every_minutes'];
    if (!/^MuseOps-Job-[A-Za-z0-9-]{1,40}$/.test(p.name)) e.push('params.name');
    if (!/^museops-[a-z0-9-]{1,30}$/.test(p.user)) e.push('params.user (a museops-* non-admin account)');
    if (!['powershell', 'node'].includes(p.interpreter)) e.push('params.interpreter');
    if (!keysOk(p.script, ['repo', 'commit', 'path', 'sha256'], ['repo', 'commit', 'path', 'sha256']) || !/^mslugga35\/[A-Za-z0-9][\w.-]{0,99}$/.test(p.script.repo) || !repoOk(p.script.repo.split('/')[1])
      || !/^[0-9a-f]{40}$/.test(p.script.commit) || !isHash(p.script.sha256) || !/^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*\.(ps1|js|mjs)$/.test(p.script.path) || p.script.path.includes('..') || forbiddenPath(p.script.path)) e.push('params.script');
    if (!int(p.every_minutes, 5, 1440)) e.push('params.every_minutes');
  } else if (name === 'Install-WorkerRelease') {
    if (!keysOk(p, ['repo', 'commit', 'machine', 'installer', 'lists', 'files', 'reinstall'], ['repo', 'commit', 'machine', 'installer', 'lists', 'files'])) return ['params: repo, commit, machine, installer, lists, files[, reinstall]'];
    if (p.repo !== 'mslugga35/muse-claude-pilot') e.push('params.repo');
    if (!/^[0-9a-f]{40}$/.test(p.commit)) e.push('params.commit');
    if (!/^PC[12]$/.test(p.machine) || machines.length !== 1 || machines[0] !== p.machine) e.push('params.machine must equal the single target machine');
    if (p.installer !== 'tools/pc2-worker/install-safe.ps1') e.push('params.installer');
    if (p.lists !== 'installed') e.push('params.lists');
    if (p.reinstall !== undefined && typeof p.reinstall !== 'boolean') e.push('params.reinstall');
    const f = p.files;
    if (!f || typeof f !== 'object' || Array.isArray(f) || !Object.keys(f).length || Object.keys(f).length > 80
      || !Object.entries(f).every(([k, v]) => /^tools\/(pc2-worker|wake-poller)\/[A-Za-z0-9_.-]+$/.test(k) && !k.includes('..') && isHash(v))
      || !f['tools/pc2-worker/install-safe.ps1']) e.push('params.files (tools/pc2-worker|wake-poller/<file>: sha256, including the installer)');
  }
  return e;
}

/** All schema errors of a manifest; [] means valid. */
export function manifestErrors(m) {
  const top = ['schema', 'id', 'run', 'description', 'author', 'machines', 'risk_class', 'privilege', 'kind', 'steps', 'operation',
    'secrets', 'timeout_sec', 'heartbeat_sec', 'retry_on_interrupt', 'max_attempts', 'expires', 'report_task'];
  if (!keysOk(m, top, ['schema', 'id', 'description', 'author', 'machines', 'risk_class', 'privilege', 'kind', 'expires'])) return ['unknown or missing top-level keys'];
  const e = [];
  if (m.schema !== 'museops.job/1') e.push('schema');
  if (!re(ID, m.id)) e.push('id');
  if (m.run !== undefined && !re(/^[A-Za-z0-9._-]{1,64}$/, m.run)) e.push('run');
  if (!str(m.description, 1000)) e.push('description');
  if (!re(IDENTITY, m.author)) e.push('author');
  if (!(Array.isArray(m.machines) && m.machines.length >= 1 && m.machines.length <= 16 && m.machines.every((x) => re(MACHINE, x)))) e.push('machines');
  if (!RISK_ORDER.includes(m.risk_class)) e.push('risk_class');
  if (!['user', 'worker', 'system'].includes(m.privilege)) e.push('privilege');
  if (!['script', 'operation'].includes(m.kind)) e.push('kind');
  if (typeof m.expires !== 'string' || !ISO.test(m.expires) || Number.isNaN(Date.parse(m.expires))) e.push('expires (UTC ISO, ends in Z)');
  if (m.secrets !== undefined && !(Array.isArray(m.secrets) && m.secrets.length <= 16 && m.secrets.every((x) => re(SECRET, x)) && new Set(m.secrets).size === m.secrets.length)) e.push('secrets');
  if (m.timeout_sec !== undefined && !int(m.timeout_sec, 1, 86400)) e.push('timeout_sec');
  if (m.heartbeat_sec !== undefined && !int(m.heartbeat_sec, 5, 3600)) e.push('heartbeat_sec');
  if (m.retry_on_interrupt !== undefined && typeof m.retry_on_interrupt !== 'boolean') e.push('retry_on_interrupt');
  if (m.max_attempts !== undefined && !int(m.max_attempts, 1, 5)) e.push('max_attempts');
  if (m.report_task !== undefined && !re(/^[a-z0-9]{6}$/, m.report_task)) e.push('report_task');
  if (m.kind === 'script') {
    if (m.operation !== undefined) e.push('a script job has no operation');
    if (m.privilege !== 'user') e.push('a script job runs at privilege user only (privileged work is a named operation)');
    if (!keysOk(m.steps, ['preflight', 'run', 'verify', 'rollback'], ['run'])) e.push('steps');
    else for (const [k, s] of Object.entries(m.steps)) e.push(...stepErrors(`steps.${k}`, s));
  }
  if (m.kind === 'operation') {
    if (m.steps !== undefined) e.push('an operation has no steps (the endpoint function owns preflight/verify/rollback)');
    if (m.privilege !== 'system') e.push('an operation runs at privilege system');
    if (!keysOk(m.operation, ['name', 'params'], ['name', 'params']) || !Object.hasOwn(OPERATIONS, String(m.operation.name)) || typeof m.operation.params !== 'object' || Array.isArray(m.operation.params)) e.push('operation (one of the named functions)');
    else e.push(...opParamErrors(m.operation.name, m.operation.params, m.machines));
  }
  if (m.privilege === 'worker') e.push('privilege worker is reserved and not implemented (fail closed)');
  try { canonicalJson(m); } catch (x) { e.push(x.message); }
  return e;
}

/** Every string in the manifest, for the employer scan. */
function strings(v, out = []) {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => strings(x, out));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { out.push(k); strings(x, out); }
  return out;
}
/** Employer / job-search isolation: refuse if any text, path or repo in the manifest touches it. */
export function employerReason(m, extraTexts = []) {
  if (strings(m).some(mentionsEmployer)) return 'employer-isolated: the manifest names employer / job-search resources';
  if (extraTexts.some(mentionsEmployer)) return 'employer-isolated: a script names employer / job-search resources';
  return null;
}

/** Effective risk class = the highest of what the manifest declares and what it actually does. */
export function effectiveClass(m, policy) {
  let c = RISK_ORDER.indexOf(m.risk_class);
  const bump = (name) => { c = Math.max(c, RISK_ORDER.indexOf(name)); };
  if (m.privilege !== 'user') bump('privileged');
  if (m.kind === 'operation' && Object.hasOwn(OPERATIONS, String(m.operation?.name))) bump(OPERATIONS[m.operation.name].minClass);
  for (const s of m.secrets || []) { const c = Object.hasOwn(policy?.secrets || {}, s) ? policy.secrets[s].min_class : null; bump(RISK_ORDER.includes(c) ? c : 'credential'); }
  // Any language is allowed. A binary the owner has not listed in policy.trusted_interpreters is never routine.
  for (const s of Object.values(m.steps || {})) {
    if (s.interpreter_path !== undefined && !(policy?.trusted_interpreters || []).includes(s.interpreter_path)) bump('privileged');
  }
  return RISK_ORDER[c];
}
