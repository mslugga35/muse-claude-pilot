// PC2 worker: one check. Task Scheduler runs it every 10 minutes (run-worker.ps1 supplies the read-only Crosswalk key).
// 1. Reads the open task board (read-only key, peek: nothing marked read).
// 2. decideRun() picks at most ONE open task for the harness, under the caps in lib.js.
// 3. Starts ONE headless Claude Code run for it and waits (killed after runTimeoutMinutes).
// It never posts, merges or deploys itself; the headless run does the work under the user's own permission rules
// (permission mode "auto": nothing is bypassed, anything that would need a prompt is denied).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Crosswalk, acquireLock, ownerDead, writeFlushed } from '../wake-poller/poller.js';
import { reviewReaderPath, reviewRepo, parseDevTask, readRepos, mentionsEmployer, taskScope, replyTarget, outboxBlock, parseOutbox, OUTBOX_MAX_BYTES, BOARD_TOOLS } from './isolation.js';
import { dailyPost } from './daily-report.js';
import { prepare, publish, ensureKey, ALREADY, tool as gitTool } from './dev-run.js';
import { runTests } from './suite-client.js';
import { prepareExec, runExec, execOutboxDir, execHealth, exportApprovals, writeExecOutbox, plannedIds, autoPlanIds, autoPlanLedgerGate, fileAutoPlan } from './exec-broker.js';
import { authHealth, heartbeat } from './auth-health.js';
import { DEFAULTS as POLLER } from '../wake-poller/lib.js';
import { activeWatches, watchHits, watchWindowDays } from './lib.js';
import { unparkSignalAt, WORKER_DEFAULTS, WORKER_VIA, validClaimToken, cpuWaitMinutes, resolveProfile, decideRun, recordStart, recordClaimLost, recordSkip, readingFromStream, afterTrustedRun, limitFailure, pauseUntil, LIMIT_FALLBACK_MS, runPrompt, usageSummary, toMs, refusedTasks, elsewhereTasks, harnessTasks, isUnassigned, lowMemoryStreakJustHit, execConfig, isExecTask, consecutiveFailures, neverStarted, execTasks, usageGate, mergeExecUsage, routeDigest, execActive, looksLikeAutoPlan, selectSplitInput, AUTO_PLAN, EMPTY_QUEUE, isIdleDecision, laneTrouble, BILLING_WAIT, attemptOf } from './lib.js';
import { NAMES } from './names.js';
import { wallClock } from '../wake-poller/lib.js';

export function workerHome() { return path.join(process.env.LOCALAPPDATA || '.', 'muse-ops-worker'); }

function log(home, event, data = {}) {
  const line = JSON.stringify({ ts: new Date().toISOString(), event, ...data });
  fs.mkdirSync(home, { recursive: true });
  const file = path.join(home, 'worker.log');
  try { if (fs.statSync(file).size > 5 * 1024 * 1024) fs.renameSync(file, `${file}.1`); } catch { /* no log yet */ }
  fs.appendFileSync(file, `${line}\n`);
}
/**
 * Certain that the Claude process of this unfinished run is gone. With a recorded process number only that counts: the process no longer
 * exists. A reused number only makes this say "not certain", so it can never start a second run beside a live one. Without a number
 * (a sandbox run, or the worker died before Claude started) the PC must have restarted since, by a margin wider than an ordinary clock
 * correction. 2 minutes: with 10, a run started 9 minutes before the 2026-12-22 crash held PC1's lock for 85 minutes (lrejmo).
 * claiming = the worker was still claiming the task on the board: nothing that could outlive it was started, so there is no process to wait
 * for (2026-12-27: PC2's worker died there, and its lock kept the PC idle for 85 minutes). Whether the worker itself is gone is asked first,
 * by acquireLock.
 */
export function runGone(run, now = new Date(), uptime = os.uptime) {
  if (run?.pid === undefined && run?.claiming === true) return true; // a recorded process number always wins over the mark
  if (run?.pid !== undefined) return Number.isSafeInteger(run.pid) && ownerDead(`${run.pid}-`);
  return Date.parse(run?.startedAt) < +now - uptime() * 1000 - 2 * 60000;
}
/**
 * Certain that the check that made this lock is gone. A lock without a readable owner (power loss: owner.json all zeros, PC1 2026-12-30)
 * counts only when it is older than the last start of Windows, with the same 2 minutes as runGone. A lock is renamed into place with
 * its owner file, so a new one is never without it.
 */
export function lockDead(token, at, now = new Date(), uptime = os.uptime) {
  return token ? ownerDead(token) : +at < +now - uptime() * 1000 - 2 * 60000;
}
/** Certain that no run is open: no state file yet, or a readable one whose last run has ended or is gone. Anything unreadable = not certain. */
export function noOpenRun(home, now = new Date(), uptime = os.uptime) {
  let raw;
  try { raw = fs.readFileSync(path.join(home, 'state.json'), 'utf8'); } catch (e) { return e.code === 'ENOENT'; }
  try { const { runs } = JSON.parse(raw); return Array.isArray(runs) && (!runs.length || Boolean(runs.at(-1)?.endedAt) || runGone(runs.at(-1), now, uptime)); } catch { return false; }
}

function loadState(home) {
  try { return JSON.parse(fs.readFileSync(path.join(home, 'state.json'), 'utf8')); } catch { return { runs: [], attempts: {} }; }
}
function saveState(home, s) {
  const f = path.join(home, 'state.json');
  writeFlushed(`${f}.tmp`, JSON.stringify(s, null, 2)); fs.renameSync(`${f}.tmp`, f);
}
/** Machine profile written by install-worker.ps1 (profile.json beside this file). Missing = PC2 (the original install); unreadable or unknown = error. */
export function readProfile(dir = path.dirname(fileURLToPath(import.meta.url))) {
  let raw;
  try { raw = fs.readFileSync(path.join(dir, 'profile.json'), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return resolveProfile('PC2'); throw e; }
  return resolveProfile(JSON.parse(raw).machine);
}
/** Read-only config + instructions folder: C:\ProgramData\MuseOps\<PC> for a dedicated identity (set by run-worker.ps1), else the home. */
export function configDir(home) { return process.env.MUSE_WORKER_CONFIG_DIR || home; }
function loadCfg(home, profile, env = process.env) {
  let over = {};
  try { over = JSON.parse(fs.readFileSync(path.join(configDir(home), 'config.json'), 'utf8')); } catch { /* defaults */ }
  for (const k of Object.keys(over)) if (/key|token|secret|password|harnessNames|trusted/i.test(k)) throw new Error(`config.json may not set ${k}`);
  // Read on every check: a project is added or removed by editing this one file, with no new install.
  // Only from the read-only config folder, never from the worker's own writable one.
  let repos = []; try { repos = readRepos(fs.readFileSync(path.join(process.env.MUSE_WORKER_CONFIG_DIR, 'repos.json'), 'utf8')); } catch { /* no list, no work */ }
  // Profile wins over config.json for its own fields (incl. machine, which the assignee-name matcher needs).
  // A dedicated identity runs reviews only (owner v52); config.json cannot change that.
  const reviewOnly = !!process.env.CROSSWALK_WORKER_KEY;
  // Execution role (P0-1218 Phase B): only for a dedicated identity with a valid admin-only exec object. Else off. It uses the worker's own
  // board key (owner scope: no new key); a separate exec key is optional (CROSSWALK_EXEC_KEY, run-worker.ps1 loads it only if one exists).
  const exec = reviewOnly ? execConfig(over.exec, profile.machine) : null;
  // Which name an [EXEC] task must carry (lib.js isExecTarget): the exec name only when its own key is loaded. From the environment only;
  // config.json cannot set it (the key-name guard above refuses "execKey").
  const execKey = !!(exec && env.CROSSWALK_EXEC_KEY);
  // The children this worker's own fixed code filed from its plans (exec-broker.js planChildren), read from planned.json on every check, so
  // before every selection. Missing = none; unreadable = none, logged (never a crash). Set after the config spread, so config.json cannot supply it.
  return { ...WORKER_DEFAULTS, ...over, ...profile, reviewOnly, repos, exec, execKey, plannedIds: plannedIds(home, (e, d) => log(home, e, d)), autoPlanIds: autoPlanIds(home) };
}

/** G2: remember tasks blocked by repeated failures (shown in usage-summary.json alerts, logged once as TASK_BLOCKED). New feedback or a success clears them. */
export function trackBlocked(state, blocked, now, home) {
  const prev = state.blocked || {};
  const next = {};
  for (const [id, b] of Object.entries(blocked || {})) {
    const same = prev[id] && prev[id].reason === b.reason;
    next[id] = same ? { ...prev[id], failures: b.failures } : { since: now.toISOString(), failures: b.failures, reason: b.reason };
    if (!same) {
      const why = b.reason === 'RUNS_PER_DAY'
        ? 'repeat guard: daily run ceiling for this task; resumes tomorrow, or Muse can reassign it to the other machine on the board'
        : 'consecutive failed runs; left for Muse/owner until new feedback';
      log(home, 'TASK_BLOCKED', { taskId: id, failures: b.failures, reason: why });
    }
  }
  return { ...state, blocked: next };
}

/**
 * What a chat on this PC may know about the board without a key or a network call (s1en79, 2026-12-30): its stop and idle hooks read this one
 * small file. Only open tasks for one named chat ("... session <8 hex>") from a trusted account; no title, details, note or link, so it holds
 * nothing that could steer or leak. Fails closed: pause is 'none' only when the PAUSE file is absent and the usage gate has just said go; a
 * failed board read writes nothing, so the old file ages out. Only where <PC>-board already exists beside the config folder: creating that
 * folder and its rights is the owner's step, and without it nothing happens. dir '' = off.
 */
export function boardSnapshot({ rows, at, paused, gate, cfg = WORKER_DEFAULTS }) {
  const time = (v) => (Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : 'invalid');
  const tasks = (paused ? [] : rows || []).filter((t) => /^[a-z0-9]{6}$/.test(t?.id || '') && t.status === 'open' && cfg.trustedBy.includes(String(t.by || '').trim().toLowerCase())
    && /^Claude Code PC[12] session [0-9a-f]{8}( \(interactive\))?$/.test(t.for || ''))
    .map((t) => ({ id: t.id, for: t.for, status: 'open', blocked: Boolean(t.blocked), waiting: Boolean(t.waiting) || (Array.isArray(t.after) && t.after.length > 0),
      ...(t.claimed_at ? { claimed_at: String(t.claimed_at).slice(0, 40) } : {}), ...(t.lease_until ? { lease_until: time(t.lease_until) } : {}) }));
  return { at: new Date(at).toISOString(), pause: paused ? 'PAUSE' : gate ? gate.reason : 'none', tasks };
}
export function writeSnapshot(dir, snapshot) {
  if (!dir || !fs.existsSync(dir)) return false;
  const file = path.join(dir, 'board-snapshot.json'); const tmp = `${file}.${process.pid}.tmp`;
  try { writeFlushed(tmp, JSON.stringify(snapshot)); fs.renameSync(tmp, file); } catch (e) { try { fs.unlinkSync(tmp); } catch { /* not there */ } throw e; }
  return true;
}

/**
 * Every open task row in a board tasks read. The board files tasks addressed to the reading key's own agent under
 * for_you, NOT under open (2026-12-04: the PC1 worker's key saw all 9 'Claude Code PC1' tasks there and logged
 * NO_HARNESS_TASKS because only open was read). The trust and name filters in harnessTasks still decide what is worked.
 * The board returns at most 100 rows (for_you first, then open oldest first); hitting that cap is flagged so a hidden
 * newer task never looks like an empty queue.
 */
export const BOARD_ROW_CAP = 100;
export function boardOpenRows(out) {
  const arr = (k) => (out && Array.isArray(out[k]) ? out[k] : []);
  const seen = new Set();
  const rows = [];
  for (const t of [...arr('for_you'), ...arr('open')]) {
    if (!t || typeof t.id !== 'string' || seen.has(t.id)) continue;
    seen.add(t.id);
    rows.push(t);
  }
  // Raw response size, before cleanup, so duplicates or malformed rows can't hide a capped response.
  if (arr('for_you').length + arr('open').length + arr('waiting').length >= BOARD_ROW_CAP) rows.truncated = true;
  // The board pages by its own budget too (set_aside rows and token budget count): a next page means more rows (12-16, dl958e).
  if (out && out.next_cursor !== undefined && out.next_cursor !== null) rows.truncated = true;
  return rows;
}

/**
 * Tasks past the board's 100-row cap (oldest first, so the NEWEST are the hidden ones; 2026-12-04, yz2ltu). A board post by the
 * owner's account may name one as "[TASK <id>]"; the worker then reads that task itself. The post is only a pointer: who created
 * the task, who it is for and whether it is open come from the board, and harnessTasks still decides. Newest posts first, at most
 * 25 lookups per check, so finished tasks that were once named cannot crowd out a new one.
 */
export const MAX_TASK_POINTERS = 25;
export function taskPointers(rows, open) {
  const known = new Set((open || []).map((t) => t.id));
  const ids = [];
  for (const r of rows || []) {
    if (!r || r.author !== 'you') continue;
    for (const m of String(r.brief || '').matchAll(/\[TASK ([a-z0-9]{6})\]/g)) if (!known.has(m[1]) && !ids.includes(m[1])) ids.push(m[1]);
  }
  return ids.slice(0, MAX_TASK_POINTERS);
}
const LOST = 'taken by another worker'; const ISOLATED = 'employer isolated, the owner handles it directly';
export const DAILY_POST_MINUTE = 18 * 60 + 30; // 6:30 PM ET
async function postDailyNumbers({ key, fetchImpl, ...p }) {
  const cw = new Crosswalk({ url: POLLER.crosswalkUrl, key, agent: POLLER.pollerAgent, fetchImpl });
  await cw.connect();
  return cw.postDaily(p);
}
async function devBoard({ key, fetchImpl }) {
  const cw = new Crosswalk({ url: POLLER.crosswalkUrl, key, agent: POLLER.pollerAgent, fetchImpl });
  await cw.connect();
  return cw;
}
/**
 * Can the worker's own GitHub sign-in see this pull request? One GET, no AI, none of the run's keys in its environment.
 * true / false, or 'timeout' when the PC was too slow to find out: that says nothing about access.
 */
export const GH_LOOKUP_MS = 45000;
export const ghVerdict = (e) => (e ? (e.killed ? 'timeout' : false) : true);
function ghCanSee(repo, n) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/CROSSWALK_|OAUTH_TOKEN/i.test(k)) delete env[k];
  return new Promise((resolve) => {
    execFile('gh', ['api', '--method', 'GET', '--silent', `repos/mslugga35/${repo}/pulls/${n}`], { env, timeout: GH_LOOKUP_MS, windowsHide: true, shell: false }, (e) => resolve(ghVerdict(e)));
  });
}
/**
 * Reviews whose pull request the worker cannot see are left out BEFORE any AI run (2026-12-04: a wrong GitHub key cost a run and a
 * 6 h wait). No attempt is recorded, so the review starts by itself on the first check after access is fixed. Max 5 looked up.
 */
