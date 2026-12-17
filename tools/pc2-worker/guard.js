// PreToolUse hook entry for the headless worker run. ALWAYS the entry point (no "am I main?" check, which a junction or 8.3
// path could defeat). Any error, crash or unreadable input = exit 2 (blocked): the guard fails closed.
import fs from 'node:fs';
import { guardDecision } from './isolation.js';
const deny = (msg) => { try { process.stderr.write(msg + '\n'); } catch { /* ignore */ } process.exit(2); };
process.on('uncaughtException', () => deny('isolation-guard: internal error (fail closed)'));
let raw = '';
try { raw = fs.readFileSync(0, 'utf8'); } catch { deny('isolation-guard: no input (fail closed)'); }
const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? String(process.argv[i + 1] || '') : ''; };
const d = guardDecision(raw, { legacy: process.argv.includes('--legacy'), taskId: arg('--task'), devRoot: arg('--dev'), repo: arg('--repo'), replyTo: arg('--reply-to'), self: arg('--self'), otherIds: arg('--other-tasks').split(','), outbox: arg('--outbox') });
if (d.block) deny(d.reason);
process.exit(0);
