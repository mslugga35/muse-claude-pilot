// Optional board fetcher (v2): copies request files maint/<PC>/<request_id>.json from the board into the runner's inbox, so
// PC1, PC2 and Muse can hand work to a PC without the owner relaying anything. It decides nothing and grants nothing: a
// request runs only if its signatures verify on the host. Run it as any unprivileged account that may write the inbox
// (the worker, or an agent session), with a READ-ONLY board key in MAINT_BOARD_READ_KEY:
//   node board.js --machine PC2 --inbox C:\ProgramData\MuseOps\Runner\inbox
// A board outage only delays a request (nothing is decided here, so nothing is lost); the host never waits on the board,
// and recovery of a started job never reads it.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Crosswalk } from '../wake-poller/poller.js';
import { writeAtomic } from './journal.js';

export const BOARD_URL = 'https://mcp.crosswalk.to';
const FILE = /^maint\/(PC[12])\/([a-z0-9][a-z0-9-]{5,63})\.json$/;

export class MaintBoard extends Crosswalk {
  constructor({ key, agent, crosswalk = 'museclaudepilot', fetchImpl = fetch, url = BOARD_URL }) {
    super({ url, key, agent, fetchImpl });
    this.crosswalk = crosswalk;
  }
  async readOnly(name, args) {
    const r = await this.rpc('tools/call', { name, arguments: { agent: this.agent, ...args } });
    if (r?.isError) throw new Error(`crosswalk ${name} ${args.action} refused`);
    return (r?.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  }
  async listRequests(machine) {
    const text = await this.readOnly('files', { action: 'list', crosswalk: this.crosswalk });
    return [...new Set([...text.matchAll(/maint\/PC[12]\/[a-z0-9][a-z0-9-]{5,63}\.json/g)].map((m) => m[0]))].filter((p) => FILE.exec(p)?.[1] === machine);
  }
  async getRequest(p) {
    if (!FILE.test(p)) throw new Error('bad path');
    const text = await this.readOnly('files', { action: 'get', crosswalk: this.crosswalk, path: p, whole: true });
    const start = text.indexOf('{'); const end = text.lastIndexOf('}');
    if (start < 0 || end < start) throw new Error('no JSON in file');
    return text.slice(start, end + 1);
  }
}

/** One pass: every request file for this machine goes into the inbox (the host de-duplicates by id + content). */
export async function pullRequests(board, machine, inbox) {
  const out = { copied: 0, errors: 0 };
  for (const p of await board.listRequests(machine)) {
    try { writeAtomic(path.join(inbox, `${FILE.exec(p)[2]}.json`), await board.getRequest(p)); out.copied += 1; } catch { out.errors += 1; }
  }
  return out;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const a = process.argv.slice(2); const get = (n) => a[a.indexOf(n) + 1];
  const machine = get('--machine'); const inbox = get('--inbox');
  if (!/^PC[12]$/.test(String(machine)) || !inbox || !fs.existsSync(inbox) || !process.env.MAINT_BOARD_READ_KEY) {
    console.error('usage: MAINT_BOARD_READ_KEY=<read-only key> node board.js --machine PC1|PC2 --inbox <dir>'); process.exitCode = 2;
  } else {
    const b = new MaintBoard({ key: process.env.MAINT_BOARD_READ_KEY, agent: `Maintenance Fetcher (${machine})` });
    b.connect().then(() => pullRequests(b, machine, inbox)).then((r) => console.log(JSON.stringify(r)), (e) => { console.error(`fetcher: ${String(e.message).slice(0, 160)}; retried next run`); process.exitCode = 1; });
  }
}