export async function hideUnreachable(rows, cfg, canSee = ghCanSee) {
  const hidden = []; const slow = []; let lookups = 0;
  for (const t of harnessTasks(rows, cfg)) {
    const m = /^\s*\[REVIEW\]\s+mslugga35\/([A-Za-z0-9][\w.-]*)#(\d{1,6})\b/i.exec(t.title);
    if (!m) continue;
    // After one timeout the others would only wait as long, so ALL remaining reviews count as unknown: none starts unchecked.
    if (slow.length) { slow.push(t.id); continue; }
    if (lookups >= 5) break;
    lookups += 1;
    const seen = await canSee(m[1], m[2]);
    if (seen === 'timeout') slow.push(t.id); else if (!seen) hidden.push(t.id);
  }
  return { rows: rows.filter((t) => !hidden.includes(t?.id) && !slow.includes(t?.id)), hidden, slow };
}

/**
 * The rest of a capped board (2026-12-12: 218 open tasks, so PC1's worker never saw most of its own). Adds every open task the
 * first read missed to `open` and clears `truncated` ONLY when the last page was reached. Any error, a repeated cursor or the
 * page limit keeps what was read and leaves `truncated` set, so a partial board is still logged as partial. Adds rows only:
 * the trust, name and repo filters in harnessTasks still decide what is worked.
 */
export const MAX_TASK_PAGES = 10;
export async function readMoreTasks(cw, open) {
  const seen = new Set(open.map((t) => t.id));
  const cursors = new Set();
  let cursor;
  for (let page = 0; page < MAX_TASK_PAGES; page += 1) {
    let out;
    try { out = await cw.taskPage(POLLER.crosswalk, cursor); } catch { return open; }
    // The board leaves out an empty list: a later page may hold only for_you or waiting (2026-12-30: the whole queue looked empty)
    const lists = ['for_you', 'open', 'waiting'].map((k) => out?.[k]).filter((v) => v !== undefined);
    if (!lists.length || !lists.every(Array.isArray)) return open;
    for (const t of boardOpenRows(out)) if (!seen.has(t.id)) { seen.add(t.id); open.push(t); }
    if (out.next_cursor === undefined || out.next_cursor === null) { delete open.truncated; return open; }
    cursor = String(out.next_cursor);
    if (cursors.has(cursor)) return open;
    cursors.add(cursor);
  }
  return open;
}

export async function readOpenTasks({ key, fetchImpl = fetch }) {
  const cw = new Crosswalk({ url: POLLER.crosswalkUrl, key, agent: POLLER.pollerAgent, fetchImpl });
  await cw.connect();
  const out = JSON.parse(await cw.call('read', { action: 'all', crosswalk: `${POLLER.crosswalk}/tasks`, peek: true, scope: 'agent', budget_tokens: 12000 }));
  const open = boardOpenRows(out);
  if (open.truncated) await readMoreTasks(cw, open);
  // Posts are read only when a harness task is open, so an empty queue costs one small read and no LLM call.
  const rows = open.length || open.truncated ? await cw.boardRows(POLLER.crosswalk, 3) : [];
  for (const id of taskPointers(rows, open)) {
    let t;
    try { t = await cw.getTask(id); } catch { break; } // board trouble: the next check tries again
    if (t && t.status === 'open' && t.crosswalk === POLLER.crosswalk) open.push(t);
  }
  return { open, rows };
}

/**
 * Board watches (see activeWatches in lib.js). Costs nothing without watches.json. With one: no LLM call, and when no
 * task read already fetched the posts, one extra read-only session (connect + up to 5 pages), back to the watch's
 * "since" (max 3 days). Paused or locked checks skip watches too, so a hit is only delayed, never lost while within
 * that window. Hits go to watch-hits.jsonl (append-only) and state.watchSeen, so a session
 * that stops and resumes never misses or repeats one. Never posts, never starts a run.
 */
export async function checkWatches({ home, now, key, fetchImpl = fetch, rows = null, readRows = null, dryRun = false }) {
  let list;
  try { list = JSON.parse(fs.readFileSync(path.join(home, 'watches.json'), 'utf8')); } catch { return { hits: 0 }; }
  const watches = activeWatches(list, now);
  if (!watches.length) return { hits: 0 };
  const days = watchWindowDays(watches, now);
  // Reuse the task read's posts only when they reach back far enough (that read covers 3 days).
  let board = rows && rows.length && days <= 3 ? rows : null;
  if (!board) {
    board = readRows ? await readRows(days) : await (async () => {
      const cw = new Crosswalk({ url: POLLER.crosswalkUrl, key, agent: POLLER.pollerAgent, fetchImpl });
      await cw.connect();
      return cw.boardRows(POLLER.crosswalk, days);
    })();
  }
  const state = loadState(home);
  const seen = state.watchSeen || {};
  const stats = {};
  const hits = watchHits(watches, board, seen, POLLER.taskPosterNumbers, now, stats);
  if (stats.unparseable) log(home, 'WATCH', { outcome: 'UNPARSEABLE_TIME', n: stats.unparseable, samples: stats.unparseableSamples });
  if (!hits.length) return { hits: 0 };
  if (dryRun) { log(home, 'WATCH', { outcome: 'DRY_RUN_WOULD_RECORD', hits: hits.map((h) => h.postId) }); return { hits: hits.length, dryRun: true }; }
  const file = path.join(home, 'watch-hits.jsonl');
  // Hits are appended BEFORE seen is saved (at-least-once): a crash in between can repeat a line on the next check, but
  // never loses one. watch-hits.jsonl is append-only; consumers dedupe by postId and track which ones they handled.
  fs.appendFileSync(file, hits.map((h) => JSON.stringify({ ts: now.toISOString(), ...h })).join('\n') + '\n');
  saveState(home, { ...loadState(home), watchSeen: seen });
  log(home, 'WATCH_HIT', { hits: hits.map((h) => ({ watchId: h.watchId, postId: h.postId })) });
  return { hits: hits.length };
}

/**
 * Result outbox (owner v137). The run writes its final result to <home>\outbox\<taskId>.json instead of posting it; the worker posts it.
 * A post that fails (network down) leaves the file, which is posted again with the SAME key on the next check, and the task is not
 * picked again meanwhile: delivery is retried, the work is not redone. Folders: sent, blocked (isolation rules, never posted), bad
 * (unusable file), stale (the worker no longer holds the task), failed (given up 24 h after the first failed delivery). The worker never
 * reads a claim token from the file: it keeps its own record of the claim (claims\<id>.json) and checks the board against it first.
 */
export const outboxDir = (home) => path.join(home, 'outbox');
const OUTBOX_GIVE_UP_MS = 24 * 3600 * 1000; export const OUTBOX_MAX_FILES = 10; const OUTBOX_MAX_MS = 60000;
const collapse = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
// The same normalisation the isolation rules use for a post's first line (NFKC, invisible format characters out), so an id cannot hide in it.
const plain = (s) => String(s ?? '').normalize('NFKC').replace(/\p{Cf}+/gu, '').replace(/\s+/g, ' ').trim();
/** Idempotency key: same task, status, brief and body = same key (a re-send is harmless); a corrected result = a new key. 64 bits of sha256 over an unambiguous encoding. */
export function resultKey(machine, e) {
  const h = createHash('sha256').update(JSON.stringify([String(e.taskId), String(e.status), collapse(e.brief), String(e.body)])).digest('hex').slice(0, 16);
  return `${String(machine).toLowerCase()}-harness-${e.taskId}-result-${h}`;
}
/** The brief the board gets: the worker's own prefix, the run's text normalised, and no other open task's id in it. */
export function composeBrief(machine, e, otherIds = []) {
  let text = plain(e.brief).replace(new RegExp(`^\\[HARNESS[^\\]]*\\]\\s*(?:READY FOR REVIEW|BLOCKED|DONE)?\\s*(?:${e.taskId})?\\s*[-\\u2013\\u2014:]*\\s*`, 'i'), '');
  for (const id of otherIds) if (/^[a-z0-9]{6}$/.test(id) && id !== e.taskId) text = text.replace(new RegExp(`(^|[^a-z0-9])${id}(?![a-z0-9])`, 'gi'), '$1[other task]');
  text = text.replace(/T-\d{8}-\d{2}/gi, '[task]');
  return `[HARNESS ${machine}] ${e.status} ${e.taskId} - ${text}`.slice(0, 600);
}
/**
 * Why the worker no longer holds the task ('' = it does), from the board's task and the worker's own claim record. An allowlist: the board
 * shows "open" for a task that can still be worked (a blocked one stays open with a blocked field); "done" (also a failed one) and
 * anything unknown is not ours to deliver to.
 */
export function claimLostReason(task, rec) {
  if (!rec) return 'NO_CLAIM_RECORD';
  if (String(task?.status || '').toLowerCase() !== 'open') return 'TASK_NOT_OPEN';
  const token = validClaimToken(task?.claimed_at);
  if (rec.claimToken) return token === rec.claimToken ? '' : 'CLAIM_CHANGED';
  if (token) return 'CLAIM_CHANGED'; // taken by name before: a claim now shown is someone else's
  if (!rec.for) return 'NO_ASSIGNEE_RECORD'; // nothing to compare a by-name task with
  return String(task?.for || '').toLowerCase() === String(rec.for).toLowerCase() ? '' : 'ASSIGNEE_CHANGED';
}
/** The worker's own record of the claim it took before a run, one small file per task, written whole (temp file, fsync, rename). A damaged state.json cannot wipe them; the run cannot write them (the guard allows one path). */
const claimFile = (home, id) => path.join(home, 'claims', `${id}.json`);
function writeClaim(home, taskId, rec) {
  const dir = path.join(home, 'claims'); fs.mkdirSync(dir, { recursive: true });
  const f = claimFile(home, taskId); const tmp = `${f}.${process.pid}.tmp`;
  const fd = fs.openSync(tmp, 'w'); try { fs.writeFileSync(fd, JSON.stringify(rec)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, f);
  for (const old of fs.readdirSync(dir)) { try { const p = path.join(dir, old); if (Date.now() - fs.statSync(p).mtimeMs > 7 * 86400000) fs.unlinkSync(p); } catch { /* next time */ } }
}
function claimRecord(home, taskId) {
  try { const r = JSON.parse(fs.readFileSync(claimFile(home, taskId), 'utf8')); return r && typeof r === 'object' && !Array.isArray(r) ? r : null; } catch { return null; }
}

const SYSTEM_SID = 'S-1-5-18';
/** Windows: the account's SID, the folder's owner, its protected flag, reparse flag and every ACE, from .NET (one PowerShell call). */
function readAcl(dir) {
  const ps = "$ErrorActionPreference='Stop';$a=Get-Acl -LiteralPath $env:OUTBOX_DIR;$i=Get-Item -LiteralPath $env:OUTBOX_DIR -Force;"
    + "$o=@(('ME='+[Security.Principal.WindowsIdentity]::GetCurrent().User.Value),('PROT='+$a.AreAccessRulesProtected),('OWNER='+$a.GetOwner([Security.Principal.SecurityIdentifier]).Value),('REPARSE='+[bool]($i.Attributes -band [IO.FileAttributes]::ReparsePoint)));"
    + "foreach($r in $a.Access){$o+=('ACE='+$r.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value+'|'+$r.IsInherited+'|'+$r.AccessControlType)};$o -join ';'";
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { env: { ...process.env, OUTBOX_DIR: dir }, timeout: 30000, windowsHide: true, encoding: 'utf8' }).trim().split(';');
  const val = (k) => (out.find((x) => x.startsWith(`${k}=`)) || '').slice(k.length + 1);
  return { me: val('ME'), owner: val('OWNER'), reparse: val('REPARSE') !== 'False', protectedAcl: val('PROT') === 'True',
    aces: out.filter((x) => x.startsWith('ACE=')).map((x) => { const [sid, inherited, type] = x.slice(4).split('|'); return { sid, inherited: inherited === 'True', type }; }) };
}
function applyAcl(dir, me) {
  if (!/^S-1-5-\d+(-\d+)*$/.test(me)) throw new Error('worker account unknown');
  // An elevated token creates folders owned by Administrators; aclGood needs the worker (or SYSTEM) as owner, so take ownership first.
  execFileSync('icacls', [dir, '/setowner', `*${me}`, '/Q'], { timeout: 30000, windowsHide: true, stdio: 'ignore' });
  execFileSync('icacls', [dir, '/inheritance:r', '/grant:r', `*${me}:(OI)(CI)F`, `*${SYSTEM_SID}:(OI)(CI)F`, '/Q'], { timeout: 30000, windowsHide: true, stdio: 'ignore' });
}
/** Only the worker's own account and SYSTEM, owned by one of them, inheritance off, nothing denied, not a reparse point. */
export function aclGood(s) {
  return !!s && /^S-1-5-/.test(s.me) && s.protectedAcl && !s.reparse && [s.me, SYSTEM_SID].includes(s.owner) && s.aces.length > 0
    && s.aces.every((a) => !a.inherited && a.type === 'Allow' && [s.me, SYSTEM_SID].includes(a.sid)) && s.aces.some((a) => a.sid === s.me);
}
/**
 * The outbox folder: a real directory (no symlink or junction), with its ACL verified on EVERY call and set again when wrong. Done in
 * code, not by the installer, because the worker creates its home under its own profile at run time. Still wrong, or not readable
 * = null: fail closed, the run gets no outbox and does not start.
 */
