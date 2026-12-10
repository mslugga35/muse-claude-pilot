// Regression (12-10, jvw1jg): install-worker.ps1 shipped a worker.js whose runtime helpers (board-headers.ps1, gh-file.js)
// it never copied, so headless runs would have had no board access. Every installer's pc2-worker copy list must contain
// every './x' file that the copied code loads (imports and new URL('./x', import.meta.url)), followed transitively.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url))); // tools/pc2-worker
const read = (f) => fs.readFileSync(path.join(DIR, f), 'utf8');

/** File names on the Copy-Item line(s) that target the app's pc2-worker folder. */
function copyList(installer) {
  const lines = read(installer).split(/\r?\n/).filter((l) => /^\s*Copy-Item\b/.test(l) && /\(Join-Path \$app 'pc2-worker'\)\s*$/.test(l));
  assert.ok(lines.length >= 1, `${installer}: no Copy-Item line for app\\pc2-worker`);
  return new Set(lines.flatMap((l) => [...l.matchAll(/Join-Path \$PSScriptRoot '([^']+)'/g)].map((m) => m[1])));
}

/** Same-folder runtime files a JS file loads: static imports and new URL('./x', import.meta.url). */
function localDeps(file) {
  const src = read(file);
  const out = new Set();
  for (const m of src.matchAll(/(?:from\s+|import\s*\(\s*)'\.\/([^'/]+)'/g)) out.add(m[1]);
  for (const m of src.matchAll(/new URL\(\s*'\.\/([^'/]+)'/g)) out.add(m[1]);
  return out;
}

function missing(installer) {
  const copied = copyList(installer);
  const need = new Set();
  const queue = [...copied].filter((f) => f.endsWith('.js'));
  const seen = new Set();
  while (queue.length) {
    const f = queue.shift();
    if (seen.has(f)) continue;
    seen.add(f);
    for (const d of localDeps(f)) { need.add(d); if (d.endsWith('.js')) queue.push(d); }
  }
  return [...need].filter((d) => !copied.has(d)).sort();
}

test('the dependency scan finds the helpers that caused the 12-10 bug (scanner is not vacuous)', () => {
  const deps = localDeps('worker.js');
  assert.ok(deps.has('board-headers.ps1') && deps.has('guard.js') && deps.has('lib.js'), [...deps].join(','));
  assert.ok(localDeps('isolation.js').has('gh-file.js'));
});

for (const installer of ['install-worker.ps1', 'worker-identity.ps1']) {
  test(`${installer} copies every runtime file the worker loads`, () => {
    assert.deepEqual(missing(installer), []);
  });
}

/** File names on the Copy-Item line(s) that target the app root ($app), where run-worker.ps1 lives. */
function rootCopyList(installer) {
  const lines = read(installer).split(/\r?\n/).filter((l) => /^\s*Copy-Item\b/.test(l) && /\s\$app\s*$/.test(l));
  assert.ok(lines.length >= 1, `${installer}: no Copy-Item line for the app root`);
  return new Set(lines.flatMap((l) => [...l.matchAll(/Join-Path \$PSScriptRoot '([^']+)'/g)].map((m) => m[1])));
}
/** Same-folder scripts a PowerShell file dot-sources: . (Join-Path $PSScriptRoot 'x.ps1'). */
const psDeps = (file) => new Set([...read(file).matchAll(/^\s*\.\s+\(Join-Path \$PSScriptRoot '([^'/\\]+\.ps1)'\)/gm)].map((m) => m[1]));

test('the PowerShell scan finds the gate run-worker.ps1 dot-sources (scanner is not vacuous)', () => {
  assert.ok(psDeps('run-worker.ps1').has('worker-gate.ps1'));
});

for (const installer of ['install-worker.ps1', 'worker-identity.ps1']) {
  test(`${installer} copies every script run-worker.ps1 dot-sources next to it`, () => {
    const root = rootCopyList(installer);
    assert.ok(root.has('run-worker.ps1'));
    assert.deepEqual([...psDeps('run-worker.ps1')].filter((d) => !root.has(d)), []);
  });
}

test('install-worker.ps1 refuses (exit 2) when the board key file is missing, before creating or copying anything', () => {
  const src = read('install-worker.ps1');
  const check = src.indexOf("creds\\crosswalk-key.bin");
  const firstWrite = Math.min(...['New-Item', 'Copy-Item', 'Set-Content', 'Register-ScheduledTask'].map((w) => {
    const i = src.indexOf(w, src.indexOf('param(')); return i < 0 ? Infinity : i;
  }));
  assert.ok(check > 0, 'key path check present');
  assert.ok(check < firstWrite, 'key check comes before the first write');
  const block = src.slice(check, firstWrite);
  assert.match(block, /-not \$Validate -and -not \(Test-Path -LiteralPath \$boardKey\)/);
  assert.match(block, /exit 2/);
});
