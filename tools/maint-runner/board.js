// Board access for the maintenance runner: the worker's own read-only Crosswalk client (wake-poller/poller.js), plus two
// read calls with their action fixed here (list and get of job files). The single optional write, a result on the job's
// own report task, uses a separate write key and fixed text; without that key results stay in the local outbox.
import { Crosswalk } from '../wake-poller/poller.js';

export const BOARD_URL = 'https://mcp.crosswalk.to';
const PREFIX = /^maint\/[A-Za-z0-9-]{2,32}\/$/;
const FILE = /^maint\/[A-Za-z0-9-]{2,32}\/[a-z0-9][a-z0-9-]{2,63}(\.approval)?\.json$/;

export class MaintBoard extends Crosswalk {
  constructor({ key, agent, crosswalk, fetchImpl = fetch, url = BOARD_URL }) {
    super({ url, key, agent, fetchImpl });
    this.crosswalk = crosswalk;
  }
  async readOnly(name, args) {
    const r = await this.rpc('tools/call', { name, arguments: { agent: this.agent, ...args } });
    if (r?.isError) throw new Error(`crosswalk ${name} ${args.action} refused`);
    return (r?.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  }
  /** Paths of the job files under maint/<machine>/ (the folder listing). */
  async listJobFiles(prefix) {
    if (!PREFIX.test(prefix)) throw new Error('bad prefix');
    const text = await this.readOnly('files', { action: 'list', crosswalk: this.crosswalk });
    const paths = new Set();
    for (const m of text.matchAll(/maint\/[A-Za-z0-9-]{2,32}\/[a-z0-9][a-z0-9-]{2,63}(?:\.approval)?\.json/g)) if (m[0].startsWith(prefix)) paths.add(m[0]);
    return [...paths];
  }
  /** The whole text of one job file (latest version). The file header line the tool prints is stripped. */
  async getJobFile(p) {
    if (!FILE.test(p)) throw new Error('bad path');
    const text = await this.readOnly('files', { action: 'get', crosswalk: this.crosswalk, path: p, whole: true });
    const start = text.indexOf('{'); const end = text.lastIndexOf('}');
    if (start < 0 || end < start) throw new Error('no JSON in file');
    return text.slice(start, end + 1);
  }
  /** The one write: close the job's own report task with a fixed-form note. */
  async reportResult(taskId, { ok, id, hash, state, reason }) {
    if (!/^[a-z0-9]{6}$/.test(String(taskId))) return false;
    const note = `[MAINT ${id} ${hash.slice(0, 12)}] ${state}: ${String(reason).replace(/[^\w .,:;()/-]/g, '').slice(0, 300)}`;
    await this.fixedWrite('tasks', ok ? { action: 'done', id: taskId, note } : { action: 'fail', id: taskId, note });
    return true;
  }
}
