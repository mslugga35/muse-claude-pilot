// Every hour the worker tries each of its own sign-ins, as itself, and says so before work fails on one. Lesson of 2026-12-13: a key was made but
// never registered, and success in an interactive session was taken as proof for the worker. No AI, no values: names and OK/FAILED only.
// It may never hold up real work: the checks run side by side, the whole thing ends after LIMIT_MS, and the attempt is saved before it starts.
import fs from 'node:fs';
import path from 'node:path';
import { changesWritable, tool } from './dev-run.js';
import { driveCheck, ensureDriveKey, readDriveConfig, writeAndReadBack } from './drive-client.js';

const EVERY = 55 * 60000; const WARN_DAYS = 30; const LIMIT_MS = 90000;
const daysLeft = (date, now) => Math.floor((Date.parse(`${date}T00:00:00Z`) - +now) / 86400000);
const within = (ms, p) => { let t; return Promise.race([p, new Promise((_, no) => { t = setTimeout(() => no(new Error('no answer in time')), ms); })]).finally(() => clearTimeout(t)); };
const isObject = (x) => Boolean(x) && typeof x === 'object' && !Array.isArray(x);

/** The checks of one worker. Each returns nothing when fine, 'OFF' when not set up on purpose, or throws. */
export function checks({ home, configDir, machine, repos, now, old = {}, run = tool, drive = driveCheck, keep = {} }) {
  const quick = (exe, args) => run(exe, args, { timeout: 40000 });
  return {
    // A different listed project every hour, private ones included. One that failed is tried again until it works, or a problem with a single
    // project would be hidden by the next one.
    'github-read': async () => {
      if (!repos.length) return 'OFF';
      const again = repos.includes(old['github-read']?.repo) && old['github-read'].state === 'FAILED' ? old['github-read'].repo : null;
      const repo = again || repos[Math.floor(+now / 3600000) % repos.length];
      try { await quick('gh', ['api', `repos/mslugga35/${repo}`, '--jq', '.name']); } catch (e) { e.repo = repo; throw e; }
    },
    'changes-repo': async () => { await changesWritable({ home, run: quick }); },
    drive: async () => {
      const config = readDriveConfig(configDir); if (!config) return 'OFF';
      Object.assign(keep, { config, ...(await drive({ config, machine, now })) });
    },
  };
}

/**
 * Runs the checks when they are due and saves auth-health.json. report(name) is called when a sign-in has failed twice in a row (one network
 * hiccup is not an alarm), and again only after it has worked in between. Switching a check off and on again is not "worked".
 */
export async function authHealth({ home, configDir, machine, repos = [], now = new Date(), log = () => {}, report = async () => {}, list = checks, key = ensureDriveKey, write = writeAndReadBack, limitMs = LIMIT_MS }) {
  const file = path.join(home, 'auth-health.json');
  let old = {}; try { const o = JSON.parse(fs.readFileSync(file, 'utf8')); if (isObject(o)) old = o; } catch { /* first time, or unreadable: start again */ }
  if (!isObject(old.results)) old.results = {};
  if (Math.abs(+now - (Date.parse(old.at) || 0)) < EVERY) return null;
  const out = { ...old, at: now.toISOString(), machine };
  const save = () => { fs.writeFileSync(`${file}.tmp`, JSON.stringify(out, null, 2)); fs.renameSync(`${file}.tmp`, file); };
  save(); // first: a check that is killed half way, or a disk that cannot be written, must not make every later check start this again
  const keep = {};
  const end = Date.now() + limitMs; const left = () => Math.max(1, end - Date.now());
  const names = list({ home, configDir, machine, repos, now, old: old.results, keep });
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
  if (keep.token) try {
    await within(30000, write({ token: keep.token, id: keep.config.heartbeat, text: `HEARTBEAT ${machine} ${out.at}\n${Object.entries(out.results).map(([k, v]) => `${k}: ${v.state}`).join('\n')}\n` }));
  } catch { log('AUTH_HEALTH', { heartbeat: 'FAILED' }); }
  return out;
}
