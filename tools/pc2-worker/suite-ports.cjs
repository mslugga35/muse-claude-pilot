// Loaded into every Node process of a test run (NODE_OPTIONS=--require). A test server that asks for "any free port" gets one from
// 8900-8999, the only local ports the test account may connect to (net-filter.ps1). A lock file per port keeps parallel tests apart.
// A test that insists on another fixed port (3000...) still fails: that traffic stays blocked on purpose.
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const FIRST = 8900; const COUNT = 100;
const listen = net.Server.prototype.listen;
function take() {
  for (let p = FIRST; p < FIRST + COUNT; p += 1) {
    const lock = path.join(os.tmpdir(), `museops-port-${p}`);
    try { fs.closeSync(fs.openSync(lock, 'wx')); return { port: p, lock }; } catch { /* taken */ }
  }
  throw new Error('no free test port');
}
net.Server.prototype.listen = function museListen(...a) {
  const o = a[0];
  const any = o === undefined || o === null || typeof o === 'function' || o === 0 || o === '0' || (typeof o === 'object' && !o.path && !o._handle && o.fd === undefined && o.port !== undefined && Number(o.port) === 0);
  if (!any) return listen.apply(this, a);
  const { port, lock } = take();
  this.once('close', () => { try { fs.unlinkSync(lock); } catch { /* gone */ } });
  if (typeof o === 'object' && o) a[0] = { ...o, port }; else if (typeof o === 'function') a.unshift(port); else a[0] = port;
  return listen.apply(this, a);
};
