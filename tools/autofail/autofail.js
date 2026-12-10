// Autofail: repeated Hetzner service failures become ONE actionable board task. $0, no LLM, no writes on Hetzner.
// Pure decision logic + small I/O seams (ssh runner and board client are injected, so tests need no network).
// Board text is data: nothing read from the board or from logs is ever executed.
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { Crosswalk } from '../wake-poller/poller.js';
import { DEFAULTS as POLLER } from '../wake-poller/lib.js';

const H = 3600 * 1000;
export const CONFIG = Object.freeze({
  windowMs: 24 * H, alertLookbackMs: 26 * H, triggerCount: 3, triggerConsecutive: 2,
  dailyNewCap: 5, cooldownMs: 24 * H, reopenMs: 7 * 24 * H,
  boardName: 'museclaudepilot', assignee: 'Muse', agent: 'Autofail (Claude Code script, PC2)',
  logDir: '/var/log/dailyai-cron',
});

// One read-only command. No redirects, no writes. Constant string: never built from data.
export const REMOTE_COMMAND =
  `echo ===FAILED===; systemctl list-units --failed --plain --no-legend; ` +
  // Filter to the last 26 h BEFORE the tail, so a chatty old log can never push recent alerts out of the 3000-line window.
  // ISO timestamps compare as text. awk only reads; there are no redirects.
  `echo ===ALERTS===; grep -H 'ALERT:' ${CONFIG.logDir}/*.log | ` +
  `awk -v c="$(date -u -d '26 hours ago' +%Y-%m-%dT%H:%M:%SZ)" '{ t = substr($0, index($0, ":") + 1, 20) } t < c { next } { print }' | tail -n 3000; ` +
  `echo ===OK===; for f in ${CONFIG.logDir}/*.log; do grep -H 'OK (' "$f" | tail -n 1; done; ` +
  `echo ===END===`;
export const SSH_ARGS = Object.freeze(['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', 'hetzner', REMOTE_COMMAND]);

