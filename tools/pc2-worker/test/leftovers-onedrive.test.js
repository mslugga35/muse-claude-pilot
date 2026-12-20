// P0-1218 D1 (PC1, 2026-12-18): OneDrive's per-profile tasks made the test account's cleanup fail, and the runner then ended with NO result,
// so the worker waited its full 25 minutes on every development task. Two fixes, tested here.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { failWaiting, runJob, OS_ONEDRIVE_PS, leftoversScript } from '../suite-runner.js';
import { readResult } from '../suite-client.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'd1-'));
function waiting(ids) {
  const base = tmp(); fs.mkdirSync(path.join(base, 'out'));
  for (const [i, id] of ids.entries()) {
    fs.mkdirSync(path.join(base, 'in', id, 'src'), { recursive: true });
    fs.writeFileSync(path.join(base, 'in', id, 'job.json'), JSON.stringify({ taskId: id, nonce: String(i).repeat(32) }));
  }
  return base;
}

test('a run that may not start jobs answers every waiting job with ERROR and the reason, and runs nothing', async () => {
  const base = waiting(['abc123', 'def456']);
  assert.deepEqual(failWaiting(base, 'LEFTOVERS').sort(), ['abc123', 'def456']);
  const r = readResult(path.join(base, 'out', 'abc123.json'), { taskId: 'abc123', nonce: '0'.repeat(32) });
  assert.ok(r, 'the worker accepts the answer, so it stops waiting at once');
  assert.equal(r.status, 'ERROR');
  assert.deepEqual(failWaiting(base, 'LEFTOVERS'), [], 'an answered job is not answered twice');
  assert.equal(await runJob({ base, work: path.join(tmp(), 'w'), npmCli: 'x', busy: async () => false, closed: async () => true, settle: () => true }), null,
    'an answered job is never run afterwards for the same request');
});

test('nothing waiting: nothing written', () => {
  const base = waiting([]);
  assert.deepEqual(failWaiting(base, 'LEFTOVERS'), []);
  assert.deepEqual(fs.readdirSync(path.join(base, 'out')), []);
});

const ps = process.platform === 'win32' ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : null;
function spared(name, actions, folder = '\\') {
  const me = 'S-1-5-21-1-2-3-1015';
  const acts = actions.map((a) => `[pscustomobject]@{Execute='${a.replace(/'/g, "''")}'}`).join(',');
  const script = `$me='${me}'; ${OS_ONEDRIVE_PS} OsOneDrive ([pscustomobject]@{TaskPath='${folder}';TaskName='${name}';Actions=@(${acts})})`;
  const r = spawnSync(ps, ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim() === 'True';
}

test('only Windows-made OneDrive tasks of this very account are spared by the cleanup', { skip: !ps }, () => {
  const od = path.join(process.env.ProgramFiles, 'Microsoft OneDrive');
  const own = 'OneDrive Reporting Task-S-1-5-21-1-2-3-1015';
  assert.equal(spared(own, [path.join(od, 'OneDriveStandaloneUpdater.exe')]), true);
  assert.equal(spared('OneDrive Startup Task-S-1-5-21-1-2-3-1015', [path.join(od, '26.228.1122.0003', 'OneDriveLauncher.exe')]), true);
  assert.equal(spared('OneDrive Reporting Task-S-1-5-21-1-2-3-1016', [path.join(od, 'OneDriveStandaloneUpdater.exe')]), false, 'another account');
  assert.equal(spared(own, ['C:\\Users\\museops-pc1t\\AppData\\Local\\evil.exe']), false, 'a program outside the OneDrive folder');
  assert.equal(spared(own, [path.join(od, 'OneDriveStandaloneUpdater.exe'), 'C:\\Windows\\System32\\cmd.exe']), false, 'one foreign action is enough');
  assert.equal(spared(own, [path.join(od, '..', '..', 'Users', 'x', 'evil.exe')]), false, 'no climbing out of the folder');
  assert.equal(spared(own, []), false, 'no action, no exception');
  assert.equal(spared(own, [path.join(od, 'OneDriveStandaloneUpdater.exe')], '\\Sub\\'), false, 'not in the top folder');
  assert.equal(spared('My OneDrive Reporting Task-S-1-5-21-1-2-3-1015', [path.join(od, 'x.exe')]), false, 'a look-alike name');
  // Security review MEDIUM-1: only the two programs Windows registers, never any other binary of the folder.
  assert.equal(spared(own, [path.join(od, 'OneDrive.exe')]), false, 'another OneDrive program');
  assert.equal(spared(own, [path.join(od, 'sub', 'OneDriveLauncher.exe')]), false, 'not a version folder');
  assert.equal(spared(own, [path.join(od, 'OneDriveLauncher.exe.evil.exe')]), false, 'a longer name');
  assert.equal(spared(`${own}\n`, [path.join(od, 'OneDriveStandaloneUpdater.exe')]), false, 'a trailing newline in the name (\\z, not $)');
});

test('the whole cleanup script is valid PowerShell: parsed, never run (it deletes every task of the account that runs it)', { skip: !ps }, () => {
  const script = leftoversScript('MuseOps-PC1Tests');
  assert.equal(leftoversScript('MuseOps-PC1Tests; Remove-Item x'), null, 'only the test task name');
  for (const fn of ['function AllTasks', 'function Tasks', 'function OsOneDrive', 'function Left']) assert.ok(script.includes(fn), fn);
  assert.match(script, /AllTasks \| Unregister-ScheduledTask/, 'delete-first: every task is tried, OneDrive ones included');
  assert.match(script, /\$t=@\(Tasks\);.*\$t\.Count/, 'what survives is judged by Tasks, which spares only OS OneDrive tasks');
  const file = path.join(tmp(), 'cleanup.ps1'); fs.writeFileSync(file, script);
  const check = `$e=$null; [void][System.Management.Automation.Language.Parser]::ParseFile('${file.replace(/'/g, "''")}', [ref]$null, [ref]$e); if ($e.Count) { $e | ForEach-Object { $_.Message }; exit 1 }; 'PARSED'`;
  const r = spawnSync(ps, ['-NoProfile', '-NonInteractive', '-Command', check], { encoding: 'utf8' });
  assert.equal(r.stdout.trim(), 'PARSED', r.stdout + r.stderr);
  // Every function the script calls is defined in it (the BLOCKER class: a half-done rename left a call to a missing function).
  const defined = new Set([...script.matchAll(/function (\w+)/g)].map((m) => m[1]));
  for (const used of ['Left', 'Tasks', 'AllTasks', 'OsOneDrive']) assert.ok(defined.has(used), `${used} is defined`);
});
