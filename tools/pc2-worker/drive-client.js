// The worker's own access to Google Drive: a few fixed files in one shared folder, as its own service account (drive-auth.ps1).
// Fixed code only: no AI run gets this access, and nothing read from Drive is followed as an instruction here.
// Such an account may not be able to create files in a personal Drive, so it updates files the coordinator made once.
// Settings: <config folder>\drive.json, no secrets: { "account": "...iam.gserviceaccount.com", "heartbeat": "<file id>", "test": "<file id>" }
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const AUTH = fileURLToPath(new URL('./drive-auth.ps1', import.meta.url));
const ID = /^[\w-]{20,80}$/;

/** Runs drive-auth.ps1 and returns its output. The error holds only the kind of failure, never a response. */
export function driveAuth(args) {
  const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return new Promise((resolve, reject) => {
    execFile(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', AUTH, ...args], { timeout: 60000, windowsHide: true }, (e, out, err) => (e ? reject(new Error(`sign-in failed: ${String(err).replace(/[^\w ]/g, '').slice(0, 60)}`)) : resolve(String(out).trim())));
  });
}

export function readDriveConfig(dir) {
  let c; try { c = JSON.parse(fs.readFileSync(path.join(dir, 'drive.json'), 'utf8').replace(/^\uFEFF/, '')); } catch { return null; }
  return c && typeof c.account === 'string' && ID.test(c.heartbeat) && ID.test(c.test) ? c : null;
}

/** Makes the key once and keeps its public half where the owner can fetch it. Returns the expiry date (YYYY-MM-DD). */
export async function ensureDriveKey({ home, auth = driveAuth }) {
  const pub = path.join(home, 'drive-key.crt'); const meta = path.join(home, 'drive-key.json');
  try { const m = JSON.parse(fs.readFileSync(meta, 'utf8')); if (fs.existsSync(pub) && /^\d{4}-\d\d-\d\d$/.test(m.expires)) return m.expires; } catch { /* first time */ }
  const expires = await auth(['-Init', '-Out', pub]);
  if (!/^\d{4}-\d\d-\d\d$/.test(expires)) throw new Error('no key');
  fs.writeFileSync(meta, JSON.stringify({ expires }));
  return expires;
}

async function call(fetchImpl, token, method, url, body) {
  const r = await fetchImpl(url, { method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'text/plain; charset=utf-8' }) }, body, signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`Drive ${method} HTTP ${r.status}`);
  return r.text();
}
const API = 'https://www.googleapis.com';

/** Writes one text file and reads it back. Throws unless Drive returns exactly what was written. */
export async function writeAndReadBack({ token, id, text, fetchImpl = fetch }) {
  if (!ID.test(id)) throw new Error('bad file id');
  await call(fetchImpl, token, 'PATCH', `${API}/upload/drive/v3/files/${id}?uploadType=media`, text);
  if (await call(fetchImpl, token, 'GET', `${API}/drive/v3/files/${id}?alt=media`) !== text) throw new Error('read back differs');
}

/** The real proof of access: a new random line written to the test file and read back, as the worker. */
export async function driveCheck({ config, machine, now = new Date(), auth = driveAuth, fetchImpl = fetch }) {
  const token = await auth(['-Email', config.account]);
  if (!token) throw new Error('sign-in failed');
  const proof = crypto.randomBytes(8).toString('hex');
  await writeAndReadBack({ token, id: config.test, text: `CONNECT-TEST ${machine} ${now.toISOString()} ${proof}\n`, fetchImpl });
  return { token, proof };
}
