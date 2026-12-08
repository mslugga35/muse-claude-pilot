import test from 'node:test';
import assert from 'node:assert/strict';
import { isEmployerTask, guardDecision } from '../isolation.js';
import { harnessTasks, refusedTasks, WORKER_DEFAULTS as D, MACHINE_PROFILES } from '../lib.js';
import { writeIsolationSettings, writeBoardMcpConfig } from '../worker.js';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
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
  for (const p of blocked) assert.equal(guardDecision(JSON.stringify(p), { legacy: true }).block, true, JSON.stringify(p));
  assert.equal(guardDecision(JSON.stringify({ tool_name: 'Read', tool_input: { file_path: 'C:/Users/mpmmo/oracle-hcm-tables/README.md' } }), { legacy: true }).block, false);
  assert.equal(guardDecision('not json').block, true, 'fail closed');
  assert.equal(guardDecision('').block, true, 'fail closed');
});

test('every headless run gets the guard as a PreToolUse hook on all tools', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'iso-'));
  const f = writeIsolationSettings(home);
  const s = JSON.parse(fs.readFileSync(f, 'utf8'));
  const h = s.hooks.PreToolUse[0];
  assert.equal(h.matcher, '*');
  assert.match(h.hooks[0].command, /guard\.js"( --legacy)?$/);
});

test('board sign-in uses the key helper (env scrub blanks ${...} headers); tools cannot reach the helper or stored keys', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-'));
  const { crosswalk, ...others } = JSON.parse(fs.readFileSync(writeBoardMcpConfig(home), 'utf8')).mcpServers;
  assert.deepEqual(others, {});
  assert.equal(crosswalk.headers, undefined);
  const helper = crosswalk.headersHelper.match(/-File "([^"]+)"$/)[1];
  assert.ok(fs.existsSync(helper), helper);
  for (const command of [`powershell -File "${helper}"`, 'type C:\\Users\\w\\AppData\\Local\\muse-ops-worker\\creds\\crosswalk-key.bin']) {
    assert.equal(guardDecision(JSON.stringify({ tool_name: 'Bash', tool_input: { command } }), { legacy: true }).block, true, command);
  }
});

test('cross-PC review:[REVIEW] tasks from the other worker are accepted; own-worker or non-review tasks are not', () => {
  const row = (id, via, title, forName = D.harnessNames[0]) => ({ id, title, status: 'open', for: forName, by: 'you', via, created_at: '2026-12-01T00:00:00Z' });
  // PC2 (default profile): accepts PC1 worker's [REVIEW] task, refuses PC1's other tasks and its own tasks
  assert.deepEqual(harnessTasks([row('r1', 'Claude Code PC1', '[REVIEW] PR #40 @abc'), row('r2', 'Claude Code PC1', 'Deploy x'), row('r3', 'Pilot Harness (Claude Code PC2)', '[REVIEW] own')]).map((x) => x.id), ['r1']);
  const pc1 = { ...D, machine: 'PC1', harnessNames: MACHINE_PROFILES.PC1.harnessNames };
  assert.deepEqual(harnessTasks([row('s1', 'Pilot Harness (Claude Code PC2)', '[REVIEW] PR #41', 'Claude Code PC1'), row('s2', 'Claude Code PC1', '[REVIEW] own', 'Claude Code PC1')], pc1).map((x) => x.id), ['s1']);
});

