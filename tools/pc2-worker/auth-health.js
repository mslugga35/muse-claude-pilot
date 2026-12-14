// Every hour the worker tries each of its own sign-ins, as itself, and says so before work fails on one. Lesson of 2026-12-13: a key was made but
// never registered, and success in an interactive session was taken as proof for the worker. No AI, no values: names and OK/FAILED only.
import fs from 'node:fs';
import path from 'node:path';
import { changesReachable, tool } from './dev-run.js';
import { driveCheck, ensureDriveKey, readDriveConfig, writeAndReadBack } from './drive-client.js';

const EVERY = 55 * 60000; const WARN_DAYS = 30;
const daysLeft = (date, now) => Math.floor((Date.parse(`${date}T00:00:00Z`) - +now) / 86400000);

/** The checks of one worker. Each returns nothing when fine, 'OFF' when not set up on purpose, or throws. */
export function checks({ home, configDir, machine, repos, now, run = tool, drive = driveCheck, keep = {} }) {
  return {
    'github-read': async () => { if (!repos[0]) return 'OFF'; await run('gh', ['api', `repos/mslugga35/${repos[0]}`, '--jq', '.name']); },
    'changes-repo': async () => { await changesReachable({ home, run }); },
    drive: async () => {
      const config = readDriveConfig(configDir); if (!config) return 'OFF';
      Object.assign(keep, { config, ...(await drive({ config, machine, now })) });
    },
  };
}

/**
 * Runs the checks when they are due and saves auth-health.json. report(name) is called once when a sign-in starts failing (after two
 * failures in a row, so one network hiccup is not an alarm) and again only after it has worked in between.
 */
export async function authHealth({ home, configDir, machine, repos = [], now = new Date(), log = () => {}, report = async () => {}, list = checks, key = ensureDriveKey, write = writeAndReadBack }) {
  const file = path.join(home, 'auth-health.json');
  let old = {}; try { old = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* first time */ }
  if (Math.abs(+now - (Date.parse(old.at) || 0)) < EVERY) return null;
  const keep = {}; const results = {};
  const expires = await key({ home }).catch(() => null);
  for (const [name, check] of Object.entries(list({ home, configDir, machine, repos, now, keep }))) {
    const before = old.results?.[name] || {};
    try { results[name] = (await check()) === 'OFF' ? { state: 'OFF' } : { state: 'OK', since: before.state === 'OK' ? before.since : now.toISOString() }; } catch (e) {
      results[name] = { state: 'FAILED', fails: (before.fails || 0) + 1, error: String(e.message).slice(0, 80), reported: before.reported };
      if (results[name].fails >= 2 && !before.reported) try { await report(name); results[name].reported = now.toISOString(); } catch { /* tried again next hour */ }
    }
  }
  const warned = old.keyWarned === expires;
  const ending = expires && results.drive?.state !== 'OFF' && daysLeft(expires, now) <= WARN_DAYS;
  let keyWarned = warned ? expires : undefined;
  if (ending && !warned) try { await report('drive-key-expiry'); keyWarned = expires; } catch { /* tried again next hour */ }
  const out = { at: now.toISOString(), machine, driveKeyExpires: expires, keyWarned, results };
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(out, null, 2)); fs.renameSync(`${file}.tmp`, file);
  log('AUTH_HEALTH', Object.fromEntries(Object.entries(results).map(([k, v]) => [k, v.state])));
  if (keep.token) try {
    await write({ token: keep.token, id: keep.config.heartbeat, text: `HEARTBEAT ${machine} ${now.toISOString()}\n${Object.entries(results).map(([k, v]) => `${k}: ${v.state}`).join('\n')}\n` });
  } catch { log('AUTH_HEALTH', { heartbeat: 'FAILED' }); }
  return out;
}
