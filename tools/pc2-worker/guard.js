// PreToolUse hook entry for the headless worker run. ALWAYS the entry point (no "am I main?" check, which a junction or 8.3
// path could defeat). Any error, crash or unreadable input = exit 2 (blocked): the guard fails closed.
import fs from 'node:fs';
import { guardDecision } from './isolation.js';
const deny = (msg) => { try { process.stderr.write(msg + '\n'); } catch { /* ignore */ } process.exit(2); };
process.on('uncaughtException', () => deny('isolation-guard: internal error (fail closed)'));
let raw = '';
try { raw = fs.readFileSync(0, 'utf8'); } catch { deny('isolation-guard: no input (fail closed)'); }
const at = process.argv.indexOf('--task');
const dev = process.argv.indexOf('--dev');
const repo = process.argv.indexOf('--repo');
const reply = process.argv.indexOf('--reply-to');
const d = guardDecision(raw, { legacy: process.argv.includes('--legacy'), taskId: at > 0 ? String(process.argv[at + 1] || '') : '', devRoot: dev > 0 ? String(process.argv[dev + 1] || '') : '', repo: repo > 0 ? String(process.argv[repo + 1] || '') : '', replyTo: reply > 0 ? String(process.argv[reply + 1] || '') : '' });
if (d.block) deny(d.reason);
process.exit(0);