export function ensureOutbox(home, { win32 = process.platform === 'win32', read = readAcl, fix = applyAcl, onAclError = () => {}, dir = outboxDir(home) } = {}) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) throw new Error('outbox is not a plain folder');
    if (!win32) return dir;
    let s = read(dir);
    if (!aclGood(s)) { fix(dir, s.me); s = read(dir); }
    if (aclGood(s)) return dir;
    throw new Error('ACL is not worker and SYSTEM only');
  } catch (e) { onAclError(e); return null; }
}
/** Task ids with a result file waiting in the outbox: these tasks are not picked again. */
export function pendingOutbox(home, dir = outboxDir(home)) {
  try { return new Set(fs.readdirSync(dir).map((f) => /^([a-z0-9]{6})\.json$/.exec(f)?.[1]).filter(Boolean)); } catch { return new Set(); }
}
function moveOutbox(box, id, sub, name) {
  const dir = path.join(box, sub); fs.mkdirSync(dir, { recursive: true });
  let to = path.join(dir, name); if (fs.existsSync(to)) to = path.join(dir, `${Date.now()}-${name}`);
  fs.renameSync(path.join(box, `${id}.json`), to);
}
/**
 * Posts the files in the outbox, at most OUTBOX_MAX_FILES or 60 s per check. Never throws. Per file, in this order: read it (a regular
 * file, 64 KB at most, the same shape the guard enforced), ask the board whether this worker still holds the task (not, or gone: stale,
 * nothing posted), apply the isolation rules to the brief the worker composes, post with the key, then close (DONE) or block (BLOCKED)
 * the task with the worker's own claim. A file that cannot be used is reported by the worker itself and the task is blocked, so it is not
 * run again in silence, but only while the worker still holds the task. A board that cannot be read = the file waits; 24 h after the
 * first failed attempt the file is given up whatever the board says. rows = open task rows.
 */
export async function deliverOutbox({ home, board, machine, now = new Date(), rows = [], otherIds = [], self = '', maxFiles = OUTBOX_MAX_FILES, maxMs = OUTBOX_MAX_MS, ensure = ensureOutbox, dir: box = outboxDir(home) }) {
  // box: the review role's outbox (default) or the exec broker's own one (exec-broker.js execOutboxDir), each delivered with its own board key.
  let files; try { files = fs.readdirSync(box).filter((f) => /^[a-z0-9]{6}\.json$/.test(f)).sort(); } catch { return { sent: 0, left: 0 }; }
  if (!files.length) return { sent: 0, left: 0 };
  if (!ensure(home, { dir: box, onAclError: (e) => log(home, 'OUTBOX_ACL_FAILED', { error: String(e.message).slice(0, 80) }) })) return { sent: 0, left: files.length }; // not a safe folder: nothing is read from it
  const others = [...new Set([...otherIds, ...rows.map((t) => String(t?.id || ''))])].filter((x) => /^[a-z0-9]{6}$/.test(x));
  const started = Date.now(); let sent = 0; let left = 0; let cw = null;
  for (const [n, f] of files.entries()) {
    if (n >= maxFiles || Date.now() - started > maxMs) { left += files.length - n; log(home, 'OUTBOX_CAP', { delivered: n, waiting: files.length - n }); break; }
    const id = f.slice(0, 6); const file = path.join(box, f);
    let rec = claimRecord(home, id);
    // The first failed attempt starts the 24 h clock (a pause of a day does not use it up); a file with no record can only be dated by itself.
    const retry = (err, extra = {}) => {
      left += 1; log(home, 'OUTBOX_RETRY', { taskId: id, ...extra, error: String(err?.message ?? err).slice(0, 80) });
      if (rec && !rec.firstFailedAt) { rec = { ...rec, firstFailedAt: new Date().toISOString() }; try { writeClaim(home, id, rec); } catch { /* the next failure tries again */ } }
    };
    const aside = (sub, event, data) => { try { moveOutbox(box, id, sub, f); } catch { /* left in place */ } log(home, event, { taskId: id, ...data }); };
    // Not usable: the worker says so itself (no content) and blocks the task, but only after it has checked that the task is still its own.
    // force = the 24 h give-up: whatever the board does, the file leaves the folder.
    const reject = async (sub, why, force = false) => {
      let target = sub; let reason = why;
      try {
        cw ||= await board();
        const t = await cw.taskState(id);
        const lost = t.notFound ? 'TASK_GONE' : claimLostReason(t.task, rec);
        if (lost) { target = 'stale'; reason = lost; } else {
          await cw.postNotice({ kind: 'ENDED', machine, taskId: id, run: `rej-${Math.floor(fs.statSync(file).mtimeMs)}`, text: `result file rejected: ${why}` });
          if ((await cw.blockClaimed({ taskId: id, claim: rec?.claimToken || '', note: `The result file of this run was rejected (${why}). The worker does not run this task again by itself.` })) === 'lost') { target = 'stale'; reason = 'CLAIM_LOST_ON_BLOCK'; }
        }
      } catch (err) { if (!force) return retry(err, { rejecting: why }); }
      aside(target, target === 'stale' ? 'OUTBOX_STALE' : sub === 'blocked' ? 'OUTBOX_BLOCKED' : sub === 'failed' ? 'OUTBOX_FAILED' : 'OUTBOX_BAD', { reason });
    };
    let st; try { st = fs.lstatSync(file); } catch { continue; }
    const since = rec?.firstFailedAt ? Date.parse(rec.firstFailedAt) : rec ? NaN : st.mtimeMs;
    if (Date.now() - since > OUTBOX_GIVE_UP_MS) { await reject('failed', 'not delivered within 24 hours', true); continue; } // a refusal that never ends
    if (!st.isFile() || st.size > OUTBOX_MAX_BYTES) { await reject('bad', 'not a regular file or larger than 64 KB'); continue; }
    let parsed; try { parsed = parseOutbox(fs.readFileSync(file, 'utf8'), id); } catch { parsed = { ok: false, reason: 'unreadable file' }; }
    if (!parsed.ok) { await reject('bad', parsed.reason); continue; }
    const e = parsed.e; const key = resultKey(machine, e);
    try {
      cw ||= await board();
      const t = await cw.taskState(id); // throws on a board that cannot be reached: hold, never guess
      const lost = t.notFound ? 'TASK_GONE' : claimLostReason(t.task, rec);
      if (lost) { aside('stale', 'OUTBOX_STALE', { reason: lost }); continue; }
    } catch (err) { retry(err); continue; }
    const brief = composeBrief(machine, e, others); let to = e.for || '';
    const check = () => outboxBlock({ brief, body: e.body, idempotency_key: key, ...(to ? { for: to } : {}) }, id, { replyTo: rows.find((t) => t?.id === id)?.via, self, otherIds: others });
    let why = check();
    if (why && to && /addressed/.test(why)) { to = ''; why = check(); } // an address nobody may use is dropped, the result still goes out
    if (why) { await reject('blocked', 'it breaks the worker\'s isolation or post rules'); continue; }
    try {
      if (!(await cw.postResult({ taskId: id, brief, body: e.body, key, to }))) throw new Error('post refused');
      const fin = e.status === 'DONE' ? await cw.closeTask({ taskId: id, claim: rec.claimToken || '', note: `result posted, key ${key}` })
        : e.status === 'BLOCKED' ? await cw.blockClaimed({ taskId: id, claim: rec.claimToken || '', note: `blocked, see the result post, key ${key}` }) : 'ok';
      if (fin === 'lost') { aside('stale', 'OUTBOX_STALE', { reason: 'CLAIM_LOST_ON_FINISH', key }); continue; }
    } catch (err) { retry(err, { key }); continue; }
    try { moveOutbox(box, id, 'sent', `${id}-${key.slice(-16)}.json`); } catch { /* the same key makes a second post harmless */ }
    sent += 1; log(home, 'OUTBOX_SENT', { taskId: id, key, status: e.status, run: rec.startedAt });
  }
  return { sent, left };
}

/**
 * One billing probe, when one is due: at most once per `every` minutes (state.billingProbeAt, shared by all callers). Updates and saves `state`.
 * Returns true when a probe was spent (its answer may still be a stop: ask usageGate again). A probe time in the future counts as just probed (L1).
 */
export async function probeBilling({ home, state, cfg, now, every, reason, probeImpl, clockNow, log: say = (e, x) => log(home, e, x) }) {
  const age = +now - Date.parse(state.billingProbeAt || '');
  // N4: a stored time more than one interval in the future is invalid (probe allowed); within one interval it counts as just probed.
  if (!(Number.isNaN(age) || age >= every * 60000 || age < -every * 60000)) return false;
  state.billingProbeAt = now.toISOString();
  saveState(home, state); // before the probe (120 s at most): a worker that dies during it must not probe again on its next check
  let text = ''; try { text = String(await probeImpl({ cfg, home, now }) || ''); } catch { text = ''; }
  const reading = readingFromStream(text, clockNow());
  if (reading) { state.limits = afterTrustedRun(state.limits, reading, clockNow()); say('BILLING_PROBE', { billing: state.limits.billing, status: reading.status, apiKeySource: reading.apiKeySource, overageReason: reading.overageReason }); } else say('BILLING_PROBE_FAILED', { reason });
  // H2: the probe itself was refused with no usable reset time: wait 5 h instead of probing again and again.
  if (limitFailure({ text, reading, now: clockNow() })) { state.limits = pauseUntil(state.limits, +clockNow() + LIMIT_FALLBACK_MS); say('BILLING_PROBE_LIMITED', {}); }
  saveState(home, state);
  return true;
}

/**
 * Idle trigger (D3): files ONE automatic plan ("[EXEC] [PLAN] split <id>") when this worker has had nothing to run on 2 checks in a row. Fixed
 * code only; no AI chooses the input. Counts the idle streak in state.autoPlan (any other decision resets it), then, once every gate holds,
 * selects the input from the board rows this check already read (rows = ALL of them, before any hiding) and files it (exec-broker.js
 * fileAutoPlan). Gates, in order: exec on for a dedicated identity and not paused; the usage/billing gate would allow a run (usageGate, the one
 * decideRun applies first); the board read is complete; the sandbox is installed and healthy; at least AUTO_PLAN.minGapMinutes since the last plan
 * (AUTO_PLAN.retryMinutes after a failed try); no open auto-plan of this PC; a readable ledger (no count per day); an input
 * exists (none = IDLE_NO_SPLIT_INPUT, logged at most once an hour). Also (t9ksot): no two tasks that failed for the same lane cause (reported as
 * IDLE_LANE_TROUBLE, at most once an hour), no open child of an earlier plan (a child that is blocked, at its attempt limit, or in `held` waits for someone else, so it does not count; held = the ids EXEC_DONE_HOLD keeps from running because their run already ended),
 * and the sandbox is not busy. A billing reading that is only stale or unknown is refreshed by `probe` (one billing probe, at most one
 * per plan window), and only when every other gate already holds: a parent ready to be split is work waiting. Without `probe` it stops. Never throws, never changes the check's outcome. Returns a fixed word for tests.
 */
export async function autoPlanStep({ home, now, cfg, profile, d, rows, paused = false, ex, board, held = [], probe = null, clock = () => now, log: say = (e, x) => log(home, e, x) }) {
  try {
    const st = loadState(home);
    const ap = { ...(st.autoPlan || {}) };
    const idle = isIdleDecision(d);
    ap.idle = idle ? (Number(ap.idle) || 0) + 1 : 0;
    const save = () => { st.autoPlan = ap; saveState(home, st); };
    if (!idle || ap.idle < AUTO_PLAN.idleChecks) { save(); return idle ? 'IDLE_COUNTING' : 'NOT_IDLE'; }
    const stop = (word) => { save(); return word; };
    if (!cfg.reviewOnly || !execActive(cfg) || paused) return stop('NOT_ENABLED');
    const billing = usageGate(st.limits, now, cfg);
    if (billing && !(probe && BILLING_WAIT.has(billing.reason))) return stop('USAGE_GATE');
    if (!Array.isArray(rows) || rows.truncated) return stop('BOARD_PARTIAL');
    if (rows.some((t) => !held.includes(t?.id) && looksLikeAutoPlan(t, cfg))) return stop('PLAN_OPEN');
    const since = (iso) => (iso ? (+now - Date.parse(iso)) / 60000 : Infinity);
    const trouble = laneTrouble(rows, st, now, cfg);
    if (Object.keys(trouble).length) {
      if (since(ap.laneAt) >= AUTO_PLAN.noInputLogMinutes) { say('IDLE_LANE_TROUBLE', { causes: trouble }); ap.laneAt = now.toISOString(); }
      return stop('LANE_TROUBLE');
    }
    if (since(ap.lastAt) < AUTO_PLAN.minGapMinutes || since(ap.triedAt) < AUTO_PLAN.retryMinutes) return stop('TOO_SOON');
    const gate = autoPlanLedgerGate({ home });
    if (!gate.ok) {
      if (since(ap.gateAt) >= AUTO_PLAN.noInputLogMinutes) { say('IDLE_LEDGER_GATE', { why: gate.why }); ap.gateAt = now.toISOString(); }
      return stop('LEDGER_GATE');
    }
    if (rows.some((t) => t?.status === 'open' && !held.includes(t.id) && !String(t.blocked || '').trim() && Object.hasOwn(gate.ledger, t.id) && gate.ledger[t.id].kind !== 'plan' && !(attemptOf(st, t.id)?.count >= cfg.maxAttemptsPerTask))) return stop('CHILDREN_OPEN');
    const input = selectSplitInput(rows, cfg, gate.ledger);
    if (!input) {
      if (since(ap.noInputAt) >= AUTO_PLAN.noInputLogMinutes) { say('IDLE_NO_SPLIT_INPUT', { open: rows.length }); ap.noInputAt = now.toISOString(); }
      return stop('NO_INPUT');
    }
    const h = await Promise.resolve().then(() => ex.health({ base: cfg.exec.base, task: cfg.exec.task, run: ex.tool })).catch(() => ({ ok: false, why: 'health check failed' }));
    if (!h?.ok) return stop('EXEC_UNHEALTHY');
    if (h.busy) return stop('EXEC_BUSY'); // its tasks are hidden from this check's decision, so it may only look idle
    if (billing) { save(); await probe(st, billing); if (usageGate(st.limits, clock(), cfg)) return stop('USAGE_GATE'); }
    ap.triedAt = now.toISOString();
    const r = await fileAutoPlan({ home, machine: profile.machine, input, cfg, board, clock: () => +clock(), log: say });
    if (r.ok) { ap.lastAt = now.toISOString(); ap.idle = 0; }
    return stop(r.ok ? 'PLAN_FILED' : 'PLAN_REFUSED');
  } catch (e) { try { say('IDLE_PLAN_ERROR', { error: String(e?.message).slice(0, 80) }); } catch { /* reporting only */ } return 'ERROR'; }
}

