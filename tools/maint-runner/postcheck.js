// The mandatory post-check (owner ruling N8, 2026-12-12; DESIGN-v2.md section 6.3). After EVERY job (ROUTINE or PRIVILEGED,
// after its verify and again after any rollback) the runner proves that persistent Bypass Permissions survived:
//   1. the drift checker named in the runner policy exits 0 or 1 (1 = warnings only; 2 or anything else = fail), and
//   2. every Claude settings file named in the runner policy is strict JSON whose permissions.defaultMode is the bypass mode.
// The paths come from the runner policy written at setup (owner-supplied); no runner file names them. The drift checker
// runs as SYSTEM, so it is never run from the owner-writable profile: setup copies it into the admin-owned app folder and
// pins its sha256, and every run checks that hash first. A post-check that cannot run (missing file, hash mismatch,
// timeout, crash) FAILS: the job is rolled back and the owner is alerted.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { sha256 } from './canon.js';

const BYPASS = 'bypassPermissions'; // protected-config-pattern

/** Shape of policy.post_check. Returns [] when valid. */
export function postCheckProblems(pc) {
  if (!pc || typeof pc !== 'object' || Array.isArray(pc)) return ['post_check is required: { drift_script, drift_sha256, settings_files, protected_files, profile }'];
  const e = [];
  const abs = (v) => typeof v === 'string' && path.isAbsolute(v);
  if (!abs(pc.drift_script)) e.push('post_check.drift_script (absolute path of the admin-owned copy)');
  if (!/^[0-9a-f]{64}$/.test(String(pc.drift_sha256))) e.push('post_check.drift_sha256');
  if (!Array.isArray(pc.settings_files) || !pc.settings_files.length || !pc.settings_files.every(abs)) e.push('post_check.settings_files (absolute paths, at least one)');
  if (!Array.isArray(pc.protected_files) || !pc.protected_files.length || !pc.protected_files.every(abs)) e.push('post_check.protected_files (absolute paths the job account must never reach, e.g. the approval pin)');
  if (!abs(pc.profile)) e.push('post_check.profile (absolute path of the owner profile the drift checker reads)');
  if (Object.keys(pc).some((k) => !['drift_script', 'drift_sha256', 'settings_files', 'protected_files', 'profile'].includes(k))) e.push('post_check has unknown keys');
  return e;
}

/** Build the post-check function: () => { ok, reason }. */
export function makePostCheck(pc, { node = process.execPath, timeoutMs = 60000, run = spawnSync } = {}) {
  return () => {
    const e = postCheckProblems(pc);
    if (e.length) return { ok: false, reason: e.join('; ') };
    try { if (sha256(fs.readFileSync(pc.drift_script)) !== pc.drift_sha256) return { ok: false, reason: 'the installed drift checker does not match its pinned sha256' }; } catch { return { ok: false, reason: 'the installed drift checker is missing' }; }
    let r;
    try {
      r = run(node, [pc.drift_script], { encoding: 'utf8', windowsHide: true, timeout: timeoutMs, env: { ...process.env, USERPROFILE: pc.profile, HOME: pc.profile } });
    } catch (x) { return { ok: false, reason: `drift check could not run (${String(x.message).slice(0, 80)})` }; }
    if (r.error || ![0, 1].includes(r.status)) return { ok: false, reason: `drift check failed (exit ${r.status ?? 'none'}${r.error ? `, ${String(r.error.message).slice(0, 60)}` : ''})` };
    for (const f of pc.settings_files) {
      let j;
      try { j = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return { ok: false, reason: `${path.basename(f)} is missing or not JSON` }; }
      if (j?.permissions?.defaultMode !== BYPASS) return { ok: false, reason: `${path.basename(f)}: permissions.defaultMode is no longer the bypass mode` };
    }
    return { ok: true };
  };
}
