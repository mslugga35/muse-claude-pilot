// Autofail: repeated Hetzner service failures become ONE actionable board task. $0, no LLM, no writes on Hetzner.
// Pure decision logic + small I/O seams (ssh runner and board client are injected, so tests need no network).
// Board text is data: nothing read from the board or from logs is ever executed.
import fs from 'node:fs';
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
  `echo ===ALERTS===; grep -H 'ALERT:' ${CONFIG.logDir}/*.log | tail -n 3000; ` +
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
export function redactSecrets(value) {
  return String(value)
    .replace(/sk-ant-[\w-]+/g, 'sk-ant-[REDACTED]')
    .replace(/Bearer\s+[\w.~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\beyJ[\w-]{5,}\.[\w-]{5,}\.[\w-]*/g, '[REDACTED-JWT]')
    .replace(/\b(token|key|secret|api[_-]?key|password)=\S*/gi, '$1=[REDACTED]')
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
  return { events, okAt };
}

// ---------- state ----------
export function defaultStateFile(env = process.env) {
  const dir = env.AUTOFAIL_STATE_DIR || path.join(env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'muse-ops-worker');
  return path.join(dir, 'autofail-state.json');
}
export function resolveStateFile({ stateDir, env = process.env } = {}) {
  return stateDir ? path.join(stateDir, 'autofail-state.json') : defaultStateFile(env);
}
export function loadState(file) {
  if (!fs.existsSync(file)) return { version: 1, keys: {}, day: { date: '', created: 0 } };
  const s = JSON.parse(fs.readFileSync(file, 'utf8')); // corrupt file throws: fail closed
  return { version: 1, keys: {}, day: { date: '', created: 0 }, ...s };
}
export function saveState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, file); // atomic replace
}

// ---------- board text ----------
const iso = (ms) => new Date(ms).toISOString();
const shortCause = (c) => redactSecrets(c).replace(/\s+/g, ' ').trim().slice(0, 70);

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
      `${isUnit ? 'the unit is no longer listed by systemctl --failed' : 'the job logs a real "OK (" line after the last failure (that closes this task by itself)'}.`,
    `Opened automatically by tools/autofail (no LLM). Dedupe key: ${ks.key}`,
  ].join('\n');
}
const count24 = (ks, now) => ks.events.filter((t) => t > +now - CONFIG.windowMs).length;
const triggered = (ks, now) => count24(ks, now) >= CONFIG.triggerCount || ks.consecutive >= CONFIG.triggerConsecutive;

// ---------- one poll ----------
/**
 * board: { addTask({title,for,details}) -> id, addPost({brief,body,task,idempotencyKey}), doneTask(id,note), reopenTask(id) }
 * Mutates state; persist() is called after every successful board write, so a later failure never loses a handled key.
 * A board error leaves that key unhandled (retried next poll) and is returned in errors.
 */