/** Answers of autoPlanStep that mean the refill cannot go on until someone changes something. */
const REFILL_HELD = ['CHILDREN_OPEN', 'PLAN_OPEN', 'LANE_TROUBLE', 'LEDGER_GATE'];
/**
 * Tells Muse that this worker has had nothing it may run for EMPTY_QUEUE.afterMinutes, and why (P0-1218: on Dec 24, 2026 both workers were idle
 * for about 23 of 24 hours and only their own logs knew). Reuses the routing post, so it adds no new kind of board write. Reporting only: it
 * reads the finished decision, changes no task and never throws. A stretch ends with any other decision, a filed plan or a finished run.
 */
const easternTime = (iso) => `${new Date(iso).toLocaleString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })} ET`;
export async function emptyQueueStep({ home, now, cfg, profile, d, plan, paused = false, refused = [], ex, board, log: say = (e, x) => log(home, e, x) }) {
  try {
    const st = loadState(home);
    const q = { ...(st.emptyQueue || {}) };
    const save = (word) => { const s = loadState(home); s.emptyQueue = q; saveState(home, s); return word; };
    const ranAt = Math.max(0, ...(st.runs || []).map((r) => Date.parse(r.endedAt || r.startedAt) || 0));
    if (!isIdleDecision(d) || paused || plan === 'PLAN_FILED' || plan === 'NOT_ENABLED') { if (!q.since) return 'NOT_IDLE'; delete q.since; delete q.saidAt; return save('NOT_IDLE'); }
    const since = (iso) => (iso ? (+now - Date.parse(iso)) / 60000 : Infinity);
    if (!q.since || ranAt > Date.parse(q.since)) { q.since = now.toISOString(); delete q.saidAt; return save('COUNTING'); }
    const minutes = Math.round(since(q.since));
    if (minutes < EMPTY_QUEUE.afterMinutes) return 'COUNTING';
    if (since(q.saidAt) < EMPTY_QUEUE.repeatMinutes || since(q.lastAt) < EMPTY_QUEUE.minGapMinutes || since(q.triedAt) < EMPTY_QUEUE.retryMinutes) return 'SAID';
    const h = await Promise.resolve().then(() => ex.health({ base: cfg.exec.base, task: cfg.exec.task, run: ex.tool })).catch(() => ({ ok: false }));
    if (h?.busy) return 'EXEC_BUSY'; // its task is hidden from the decision: it only looks idle
    const count = (list) => Object.entries(list.reduce((m, w) => ({ ...m, [w]: (m[w] || 0) + 1 }), {})).sort((a, b) => b[1] - a[1]).map(([w, n]) => `${n} ${w}`).join(', ') || 'none';
    const m = profile.machine;
    const waiting = Object.values(d.waiting || {}).map(String);
    const parked = Object.entries(d.parked || {}); // open tasks that only wait for a retry: without them the message read as if there were none (gb4fi4)
    const parkedText = parked.length ? ` Waiting for a retry: ${parked.slice(0, 5).map(([id, t]) => `${id} ${t ? `from ${easternTime(t)}` : 'not without a change on the board'}`).join(', ')}${parked.length > 5 ? ` and ${parked.length - 5} more` : ''}.` : '';
    // Said in the first line, which is what gets read: a held refill never frees itself by waiting (CHILDREN_OPEN, 42 hours, Dec 26 to 28).
    const refill = REFILL_HELD.includes(plan) ? `OWN REFILL HELD (${plan}): someone must look. ` : plan === 'NO_INPUT' ? 'Own refill: no NEEDS-SPLIT task left. ' : '';
    const why = `${refill}Waiting: ${count(waiting)}. Not taken: ${count(refused.map((r) => String(r.why)))}.${parkedText}`;
    const brief = `[ROUTE ${m}] QUEUE EMPTY for ${minutes} minutes: ` + (h?.ok ? `this worker is healthy and has nothing it may run${plan === 'BOARD_PARTIAL' ? ' in the part of the board it could read' : ''}. ${why} Please file work it can run now.` : `and the sandbox is NOT ready, so new tasks would not run. It needs a technical check first. ${why}`);
    const body = [`Posted by the worker itself (fixed text, no AI). Idle since ${q.since}. Refill step: ${plan}. Sandbox: ${h?.ok ? 'ready' : 'NOT ready, new tasks would not run'}.`,
      `What it can run: a task for "${NAMES.machines[m]?.preferred || m}" titled "[EXEC] ...", finished with public web pages and the task text alone (no private repository, no sign-in). Runs take 1 to 10 minutes, so file several, each with 30 or more items, and include checks of finished drafts.`,
      'Or write a NEEDS-SPLIT line on a large open task: the worker splits it itself.', `Next message: after ${EMPTY_QUEUE.repeatMinutes} minutes if this stretch goes on.`].join('\n');
    const key = `route-${m}-${createHash('sha256').update(`empty ${q.since} ${q.saidAt || ''}`).digest('hex').slice(0, 16)}`;
    let ok = false;
    try { ok = await (await board()).postRoute({ machine: m, brief, body, key }); } catch { /* tried again after retryMinutes */ }
    say(ok ? 'EMPTY_QUEUE_POSTED' : 'EMPTY_QUEUE_POST_FAILED', { minutes, refill: plan, waiting: waiting.length, refused: refused.length });
    if (ok) { q.saidAt = q.lastAt = now.toISOString(); delete q.triedAt; } else q.triedAt = now.toISOString();
    return save(ok ? 'POSTED' : 'POST_FAILED');
  } catch (e) { try { say('EMPTY_QUEUE_ERROR', { error: String(e?.message).slice(0, 80) }); } catch { /* reporting only */ } return 'ERROR'; }
}

