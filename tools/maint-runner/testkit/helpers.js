// Shared fixtures for the maintenance-runner tests: a policy, a fake board and approval builders. No network, no real board.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { manifestHash, ownerOption, agentApprovalLine, sha256 } from '../canon.js';

export const NOW = new Date('2026-12-11T12:00:00Z');
export const IS_WIN = process.platform === 'win32';

export function tmpDir(tag) { return fs.mkdtempSync(path.join(os.tmpdir(), `maint-${tag}-`)); }

export function policy(extra = {}) {
  const p = JSON.parse(fs.readFileSync(new URL('../policy.template.json', import.meta.url), 'utf8').replaceAll('__MACHINE__', 'PC2').replaceAll('__DATA__', 'X:\\\\unused'));
  return { ...p, secrets: { DEMO_TOKEN: { min_class: 'routine' }, SENSITIVE_KEY: { min_class: 'credential' } }, ...extra };
}

export function scriptManifest(over = {}) {
  return {
    schema: 'museops.job/1', id: 'demo-job', description: 'demo', author: 'PC2', machines: ['PC2'],
    risk_class: 'routine', privilege: 'user', kind: 'script', expires: '2026-12-31T00:00:00Z',
    steps: { run: { interpreter: 'node', source: { inline: 'console.log("hi")' } } },
    ...over,
  };
}
export function opManifest(name, params, over = {}) {
  return { schema: 'museops.job/1', id: 'op-job', description: 'op', author: 'PC2', machines: ['PC2'], risk_class: 'privileged', privilege: 'system', kind: 'operation', expires: '2026-12-31T00:00:00Z', operation: { name, params }, ...over };
}

/** A fake board: tasks by id. */
export class FakeBoard {
  constructor() { this.tasks = {}; this.n = 0; this.reads = 0; }
  id() { this.n += 1; return `t${String(this.n).padStart(5, '0')}`; }
  agentApproval(hash, via = 'Claude Code PC1 session 1a2b3c4d (interactive)', over = {}) {
    const id = this.id();
    this.tasks[id] = { id, crosswalk: 'museclaudepilot', for: 'Claude Code PC2', status: 'done', done_via: via, done_at: '2026-12-11T10:00:00Z', done_note: `${agentApprovalLine(hash)}\nreviewed`, ...over };
    return { type: 'board-task', task: id };
  }
  ownerTap(hash, over = {}) {
    const id = this.id();
    this.tasks[id] = { id, crosswalk: 'museclaudepilot', for: 'owner', status: 'done', done_via: 'crosswalk.to/me', done_at: '2026-12-11T11:00:00Z', done_note: ownerOption(hash), details: `Approve maintenance job ${hash}`, ...over };
    return { type: 'owner-tap', task: id };
  }
  getTask = async (id) => { this.reads += 1; return this.tasks[id] ? { ...this.tasks[id] } : null; };
}

/** A Codex verdict file in dir; returns its approval pointer. */
export function codexVerdict(dir, hash, over = {}) {
  const body = JSON.stringify({ task_id: `manifest:${hash}`, round: 1, agent: 'Codex', model: 'x', position: 'APPROVE', rationale: '', evidence: [], concerns: [], objections: [], proposed_improvement: '', next_action: '', disagreement_status: 'verified_agreement', ...over });
  const name = `codex-${hash.slice(0, 8)}-${Math.random().toString(36).slice(2, 6)}.json`;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), body);
  return { type: 'verdict-file', path: name, sha256: sha256(Buffer.from(body)) };
}
export const verdictReader = (dir) => async (name) => fs.readFileSync(path.join(dir, path.basename(name)));

export function record(hash, approvals) { return { schema: 'museops.approval/1', manifest_sha256: hash, approvals }; }

/** Routine approvals (PC1 board task + Codex verdict) for a manifest. */
export function approveRoutine(board, vdir, m) {
  const h = manifestHash(m);
  return record(h, [board.agentApproval(h), codexVerdict(vdir, h)]);
}

export const has = (cmd, args = ['--version']) => { try { return spawnSync(cmd, args, { encoding: 'utf8', timeout: 20000, windowsHide: true }).status === 0; } catch { return false; } };
export const hasWslBash = () => IS_WIN && has('wsl.exe', ['-e', 'bash', '-c', 'exit 0']);