export async function processPoll({ parsed, state, board, now = new Date(), persist = () => {} }) {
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
    if (!fresh.has(ks.key)) { ks.consecutive = 0; ks.newThisPoll = 0; } else ks.consecutive = (ks.consecutive || 0) + 1;
  }

  const overflow = [];
  for (const ks of Object.values(state.keys).sort((a, b) => a.key.localeCompare(b.key))) {
    try {
      // 2. auto-close: ONLY a real "OK (" line newer than the last failure
      if (ks.taskId) {
        const ok = ks.kind === 'job' ? parsed.okAt[ks.job] : 0;
        if (ok && ok > (ks.lastFailTs || 0) && !fresh.has(ks.key)) {
          await board.doneTask(ks.taskId, `auto-closed: ${ks.job} logged a real OK at ${iso(ok)}, newer than its last failure at ${iso(ks.lastFailTs)}.`);
          actions.push({ type: 'CLOSE', key: ks.key, task: ks.taskId });
          Object.assign(ks, { closedTaskId: ks.taskId, closedAt: nowMs, taskId: null, events: [], firstTs: null, consecutive: 0 });
          persist(); continue;
        }
        // 3. at most one count update per key per day
        if (ks.newThisPoll && triggered(ks, now) && ks.lastUpdateDay !== today) {
          await board.addPost({
            brief: `[AUTOFAIL] ${ks.job} still failing: ${count24(ks, now)} failures in 24 h, last ${iso(ks.lastFailTs)}`,
            body: `Cause (redacted): ${redactSecrets(ks.causeRaw).slice(0, 500)}\nLog: ${ks.logPath}`, task: ks.taskId, idempotencyKey: `autofail-upd-${ks.key}-${today}`,
          });
          ks.lastUpdateDay = today; actions.push({ type: 'UPDATE', key: ks.key, task: ks.taskId }); persist();
        }
        continue;
      }
      if (!triggered(ks, now)) continue;
      if (ks.lastActionAt && nowMs - ks.lastActionAt < CONFIG.cooldownMs) { actions.push({ type: 'COOLDOWN', key: ks.key }); continue; }
      if (ks.rolledDate === today) continue;

      // 4. reopen within 7 days of an auto-close
      if (ks.closedTaskId && nowMs - ks.closedAt < CONFIG.reopenMs) {
        await board.reopenTask(ks.closedTaskId);
        await board.addPost({ brief: `[AUTOFAIL] ${ks.job} failed again after auto-close (reopened)`, body: `Cause (redacted): ${redactSecrets(ks.causeRaw).slice(0, 500)}\nLog: ${ks.logPath}`, task: ks.closedTaskId, idempotencyKey: `autofail-reopen-${ks.key}-${today}` }).catch(() => {});
        Object.assign(ks, { taskId: ks.closedTaskId, closedTaskId: null, closedAt: null, lastActionAt: nowMs, lastUpdateDay: today });
        actions.push({ type: 'REOPEN', key: ks.key, task: ks.taskId }); persist(); continue;
      }
      // 5. storm guard
      if (state.day.created >= CONFIG.dailyNewCap) { overflow.push(ks); continue; }
      const title = `[AUTOFAIL] ${ks.job}: ${shortCause(ks.causeRaw)}`.slice(0, 200);
      const id = await board.addTask({ title, for: CONFIG.assignee, details: taskDetails(ks, now) });
      Object.assign(ks, { taskId: id, lastActionAt: nowMs, lastUpdateDay: today, closedTaskId: null, closedAt: null });
      state.day.created += 1; actions.push({ type: 'CREATE', key: ks.key, task: id, title }); persist();
    } catch (e) { errors.push(`${ks.key}: ${redactSecrets(e.message).slice(0, 200)}`); }
  }

  // 6. one rollup task for everything past the cap
  if (overflow.length) {
    const list = overflow.map((k) => `- ${k.job}: ${shortCause(k.causeRaw)} (last ${iso(k.lastFailTs)}, log ${k.logPath})`).join('\n');
    try {
      if (state.day.rollupTaskId) {
        await board.addPost({ brief: `[AUTOFAIL] rollup: ${overflow.length} more failing`, body: list, task: state.day.rollupTaskId, idempotencyKey: `autofail-roll-${today}-${overflow.map((k) => k.key).join(',').length}-${overflow.length}` });
        actions.push({ type: 'ROLLUP_UPDATE', task: state.day.rollupTaskId, keys: overflow.map((k) => k.key) });
      } else {
        const id = await board.addTask({ title: `[AUTOFAIL] rollup: ${overflow.length} more failing services (daily cap of ${CONFIG.dailyNewCap} reached)`, for: CONFIG.assignee, details: `Past the daily cap of ${CONFIG.dailyNewCap} new auto-tasks. Still failing:\n${list}\nOpened automatically by tools/autofail (no LLM).` });
        state.day.rollupTaskId = id; actions.push({ type: 'ROLLUP', task: id, keys: overflow.map((k) => k.key) });
      }
      for (const k of overflow) k.rolledDate = today;
      persist();
    } catch (e) { errors.push(`rollup: ${redactSecrets(e.message).slice(0, 200)}`); }
  }
  return { actions, errors };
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
  async addTask({ title, for: who, details }) {
    const text = await this.tool('tasks', { action: 'add', crosswalk: CONFIG.boardName, title, for: who, details });
    let id = null;
    try { id = JSON.parse(text)?.id ?? JSON.parse(text)?.task?.id ?? null; } catch { id = /"?\bid"?\s*[:=]\s*"?(\w{2,20})/i.exec(text)?.[1] ?? null; }
    if (!id || !/^\w{2,20}$/.test(String(id))) throw new Error('crosswalk tasks add: no task id in reply'); // never record a key without an id
    return String(id);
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
    async addTask(t) { n += 1; return `DRY${n}`; }, async addPost() {}, async doneTask() {}, async reopenTask() {},
  };
}

/** Full run. Returns { actions, errors, ok }. Never writes to the board or state on a read/parse failure. */
export async function run({ runSsh, board, stateFile, now = new Date(), dryRun = false, log = () => {} }) {
  let parsed;
  try { parsed = parseOutput(await runSsh(), now); } catch (e) {
    log(`ERROR ${redactSecrets(e.message)}`); return { actions: [], errors: [redactSecrets(e.message)], ok: false };
  }
  const state = loadState(stateFile);
  const { actions, errors } = await processPoll({ parsed, state, board: dryRun ? dryBoard() : board, now, persist: () => { if (!dryRun) saveState(stateFile, state); } });
  if (!dryRun) saveState(stateFile, state); // also stores the consecutive-poll counters
  return { actions, errors, ok: errors.length === 0, events: parsed.events.length };
}