export async function checkOnce({ home = workerHome(), now = new Date(), env = process.env, fetchImpl = fetch, spawnImpl = spawn, readTasks = readOpenTasks, readWatchRows = null, freeMemImpl = os.freemem, cleanupImpl = cleanupDescendants, canSee = ghCanSee, cpuImpl = cpuPercent, postDaily = postDailyNumbers, devImpl = { prepare, publish, board: devBoard, key: ensureKey, runTests, health: authHealth, heartbeat, signInFast }, dryRun = false, profile = readProfile(), uptimeImpl = os.uptime, execImpl = {}, probeImpl = (o) => billingProbe({ ...o, spawnImpl }), claudeConfigDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude') } = {}) {
  fs.mkdirSync(path.join(home, 'runs'), { recursive: true });
  // "now" moved on by the real time this check has taken: the time a usage reading was observed (now is injected in tests).
  const t0 = Date.now(); const clockNow = () => new Date(+now + Math.max(0, Date.now() - t0));
  let cfg = loadCfg(home, profile, env);
  const ex = { prepare: prepareExec, run: runExec, health: execHealth, tool: gitTool, pollMs: 5000, approvals: exportApprovals,
    // apply's folder is the sibling of the read-only config folder (C:\ProgramData\MuseOps\<PC> -> <PC>-apply); none without a dedicated identity,
    // so a test or an owner-run worker never writes the real file.
    applyDir: process.env.MUSE_WORKER_CONFIG_DIR ? path.join(path.dirname(process.env.MUSE_WORKER_CONFIG_DIR), `${profile.machine}-apply`) : '', ...execImpl };
  const boardDir = process.env.MUSE_WORKER_CONFIG_DIR ? path.join(path.dirname(process.env.MUSE_WORKER_CONFIG_DIR), `${profile.machine}-board`) : '';
  let boardAt = clockNow(); // when the board was read, not when the file is written
  // The exec role's board key: the worker's own (owner scope), or an optional separate exec key when one is installed.
  const execBoard = () => devImpl.board({ key: env.CROSSWALK_EXEC_KEY || env.CROSSWALK_POLLER_KEY, fetchImpl });
  const paused = fs.existsSync(path.join(home, 'PAUSE'));
  if (cfg.reviewOnly) try { await devImpl.key?.({ home, machine: profile.machine }); } catch { /* development waits; reviews go on */ }
  // Lock held for the whole run, so two runs can never overlap. Stale only after the longer of the run timeout and the
  // scheduled task's own time limit, plus 10 min: a live run is never taken over.
  // A check that died (crash, power, Task Scheduler) leaves its lock behind. If its process is gone AND no task run was open, take
  // over at once (12-12: one dead check silenced PC1). A run recorded as started but not ended may still have a live Claude
  // child, so that case keeps waiting for the full limit unless runGone proves that child is gone.
  const lock = acquireLock(home, now, (Math.max(cfg.runTimeoutMinutes, cfg.taskTimeLimitMinutes || 0) + 10) * 60 * 1000, { takeOverDead: () => noOpenRun(home, now, uptimeImpl), isDead: (token, at) => lockDead(token, at, now, uptimeImpl) });
  const running = !lock;
  // Sign of life in Drive, next to the work and never in its way. During a long run the timer keeps it going: no other check runs then.
  const beat = (busy) => Promise.resolve().then(() => devImpl.heartbeat?.({ home, configDir: configDir(home), machine: profile.machine, busy })).catch(() => log(home, 'HEARTBEAT', { outcome: 'FAILED' }));
  const beating = cfg.reviewOnly && !running && !dryRun ? { now: beat(false), timer: setInterval(() => { beating.now = beat(true); }, 10 * 60000) } : null;
  let openRows = []; let boardRows = null; let boardIds = []; let allRows = []; // allRows: the open rows as read, before any hiding (the idle trigger counts an open auto-plan in them)
  // Results the runs wrote to the outbox: posted after every run and at the start of every check, before any new work is picked.
  const deliver = async (rows) => {
    if (!cfg.reviewOnly || running || dryRun || paused || !env.CROSSWALK_POLLER_KEY) return; // a pause means nothing goes out
    try { await deliverOutbox({ home, board: () => devImpl.board({ key: env.CROSSWALK_POLLER_KEY, fetchImpl }), machine: profile.machine, now, rows, otherIds: boardIds, self: WORKER_VIA[profile.machine] }); } catch (e) { log(home, 'OUTBOX_ERROR', { error: String(e.message).slice(0, 80) }); }
    // Exec results go out with the exec role's key, also after exec was switched off (a written result is never dropped).
    try { await deliverOutbox({ home, dir: execOutboxDir(home), board: execBoard, machine: profile.machine, now, rows, otherIds: boardIds, self: WORKER_VIA[profile.machine] }); } catch (e) { log(home, 'OUTBOX_ERROR', { error: String(e.message).slice(0, 80), role: 'exec' }); }
  };
  try {
    if (!paused && !running) {
      if (!env.CROSSWALK_POLLER_KEY) { log(home, 'CHECK', { outcome: 'CONFIG_ERROR', reason: 'key missing from environment' }); return { outcome: 'CONFIG_ERROR' }; }
      try { const r = await readTasks({ key: env.CROSSWALK_POLLER_KEY, fetchImpl }); if (Array.isArray(r)) openRows = r; else { openRows = r.open; boardRows = r.rows; } } catch (e) {
        log(home, 'CHECK', { outcome: 'BOARD_READ_FAILED', error: String(e.message).slice(0, 120) }); return { outcome: 'BOARD_READ_FAILED' }; // nothing is delivered while the board cannot be read
      }
      allRows = openRows; boardAt = clockNow();
      await deliver(openRows);
      if (openRows && openRows.truncated) log(home, 'BOARD_LIST_TRUNCATED', { rows: openRows.length, cap: BOARD_ROW_CAP, note: 'newer tasks may be hidden; board needs closing of finished/stale tasks' });
      // A watch failure is logged and never blocks task work.
      try { await checkWatches({ home, now, key: env.CROSSWALK_POLLER_KEY, fetchImpl, rows: boardRows, readRows: readWatchRows, dryRun }); } catch (e) {
        log(home, 'WATCH', { outcome: 'READ_FAILED', error: String(e.message).slice(0, 120) });
      }
    }
    // Once an hour this worker tries its own sign-ins, so a missing or expired one is known before a task fails on it.
    if (cfg.reviewOnly && !paused && !running && !dryRun) try {
      await devImpl.health?.({ home, configDir: configDir(home), machine: profile.machine, repos: cfg.repos, now, log: (e, d) => log(home, e, d),
        report: async (name) => (await devImpl.board({ key: env.CROSSWALK_POLLER_KEY, fetchImpl })).reportSignIn({ machine: profile.machine, name }) });
    } catch (e) { log(home, 'AUTH_HEALTH', { outcome: 'CHECK_FAILED', error: String(e.message).slice(0, 80) }); }
    const state = loadState(home);
    const open = state.runs?.at(-1);
    if (!running && !dryRun && open && !open.endedAt && !open.dead && runGone(open, now, uptimeImpl)) { open.dead = true; saveState(home, state); log(home, 'RUN_LOST', { taskId: open.taskId, startedAt: open.startedAt, ...(open.claiming ? { while: 'claiming' } : {}) }); }
    let usage = null;
    try { usage = writeUsage(home, now, cfg); } catch { /* reporting must never block work */ }
    // A dedicated identity posts its own numbers once a day for the owner's report (no AI). A failure is tried again next check.
    if (usage && cfg.reviewOnly && !running && !dryRun) {
      const clock = wallClock(now, cfg.timeZone);
      if (clock.minutes >= DAILY_POST_MINUTE && state.dailyPosted !== clock.date) {
        try {
          const p = dailyPost({ ...usage.today, generatedAt: usage.generatedAt }, profile.machine);
          if (await postDaily({ key: env.CROSSWALK_POLLER_KEY, fetchImpl, machine: profile.machine, date: clock.date, ...p })) { state.dailyPosted = clock.date; saveState(home, state); log(home, 'DAILY_POST', { date: clock.date }); }
        } catch (e) { log(home, 'DAILY_POST_FAILED', { error: String(e.message).slice(0, 100) }); }
      }
    }
    // Approvals export for apply (B2): at most every 5 minutes, only where apply is installed (its folder exists). Never blocks task work.
    if (cfg.reviewOnly && !paused && !running && !dryRun && ex.applyDir && fs.existsSync(ex.applyDir)) {
      if (!(now - Date.parse(state.approvalsAt || 0) < 5 * 60000)) {
        try {
          const rows = boardRows && boardRows.length ? boardRows : await (await devImpl.board({ key: env.CROSSWALK_POLLER_KEY, fetchImpl })).boardRows(POLLER.crosswalk, 3);
          const r = ex.approvals({ dir: ex.applyDir, rows, now });
          state.approvalsAt = now.toISOString(); saveState(home, state); log(home, 'APPROVALS_EXPORT', { outcome: r }); // the same object the run path saves later
        } catch (e) { log(home, 'APPROVALS_EXPORT', { outcome: 'FAILED', error: String(e.message).slice(0, 80) }); }
      }
    }
    // Exec health BEFORE any exec task can be picked (never claim-then-fail): folders and the sandbox task. Unhealthy = exec is off for this
    // check, its tasks are refused EXEC_NOT_INSTALLED, and the reason is logged at most once an hour.
    if (cfg.exec && !dryRun && execTasks(openRows, cfg).length) {
      const h = await ex.health({ base: cfg.exec.base, task: cfg.exec.task, run: ex.tool }).catch(() => ({ ok: false, why: 'health check failed' }));
      if (!h.ok) {
        cfg = { ...cfg, exec: null };
        if (!(now - Date.parse(state.execHealthLoggedAt || 0) < 3600000)) { log(home, 'EXEC_NOT_INSTALLED', { why: h.why }); state.execHealthLoggedAt = now.toISOString(); saveState(home, state); }
      } else if (h.busy) {
        // M4: the sandbox task is still running (a hung run, a manual start). Its tasks wait, unclaimed: not refused, not blocked, no attempt.
        const busy = execTasks(openRows, cfg).map((t) => t.id);
        openRows = openRows.filter((t) => !busy.includes(t?.id));
        log(home, 'EXEC_BUSY', { tasks: busy });
      }
    }
    // L5: an exec task whose run ended with a result for the board (DONE, BLOCKED, failed twice) is never run again, also when that entry
    // could not be written or delivered: the job is finished, a second run would redo it. Recorded in state right after the run.
    // N1 (security review round 2): hold ONLY a run whose board entry was never written. A written entry is delivered by the outbox
    // (pendingOutbox covers the gap), so a task Muse later unblocks and re-addresses runs again as the recovery path intends.
    // N2: the held entry is re-written every check with fixed words and the published links, so the result always reaches the board.
    let doneHeld = []; // also told to the refill step: such a task never runs again by itself, so it is not work in progress (shvwbd, Dec 26)
    if (cfg.exec) {
      const undelivered = (state.runs || []).filter((r) => r.role === 'exec' && r.execOutbox && !r.outboxWritten);
      let fixed = false;
      for (const r of undelivered) {
        const urls = [r.execLinks?.patch, r.execLinks?.results].filter(Boolean);
        try {
          writeExecOutbox(home, { taskId: r.taskId, status: r.execOutbox, brief: `[EXEC ${profile.machine}] sandbox run ended ${r.execOutbox}; board entry re-written after a local write failure`, body: urls.length ? `Published: ${urls.join(' ')}` : 'Nothing was published.' });
          r.outboxWritten = true; fixed = true; log(home, 'EXEC_OUTBOX_REWRITTEN', { taskId: r.taskId });
        } catch (e) { log(home, 'EXEC_UNDELIVERED', { taskId: r.taskId, error: String(e?.code || 'write failed') }); }
      }
      if (fixed) saveState(home, state);
      // A finished run (entry written, or still unwritten) holds its task until Muse unblocks or re-addresses it AFTER that run ended:
      // a lost close never re-runs the job (L5), and the recovery path still works (N1).
      // R3-1: a DONE run lifts only on an explicit redo request (retry / re-run / redo), never on a review verdict (Position APPROVE,
      // REVISION REQUIRED) that merely mentions the id: a finished job is never paid for twice by accident.
      const lastEnd = new Map(); const lastStatus = new Map();
      for (const r of state.runs || []) if (r.role === 'exec' && r.execOutbox) { const e = Date.parse(r.endedAt || 0) || 0; if (e >= (lastEnd.get(r.taskId) || 0)) { lastEnd.set(r.taskId, e); lastStatus.set(r.taskId, r.execOutbox); } }
      const redo = (x) => /\b(retry|re-?run|redo)\b/i.test(String(x?.brief || '')) && !/\bPosition\s+(APPROVE|REJECT)|\bREVISION REQUIRED\b|\bVERDICT\b/i.test(String(x?.brief || ''));
      const finished = new Set([...lastEnd].filter(([id, end]) => {
        const t = openRows.find((x) => x?.id === id); if (!t) return true;
        const rowsFor = lastStatus.get(id) === 'DONE' ? (boardRows || []).filter(redo) : (boardRows || []);
        const sig = unparkSignalAt(t, rowsFor, now, cfg); return !(sig && +sig > end);
      }).map(([id]) => id));
      doneHeld = openRows.filter((t) => finished.has(t?.id) && isExecTask(t, cfg)).map((t) => t.id);
      if (doneHeld.length) { openRows = openRows.filter((t) => !doneHeld.includes(t?.id)); log(home, 'EXEC_DONE_HOLD', { tasks: doneHeld }); }
    }
    if (cfg.reviewOnly && openRows.length) {
      boardIds = openRows.map((t) => String(t?.id || '')); // all of them, also the reviews hidden below
      const r = await hideUnreachable(openRows, cfg, canSee);
      openRows = r.rows;
      if (r.hidden.length) log(home, 'REVIEW_UNREACHABLE', { tasks: r.hidden, note: 'GitHub does not show this worker the pull request; checked again next time' });
      if (r.slow.length) log(home, 'REVIEW_CHECK_TIMEOUT', { tasks: r.slow, note: 'GitHub lookup did not finish in time (PC busy); access unknown, checked again next time' });
    }
    // A task whose result is waiting in the outbox is never picked again: its delivery is retried, its work is not redone.
    const pend = cfg.reviewOnly ? new Set([...pendingOutbox(home), ...pendingOutbox(home, execOutboxDir(home))]) : new Set();
    if (pend.size) { const held = openRows.filter((t) => pend.has(t?.id)).map((t) => t.id); openRows = openRows.filter((t) => !pend.has(t?.id)); if (held.length) log(home, 'OUTBOX_HOLD', { tasks: held }); }
    const decideArgs = { now, openRows, state, running, paused, boardRows, freeMemoryMB: freeMemImpl() / 1048576, cfg };
    let d = decideRun(decideArgs);
    // H1d preflight: before this worker launches its own Claude (a probe, a review or dev run; the exec sandbox has its own account), its
    // user settings and the --settings file must not switch Claude to API billing. Read every check, nothing persisted: fixed = runs again.
    const ownClaude = (x) => x.probe || (x.action === 'RUN' && !isExecTask(openRows.find((t) => t?.id === x.taskId), cfg));
    if (ownClaude(d) && !running && !paused) {
      const why = billingConfigProblem([...claudeSettingsFiles(claudeConfigDir), path.join(home, 'isolation-settings.json')]);
      if (why) { log(home, 'BILLING_CONFIG_UNSAFE', { why }); d = { action: 'SKIP', reason: 'API_BILLING', open: d.open }; }
    }
    // Billing probe (owner 2026-12-18: subscription only). Only when the one thing between a waiting task and a run is an unknown or stale
    // billing state, a missing usage reading, or a stop only the sandbox reported (d.probe); never idle, never during a limit pause (that reason comes first), at most
    // once per d.probeMinMinutes. A probe time in the future counts as just probed (L1).
    if (d.probe && !running && !paused && !dryRun) {
      if (await probeBilling({ home, state, cfg, now, every: d.probeMinMinutes ?? cfg.billingProbeMinMinutes, reason: d.reason, probeImpl, clockNow })) d = decideRun(decideArgs);
    }
    // For the chats' hooks; never blocks task work. A pause is written also while another check runs: it must count at once.
    if (!dryRun && (paused || !running)) try {
      writeSnapshot(boardDir, boardSnapshot({ rows: allRows, at: boardAt, paused, gate: usageGate(state.limits, clockNow(), cfg), cfg }));
    } catch (e) { log(home, 'SNAPSHOT_FAILED', { error: String(e?.code || 'write failed') }); }
    if (d.action !== 'RUN') {
      const refused = refusedTasks(openRows, cfg);
      const elsewhere = elsewhereTasks(openRows, cfg);
      log(home, 'CHECK', { outcome: d.reason, open: d.open, waiting: d.waiting, freeMemoryMB: d.freeMemoryMB, until: d.until, window: d.window, utilization: d.utilization, target: d.target, estimate: d.estimate, blocked: d.blocked, parked: d.parked, allParked: d.allParked, refused: refused.length ? refused : undefined, elsewhere: elsewhere.length ? elsewhere : undefined });
      if (cfg.reviewOnly && !dryRun) await routeVerdict({ home, now, profile, refused, openRows, board: () => devImpl.board({ key: env.CROSSWALK_POLLER_KEY, fetchImpl }) });
      if (!running) {
        try {
          const s = trackBlocked(recordSkip(loadState(home), d.reason, now), d.blocked, now, home);
          if (lowMemoryStreakJustHit(s, cfg)) {
            const p = s.periods[s.periods.length - 1]; p.streakLogged = true;
            log(home, 'LOW_MEMORY_STREAK', { since: p.from, freeMemoryMB: d.freeMemoryMB, minFreeMemoryMB: cfg.minFreeMemoryMB, open: openRows.length });
          }
          saveState(home, s);
        } catch { /* reporting only */ }
        // D3: nothing to run for 2 checks in a row: fixed code may file one automatic plan (never changes this check's outcome).
        // Its billing probe starts this worker's own Claude, so the H1d preflight applies to it as well. At most one per plan
        // window, and never more often than a waiting task may probe an untrusted reading.
        const probe = async (st, gate) => {
          const why = billingConfigProblem([...claudeSettingsFiles(claudeConfigDir), path.join(home, 'isolation-settings.json')]);
          if (why) { log(home, 'BILLING_CONFIG_UNSAFE', { why }); return; }
          await probeBilling({ home, state: st, cfg, now, every: Math.max(AUTO_PLAN.probeMinutes, gate.untrusted ? cfg.untrustedProbeMinutes ?? WORKER_DEFAULTS.untrustedProbeMinutes : 0), reason: gate.reason, probeImpl, clockNow });
        };
        if (cfg.reviewOnly && !dryRun) {
          const plan = await autoPlanStep({ home, now, cfg, profile, d, rows: allRows, held: doneHeld, paused, ex, board: execBoard, probe, clock: clockNow });
          await emptyQueueStep({ home, now, cfg, profile, d, plan, paused, refused, ex, board: () => devImpl.board({ key: env.CROSSWALK_POLLER_KEY, fetchImpl }) });
        }
      }
      return { outcome: d.reason, until: d.until };
    }
    if (cfg.maxCpuPercent) { // measured only when a run is about to start
      const cpu = await cpuImpl();
      // A busy processor may delay work, not cancel it: after maxCpuWaitMinutes the run starts anyway. It mostly waits for the network;
      // the memory limits, which protect the owner's programs, still apply to the second.
      if (cpu > cfg.maxCpuPercent && cfg.maxCpuWaitMinutes && cpuWaitMinutes(state, now) >= cfg.maxCpuWaitMinutes) log(home, 'CPU_WAIT_OVER', { cpu, waited: Math.round(cpuWaitMinutes(state, now)) });
      else if (cpu > cfg.maxCpuPercent) {
        log(home, 'CHECK', { outcome: 'CPU_BUSY', cpu, max: cfg.maxCpuPercent, open: d.open });
        try { const s = recordSkip(loadState(home), 'CPU_BUSY', now); saveState(home, { ...s, autoPlan: { ...(s.autoPlan || {}), idle: 0 } }); } catch { /* reporting only */ } // a task is ready: the idle streak ends
        return { outcome: 'CPU_BUSY' };
      }
    }
    const execRow = openRows.find((t) => t?.id === d.taskId);
    const isExec = isExecTask(execRow, cfg); // the exec role: the broker starts no Claude run itself, so no board sign-in check
    if (cfg.reviewOnly && !dryRun && !isExec && !parseDevTask(d.title, cfg.repos) && devImpl.signInFast && !(await devImpl.signInFast())) {
      log(home, 'CHECK', { outcome: 'BOARD_SIGNIN_SLOW', open: d.open, note: 'the PC is too busy to sign Claude in to the board in time; checked again next time' });
      try { saveState(home, recordSkip(loadState(home), 'BOARD_SIGNIN_SLOW', now)); } catch { /* reporting only */ }
      return { outcome: 'BOARD_SIGNIN_SLOW' };
    }
    if (dryRun) { log(home, 'CHECK', { outcome: 'DRY_RUN_WOULD_RUN', taskId: d.taskId }); return { outcome: 'DRY_RUN_WOULD_RUN', taskId: d.taskId }; }
    const lastReal = (state.runs || []).filter((r) => r.taskId === d.taskId && r.outcome !== 'NO_BOARD').at(-1); // a run without the board did nothing
    const resumed = Boolean(lastReal && !lastReal.outcome); // the last try died: this one continues its work
    saveState(home, { ...trackBlocked(recordStart(state, d.taskId, now), d.blocked, now, home), autoPlan: { ...(state.autoPlan || {}), idle: 0 } }); // recorded BEFORE starting: a crash never causes a rapid re-run
    log(home, 'RUN_START', { taskId: d.taskId, title: d.title, machine: profile.machine, named: d.named });
    let dev = cfg.reviewOnly && !isExec ? parseDevTask(d.title, cfg.repos) : null;
    let prep = null; // the exec job (exec-broker.js prepareExec)
    let claimToken = ''; let held = false; // the harness's own claim: held = it succeeded; the token (claimed_at) when the board shows one
    const row = openRows.find((t) => t?.id === d.taskId);
    const scope = isExec ? { kind: 'exec' } : cfg.reviewOnly && row ? taskScope(row, cfg.repos) : null;
    // Reads the file itself, not loadState: that turns an unreadable file into an empty state, the mark would stay, and the next check could
    // take the lock from a live run (review 12-28). It throws instead: then nothing is started.
    const claiming = (on) => {
      const s = JSON.parse(fs.readFileSync(path.join(home, 'state.json'), 'utf8')); const l = s.runs?.at(-1);
      if (l?.taskId !== d.taskId) throw new Error('run record not found');
      if (on) l.claiming = true; else delete l.claiming;
      saveState(home, s);
    };
    const roleBoard = isExec ? execBoard : () => devImpl.board({ key: env.CROSSWALK_POLLER_KEY, fetchImpl });
    if (cfg.reviewOnly && row) {
      try {
        // Claimed here, by code, before any AI run: of two workers only one gets it. The lease outlasts the run and the saving after it.
        claiming(true);
        const cw = await roleBoard();
        if (!(await cw.claimTask(d.taskId, (isExec ? cfg.exec.limitMinutes : cfg.runTimeoutMinutes) + 45))) throw new Error(LOST);
        held = true;
        // The board's task JSON carries claimed_at for a task taken from the shared queue (live 12-15: "2026-12-15T14:29:42.143+00:00"),
        // the token it takes back as claim on done/block. A task assigned by name shows no claimed_at (12-15 o0c802): still held, no token.
        const task = await cw.getTask(d.taskId);
        claimToken = validClaimToken(task?.claimed_at);
        if (!task) throw new Error('task unreadable after the claim'); // no record to check a result against: no run (released below when unassigned)
        writeClaim(home, d.taskId, { claimToken, for: String(task.for ?? row.for ?? ''), startedAt: now.toISOString() }); // the worker's own record: the run's result file is checked against it, never against what the run says
        claiming(false); // BEFORE anything is started: from here on only a gone process, or a restart, proves that the run is over
        log(home, 'CLAIMED', { taskId: d.taskId });
        if (dev) {
          const details = `${dev.title}\n\n${task?.details || ''}`;
          if (mentionsEmployer(details)) throw new Error(ISOLATED);
          dev = { ...dev, clone: await devImpl.prepare({ home, workDir: cfg.workDir || path.join(home, 'src'), taskId: d.taskId, repo: dev.repo, details, machine: profile.machine }) };
        }
        if (isExec) {
          if (mentionsEmployer(`${task.title || ''}\n${task.details || ''}`)) throw new Error(ISOLATED);
          prep = await ex.prepare({ home, workDir: cfg.workDir || path.join(home, 'src'), base: cfg.exec.base, taskId: d.taskId, task: { title: task.title ?? row.title, details: task.details ?? '' }, repos: cfg.repos, machine: profile.machine, exec: cfg.exec, prepare: devImpl.prepare, run: ex.tool, now });
          log(home, 'EXEC_JOB', { taskId: d.taskId, repo: prep.job.repo || undefined });
        }
        // Prepared: a clone failure recorded earlier was transient, so the routing verdict must not keep reporting it (review 12-19).
        if (dev || isExec) { const s0 = loadState(home); if (s0.prepareFailed?.[d.taskId]) { delete s0.prepareFailed[d.taskId]; saveState(home, s0); } }
      } catch (e) {
        // Someone else has it: not a run of ours. It costs no attempt and no waiting time, and the next check takes another task.
        if (e.message === LOST) { saveState(home, recordClaimLost(loadState(home), state, d.taskId, now, cfg)); log(home, 'CLAIM_LOST', { taskId: d.taskId, passedOverMinutes: cfg.claimLostMinutes }); return { outcome: 'CLAIM_LOST', taskId: d.taskId }; }
        const s = loadState(home); const l = s.runs[s.runs.length - 1]; if (l && l.taskId === d.taskId) Object.assign(l, { endedAt: new Date().toISOString(), outcome: 'SPAWN_FAILED' });
        // A repository the run cannot clone will not clone on the next try either: reported in the routing verdict, never retried silently.
        if (/clone failed/i.test(String(e.message))) s.prepareFailed = { ...(s.prepareFailed || {}), [d.taskId]: 'CLONE_FAILED' };
        saveState(home, s); log(home, 'DEV_PREPARE_FAILED', { taskId: d.taskId, error: String(e.message).slice(0, 100) });
        try { // a refused task is blocked; any other trouble gives the task back to the shared queue
          const cw = await roleBoard();
          if ([ALREADY, ISOLATED].includes(e.message)) await cw.blockTask(d.taskId, e.message);
          else if (isUnassigned(row)) await cw.releaseTask(d.taskId); // never for an assigned task: release drops its assignee
        } catch { /* the lease runs out by itself */ }
        return { outcome: 'DEV_PREPARE_FAILED', taskId: d.taskId };
      }
    }
    const notices = cfg.reviewOnly && row ? runNotices({ board: roleBoard, role: isExec ? 'exec' : '', home, machine: profile.machine, taskId: d.taskId, startedAt: Date.now(), everyMs: cfg.progressMinutes * 60000 }) : null;
    // Posted first, but a slow board may hold the work up by 5 seconds at most.
    await Promise.race([new Promise((r) => { setTimeout(r, 5000).unref?.(); }), notices?.ack(`picked up ${resumed ? 'again after an interrupted run ' : ''}by the background worker, ${scope?.kind || 'review'} run${isExec ? ' (role exec)' : ''}. Waited ${waitedMinutes(row, now)} min since it was assigned. ${d.open - 1} more waiting`)]);
    const limitedStreak = Number(state.limitedStreak?.[d.taskId]) || 0; // N2: LIMITED outcomes of this task in a row
    const res = isExec ? await ex.run({ home, base: cfg.exec.base, exec: cfg.exec, machine: profile.machine, workDir: cfg.workDir || path.join(home, 'src'), taskId: d.taskId, task: row, prep,
      allowLimited: limitedStreak < cfg.maxLimitedInARow, priorFailures: consecutiveFailures({ runs: (state.runs || []).filter((r) => r.taskId === d.taskId && !neverStarted(r)) }, d.taskId, now, cfg), unassigned: isUnassigned(row), board: execBoard, publish: devImpl.publish, run: ex.tool,
      pollMs: ex.pollMs, sleep: ex.sleep, clock: ex.clock, log: (e, data) => log(home, e, data) }) : await runClaude({ home, cfg, taskId: d.taskId, unknownName: d.named?.match === 'unknown', spawnImpl, freeMemImpl, dev, general: scope?.kind === 'general' ? scope : null, repo: scope?.repo || reviewRepo(d.title), replyTo: replyTarget(row?.via), self: WORKER_VIA[profile.machine], otherIds: boardIds, resumed, claimToken, held,
      onStart: (pid) => { const s = loadState(home); const l = s.runs.at(-1); if (l?.taskId === d.taskId) { l.pid = pid; saveState(home, s); } } });
    notices?.stop();
    if (cfg.reviewOnly && !dev && !isExec && res.outcome === 'EXITED_OK' && boardMissing(res.outFile)) res.outcome = 'NO_BOARD';
    // Stop anything the run left behind (dev servers, previews) so it can't eat memory; only its own descendants.
    const cleaned = res.pid ? await cleanupImpl(res.pid, res.startedAt) : 0;
    if (cleaned) log(home, 'CLEANUP', { taskId: d.taskId, stopped: cleaned });
    const s2 = loadState(home);
    // The run's own output carries the subscription's live usage (weekly / 5-hour utilization, reset time, extra-usage status). A review run
    // is this worker's own Claude: a TRUSTED reading, kept as the latest (billing 'off' refreshes billingOffAt; 'on' or 'unknown' stops further
    // runs). An exec run reports through the sandbox: merged tighten-only (mergeExecUsage). No output = the old reading ages out (BILLING_STALE).
    let reading = null; let runText = ''; if (!isExec) try { runText = fs.readFileSync(res.outFile, 'utf8'); reading = readingFromStream(runText, clockNow()); } catch { /* no output */ }
    // The subscription limit was reached during a review run that then failed: not a failure of the task (no failure streak, no breaker, no
    // backoff). The next check waits for the reset (LIMIT_PAUSE) instead of retrying.
    // H2: the same when the run failed with a limit message, or a refusal without a usable reset time: a conservative 5 h pause.
    let fallbackPause = false;
    if (!isExec && res.outcome === 'EXITED_ERROR' && reading && usageGate(reading, clockNow(), cfg)?.reason === 'LIMIT_PAUSE') res.outcome = 'LIMITED';
    else if (!isExec && res.outcome === 'EXITED_ERROR' && limitFailure({ text: runText, reading, now: clockNow(), errored: true })) { res.outcome = 'LIMITED'; fallbackPause = true; }
    // N2: at most maxLimitedInARow LIMITED outcomes in a row per task; the next one counts as a normal failure (the exec broker got allowLimited).
    if (res.outcome === 'LIMITED' && limitedStreak >= cfg.maxLimitedInARow) { res.outcome = 'EXITED_ERROR'; fallbackPause = false; log(home, 'LIMITED_CAP', { taskId: d.taskId, inARow: limitedStreak }); }
    // Stopped to give the owner his memory back, or by the subscription limit: not a failed try, so no retry delay (the daily per-task cap still applies).
    if (['STOPPED_LOW_MEMORY', 'EXEC_BUSY', 'EXEC_LIMITED', 'LIMITED'].includes(res.outcome)) { if (state.attempts?.[d.taskId]) s2.attempts[d.taskId] = state.attempts[d.taskId]; else delete s2.attempts[d.taskId]; }
    const last = s2.runs[s2.runs.length - 1];
    if (last && last.taskId === d.taskId) Object.assign(last, { endedAt: new Date().toISOString(), outcome: res.outcome, exitCode: res.code, seconds: res.seconds, ...(isExec ? { role: 'exec', execStatus: res.status, finished: res.finished, ...(res.notStarted ? { notStarted: true } : {}), ...(res.outbox ? { execOutbox: res.outbox, outboxWritten: !!res.outboxWritten, execLinks: { patch: res.links?.patch, results: res.links?.results } } : {}) } : runStats(res.outFile)) });
    // M4: a busy sandbox ran nothing: that try is not a run (no failure streak, no backoff). A limited exec run is taken back the same way.
    if ((res.outcome === 'EXEC_BUSY' || res.outcome === 'EXEC_LIMITED') && last && last.taskId === d.taskId) s2.runs.pop();
    if (isExec && res.outbox && !res.outboxWritten) log(home, 'EXEC_UNDELIVERED', { taskId: d.taskId, status: res.outbox, note: 'result published but its board entry could not be written; the task is held, never re-run' });
    // Weekly utilization before/after this one run (same window only): a measurement for the reports, it decides nothing.
    const u7 = (l) => (l && l.windows && l.windows.seven_day && Number.isFinite(l.windows.seven_day.utilization) ? l.windows.seven_day : null);
    const before = u7(s2.limits); const after = u7(reading);
    if (last && before && after && toMs(before.resetsAt) === toMs(after.resetsAt)) Object.assign(last, { utilBefore: before.utilization, utilAfter: after.utilization });
    // H1b: a trusted run without a usage event or without its init apiKeySource leaves billing unknown (no run before a trusted probe).
    if (!isExec && res.outFile) s2.limits = afterTrustedRun(s2.limits, reading, clockNow());
    if (fallbackPause) s2.limits = pauseUntil(s2.limits, +clockNow() + LIMIT_FALLBACK_MS);
    // A busy sandbox ran no Claude, so it reported nothing. Any other exec outcome is merged: missing or invalid usage = billing unknown.
    const wasSticky = !!s2.limits?.billingSticky;
    // A valid sandbox result WITHOUT stats means Claude never started (e.g. its start gate refused): nothing ran, nothing was billed, so it does
    // not touch the billing reading (else every early refusal stalled all work up to untrustedProbeMinutes). No valid result = unknown, merged.
    if (isExec && res.outcome !== 'EXEC_BUSY' && res.claudeRan !== false) s2.limits = mergeExecUsage(s2.limits, res.usage, clockNow());
    // N1: the sandbox showed actual paid or API use: no probe clears that, only the owner (field names only, never values).
    if (isExec && s2.limits?.billingSticky && !wasSticky) log(home, 'EXEC_BILLING_STICKY', { taskId: d.taskId, fields: s2.limits.billingSticky });
    if (res.outcome !== 'EXEC_BUSY') {
      const streaks = { ...(s2.limitedStreak || {}) };
      if (res.outcome === 'LIMITED' || res.outcome === 'EXEC_LIMITED') streaks[d.taskId] = limitedStreak + 1; else delete streaks[d.taskId];
      s2.limitedStreak = streaks;
    }
    // EXEC_LIMITED: wait until the reset the broker found, at most 5 h ahead (an untrusted pause, M4); a refusal without a usable reset gives 5 h.
    if (isExec && res.outcome === 'EXEC_LIMITED') { const cap = +clockNow() + LIMIT_FALLBACK_MS; const u = Date.parse(res.until); s2.limits = pauseUntil(s2.limits, Number.isFinite(u) ? Math.min(u, cap) : cap); }
    saveState(home, s2);
    if (dev && res.outcome === 'EXITED_OK') {
      let r; try { r = await devImpl.publish({ clone: dev.clone, taskId: d.taskId, repo: dev.repo, title: dev.title }); } catch (e) { r = { refused: String(e.message).slice(0, 80) }; }
      log(home, 'DEV_PUBLISH', { taskId: d.taskId, repo: dev.repo, ...r });
      // The saved change is tested by the limited test account (setup-test-account.ps1), never by this one. A failed test is reported, not hidden.
      let tests = null;
      if (r.sha && devImpl.runTests) { tests = await devImpl.runTests({ clone: dev.clone, taskId: d.taskId, machine: profile.machine }); log(home, 'DEV_TESTS', { taskId: d.taskId, ...tests }); }
      try {
        const cw = await devImpl.board({ key: env.CROSSWALK_POLLER_KEY, fetchImpl });
        // Saved, but its own tests did not pass: the task is not done (2026-12-13: one was closed as done with failed tests).
        // The same when the tests could not run (ERROR, ports in use, no network block; 2026-12-14). Only a project without tests or a PC without
        // the test account still goes to review: the review task says so.
        if (r.sha && tests && !['PASSED', 'NO_TESTS', 'NO_LOCKFILE', 'NOT_INSTALLED'].includes(tests.status)) await cw.blockChange({ taskId: d.taskId, repo: dev.repo, sha: r.sha, tests });
        else if (r.sha) { await cw.reportChange({ machine: profile.machine, taskId: d.taskId, repo: dev.repo, sha: r.sha, tests }); if (last) last.finished = 1; saveState(home, s2); } else await cw.blockTask(d.taskId, r.refused);
      } catch (e) { log(home, 'DEV_REPORT_FAILED', { taskId: d.taskId, error: String(e.message).slice(0, 100) }); }
    }
    const wroteResult = fs.existsSync(path.join(outboxDir(home), `${d.taskId}.json`)); // before deliver moves it
    await deliver(openRows); // before the end notice, so it states the board's task state after a DONE result closed it
    const endState = await notices?.ended(res);
    // A run that ended "OK" but left its task open did not finish (its done/block refused, or it gave up): logged, never silent.
    if (res.outcome === 'EXITED_OK' && !dev && endState === 'OPEN') {
      log(home, 'RUN_LEFT_OPEN', { taskId: d.taskId });
      // Never a silent "ok" (i8z7yl): a review that wrote no result file is blocked with the reason, under its own claim, so someone sees it. A
      // file that was written is deliverOutbox's business (posted, waiting, rejected, stale), and exec runs block themselves.
      if (cfg.reviewOnly && !isExec && !wroteResult) try { log(home, 'LEFT_OPEN_BLOCKED', { taskId: d.taskId, result: await (await devImpl.board({ key: env.CROSSWALK_POLLER_KEY, fetchImpl })).blockClaimed({ taskId: d.taskId, claim: claimToken, note: 'The review run ended without a result file, so there is no verdict. Look at it before another try.' }) }); } catch (e) { log(home, 'LEFT_OPEN_BLOCK_FAILED', { taskId: d.taskId, error: String(e.message).slice(0, 80) }); }
    }
    log(home, 'RUN_END', { taskId: d.taskId, ...(isExec ? { role: 'exec', execStatus: res.status } : {}), outcome: res.outcome, exitCode: res.code, seconds: res.seconds, usage: reading ? { status: reading.status, windows: reading.windows, overage: reading.isUsingOverage, billing: reading.billing, apiKeySource: reading.apiKeySource, overageReason: reading.overageReason } : isExec ? { billing: s2.limits?.billing, status: s2.limits?.status } : null });
    return { outcome: res.outcome, taskId: d.taskId };
  } finally {
    if (lock) lock(); // acquireLock returns its release function
    if (beating) { clearInterval(beating.timer); await beating.now; } // it has its own time limits
  }
}

/**
 * Windows: stop processes descended from the finished run (matched by parent-pid chain AND created after the run
 * started, so a reused pid can't match an unrelated program). Returns how many were stopped. Never touches anything
 * else. Other platforms: no-op.
 */
export function cleanupDescendants(rootPid, startedAtMs) {
  if (process.platform !== 'win32' || !Number.isInteger(rootPid)) return Promise.resolve(0);
  const script = `$ErrorActionPreference='SilentlyContinue'; $t=[DateTime]::FromFileTimeUtc(${Math.floor(startedAtMs * 10000 + 116444736000000000)});`
    + "$all=Get-CimInstance Win32_Process | Where-Object { $_.CreationDate.ToUniversalTime() -ge $t };"
    + `$set=New-Object 'System.Collections.Generic.HashSet[int]'; [void]$set.Add(${rootPid}); $grew=$true;`
    + 'while ($grew) { $grew=$false; foreach ($p in $all) { if ($set.Contains([int]$p.ParentProcessId) -and $set.Add([int]$p.ProcessId)) { $grew=$true } } }'
    + `$n=0; foreach ($id in $set) { if ($id -ne ${rootPid}) { Stop-Process -Id $id -Force; $n++ } }; $n`;
  return new Promise((resolve) => {
    const ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, shell: false });
    let out = ''; ps.stdout.on('data', (b) => { out += b; });
    ps.on('exit', () => resolve(Number.parseInt(out.trim(), 10) || 0)); ps.on('error', () => resolve(0));
  });
}