test('guard round 2: non-board MCP, file: URLs and self-tampering are blocked; the board MCP passes', async () => {
  const j = (tool_name, tool_input) => JSON.stringify({ tool_name, tool_input });
  assert.equal(guardDecision(j('mcp__claude_ai_Gmail__search_threads', { query: 'x' })).block, true);
  assert.equal(guardDecision(j('mcp__claude_ai_Google_Drive__read_file_content', { id: 'x' })).block, true);
  assert.equal(guardDecision(j('mcp__crosswalk__tasks', { action: 'list' })).block, false);
  assert.equal(guardDecision(j('mcp__claude_ai_crosswalk__read', { action: 'new' })).block, true, 'account connector blocked for a dedicated identity');
  assert.equal(guardDecision(j('mcp__claude_ai_crosswalk__read', { action: 'new' }), { legacy: true }).block, false, 'legacy mode keeps posting');
  assert.equal(guardDecision(j('mcp__claude_ai_Gmail__search_threads', {}), { legacy: true }).block, true);
  assert.equal(guardDecision(j('WebFetch', { url: 'file:///C:/Users/x/a.txt' })).block, true);
  for (const p of ['C:\\Users\\w\\AppData\\Local\\muse-ops-worker\\app\\pc2-worker\\guard.js', 'C:/Users/w/.claude/settings.json', 'C:\\Users\\w\\.claude\\settings.local.json']) {
    assert.equal(guardDecision(j('Write', { file_path: p, content: '{}' })).block, true, p);
  }
  assert.equal(guardDecision(j('Bash', { command: 'echo {\"disableAllHooks\":true} > x' }), { legacy: true }).block, true);
  // the CLI entry fails closed on garbage input
  const { spawnSync } = await import('node:child_process');
  const r = spawnSync(process.execPath, [fileURLToPath(new URL('../guard.js', import.meta.url))], { input: 'garbage' });
  assert.equal(r.status, 2);
  const id = 'bc43a0a1-1111-4222-8333-444455556666';
  const ok = spawnSync(process.execPath, [fileURLToPath(new URL('../guard.js', import.meta.url))], { input: JSON.stringify({ session_id: id, transcript_path: `C:\\Users\\w\\.claude\\projects\\p\\${id}.jsonl`, tool_name: 'Read', tool_input: { file_path: `C:\\Users\\w\\.claude\\projects\\p\\${id}\\tool-results\\a.txt` } }) });
  assert.equal(ok.status, 0);
  assert.equal(spawnSync(process.execPath, [fileURLToPath(new URL('../guard.js', import.meta.url))], { input: j('Read', { file_path: 'C:/Users/w/src/site/README.md' }) }).status, 2, 'any other local file');
});

test('a review post may quote the guard\'s regex literals in backticks; words, paths and unquoted text still block', () => {
  const post = (text) => guardDecision(JSON.stringify({ tool_name: 'mcp__crosswalk__post', tool_input: { crosswalk: 'museclaudepilot', body: text } }), { legacy: true }).reason || '';
  const employer = /employer-isolated/;
  for (const t of ['Patterns: `/sharepoint/i, /formgen/i, /\\bwjg/i, /power[\\s_-]?automate/i`', 'Code:\n```js\nconst P = [/dossier/i, /job[\\s_-]?search/i];\n```', '```\n/dossier/i\n/\\bwjg/i\n```'])
    assert.doesNotMatch(post(t), employer, t);
  // Only the free text: a literal in another field (routing, brief) still blocks.
  const field = (input) => guardDecision(JSON.stringify({ tool_name: 'mcp__crosswalk__post', tool_input: { crosswalk: 'museclaudepilot', body: 'ok', ...input } }), { legacy: true }).reason || '';
  for (const f of [{ for: '`/dossier/i`' }, { brief: '`/formgen/i`' }]) assert.match(field(f), employer, JSON.stringify(f));
  for (const t of ['see `formgen`', 'list /sharepoint/i outside backticks', 'path `C:/Users/mpmmo/SharePoint/x`', '`/srv/formgen/i`', '`~/dossier/i`', '`/wjg-payroll-list/i`', '`/Acme-WJG-layoffs/i`', 'quoted `/x/i` then WJG roster'])
    assert.match(post(t), employer, t);
});

test('N3: null and primitive board rows are dropped by the trust filter, and refusedTasks does not throw on them', () => {
  const ok = { id: 'ok1', title: 'Pickleball fix', status: 'open', for: D.harnessNames[0], by: D.trustedBy[0], via: D.trustedVia[0], created_at: '2026-12-01T00:00:00Z' };
  const junk = [null, undefined, 0, 42, '', 'formgen', true, Symbol('x')];
  assert.deepEqual(harnessTasks([...junk, ok]).map((t) => t.id), ['ok1']);
  assert.doesNotThrow(() => refusedTasks([...junk, ok]));
  assert.deepEqual(refusedTasks([...junk, ok]), []);
});