/** Default ssh runner: execFile with an argument array, never a shell string. */
export function sshRunner({ execFileImpl = execFile } = {}) {
  return () => new Promise((resolve, reject) => {
    execFileImpl('ssh', [...SSH_ARGS], { timeout: 60000, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (err, stdout) => {
      if (err) reject(new Error(`ssh failed: ${String(err.message).split('\n')[0].slice(0, 200)}`));
      else resolve(String(stdout));
    });
  });
}

// ---------- redaction and normalization ----------
// Vendor-prefixed secrets (no leading \b: they often follow "_" or "-").
const VENDOR_SECRET = /(?:sk_live_|sk_test_|rk_live_|rk_test_|sk-proj-|xox[bap]-|ghp_|gho_|ghs_|ghu_|github_pat_|whsec_)[\w-]+/g;
// name (any prefix/suffix, e.g. STRIPE_SECRET_KEY, "api_key") + ":" or "=" + value (quoted values are redacted whole).
// Every quantifier is bounded (name parts {0,40}, separator whitespace {0,20}) and every line is cut to MAX_LINE first: no ReDoS.
const NAMED_SECRET = /(["']?)([A-Za-z0-9_]{0,40}(?:token|key|secret|passw(?:or)?d)[A-Za-z0-9_]{0,40})(["']?)([ \t]{0,20}[:=][ \t]{0,20})("[^"\n]*"|'[^'\n]*'|[^\s,;}]+)/gi;
export const MAX_LINE = 2000;
export function redactSecrets(value) {
  return String(value).split(/\r?\n/).map((l) => redactLine(l.length > MAX_LINE ? `${l.slice(0, MAX_LINE)}...` : l)).join('\n');
}
function redactLine(value) {
  return value
    .replace(/sk-ant-[\w-]+/g, 'sk-ant-[REDACTED]')
    .replace(VENDOR_SECRET, '[REDACTED]')
    .replace(/Bearer\s+[\w.~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\beyJ[\w-]{5,}\.[\w-]{5,}\.[\w-]*/g, '[REDACTED-JWT]')
    .replace(NAMED_SECRET, (m, q1, name, q2, sep) => `${q1}${name}${q2}${sep}[REDACTED]`)
    .replace(/\b[0-9a-fA-F]{32,}\b/g, '[REDACTED]')
    .replace(/[A-Za-z0-9+/_-]{32,}={0,2}/g, (m) => (/[a-z]/.test(m) && /[A-Z]/.test(m) && /\d/.test(m) ? '[REDACTED]' : m));
}

/** Cause text with everything that varies run to run removed, so the same fault always gives the same key. */
export function normalizeCause(cause) {
  return redactSecrets(cause).toLowerCase()
    .replace(/\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?z?/g, ' ')
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, ' ')
    .replace(/\$\s?\d[\d,]*(?:\.\d+)?/g, ' ')
    .replace(/\d+(?:\.\d+)?\s?%/g, ' ')
    .replace(/\b0x[0-9a-f]+\b/g, ' ')
    .replace(/\b(?=[0-9a-f]*\d)[0-9a-f]{7,}\b/g, ' ')
    .replace(/\d+(?:\.\d+)?/g, ' ')
    .replace(/[^\w\s.:/\-\[\]()]/g, ' ')
    .replace(/\s+/g, ' ').trim();
}
export const dedupeKey = (job, cause) => `${job}|${normalizeCause(cause)}`;

// Noise units that fail or flap on their own and mean nothing.
export const IGNORE_UNITS = [/^user@[^/]*\.service$/, /^run-[^/]*\.scope$/, /^session-[^/]*\.scope$/];
export const isIgnoredUnit = (u) => IGNORE_UNITS.some((re) => re.test(u));

// ---------- parsing ----------
const SECTIONS = ['FAILED', 'ALERTS', 'OK'];
const UNIT_RE = /^[\w@.:\\-]+\.(service|timer|socket|mount|scope|path|target|device|swap|automount|slice)$/;
const LOG_LINE = /^(?<file>\/[^:\s]+\.log):(?<ts>\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\s+(?:\[(?<job>[^\]]+)\]\s+)?(?<rest>.*)$/;

/** Parse the ssh output. Throws on anything unparseable (fail closed: create nothing). */
export function parseOutput(text, now = new Date()) {
  const raw = String(text ?? '');
  const lines = raw.split(/\r?\n/);
  const idx = {};
  for (const s of [...SECTIONS, 'END']) {
    const i = lines.findIndex((l) => l.trim() === `===${s}===`);
    if (i < 0) throw new Error(`unparseable output: marker ${s} missing`);
    idx[s] = i;
  }
  if (!(idx.FAILED < idx.ALERTS && idx.ALERTS < idx.OK && idx.OK < idx.END)) throw new Error('unparseable output: markers out of order');
  const body = (a, b) => lines.slice(idx[a] + 1, idx[b]).map((l) => l.trimEnd()).filter((l) => l.trim());
  const nowMs = +now;

  const units = []; let badUnit = 0;
  const failedLines = body('FAILED', 'ALERTS');
  for (const l of failedLines) {
    const tok = l.replace(/^[●*\s]+/, '').split(/\s+/);
    if (UNIT_RE.test(tok[0])) units.push({ unit: tok[0], desc: tok.slice(4).join(' ') });
    else badUnit += 1;
  }
  if (failedLines.length && badUnit === failedLines.length) throw new Error('unparseable output: failed-units section');

  const events = [];
  let badAlert = 0; const alertLines = body('ALERTS', 'OK');
  for (const l of alertLines) {
    const m = LOG_LINE.exec(l);
    const at = m ? m.groups.rest.indexOf('ALERT:') : -1;
    if (!m || at < 0) { badAlert += 1; continue; }
    const ts = Date.parse(m.groups.ts);
    if (!Number.isFinite(ts) || ts < nowMs - CONFIG.alertLookbackMs || ts > nowMs + 5 * 60000) continue; // outside the 26 h window
    events.push({
      job: m.groups.job || path.posix.basename(m.groups.file, '.log'), cause: m.groups.rest.slice(at + 6).trim() || 'ALERT',
      ts, kind: 'job', logPath: m.groups.file,
    });
  }
  if (alertLines.length && badAlert === alertLines.length) throw new Error('unparseable output: alerts section');
  // Lines that did not match the log format are counted and reported, never dropped silently.
  const unmatched = badAlert + badUnit;

  const okAt = {};
  for (const l of body('OK', 'END')) {
    const m = LOG_LINE.exec(l);
    if (!m) continue;
    // A real success only: "OK (" right after the job tag. A skipped or refused run is never OK.
    if (!/^OK \(/.test(m.groups.rest) || /skipp|refus/i.test(m.groups.rest)) continue;
    const job = m.groups.job || path.posix.basename(m.groups.file, '.log');
    const ts = Date.parse(m.groups.ts);
    if (Number.isFinite(ts) && ts > (okAt[job] || 0)) okAt[job] = ts;
  }

  for (const u of units) {
    if (isIgnoredUnit(u.unit)) continue;
    events.push({ job: u.unit, cause: `systemd unit failed${u.desc ? `: ${u.desc}` : ''}`, ts: nowMs, kind: 'unit', logPath: `journalctl -u ${u.unit} (on hetzner)` });
  }
  return { events, okAt, unmatched };
}

// ---------- state ----------
export function defaultStateFile(env = process.env) {
  const dir = env.AUTOFAIL_STATE_DIR || path.join(env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'muse-ops-worker');
  return path.join(dir, 'autofail-state.json');
}
export const LABEL_RE = /^[A-Z][A-Z0-9_-]{0,15}$/;
export function validateLabel(label) { if (label && !LABEL_RE.test(label)) throw new Error('bad label (must match ^[A-Z][A-Z0-9_-]{0,15}$)'); return label || ''; }
export function resolveStateFile({ stateDir, env = process.env, label = '' } = {}) {
  validateLabel(label); // before the label is used in a file name: no path traversal
  const base = stateDir ? path.join(stateDir, 'autofail-state.json') : defaultStateFile(env);
  return label ? base.replace(/\.json$/, `-${label}.json`) : base; // a labelled (test) run never shares production state
}
/** Replaces the ssh runner with recorded output (--fixture): no network, nothing on Hetzner is touched. */
export function fixtureRunner(file) { return async () => fs.readFileSync(file, 'utf8'); }
export function loadState(file) {
  if (!fs.existsSync(file)) return { version: 1, keys: {}, day: { date: '', created: 0 } };
  const s = JSON.parse(fs.readFileSync(file, 'utf8')); // corrupt file throws: fail closed
  return { version: 1, keys: {}, day: { date: '', created: 0 }, ...s };
}
export function saveState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`; // unique name: two writers never share a temp file
  try {
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, file); // atomic replace
  } catch (e) { try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ } throw e; }
}

/**
 * Exclusive lock (open with 'wx'): a second concurrent run gets null and must exit without doing anything.
 * A lock older than staleMs is taken over: the stale file is removed (only if it is unchanged since we read it), then a
 * FRESH lock is created atomically with 'wx'. A lock is never renamed back. If another racer creates its lock first, our
 * 'wx' fails on a fresh file and we back off. staleMs (15 min) MUST exceed the longest possible run: the ssh timeout
 * (60 s) plus every board call (20 s each), or a live run could lose its lock.
 */
export const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
export function acquireLock(file, now = Date.now(), staleMs = 15 * 60 * 1000, wait = () => sleepSync(50)) {
  const lock = `${file}.lock`;
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  const token = `${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  for (let i = 0; i < 3; i += 1) {
    try {
      const fd = fs.openSync(lock, 'wx');
      fs.writeSync(fd, JSON.stringify({ token, at: new Date(now).toISOString() })); fs.closeSync(fd);
      // Race check: after 50 ms our random token must still be what the lock file holds, else another run won: exit.
      wait();
      try { if (JSON.parse(fs.readFileSync(lock, 'utf8')).token !== token) return null; } catch { return null; }
      return () => { try { if (JSON.parse(fs.readFileSync(lock, 'utf8')).token === token) fs.rmSync(lock, { force: true }); } catch { /* gone or not ours */ } };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let snap; let age;
      try { snap = fs.readFileSync(lock, 'utf8'); age = now - fs.statSync(lock).mtimeMs; } catch { continue; } // vanished: retry the create
      if (age < staleMs) return null;
      try { if (fs.readFileSync(lock, 'utf8') !== snap) return null; fs.rmSync(lock, { force: true }); } catch { return null; } // changed under us: someone else took over
    }
  }
  return null;
}

// ---------- board text ----------
// Day buckets (daily cap, one update per day, rollup) are UTC dates, not Eastern.
const iso = (ms) => new Date(ms).toISOString();
const shortCause = (c) => redactSecrets(c).replace(/\s+/g, ' ').trim().slice(0, 70);
const sha1 = (s) => crypto.createHash('sha1').update(String(s)).digest('hex');
/** Unique marker written into the task details; used to find our own task if the add reply was lost. */
export const tagFor = (key, label = '') => `autofail:${label ? `${label.toLowerCase()}-` : ''}${sha1(key).slice(0, 12)}`;

function taskDetails(ks, now) {
  const isUnit = ks.kind === 'unit';
  return [
    `Service: ${ks.job} (${isUnit ? 'systemd unit' : 'cron job'}) on the Hetzner server`,
    `First failure: ${iso(ks.firstTs)}`,
    `Last failure: ${iso(ks.lastFailTs)}`,
    `Failures in the last 24 h: ${ks.events.filter((t) => t > +now - CONFIG.windowMs).length}`,
    `Cause line (redacted): ${redactSecrets(ks.causeRaw).slice(0, 500)}`,
    `Log: ${ks.logPath}`,
    `Suggested owner: Muse for triage; Matt only if the fix needs a credential, spending or a production change.`,
    `What a fix looks like: find why ${ks.job} fails (read the log above, read-only), fix the cause, then confirm ` +
      `${isUnit ? 'the unit is absent from systemctl --failed (this task closes by itself after 2 consecutive polls without it)' : 'the job logs a real "OK (" line after the last failure (that closes this task by itself)'}.`,
    `Opened automatically by tools/autofail (no LLM). Dedupe key: ${ks.key}`,
  ].join('\n');
}
const count24 = (ks, now) => ks.events.filter((t) => t > +now - CONFIG.windowMs).length;
const triggered = (ks, now) => count24(ks, now) >= CONFIG.triggerCount || ks.consecutive >= CONFIG.triggerConsecutive || ks.triggerPending === true;

// ---------- anchor-post task creation ----------
/**
 * `tasks add` has no idempotency key and cannot be searched, so every create goes through an ANCHOR POST:
 *  1. write the pending tag to state; 2. post the anchor (post HAS an idempotency key, so a retry is safe) and save its id;
 *  3. `tasks add` with post: <anchorId>, which links task and post both ways. If the add reply is lost, a later poll opens
 *  the anchor and reads the linked task id from it (board.findLinkedTask) and adopts that task.
 * h/f name where the pending fields live (a key's state, or the day record for the rollup).
 */
export async function createWithAnchor({ h, f, tag, brief, today, spec, board, persist }) {
  h[f.tag] ||= tag;
  persist(); // write-ahead: pending is on disk BEFORE anything reaches the board
  if (!h[f.anchor]) { h[f.anchor] = await board.postAnchor({ brief, idempotencyKey: `autofail-${tag}-${today}` }); persist(); }
  return board.addTask({ ...spec, details: `${spec.details}\nTag: ${tag}`, post: h[f.anchor] });
}
export const ours = (t) => t && typeof t.id === 'string' && String(t.title || '').startsWith('[AUTOFAIL]'); // adopt only our own tasks

// ---------- one poll ----------
/**
 * board: { addTask({title,for,details}) -> id, postAnchor({brief,idempotencyKey}) -> postId, findLinkedTask(postId) -> {id,title,done}|null, addPost({brief,body,task,idempotencyKey}), doneTask(id,note), reopenTask(id) }
 * Mutates state; persist() is called after every successful board write, so a later failure never loses a handled key.
 * Task creation is write-ahead: the key is saved as pending (with its tag) BEFORE the add, because `tasks add` has no
 * idempotency key. A later poll finds a pending key's task by tag and adopts it instead of creating another.
 * A board error leaves that key unhandled (retried next poll) and is returned in errors.
 */
export async function processPoll({ parsed, state, board, now = new Date(), persist = () => {}, label = '' }) {
  validateLabel(label);
  const lp = label ? `${label.toLowerCase()}-` : '';
  const prefix = label ? `[AUTOFAIL][${label}]` : '[AUTOFAIL]'; // a labelled run never shares a tag or a title prefix with production
  const nowMs = +now; const today = iso(nowMs).slice(0, 10);
  const actions = []; const errors = [];
  if (state.day.date !== today) state.day = { date: today, created: 0 };

  // 1. fold this poll's events into per-key state
  const groups = new Map();
  for (const e of parsed.events) {
    const key = dedupeKey(e.job, e.cause);
    if (!groups.has(key)) groups.set(key, { ...e, key, tss: [] });
    const g = groups.get(key); g.tss.push(e.ts); if (e.ts >= g.ts) Object.assign(g, { ts: e.ts, cause: e.cause, logPath: e.logPath });
  }
  const fresh = new Set();
  for (const [key, g] of groups) {
    const ks = (state.keys[key] ||= { key, job: g.job, kind: g.kind, events: [], consecutive: 0, lastEventTs: 0, taskId: null });
    const news = [...new Set(g.tss)].filter((t) => t > (ks.lastEventTs || 0));
    if (news.length) {
      fresh.add(key);
      ks.events = [...ks.events, ...news].filter((t) => t > nowMs - 2 * CONFIG.windowMs).slice(-500);
      ks.lastEventTs = Math.max(ks.lastEventTs || 0, ...news);
      ks.firstTs ||= Math.min(...news); ks.lastFailTs = Math.max(ks.lastFailTs || 0, ...news);
      Object.assign(ks, { causeRaw: g.cause, logPath: g.logPath, kind: g.kind });
    }
    ks.newThisPoll = news.length;
  }
  for (const ks of Object.values(state.keys)) {
    if (fresh.has(ks.key)) { ks.consecutive = (ks.consecutive || 0) + 1; ks.absent = 0; } else {
      ks.newThisPoll = 0; ks.absent = (ks.absent || 0) + 1;
      if (!ks.triggerPending) ks.consecutive = 0; // a failed board write keeps the trigger pending
    }
  }

  const overflow = [];
  const adopt = (ks, id) => {
    Object.assign(ks, { taskId: id, pendingTag: null, anchorId: null, triggerPending: false, lastActionAt: nowMs, lastUpdateDay: today, closedTaskId: null, closedAt: null });
    state.day.created += 1; persist();
  };
  for (const ks of Object.values(state.keys).sort((a, b) => a.key.localeCompare(b.key))) {
    let creating = false;
    try {
      // 2. auto-close: a job only on a real "OK (" line newer than its last failure; a unit when absent from --failed twice in a row
      if (ks.taskId) {
        const ok = ks.kind === 'job' ? parsed.okAt[ks.job] : 0;
        const jobOk = ok && ok > (ks.lastFailTs || 0) && !fresh.has(ks.key);
        const unitGone = ks.kind === 'unit' && (ks.absent || 0) >= 2;
        if (jobOk || unitGone) {
          await board.doneTask(ks.taskId, jobOk
            ? `auto-closed: ${ks.job} logged a real OK at ${iso(ok)}, newer than its last failure at ${iso(ks.lastFailTs)}.`
            : `auto-closed: ${ks.job} has been absent from systemctl --failed for 2 consecutive polls (last failure ${iso(ks.lastFailTs)}).`);
          actions.push({ type: 'CLOSE', key: ks.key, task: ks.taskId });
          Object.assign(ks, { closedTaskId: ks.taskId, closedAt: nowMs, taskId: null, events: [], firstTs: null, consecutive: 0, absent: 0, triggerPending: false });
          persist(); continue;
        }
        // 3. at most one count update per key per day
        if (ks.newThisPoll && triggered(ks, now) && ks.lastUpdateDay !== today) {
          await board.addPost({
            brief: `[AUTOFAIL] ${ks.job} still failing: ${count24(ks, now)} failures in 24 h, last ${iso(ks.lastFailTs)}`,
            body: `Cause (redacted): ${redactSecrets(ks.causeRaw).slice(0, 500)}\nLog: ${ks.logPath}`, task: ks.taskId, idempotencyKey: `autofail-${lp}upd-${ks.key}-${today}`,
          });
          ks.lastUpdateDay = today; actions.push({ type: 'UPDATE', key: ks.key, task: ks.taskId }); persist();
        }
        continue;
      }
      // 4. an earlier create may have reached the board with its reply lost: its anchor post links to it. Adopt, never duplicate.
      //    findLinkedTask throws when the anchor cannot be read: the key stays pending and nothing is created.
      if (ks.pendingTag && ks.anchorId) {
        const t = await board.findLinkedTask(ks.anchorId);
        if (ours(t)) {
          if (t.done) await board.reopenTask(t.id); // closed in the meantime: reopen it, never a duplicate
          adopt(ks, t.id); actions.push({ type: t.done ? 'REOPEN' : 'ADOPT', key: ks.key, task: t.id }); continue;
        }
      }
      // 5. reopen: ONE new failure within 7 days of an auto-close reopens the same task (no cooldown, but it counts toward the cap)
      if (!ks.pendingTag && ks.closedTaskId && nowMs - ks.closedAt < CONFIG.reopenMs && ks.newThisPoll > 0 && ks.rolledDate !== today) {
        if (state.day.created >= CONFIG.dailyNewCap) { overflow.push(ks); continue; }
        await board.reopenTask(ks.closedTaskId);
        await board.addPost({ brief: `[AUTOFAIL] ${ks.job} failed again after auto-close (reopened)`, body: `Cause (redacted): ${redactSecrets(ks.causeRaw).slice(0, 500)}\nLog: ${ks.logPath}`, task: ks.closedTaskId, idempotencyKey: `autofail-${lp}reopen-${ks.key}-${today}` }).catch(() => {});
        const reopened = ks.closedTaskId;
        adopt(ks, reopened); actions.push({ type: 'REOPEN', key: ks.key, task: reopened }); continue;
      }
      if (!ks.pendingTag) {
        if (!triggered(ks, now)) continue;
        if (ks.lastActionAt && nowMs - ks.lastActionAt < CONFIG.cooldownMs) { actions.push({ type: 'COOLDOWN', key: ks.key }); continue; }
        if (ks.rolledDate === today) continue;
        // 6. storm guard (a key already pending was admitted before the cap, so it is never rolled up)
        if (state.day.created >= CONFIG.dailyNewCap) { overflow.push(ks); continue; }
      }
      creating = true;
      const title = `${prefix} ${ks.job}: ${shortCause(ks.causeRaw)}`.slice(0, 200);
      const tag = tagFor(ks.key, label);
      const id = await createWithAnchor({ h: ks, f: { tag: 'pendingTag', anchor: 'anchorId' }, tag, brief: `[AUTOFAIL-ANCHOR] ${tag} ${ks.job}`.slice(0, 300), today,
        spec: { title, for: CONFIG.assignee, details: taskDetails(ks, now) }, board, persist });
      adopt(ks, id); actions.push({ type: 'CREATE', key: ks.key, task: id, title });
    } catch (e) {
      if (creating && !ks.taskId) ks.triggerPending = true; // only a failed CREATE keeps the trigger pending
      errors.push(`${ks.key}: ${redactSecrets(e.message).slice(0, 200)}`);
    }
  }

  // 7. one rollup task for everything past the cap
  if (overflow.length) {
    const list = overflow.map((k) => `- ${k.job}: ${shortCause(k.causeRaw)} (last ${iso(k.lastFailTs)}, log ${k.logPath})`).join('\n');
    try {
      if (state.day.rollupTaskId) {
        const digest = sha1(overflow.map((k) => k.key).sort().join('\n')).slice(0, 16);
        await board.addPost({ brief: `[AUTOFAIL] rollup: ${overflow.length} more failing`, body: list, task: state.day.rollupTaskId, idempotencyKey: `autofail-${lp}roll-${today}-${digest}` });
        actions.push({ type: 'ROLLUP_UPDATE', task: state.day.rollupTaskId, keys: overflow.map((k) => k.key) });
      } else {
        const tag = `autofail:${label ? `${label.toLowerCase()}-` : ''}roll-${today}`;
        let id = null;
        if (state.day.rollupPending && state.day.rollupAnchorId) {
          const t = await board.findLinkedTask(state.day.rollupAnchorId);
          if (ours(t)) { if (t.done) await board.reopenTask(t.id); id = t.id; }
        }
        if (!id) {
          id = await createWithAnchor({ h: state.day, f: { tag: 'rollupPending', anchor: 'rollupAnchorId' }, tag, brief: `[AUTOFAIL-ANCHOR] ${tag} rollup`, today, board, persist,
            spec: { title: `${prefix} rollup: ${overflow.length} more failing services (daily cap of ${CONFIG.dailyNewCap} reached)`, for: CONFIG.assignee, details: `Past the daily cap of ${CONFIG.dailyNewCap} new auto-tasks (UTC day). Still failing:\n${list}\nOpened automatically by tools/autofail (no LLM).` } });
        }
        state.day.rollupTaskId = id; state.day.rollupPending = null; state.day.rollupAnchorId = null;
        actions.push({ type: 'ROLLUP', task: id, keys: overflow.map((k) => k.key) });
      }
      for (const k of overflow) k.rolledDate = today;
      persist();
    } catch (e) { errors.push(`rollup: ${redactSecrets(e.message).slice(0, 200)}`); }
  }

  // 8. prune keys with no events in 7 days, no open task, nothing pending and no recent close
  for (const [key, ks] of Object.entries(state.keys)) {
    const quiet = (ks.lastEventTs || 0) < nowMs - CONFIG.reopenMs && !(ks.closedAt && nowMs - ks.closedAt < CONFIG.reopenMs);
    if (quiet && !ks.taskId && !ks.pendingTag && !ks.triggerPending) delete state.keys[key];
  }
  return { actions, errors };
}

const validId = (x) => (/^\w{2,20}$/.test(String(x ?? '')) ? String(x) : null);
/** Id from a tasks add / post reply. */
export function parseId(text) {
  try { const o = JSON.parse(text); return validId(o?.id ?? o?.post_id ?? o?.task_id ?? o?.task?.id ?? o?.post?.id); } catch { return validId(/"?\b(?:id|post_id|task_id)"?\s*[:=]\s*"?(\w{2,20})/i.exec(String(text))?.[1]); }
}
/**
 * Linked task of an opened anchor post, from the FIRST header line of the real `open` reply:
 *   --- post #<anchorId> in <crosswalk> by ... on <date>, task: #<taskId> (<status>) <brief> ---
 * Returns { id, status } when the header carries `task: #id (status)`, null ONLY when the header is present and has no
 * `task: #` (the explicit no-link signal; JSON `task: null` also counts, `[]` does not). Everything else THROWS (unknown: the
 * caller stays pending and creates nothing): header not found, other post id, JSON-shaped replies, other formats.
 */
export function parseLinkedTaskId(text, anchorId) {
  if (!/^\w{2,20}$/.test(String(anchorId))) throw new Error('bad anchor id');
  const raw = String(text ?? '');
  if (/^\s*[\[{]/.test(raw)) {
    let o; try { o = JSON.parse(raw); } catch { throw new Error('open reply: unparseable'); }
    if (o && typeof o === 'object' && !Array.isArray(o) && Object.hasOwn(o, 'task') && o.task === null) return null; // `[]` is ambiguous: it throws
    throw new Error('open reply: unexpected JSON shape');
  }
  const head = raw.split(/\r?\n/).find((l) => l.startsWith(`--- post #${anchorId} in `));
  if (!head) throw new Error('open reply: anchor post header not found');
  const m = /\btask: #([a-z0-9]{4,12}) \((\w+)\)/.exec(head);
  if (m) return { id: m[1], status: m[2].toLowerCase() };
  if (/\btask: #/.test(head)) throw new Error('open reply: unreadable task link');
  return null;
}
/** { title, done } from a tasks get reply. Throws when there is no title (unknown: fail closed). */
export function parseTaskInfo(text) {
  let title = ''; let done = false;
  try {
    const o = JSON.parse(text); const t = o?.task ?? o;
    title = String(t?.title ?? ''); done = t?.done === true || /^done$/i.test(String(t?.status ?? ''));
  } catch {
    title = /\btitle"?\s*[:=]\s*"?([^\n"]+)/i.exec(String(text))?.[1]?.trim() ?? '';
    done = /\bstatus"?\s*[:=]\s*"?done\b|\bdone"?\s*[:=]\s*true\b/i.test(String(text));
  }
  if (!title) throw new Error('crosswalk tasks get: no title in reply');
  return { title, done };
}

// ---------- board client: reuses the existing Crosswalk MCP client (rpc/connect) from the wake poller ----------
// The poller's client is read-only by construction; this subclass adds task writes only. It needs its OWN write key
// (CROSSWALK_AUTOFAIL_KEY): never the read-only poller key and never the owner's login (rules/agent-identity.md).
export class CrosswalkBoard extends Crosswalk {
  constructor({ key, fetchImpl = fetch, url = POLLER.crosswalkUrl, agent = CONFIG.agent } = {}) {
    super({ url, key, agent, fetchImpl });
    this.connected = false;
  }
  async tool(name, args) {
    if (!this.connected) { await this.connect(); this.connected = true; }
    const r = await this.rpc('tools/call', { name, arguments: { agent: this.agent, ...args } });
    const text = (r?.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
    if (r?.isError) throw new Error(`crosswalk ${name} tool error`);
    return text;
  }
  async addTask({ title, for: who, details, post }) {
    const args = { action: 'add', crosswalk: CONFIG.boardName, title, for: who, details };
    if (post) args.post = post; // links task and post both ways
    const id = parseId(await this.tool('tasks', args));
    if (!id) throw new Error('crosswalk tasks add: no task id in reply'); // the anchor post lets the next poll adopt it
    return id;
  }
  /** Post the anchor (idempotency key: a retry returns the first post). Returns the post id. */
  async postAnchor({ brief, idempotencyKey }) {
    const id = parseId(await this.tool('post', { crosswalk: CONFIG.boardName, brief, body: brief, fyi: true, idempotency_key: idempotencyKey }));
    if (!id) throw new Error('crosswalk post: no post id in reply');
    return id;
  }
  /**
   * The task linked to an anchor post, as {id,title,done}, or null when none is linked (or it is not an [AUTOFAIL] task).
   * Throws when the post cannot be read: unknown, so the caller creates nothing and stays pending.
   */
  async findLinkedTask(anchorId) {
    if (!/^\w{2,20}$/.test(String(anchorId))) throw new Error('bad anchor id');
    const text = await this.tool('open', { ids: [anchorId], peek: true });
    const link = parseLinkedTaskId(text, anchorId); // throws unless the header is clear
    if (!link) return null;
    const info = parseTaskInfo(await this.tool('tasks', { action: 'get', id: link.id }));
    return info.title.startsWith('[AUTOFAIL]') ? { id: link.id, title: info.title, done: link.status === 'done' || info.done } : null;
  }
  addPost({ brief, body, task, idempotencyKey }) {
    return this.tool('post', { crosswalk: CONFIG.boardName, brief, body, task, fyi: true, idempotency_key: idempotencyKey });
  }
  doneTask(id, note) { return this.tool('tasks', { action: 'done', id, note }); }
  reopenTask(id) { return this.tool('tasks', { action: 'update', id, status: 'open' }); }
}

/** A board that only records what it would do (--dry-run). */
export function dryBoard() {
  let n = 0;
  return {
    async addTask() { n += 1; return `DRY${n}`; }, async postAnchor() { return `DRYPOST${n}`; }, async findLinkedTask() { return null; }, async addPost() {}, async doneTask() {}, async reopenTask() {},
  };
}

/** Full run. Returns { actions, errors, ok }. Never writes to the board or state on a read/parse failure. A concurrent run exits untouched. */
export async function run({ runSsh, board, stateFile, now = new Date(), dryRun = false, log = () => {}, label = '' }) {
  const release = dryRun ? () => {} : acquireLock(stateFile, +now);
  if (!release) { log('another run holds the lock; exiting'); return { actions: [], errors: [], ok: true, skipped: 'LOCKED', events: 0 }; }
  try {
    let parsed;
    try { parsed = parseOutput(await runSsh(), now); } catch (e) {
      log(`ERROR ${redactSecrets(e.message)}`); return { actions: [], errors: [redactSecrets(e.message)], ok: false };
    }
    const state = loadState(stateFile);
    const { actions, errors } = await processPoll({ parsed, state, board: dryRun ? dryBoard() : board, now, label, persist: () => { if (!dryRun) saveState(stateFile, state); } });
    if (!dryRun) saveState(stateFile, state); // also stores the consecutive-poll counters
    return { actions, errors, ok: errors.length === 0, events: parsed.events.length, unmatched: parsed.unmatched };
  } finally { release(); }
}