/** Board tasks a run really checked off: "tasks done" calls that did not come back as an error. */
export function finishedTasks(text) {
  const calls = new Map();
  for (const l of text.split(/\r?\n/)) {
    if (!l.includes('crosswalk__tasks') && !l.includes('tool_result')) continue;
    let o; try { o = JSON.parse(l); } catch { continue; }
    for (const c of Array.isArray(o.message?.content) ? o.message.content : []) {
      if (c.type === 'tool_use' && /crosswalk__tasks(_assign_and_check_off_work)?$/.test(c.name) && c.input?.action === 'done') calls.set(c.id, { task: c.input.id, ok: false });
      if (c.type === 'tool_result' && calls.has(c.tool_use_id) && !c.is_error) calls.get(c.tool_use_id).ok = true;
    }
  }
  return new Set([...calls.values()].filter((c) => c.ok).map((c) => c.task)).size;
}

/** Turns, list-price cost and refusals from a run's output: the stream's final "result" line (or a plain JSON file). */
export function runStats(file) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    const lines = text.split(/\r?\n/).filter((l) => l.includes('"type":"result"'));
    const d = JSON.parse(lines.length ? lines[lines.length - 1] : text);
    return { turns: d.num_turns || 0, costUsd: d.total_cost_usd || 0, denials: (d.permission_denials || []).length, finished: finishedTasks(text) };
  } catch { return {}; }
}

