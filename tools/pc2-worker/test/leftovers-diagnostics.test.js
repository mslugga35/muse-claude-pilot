// D-LEFTOVERS (PC2, 2026-12-19, task eebdvb): an exec job failed before it ran with the bare reason 'LEFTOVERS' and nobody could tell whether the
// cleanup script found leftovers (exit 1) or ran out of time (120 s). endLeftovers now says which, and names what was left. The cleanup script
// itself is never run here (it deletes every task of the account that runs it); the tests inject a stub for the process call and only run the
// script's last lines against fake Left/Tasks functions.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { endLeftovers, leftoversOk, leftoversReason, leftoversScript, failWaiting, LEFTOVERS_TIMEOUT_MS } from '../suite-runner.js';
import { readResult } from '../suite-client.js';

const TASK = 'MuseOps-PC2Exec';
const fail = (props) => () => { throw Object.assign(new Error('Command failed'), props); };

test('(a) the script exits 1: the reason lists process names, PIDs and task names', () => {
  const r = endLeftovers(TASK, fail({ status: 1, stdout: 'LEFT: node.exe(1234), conhost.exe(88), task Backup X\r\n' }));
  assert.equal(leftoversOk(r), false);
  assert.equal(leftoversReason(r), 'LEFTOVERS: node.exe(1234), conhost.exe(88), task Backup X');
});

test('(a) names are cleaned and cut: a job chose them', () => {
  const evil = `LEFT: ev"il;$(calc).exe(7), ${'A'.repeat(100)}(9), ${Array.from({ length: 12 }, (_, i) => `p${i}.exe(${i})`).join(', ')}`;
  const reason = leftoversReason(endLeftovers(TASK, fail({ status: 1, stdout: `noise\r\n${evil}\r\n` })));
  assert.match(reason, /^LEFTOVERS: /);
  assert.doesNotMatch(reason, /["$;]/);
  assert.match(reason, /\+\d+ more$/);
  assert.ok(reason.length <= 190, `fits the broker's 200-character reason limit (${reason.length})`);
  assert.ok(!/[A-Za-z0-9_+=-]{32,}/.test(reason), 'no 32-character run that could look like a secret');
});

test('(a) exit 1 with no names printed still says it was leftovers', () => {
  assert.equal(leftoversReason(endLeftovers(TASK, fail({ status: 1, stdout: '' }))), 'LEFTOVERS (names not reported)');
  assert.equal(leftoversReason(endLeftovers(TASK, fail({ status: 1 }))), 'LEFTOVERS (names not reported)');
});

test('(b) the timeout: the reason says timeout and the limit, and names no leftovers', () => {
  const r = endLeftovers(TASK, fail({ code: 'ETIMEDOUT', killed: true, signal: 'SIGTERM', stdout: 'LEFT: node.exe(1), ' }));
  assert.equal(leftoversOk(r), false);
  assert.equal(leftoversReason(r), 'LEFTOVERS (timeout after 120 s)');
  assert.equal(LEFTOVERS_TIMEOUT_MS, 120000, 'the timeout itself is unchanged');
});

test('a script that could not start is neither of those two cases', () => {
  assert.equal(leftoversReason(endLeftovers(TASK, fail({ code: 'ENOENT' }))), 'LEFTOVERS (cleanup could not run: ENOENT)');
  assert.equal(leftoversReason(endLeftovers(TASK, fail({ status: 5 }))), 'LEFTOVERS (cleanup could not run: 5)');
  assert.equal(leftoversReason(endLeftovers('MuseOps-PC1Exec; x', () => assert.fail('never runs'))), 'LEFTOVERS (cleanup could not run)');
});

test('(c) success is unchanged: true, with the same call, the same 120 s timeout and no cleanup change', () => {
  let call;
  const r = endLeftovers(TASK, (...a) => { call = a; return ''; });
  assert.equal(r, true);
  assert.equal(leftoversOk(r), true);
  assert.equal(call[2].timeout, 120000);
  assert.equal(call[2].windowsHide, true);
  assert.equal(call[1][call[1].length - 1], leftoversScript(TASK));
});

test('callers keep working with a plain boolean from a stub: true is clean, false/undefined is LEFTOVERS', () => {
  assert.equal(leftoversOk(true), true);
  for (const bad of [false, undefined, null, 0]) { assert.equal(leftoversOk(bad), false); assert.equal(leftoversReason(bad), 'LEFTOVERS'); }
  assert.equal(leftoversOk({ ok: false, reason: 'x' }), false);
});

test('the script keeps its kill and unregister logic and prints the names just before exit 1', () => {
  const s = leftoversScript(TASK);
  assert.match(s, /AllTasks \| Unregister-ScheduledTask -Confirm:\$false/);
  assert.match(s, /Stop-Process -Id \$_\.ProcessId -Force/);
  assert.match(s, /for \(\$i=0; \$i -lt 4; \$i\+\+\)/);
  assert.ok(s.endsWith('exit 1 }; exit 0'), 'still ends exit 1 on leftovers, exit 0 when clean');
  assert.ok(s.indexOf('Write-Output ("LEFT: "') < s.lastIndexOf('exit 1'));
});

test('the last lines of the script print process names, PIDs and task names (run against fake Left/Tasks, not the cleanup)', { skip: process.platform !== 'win32' }, () => {
  const s = leftoversScript(TASK);
  const tail = s.slice(s.indexOf('$l=@(Left); $t=@(Tasks);'));
  const fake = 'function Left { @([pscustomobject]@{ Name="node.exe"; ProcessId=1234 }, [pscustomobject]@{ Name="git.exe"; ProcessId=5 }) }; function Tasks { @([pscustomobject]@{ TaskName="Job X" }) }; ';
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lo-')), 'tail.ps1');
  fs.writeFileSync(file, fake + tail);
  const ps = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const r = spawnSync(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], { encoding: 'utf8' });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(r.stdout.trim(), 'LEFT: node.exe(1234), git.exe(5), task Job X');
  fs.writeFileSync(file, 'function Left { @() }; function Tasks { @() }; ' + tail);
  const clean = spawnSync(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], { encoding: 'utf8' });
  assert.equal(clean.status, 0); assert.equal(clean.stdout.trim(), '');
});

test('the suite runner passes the reason on: the waiting job is answered with it, in full', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'lo-')); fs.mkdirSync(path.join(base, 'out'));
  fs.mkdirSync(path.join(base, 'in', 'abc123', 'src'), { recursive: true });
  fs.writeFileSync(path.join(base, 'in', 'abc123', 'job.json'), JSON.stringify({ taskId: 'abc123', nonce: '0'.repeat(32) }));
  const reason = leftoversReason(endLeftovers(TASK, fail({ status: 1, stdout: 'LEFT: node.exe(1234), task X' })));
  assert.deepEqual(failWaiting(base, reason), ['abc123']);
  const file = path.join(base, 'out', 'abc123.json');
  assert.equal(readResult(file, { taskId: 'abc123', nonce: '0'.repeat(32) }).status, 'ERROR', 'the worker still accepts the answer (it reads the status only)');
  const r = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(r.status, 'ERROR');
  assert.equal(r.reason, 'LEFTOVERS: node.exe(1234), task X');
});
