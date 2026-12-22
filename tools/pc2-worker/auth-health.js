// Every hour the worker tries each of its own sign-ins, as itself, and says so before work fails on one. Lesson of 2026-12-13: a key was made but
// never registered, and success in an interactive session was taken as proof for the worker. No AI, no values: names and OK/FAILED only.
// It may never hold up real work: the checks run side by side, the whole thing ends after LIMIT_MS, and the attempt is saved before it starts.
import fs from 'node:fs';
import path from 'node:path';
import { changesWritable, tool } from './dev-run.js';
import { driveAuth, driveCheck, ensureDriveKey, readDriveConfig, writeAndReadBack } from './drive-client.js';

const EVERY = 55 * 60000; const WARN_DAYS = 30; const LIMIT_MS = 90000;
const daysLeft = (date, now) => Math.floor((Date.parse(`${date}T00:00:00Z`) - +now) / 86400000);
const within = (ms, p) => { let t; return Promise.race([p, new Promise((_, no) => { t = setTimeout(() => no(new Error('no answer in time')), ms); })]).finally(() => clearTimeout(t)); };
const isObject = (x) => Boolean(x) && typeof x === 'object' && !Array.isArray(x);

/** The checks of one worker. Each returns nothing when fine, 'OFF' when not set up on purpose, or throws. */
export function checks({ home, configDir, machine, repos, now, old = {}, run = tool, drive = driveCheck }) {
  const quick = (exe, args) => run(exe, args, { timeout: 40000 });
  return {
    // A different listed project every hour, private ones included. One that failed is tried again until it works, or a problem with a single
    // project would be hidden by the next one.
    // The failed one is also not allowed to hide the rest: while it is retried, this hour's turn is read as well, so the record says whether
    // one project fails or all of them (Dec 2026: 123 retries of one repo, and nobody could tell).
    'github-read': async () => {
      if (!repos.length) return 'OFF';
      const again = repos.includes(old['github-read']?.repo) && old['github-read'].state === 'FAILED' ? old['github-read'].repo : null;
      const turn = repos[Math.floor(+now / 3600000) % repos.length];
      const read = (r) => quick('gh', ['api', `repos/mslugga35/${r}`, '--jq', '.name']).then(() => null, (e) => e.reason || 'failed');
      const repo = again || turn;
      const bad = await read(repo);
      const other = again && turn !== again ? await read(turn) : undefined;
      if (bad) { const e = new Error(`gh api failed${bad === 'failed' ? '' : ` ${bad}`}${other === undefined ? '' : `, ${turn} ${other || 'OK'}`}`); e.repo = repo; throw e; }
      if (other) { const e = new Error(`gh api failed${other === 'failed' ? '' : ` ${other}`}`); e.repo = turn; throw e; }
    },
    'changes-repo': async () => { await changesWritable({ home, run: quick }); },
    drive: async () => {
      const config = readDriveConfig(configDir); if (!config) return 'OFF';
      await drive({ config, machine, now });
    },
  };
}

/**
 * Runs the checks when they are due and saves auth-health.json. report(name) is called when a sign-in has failed twice in a row (one network
 * hiccup is not an alarm), and again only after it has worked in between. Switching a check off and on again is not "worked".
 */