/** Writes usage-summary.json (today and yesterday, Eastern) so the daily report has real numbers. No LLM. */
export function writeUsage(home, now = new Date(), cfg = WORKER_DEFAULTS) {
  const state = loadState(home);
  const today = wallClock(now, cfg.timeZone).date;
  const yesterday = wallClock(new Date(+now - 24 * 3600 * 1000), cfg.timeZone).date;
  const out = { generatedAt: now.toISOString(), today: usageSummary(state, today, cfg, now), yesterday: usageSummary(state, yesterday, cfg, now) };
  fs.writeFileSync(path.join(home, 'usage-summary.json'), JSON.stringify(out, null, 2));
  return out;
}

export function claudeExe(cfg) {
  if (cfg.claudePath) return cfg.claudePath;
  const exe = path.join(process.env.APPDATA || '', 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
  return fs.existsSync(exe) ? exe : 'claude';
}

/**
 * Billing probe (owner 2026-12-18): the smallest possible call of this worker's own Claude, only to read its rate_limit_event (is paid extra
 * usage off?). No tools, no MCP, no settings files, one turn, a 5-cent budget cap, 120 s. Same environment scrub as a review run: no board key
 * reaches it. Resolves with the stream text ('' on any failure); the caller parses it and never logs it.
 */
/**
 * Owner rule 2026-12-18: Claude runs on the subscription ONLY. Claude Code prefers an API key / auth token / cloud provider over
 * CLAUDE_CODE_OAUTH_TOKEN (authentication precedence; in -p mode a present key is always used), so every Claude launch of this worker
 * removes them: a stray variable can never switch a run to separately billed API usage.
 */
export const API_BILLING_VARS = /^(ANTHROPIC_|CLAUDE_CODE_USE_|AWS_|GOOGLE_APPLICATION_CREDENTIALS$|AZURE_)/i; // prefix deny (L2); CLAUDE_CODE_OAUTH_TOKEN is kept
export function subscriptionOnly(env) { for (const k of Object.keys(env)) if (API_BILLING_VARS.test(k)) delete env[k]; return env; }
/**
 * H1c: the settings choices every Claude launch of this worker makes, shared by the review / dev run builder and the billing probe, so the
 * probe measures the configuration the runs use. Always an explicit --setting-sources user (never project or local settings, also without
 * a dedicated identity, H1d), the isolation --settings file, and for a dedicated identity --strict-mcp-config (its board MCP config is added
 * by the run builder only).
 */
export function launchSettingsArgs({ settingsFile, dedicated = !!process.env.CROSSWALK_WORKER_KEY }) {
  return ['--settings', settingsFile, '--setting-sources', 'user', ...(dedicated ? ['--strict-mcp-config'] : [])];
}
export function probeArgs({ settingsFile, dedicated = !!process.env.CROSSWALK_WORKER_KEY }) {
  return ['-p', 'Reply with the single word OK.', '--max-turns', '1', '--tools', '', ...launchSettingsArgs({ settingsFile, dedicated }),
    '--max-budget-usd', '0.05', '--output-format', 'stream-json', '--verbose'];
}
/** The worker user's own Claude settings files (H1d preflight). */
export const claudeSettingsFiles = (dir) => [path.join(dir, 'settings.json'), path.join(dir, 'settings.local.json')];
/**
 * H1d: '' when no settings file can switch Claude to API billing, else fixed words naming the key (never a value). A file that exists but
 * cannot be read or parsed fails closed. Checked: apiKeyHelper, forceLoginMethod other than 'claudeai', env keys matching API_BILLING_VARS.
 */
export function billingConfigProblem(files) {
  for (const f of files) {
    const name = path.basename(f);
    let raw; try { raw = fs.readFileSync(f, 'utf8'); } catch (e) { if (e.code === 'ENOENT') continue; return `${name} unreadable`; }
    let o; try { o = JSON.parse(raw.replace(/^\uFEFF/, '')); } catch { return `${name} not valid JSON`; }
    if (!o || typeof o !== 'object' || Array.isArray(o)) continue;
    if (Object.hasOwn(o, 'apiKeyHelper')) return `apiKeyHelper in ${name}`;
    if (Object.hasOwn(o, 'forceLoginMethod') && o.forceLoginMethod !== 'claudeai') return `forceLoginMethod in ${name}`;
    const bad = o.env && typeof o.env === 'object' ? Object.keys(o.env).filter((k) => API_BILLING_VARS.test(k)) : [];
    if (bad.length) return `env ${bad.join(',')} in ${name}`.slice(0, 160);
  }
  return '';
}
export function billingProbe({ cfg, home, spawnImpl = spawn, timeoutMs = 120000 }) {
  return new Promise((resolve) => {
    const env = subscriptionOnly({ ...process.env, CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1' });
    for (const k of Object.keys(env)) if (/CROSSWALK_|ROUTINE_FIRE_TOKEN/i.test(k)) delete env[k];
    let out = ''; let done = false; let child = null; let timer = null;
    const finish = (v) => { if (done) return; done = true; clearTimeout(timer); resolve(v); };
    let args; try { args = probeArgs({ settingsFile: writeIsolationSettings(home) }); } catch { finish(''); return; }
    try { child = spawnImpl(claudeExe(cfg), args, { cwd: home, env, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, shell: false }); } catch { finish(''); return; }
    timer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } finish(''); }, timeoutMs);
    child.stdout?.on('data', (b) => { if (out.length < 1024 * 1024) out += b; });
    child.on('close', () => finish(out)); // a non-zero exit can still carry the usage event; parsing decides
    child.on('exit', () => setTimeout(() => finish(out), 2000).unref?.()); // a fake or odd child without 'close'
    child.on('error', () => finish(''));
  });
}

/**
 * Claude Code gives the board sign-in helper 10 seconds and then starts WITHOUT the board; such a run can do nothing and still ends "OK"
 * (twice on 2026-12-14, with the processor at 100%; normally the helper needs 0.6 s). So it is timed first: false = too slow now, wait.
 * Any other failure is not a matter of waiting: the run starts, and boardMissing turns it into a failed one that is reported.
 */
export function signInFast({ run = execFile, limitMs = 5000 } = {}) {
  const [exe, ...args] = boardHelper();
  return new Promise((resolve) => {
    const late = setTimeout(() => resolve(false), limitMs + 1000); // also when something keeps the stopped helper's output open
    run(exe, args, { timeout: limitMs, windowsHide: true }, (e) => { clearTimeout(late); resolve(!(e && e.killed)); });
  });
}
/** Did this run start without the board? From Claude Code's own first line, never from what the run says. */
export function boardMissing(outFile) {
  try {
    for (const line of fs.readFileSync(outFile, 'utf8').split('\n')) {
      let o; try { o = JSON.parse(line); } catch { continue; }
      if (o?.type === 'system' && o.subtype === 'init') return (o.mcp_servers || []).some((m) => m.name === 'crosswalk' && ['needs-auth', 'failed'].includes(m.status));
    }
  } catch { /* no output */ }
  return false;
}

