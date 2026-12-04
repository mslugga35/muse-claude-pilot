import test from 'node:test';
import assert from 'node:assert/strict';
import { isEmployerTask, guardDecision } from '../isolation.js';
import { harnessTasks, WORKER_DEFAULTS as D } from '../lib.js';
import { writeIsolationSettings } from '../worker.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('employer tasks are refused before any AI run; personal look-alikes are not', () => {
  for (const t of ['Formgen 9A mapping', 'SharePoint list cleanup', 'WJG safety forms batch', 'Update Power Automate flow', 'Dataverse columns', 'Dossier job search tracker', 'Prep for the interview', 'oracle-hcm-suite PII purge', 'HCM Communicate campaign']) {
    assert.equal(isEmployerTask({ title: t }), true, t);
  }
  for (const t of ['Deploy hcm-tables.com fix', 'oracle-hcm-tables lead form', 'Pickleball DB check', 'PeptideFacts guide review']) {
    assert.equal(isEmployerTask({ title: t }), false, t);
  }
  assert.equal(isEmployerTask({ title: 'x', details: 'files in C:\Users\mpmmo\SharePoint\formgen' }), true, 'details count too');
  const row = (id, title) => ({ id, title, status: 'open', for: D.harnessNames[0], by: D.trustedBy[0], via: D.trustedVia[0], created_at: '2026-12-01T00:00:00Z' });
  assert.deepEqual(harnessTasks([row('a1', 'Formgen 10E'), row('b2', 'Pickleball fix')]).map((t) => t.id), ['b2']);
});

test('run guard blocks any tool input naming employer paths or systems, incl. Bash/PowerShell/MCP; fails closed', () => {
  const blocked = [
    { tool_name: 'Read', tool_input: { file_path: 'C:\Users\mpmmo\SharePoint\formgen\START-HERE.md' } },
    { tool_name: 'Bash', tool_input: { command: 'ls ~/SharePoint' } },
    { tool_name: 'PowerShell', tool_input: { command: 'Get-ChildItem $HOME\oracle-hcm-suite' } },
    { tool_name: 'Grep', tool_input: { pattern: 'x', path: 'C:/Users/mpmmo/dossier' } },
    { tool_name: 'mcp__x__send', tool_input: { text: 'WJG roster' } },
  ];
  for (const p of blocked) assert.equal(guardDecision(JSON.stringify(p)).block, true, JSON.stringify(p));
  assert.equal(guardDecision(JSON.stringify({ tool_name: 'Read', tool_input: { file_path: 'C:/Users/mpmmo/oracle-hcm-tables/README.md' } })).block, false);
  assert.equal(guardDecision('not json').block, true, 'fail closed');
  assert.equal(guardDecision('').block, true, 'fail closed');
});

test('every headless run gets the guard as a PreToolUse hook on all tools', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'iso-'));
  const f = writeIsolationSettings(home);
  const s = JSON.parse(fs.readFileSync(f, 'utf8'));
  const h = s.hooks.PreToolUse[0];
  assert.equal(h.matcher, '*');
  assert.match(h.hooks[0].command, /isolation\.js"$/);
});