export async function authHealth({ home, configDir, machine, repos = [], now = new Date(), log = () => {}, report = async () => {}, list = checks, key = ensureDriveKey, limitMs = LIMIT_MS }) {
  const file = path.join(home, 'auth-health.json');
  let old = {}; try { const o = JSON.parse(fs.readFileSync(file, 'utf8')); if (isObject(o)) old = o; } catch { /* first time, or unreadable: start again */ }
  if (!isObject(old.results)) old.results = {};
  if (Math.abs(+now - (Date.parse(old.at) || 0)) < EVERY) return null;
  const out = { ...old, at: now.toISOString(), machine };
  const save = () => { fs.writeFileSync(`${file}.tmp`, JSON.stringify(out, null, 2)); fs.renameSync(`${file}.tmp`, file); };
  save(); // first: a check that is killed half way, or a disk that cannot be written, must not make every later check start this again
  const end = Date.now() + limitMs; const left = () => Math.max(1, end - Date.now());
  const names = list({ home, configDir, machine, repos, now, old: old.results });
  const [expires, ...states] = await Promise.all([
    within(left(), key({ home, now })).catch(() => null),
    ...Object.values(names).map((check) => within(left(), check()).then((r) => ({ state: r === 'OFF' ? 'OFF' : 'OK' }), (e) => ({ state: 'FAILED', error: String(e.message).replace(/[^\w .,:-]/g, '').slice(0, 80), repo: e.repo }))),
  ]);
  const due = [];
  out.results = Object.fromEntries(Object.keys(names).map((name, i) => {
    const before = isObject(old.results[name]) ? old.results[name] : {}; const { state, error, repo } = states[i];
    if (state === 'OK') return [name, { state, since: before.state === 'OK' ? before.since : out.at }];
    if (state === 'OFF') return [name, { state, fails: before.fails, reported: before.reported }];
    const r = { state, error, repo, fails: (before.fails || 0) + 1, reported: before.reported };
    if (r.fails >= 2 && !r.reported) due.push([name, () => { r.reported = out.at; }]);
    return [name, r];
  }));
  if (expires) out.driveKeyExpires = expires; else log('AUTH_HEALTH', { key: 'FAILED' });
  if (expires && out.results.drive?.state !== 'OFF' && daysLeft(expires, now) <= WARN_DAYS && old.keyWarned !== expires) due.push(['drive-key-expiry', () => { out.keyWarned = expires; }]);
  save();
  // Reports have their own time, or checks that used up the limit could never be reported. One that gets no answer ends the round.
  for (const [name, mark] of due) try { await within(30000, report(name)); mark(); save(); } catch { break; } // tried again next hour; the report itself looks for an open task first
  log('AUTH_HEALTH', Object.fromEntries(Object.entries(out.results).map(([k, v]) => [k, v.state])));
  return out;
}

/**
 * The sign of life in Drive, for whoever watches from outside: the time, what the worker is doing (fixed words) and the state of its sign-ins.
 * At most every 9 minutes, so with a check every 3 minutes a file older than 15 minutes means the worker is not running. The attempt is saved
 * first; a failure is only returned, because the hourly check above is the one that reports a broken sign-in.
 */
export async function heartbeat({ home, configDir, machine, busy = false, now = new Date(), auth = driveAuth, write = writeAndReadBack, limitMs = 45000 }) {
  const config = readDriveConfig(configDir); if (!config) return 'OFF';
  const file = path.join(home, 'drive-beat.json');
  let last = 0; try { last = Date.parse(JSON.parse(fs.readFileSync(file, 'utf8')).at) || 0; } catch { /* first time */ }
  if (Math.abs(+now - last) < 9 * 60000) return 'RECENT';
  fs.writeFileSync(file, JSON.stringify({ at: now.toISOString() }));
  let states = {}; try { states = JSON.parse(fs.readFileSync(path.join(home, 'auth-health.json'), 'utf8')).results || {}; } catch { /* none yet */ }
  const lines = ['github-read', 'changes-repo', 'drive'].map((n) => `${n}: ${['OK', 'FAILED', 'OFF'].includes(states[n]?.state) ? states[n].state : 'not checked yet'}`);
  const token = await within(limitMs, auth(['-Email', config.account])); if (!token) throw new Error('sign-in failed');
  await within(limitMs, write({ token, id: config.heartbeat, text: `HEARTBEAT ${machine} ${now.toISOString()}\n${busy ? 'working on a task' : 'checking for work'}\n${lines.join('\n')}\n` }));
  return 'OK';
}