/** MCP config with only the Crosswalk board; the key comes from board-headers.ps1 (DPAPI), never from this file or the run's environment. */
const boardHelper = () => [path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
  '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', fileURLToPath(new URL('./board-headers.ps1', import.meta.url))];
export function writeBoardMcpConfig(home) {
  const file = path.join(home, 'board-mcp.json');
  const headersHelper = boardHelper().map((a) => (/[\\/]/.test(a) ? `"${a}"` : a)).join(' ');
  fs.writeFileSync(file, JSON.stringify({ mcpServers: { crosswalk: { type: 'http', url: 'https://mcp.crosswalk.to', headersHelper } } }, null, 2));
  return file;
}

/** Settings file for the headless run: the isolation guard as a PreToolUse hook on every tool (matcher "*"). */
export function writeIsolationSettings(home, taskId = '', devRoot = '', repo = '', replyTo = '', self = '', otherIds = [], outbox = '') {
  const ids = otherIds.filter((x) => /^[a-z0-9]{6}$/.test(x) && x !== taskId).slice(-700); // oldest first on the board: past the limit the newest stay
  const guard = fileURLToPath(new URL('./guard.js', import.meta.url));
  if (!fs.existsSync(guard) || !fs.existsSync(fileURLToPath(new URL('./isolation.js', import.meta.url)))) throw new Error('isolation guard missing');
  const settings = { hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: `"${process.execPath}" "${guard}"${process.env.CROSSWALK_WORKER_KEY ? (/^\w{2,20}$/.test(taskId) ? ` --task ${taskId}` : '') + (devRoot ? ` --dev "${devRoot}"` : '') + (/^[A-Za-z0-9][\w.-]*$/.test(repo) ? ` --repo ${repo}` : '') + (replyTarget(replyTo) ? ` --reply-to "${replyTarget(replyTo)}"` : '') + (/^[\w ()]{1,40}$/.test(self) ? ` --self "${self}"` : '') + (ids.length ? ` --other-tasks ${ids.join(',')}` : '') + (outbox && !devRoot && /^\w{2,20}$/.test(taskId) && /^[^"\r\n]+$/.test(outbox) ? ` --outbox "${outbox}"` : '') : ' --legacy'}`, timeout: 15 }] }] } };
  const file = path.join(home, 'isolation-settings.json');
  fs.writeFileSync(file, JSON.stringify(settings, null, 2));
  return file;
}

/**
 * Reviews-only tool list (owner v52, Option A). The env scrub that protects the run's keys switches auto mode off, so every tool
 * must be named. Only these exist or are allowed: board tasks/posts, files inside the run's own folder, and READ-ONLY GitHub
 * commands. No Edit/Write. Mode is 'default' on purpose: anything not listed is denied, except read-only commands Claude Code
 * allows by itself (git status, cat...); guard.js blocks those too, with exact command forms.
 */
export const reviewReader = reviewReaderPath;
export function reviewToolArgs(outbox = false) {
  const allowed = [...BOARD_TOOLS.tasks, ...BOARD_TOOLS.read, ...BOARD_TOOLS.post,
    'Bash(gh pr view *)', 'Bash(gh pr diff *)', 'Bash(gh pr checks *)', `Bash(node ${reviewReader()} *)`];
  // Write only for the result file: guard.js refuses every other path (isolation.js sameOutboxFile), so this grant cannot reach any other file.
  if (outbox) allowed.push('Write');
  return ['--permission-mode', 'default', '--tools', `Read,Glob,Grep,Bash,ToolSearch${outbox ? ',Write' : ''}`, '--allowedTools', allowed.join(',')];
}

/** Average CPU use of the whole PC over about 4 seconds, in percent. */
export async function cpuPercent(ms = 4000) {
  const read = () => os.cpus().reduce((a, c) => { const t = Object.values(c.times).reduce((x, y) => x + y, 0); return { idle: a.idle + c.times.idle, total: a.total + t }; }, { idle: 0, total: 0 });
  const a = read(); await new Promise((r) => { setTimeout(r, ms); }); const b = read();
  return b.total > a.total ? Math.round(100 * (1 - (b.idle - a.idle) / (b.total - a.total))) : 100; // no reading: wait
}

/** Development run (owner v55): read and edit files in the current folder. No board, Bash, git, GitHub, web or agents. */
export function devToolArgs() {
  return ['--permission-mode', 'default', '--tools', 'Read,Glob,Grep,Edit,Write', '--allowedTools', 'Edit(./**)'];
}

/**
 * The routing verdict (P0-1218): open tasks addressed to this worker that it will not run, posted for Muse when a NEW (task, reason) pair
 * appears, at most hourly (lib.js routeDigest). Best effort: a board failure is logged and tried at the next check, never stops the work.
 */
async function routeVerdict({ home, now, profile, refused, openRows, board }) {
  try {
    const st = loadState(home);
    const open = new Set((openRows || []).map((t) => t && t.id));
    const failed = Object.fromEntries(Object.entries(st.prepareFailed || {}).filter(([id]) => open.has(id))); // closed tasks drop out
    const g = routeDigest({ machine: profile.machine, label: NAMES.machines[profile.machine]?.preferred || profile.machine, refused,
      extra: Object.entries(failed).map(([id, why]) => ({ id, why })), seen: st.routeSeen || {}, lastAt: Date.parse(st.routePostedAt || '') || 0, triedAt: Date.parse(st.routeTriedAt || '') || 0, now });
    let ok = false;
    if (g.post) {
      ok = await (await board()).postRoute({ machine: profile.machine, brief: g.brief, body: g.body, key: g.key });
      log(home, ok ? 'ROUTE_POSTED' : 'ROUTE_POST_FAILED', { refused: Object.keys(g.seen).length, key: g.key });
    }
    const s = loadState(home);
    s.prepareFailed = failed;
    if (!g.post || ok) s.routeSeen = g.seen;
    if (ok) s.routePostedAt = now.toISOString(); else if (g.post) s.routeTriedAt = now.toISOString(); // failed: back off 15 min
    saveState(home, s);
  } catch (e) {
    log(home, 'ROUTE_POST_FAILED', { error: String(e.message).slice(0, 80) });
    try { const s = loadState(home); s.routeTriedAt = now.toISOString(); saveState(home, s); } catch { /* next check */ }
  }
}

const waitedMinutes = (t, now) => Math.max(0, Math.round((now - (Date.parse(t.updated_at || t.created_at || '') || now)) / 60000));
/**
 * Pickup, progress and end notices (owner 2026-12-12: automatic acknowledgment, progress and completion reporting). Written by fixed
 * code, so they arrive even when the AI run fails, and the end notice states what the BOARD says, not what the run claims.
 * Best effort: a notice that cannot be posted is logged and never stops the work.
 */
export function runNotices({ board, home, machine, taskId, startedAt, everyMs, role = '' }) {
  const who = role === 'exec' ? 'exec run (role exec) ' : ''; // the exec role's notices say so; the review role's text is unchanged
  const run = String(startedAt);
  const say = async (kind, text, key = run) => {
    try { if (!(await (await board()).postNotice({ kind, machine, taskId, run: key, text, ...(role ? { role } : {}) }))) throw new Error('refused'); } catch (e) { log(home, 'NOTICE_FAILED', { taskId, kind, error: String(e.message).slice(0, 80) }); }
  };
  const minutes = () => Math.round((Date.now() - startedAt) / 60000);
  let n = 0;
  const timer = everyMs > 0 ? setInterval(() => { n += 1; say('PROGRESS', `${who}still running after ${minutes()} min`, `${run}-${n}`); }, everyMs) : null;
  timer?.unref?.();
  return {
    ack: (text) => say('ACK', text),
    stop: () => clearInterval(timer),
    ended: async (res) => {
      let code = 'UNKNOWN';
      try { const t = await (await board()).getTask(taskId); if (t) code = t.status === 'done' ? 'CLOSED' : t.blocked ? 'BLOCKED' : 'OPEN'; } catch { /* said so */ }
      const state = { CLOSED: 'task closed', BLOCKED: 'task blocked, see its note', OPEN: 'task still OPEN, not finished', UNKNOWN: 'task state could not be read' }[code];
      await say('ENDED', `${who || 'run '}${String(who ? res.status || res.outcome : res.outcome).toLowerCase().replace(/_/g, ' ')} after ${res.seconds ?? 0} s; ${state}`);
      return code;
    },
  };
}

function runClaude({ home, cfg, taskId, unknownName = false, spawnImpl, freeMemImpl = os.freemem, dev = null, general = null, repo = '', replyTo = '', self = '', otherIds = [], resumed = false, claimToken = '', held = false, onStart = () => {} }) {
  const promptFile = path.join(configDir(home), 'worker-prompt.md');
  if (!fs.existsSync(promptFile)) return Promise.resolve({ outcome: 'NO_PROMPT_FILE', code: null, seconds: 0 });
  // Employer isolation in code: every tool call of the run passes guard.js as a PreToolUse hook (exit 2 = blocked).
  let settingsFile;
  // Review and general runs of a dedicated identity write their result to the outbox (owner v137); a development run has no board and no outbox.
  let outbox = null;
  if (cfg.reviewOnly && !dev && /^[a-z0-9]{6}$/.test(taskId)) {
    const dir = ensureOutbox(home, { onAclError: (e) => log(home, 'OUTBOX_ACL_FAILED', { taskId, error: String(e.message).slice(0, 80) }) });
    if (!dir) return Promise.resolve({ outcome: 'NO_OUTBOX', code: null, seconds: 0 }); // fail closed: no safe place for the result, no run
    outbox = { file: path.join(dir, `${taskId}.json`) };
  }
  try { settingsFile = writeIsolationSettings(home, taskId, dev?.clone.dir, repo, replyTo, self, otherIds, outbox?.file); } catch { return Promise.resolve({ outcome: 'NO_GUARD', code: null, seconds: 0 }); }
  const args = ['-p', runPrompt(taskId, dev ? { dev } : cfg.reviewOnly ? { reviewReader: reviewReader(), unknownName, general, resumed, claimToken, held, outbox, machine: cfg.machine } : { unknownName, resumed }), '--append-system-prompt-file', promptFile,
    ...(dev ? devToolArgs() : cfg.reviewOnly ? reviewToolArgs(!!outbox) : ['--permission-mode', 'auto']),
    '--max-budget-usd', String(cfg.maxBudgetUsd), '--output-format', 'stream-json', '--verbose'];
  // Dedicated identity (worker-identity.ps1): the run gets ONLY the board MCP server, signed in with the worker's own key.
  // Only the worker's own user settings (never settings files inside the repos it works on), and only the board MCP server.
  const dedicated = !!process.env.CROSSWALK_WORKER_KEY;
  args.push(...launchSettingsArgs({ settingsFile, dedicated }), ...(dedicated && !dev ? ['--mcp-config', writeBoardMcpConfig(home)] : []));
  const started = Date.now();
  const outFile = path.join(home, 'runs', `${new Date(started).toISOString().replace(/[:.]/g, '-')}-${taskId}.jsonl`);
  const out = fs.openSync(outFile, 'w');
  return new Promise((resolve) => {
    // shell: false and the real executable, so the prompt argument can never be re-parsed by a shell.
    // Board keys in the environment are for the pre-check only: never inherited by the headless run.
    const env = subscriptionOnly({ ...process.env, CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1' }); // tools (Bash...) never see the run's keys
    for (const k of Object.keys(env)) if (/CROSSWALK_(POLLER|WORKER|EXEC)_KEY|ROUTINE_FIRE_TOKEN/i.test(k)) delete env[k];
    const child = spawnImpl(claudeExe(cfg), args, { cwd: dev ? dev.clone.dir : cfg.workDir || process.env.USERPROFILE, env, stdio: ['ignore', out, out], windowsHide: true, shell: false });
    try { if (Number.isInteger(child.pid)) onStart(child.pid); } catch { /* without it a crash only waits longer */ }
    const timer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } }, cfg.runTimeoutMinutes * 60 * 1000);
    // Two low readings in a row (15 s apart) stop the run; one short spike does not.
    let low = 0; let lowMemory = false;
    const memory = cfg.stopRunBelowMB ? setInterval(() => {
      low = freeMemImpl() / 1048576 >= cfg.stopRunBelowMB ? 0 : low + 1;
      if (low >= 2 && !lowMemory) { lowMemory = true; try { child.kill(); } catch { /* gone */ } }
    }, cfg.memoryCheckMs || 15000) : null;
    child.on('exit', (code, signal) => {
      clearTimeout(timer); clearInterval(memory); fs.closeSync(out);
      resolve({ outcome: lowMemory ? 'STOPPED_LOW_MEMORY' : signal ? 'KILLED_TIMEOUT' : code === 0 ? 'EXITED_OK' : 'EXITED_ERROR', code, seconds: Math.round((Date.now() - started) / 1000), pid: child.pid, startedAt: started, outFile });
    });
    child.on('error', () => { clearTimeout(timer); clearInterval(memory); try { fs.closeSync(out); } catch { /* closed */ } resolve({ outcome: 'SPAWN_FAILED', code: null, seconds: 0 }); });
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const home = workerHome();
  fs.mkdirSync(path.join(home, 'runs'), { recursive: true });
  process.on('uncaughtExceptionMonitor', (e) => log(home, 'CRASH', { error: String(e?.message).slice(0, 160) }));
  let ended = false; // Node also ends, with code 0, when a promise can no longer settle: that must not look like a finished check
  process.on('exit', (code) => { if (!ended) log(home, 'CRASH', { error: `ended in the middle of a check, code ${Number(code)}` }); });
  checkOnce({ home, dryRun: process.argv.includes('--dry-run') })
    .then((r) => { ended = true; process.exitCode = 0; console.log(r.outcome); })
    .catch((e) => { ended = true; log(home, 'CRASH', { error: String(e.message).slice(0, 160) }); process.exitCode = 1; });
}
