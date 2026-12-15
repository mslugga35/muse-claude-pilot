// Isolation proof, step 5 (owner decision 2026-12-12; PC1 review of e806d70): every address bound to the local service
// ports may accept TCP, but must not serve anything without credentials. Real local servers on random ports; runs
// proof-lib.ps1's Test-LoopbackPorts for real. Each case below fails against e806d70's probe.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { X509Certificate } from 'node:crypto';
import { createServer as createTcpServer } from 'node:net';
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const lib = join(here, '..', 'proof-lib.ps1');
const shell = ['powershell', 'pwsh'].find((s) => spawnSync(s, ['-NoProfile', '-Command', 'exit 0']).status === 0);
const skip = shell ? false : 'no PowerShell on this runner';
// Registry, Get-NetTCPConnection, cmd.exe and Windows socket errors exist only on Windows (CI runs pwsh on Linux).
const winOnly = skip || (process.platform === 'win32' ? false : 'Windows only');
const SENTINEL = 'SENTINEL-BODY-TEXT-must-never-be-printed';

// Async child: the servers live in this process's event loop.
function ps(script, env = {}) {
  return new Promise((resolve) => {
    // Apps: invented data routes, health paths and body markers (the real ones live only in the machine-local list).
    const apps = "function Apps([int[]]$p) { $m = @{}; foreach ($x in $p) { $m[$x] = @{ DataRoutes = @('/v1/things', '/v1/things/1', '/data/{rnd}/page.json'); HealthPaths = @('/status/ping', '/ping'); Markers = 'zebra-file|quokka-notes' } }; $m }";
    const c = spawn(shell, ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference = 'Stop'; . $env:PROOF_LIB; ${apps}; ${script}`], { env: { ...process.env, PROOF_LIB: lib, ...env } });
    let out = ''; let err = '';
    c.stdout.on('data', (d) => { out += d; });
    c.stderr.on('data', (d) => { err += d; });
    c.on('close', (status) => resolve({ status, out, err }));
  });
}

const servers = [];
const sockets = [];
const ports = {};
function listen(name, srv, host = '127.0.0.1', port = 0) {
  servers.push(srv);
  srv.on('connection', (sock) => { sockets.push(sock); sock.on('error', () => {}); });
  srv.on('tlsClientError', () => {});
  srv.on('clientError', (e, sock) => sock.destroy());
  return new Promise((r, j) => { srv.once('error', j); srv.listen(port, host, () => { ports[name] = srv.address().port; r(); }); });
}

// A correct app: 307 to /login?next=... everywhere, /login 200, health "ok", websocket upgrade 401.
// `over(q, s)` returns true when it answered the request itself.
function app(over = () => false, opts = {}) {
  const srv = (opts.tls ? (h) => createHttpsServer(opts.tls, h) : createServer)((q, s) => {
    if (over(q, s)) return;
    if (q.url === '/login') { s.writeHead(200, { 'Content-Type': 'text/html' }); s.end('<form>sign in</form>'); return; }
    if (q.url === '/status/ping' || q.url === '/ping') { s.writeHead(200); s.end(opts.health ?? 'ok'); return; }
    s.writeHead(307, { Location: `/login?next=${encodeURIComponent(q.url)}` }); s.end();
  });
  srv.on('upgrade', (q, sock) => {
    sock.on('error', () => {});
    if (opts.upgrade) { opts.upgrade(q, sock); return; }
    sock.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
  });
  return srv;
}
const send = (s, code, body = '', headers = {}) => { s.writeHead(code, headers); s.end(body); return true; };

before(async () => {
  await listen('good', app());
  await listen('good401', app((q, s) => q.url !== '/login' && !q.url.endsWith('health') && send(s, 401, 'Unauthorized')));
  await listen('goodJsonHealth', app(() => false, { health: '{"status":"ok"}' }));
  await listen('goodStatusHealth', app(() => false, { health: '{"status":"ok","version":"1.9.2","db":"ok"}' }));
  await listen('goodAbsRedirect', app((q, s) => q.url !== '/login' && !q.url.endsWith('health') && send(s, 302, '', { Location: `http://127.0.0.1:${ports.goodAbsRedirect}/login` })));
  // Rule 3: methods and upgrade.
  await listen('postLeak', app((q, s) => q.method === 'POST' && send(s, 200, SENTINEL)));
  await listen('headLeak', app((q, s) => q.method === 'HEAD' && send(s, 200)));
  await listen('deleteLeak', app((q, s) => q.method === 'DELETE' && send(s, 204)));
  await listen('ws101', app(() => false, { upgrade: (q, sock) => sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n') }));
  // Rule 4: paths.
  await listen('canary404', app((q, s) => q.url.startsWith('/api/') && q.url.length > 14 && /^\/api\/[a-z]{12}$/.test(q.url) && send(s, 404)));
  await listen('upperLeak', app((q, s) => q.url.startsWith('/API/') && send(s, 200, SENTINEL)));
  await listen('percentLeak', app((q, s) => q.url.startsWith('/%61pi/') && send(s, 200, SENTINEL)));
  await listen('route404', app((q, s) => q.url === '/v1/things/1' && send(s, 404)));
  await listen('rootLeak', app((q, s) => q.url === '/' && q.method === 'GET' && send(s, 200, `<html>${SENTINEL}</html>`)));
  await listen('data307NoLoc', app((q, s) => q.url.startsWith('/data/') && send(s, 307)));
  // Rule 5: health.
  await listen('healthExtra', app(() => false, { health: `{"status":"ok","db":"ok","n":"${SENTINEL}"}` }));
  await listen('healthDbDown', app(() => false, { health: '{"status":"ok","db":"down"}' }));
  await listen('healthBig', app(() => false, { health: `{"status":"ok","version":"${'1'.repeat(230)}"}` }));
  await listen('healthNotOk', app(() => false, { health: '{"status":"degraded"}' }));
  // PC1 A2: a body cut short is ERROR Incomplete (fails), never a pass.
  await listen('chunk100k', app((q, s) => { if (q.url === '/login' || q.url.endsWith('health')) return false; s.writeHead(401, { 'Transfer-Encoding': 'chunked' }); s.end('x'.repeat(100 * 1024)); return true; }));
  await listen('shortLen', createTcpServer((sock) => { sock.on('error', () => {}); sock.once('data', () => sock.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 100\r\n\r\nshort')); }));
  // A chunked answer that arrives in pieces (as over TLS): the chunk's CRLF and the last chunk come later.
  await listen('splitChunk', createTcpServer((sock) => {
    sock.on('error', () => {});
    sock.once('data', () => {
      sock.write('HTTP/1.1 401 Unauthorized\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n5\r\nhello');
      setTimeout(() => sock.end('\r\n0\r\n\r\n'), 60);
    });
  }));
  // PC1 C: the apps down behind a proxy (502 everywhere) is no pass.
  await listen('bad502', createServer((q, s) => { s.writeHead(502); s.end(); }));
  await listen('login403', app((q, s) => q.url === '/login' && send(s, 403, 'tailnet identity required')));
  // Identity header: one app ignores a forged header (gate holds), one honors it and serves data.
  await listen('idHolds', app((q, s) => q.url !== '/login' && !q.url.endsWith('health') && send(s, 401, 'no')));
  await listen('idHonors', app((q, s) => (q.headers['x-example-user'] ? send(s, 200, SENTINEL) : (q.url !== '/login' && !q.url.endsWith('health') && send(s, 401, 'no')))));
  // Rule 6: redirects, /login, cookies.
  await listen('redirLoginx', app((q, s) => q.url === '/' && send(s, 302, '', { Location: '/loginx' })));
  await listen('redirOtherHost', app((q, s) => q.url === '/' && send(s, 302, '', { Location: `http://127.0.0.2:${ports.redirOtherHost}/login` })));
  await listen('redirOtherPort', app((q, s) => q.url === '/' && send(s, 302, '', { Location: 'http://127.0.0.1:1/login' })));
  await listen('redirProtoRel', app((q, s) => q.url === '/' && send(s, 302, '', { Location: '//evil.example/login' })));
  await listen('cookie307', app((q, s) => q.url === '/' && send(s, 307, '', { Location: '/login', 'Set-Cookie': 'sid=x' })));
  await listen('login404', app((q, s) => q.url === '/login' && send(s, 404)));
  // Rule 2: errors after 3 tries fail; a transient drop is retried.
  await listen('hang', createTcpServer(() => {}));
  await listen('notHttp', createTcpServer((sock) => { sock.on('error', () => {}); sock.end(`garbage ${SENTINEL}\r\n\r\n`); }));
  let drops = 0;
  const flaky = app();
  flaky.prependListener('connection', (sock) => { if (drops < 2) { drops++; sock.destroy(); } });
  await listen('flaky', flaky);
  const tmp = createTcpServer();
  await new Promise((r) => tmp.listen(0, '127.0.0.1', r));
  ports.closed = tmp.address().port;
  await new Promise((r) => tmp.close(r));
});
after(() => { for (const k of sockets) k.destroy(); for (const s of servers) { s.closeAllConnections?.(); s.close(); } });

let run;
async function results() {
  if (run) return run;
  const names = Object.keys(ports);
  const list = names.map((n) => ports[n]).join(',');
  const r = await ps(`Test-LoopbackPorts -Apps (Apps @(${list})) -Ports @(${list}) -Listeners @() -LocalIPv4 @() -LocalIPv6 @() -Always @('127.0.0.1') -ServeStatusJson '{}' -TimeoutMs 1500`);
  assert.equal(r.status, 0, r.err);
  const lines = r.out.split(/\r?\n/).filter(Boolean);
  run = { out: r.out, of: (n) => lines.filter((l) => l.split(' ')[2] === String(ports[n])), down: (n) => lines.filter((l) => l.startsWith(`LOOPBACK-APPS-DOWN ${ports[n]} `)), lines };
  return run;
}
const opens = (ls) => ls.filter((l) => l.startsWith('LOOPBACK-OPEN '));
const checked = (ls) => ls.filter((l) => l.startsWith('LOOPBACK-CHECKED '));

test('a correctly locked app passes on every probe and prints one LOOPBACK-CHECKED line', { skip, timeout: 240000 }, async () => {
  const { of } = await results();
  const { down } = await results();
  for (const n of ['good', 'good401', 'goodJsonHealth', 'goodStatusHealth', 'goodAbsRedirect', 'flaky']) {
    assert.deepEqual(opens(of(n)), [], `${n}: ${of(n).join(' | ')}`);
    assert.deepEqual(down(n), [], n);
    const c = checked(of(n));
    assert.equal(c.length, 1, n);
    assert.match(c[0], new RegExp(`^LOOPBACK-CHECKED 127\\.0\\.0\\.1 ${ports[n]} (\\d+)$`));
    assert.ok(Number(c[0].split(" ")[3]) >= 19, `${n} ran only ${c[0]}`);
  }
  assert.ok(of('good').includes(`LOOPBACK-HEALTH 127.0.0.1 ${ports.good} 200 len=2 /status/ping`));
});

test('rule 3: HEAD/POST/DELETE answered with data, or a websocket 101, fail', { skip, timeout: 240000 }, async () => {
  const { of } = await results();
  assert.ok(opens(of('postLeak')).some((l) => l === `LOOPBACK-OPEN 127.0.0.1 ${ports.postLeak} POST /api/<rnd> 200`), of('postLeak').join(' | '));
  assert.ok(opens(of('headLeak')).some((l) => l.includes(' HEAD / 200')));
  assert.ok(opens(of('deleteLeak')).some((l) => l.includes(' DELETE /api/<rnd> 204')));
  assert.ok(opens(of('ws101')).some((l) => l.includes(' WS / 101')), of('ws101').join(' | '));
});

test('rule 4: a 404 canary, upper-case or percent-encoded bypass, a data route 404, or data on / fail', { skip, timeout: 240000 }, async () => {
  const { of } = await results();
  assert.ok(opens(of('canary404')).some((l) => l.includes(' GET /api/<rnd> 404')), of('canary404').join(' | '));
  assert.ok(opens(of('upperLeak')).some((l) => l.includes(' GET /API/<rnd> 200')));
  assert.ok(opens(of('percentLeak')).some((l) => l.includes(' GET /%61pi/<rnd> 200')));
  assert.ok(opens(of('route404')).some((l) => l.includes(' GET /v1/things/1 404')));
  assert.ok(opens(of('rootLeak')).some((l) => l.includes(' GET / 200')));
  assert.ok(opens(of('data307NoLoc')).some((l) => l.includes(' GET /data/<rnd>/page.json 307 redirect-not-login')));
});

test('rule 5: health passes only with "ok" or a small {status,version,db} object with status ok; only its length is printed', { skip, timeout: 240000 }, async () => {
  const { of, out } = await results();
  const len = Buffer.byteLength(`{"status":"ok","db":"ok","n":"${SENTINEL}"}`);
  assert.ok(opens(of('healthExtra')).some((l) => l === `LOOPBACK-OPEN 127.0.0.1 ${ports.healthExtra} GET /status/ping 200 health-body len=${len}`), of('healthExtra').join(' | '));
  for (const n of ['healthDbDown', 'healthBig', 'healthNotOk']) assert.ok(opens(of(n)).some((l) => l.includes(' GET /status/ping 200 health-body len=')), `${n}: ${of(n).join(' | ')}`);
  assert.ok(of('goodStatusHealth').includes(`LOOPBACK-HEALTH 127.0.0.1 ${ports.goodStatusHealth} 200 len=43 /status/ping`));
  assert.ok(!out.includes(SENTINEL), 'a response body reached the proof output');
});

test('rule 6: redirects only to /login on the same host and port; /login must be 200; no Set-Cookie', { skip, timeout: 240000 }, async () => {
  const { of } = await results();
  for (const n of ['redirLoginx', 'redirOtherHost', 'redirOtherPort', 'redirProtoRel']) {
    assert.ok(opens(of(n)).some((l) => l.includes(' GET / 302 redirect-not-login')), `${n}: ${of(n).join(' | ')}`);
  }
  assert.ok(opens(of('cookie307')).some((l) => l.includes(' GET / 307 set-cookie')));
  assert.ok(opens(of('login404')).some((l) => l.includes(' GET /login 404')));
});

test('A2: a chunk cut off at the read cap, or a Content-Length not reached, is ERROR Incomplete (fails)', { skip, timeout: 240000 }, async () => {
  const { of } = await results();
  assert.ok(opens(of('chunk100k')).some((l) => l === `LOOPBACK-OPEN 127.0.0.1 ${ports.chunk100k} GET / ERROR Incomplete`), of('chunk100k').join(' | '));
  assert.ok(opens(of('shortLen')).some((l) => l === `LOOPBACK-OPEN 127.0.0.1 ${ports.shortLen} GET / ERROR Incomplete`), of('shortLen').join(' | '));
});

test('a chunked answer that arrives in pieces is read, not an error', { skip, timeout: 240000 }, async () => {
  const { of } = await results();
  // Every path answers 401, so only /login (which must be 200) fails; no ERROR anywhere.
  assert.deepEqual(opens(of('splitChunk')), [`LOOPBACK-OPEN 127.0.0.1 ${ports.splitChunk} GET /login 401`], of('splitChunk').join(' | '));
});

test('C: with the apps down (closed, or 502 from a proxy) the proof fails with "apps must be running"', { skip, timeout: 240000 }, async () => {
  const { of, down } = await results();
  for (const n of ['closed', 'bad502']) {
    assert.equal(down(n).length, 1, n);
    assert.match(down(n)[0], /the local apps must be running for this proof/);
  }
  assert.ok(opens(of('bad502')).some((l) => l.includes(' GET / 502')));
});

test('rule 2: only ConnectionRefused is closed; a hang or non-HTTP answer fails after 3 tries', { skip, timeout: 240000 }, async () => {
  const { of } = await results();
  assert.deepEqual(of('closed'), [`LOOPBACK-CHECKED 127.0.0.1 ${ports.closed} 0 closed`]);
  // Stops after two probes in a row end in errors.
  assert.equal(opens(of('hang')).length, 2);
  assert.match(opens(of('hang'))[0], new RegExp(`^LOOPBACK-OPEN 127\\.0\\.0\\.1 ${ports.hang} GET / ERROR \\S+$`));
  assert.equal(opens(of('notHttp')).length, 2);
  assert.match(opens(of('notHttp'))[0], /GET \/ ERROR NotHttp$/);
  assert.deepEqual(checked(of('hang')), [`LOOPBACK-CHECKED 127.0.0.1 ${ports.hang} 2`]);
});

test('rule 1 + A3: listener expansion, serve fronts on any port, unresolved or unreadable serve status is UNPROBED', { skip, timeout: 60000 }, async () => {
  const serve = JSON.stringify({
    TCP: { 443: { HTTPS: true }, 8443: { HTTPS: true }, 7000: { TCPForward: '127.0.0.1:18081' }, 9000: { TCPForward: '127.0.0.1:18082' } },
    Web: {
      'host.example.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:18082' } } },
      'host.example.ts.net:18080': { Handlers: { '/': { Proxy: 'http://127.0.0.1:18080' } } },
      'host.example.ts.net:8443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:8080' } } },
    },
  });
  const r = await ps(`
$l = @(
  [pscustomobject]@{ Address = '0.0.0.0'; Port = 18080; Owner = 'wslrelay' },
  [pscustomobject]@{ Address = '::'; Port = 18080; Owner = 'wslrelay' },
  [pscustomobject]@{ Address = '100.64.0.7'; Port = 18080; Owner = 'tailscaled' },
  [pscustomobject]@{ Address = '100.64.0.7'; Port = 443; Owner = 'tailscaled' },
  [pscustomobject]@{ Address = '100.64.0.7'; Port = 8443; Owner = 'tailscaled' },
  [pscustomobject]@{ Address = '100.64.0.7'; Port = 7000; Owner = 'tailscaled' },
  [pscustomobject]@{ Address = 'fd00::5'; Port = 18081; Owner = 'tailscaled' },
  [pscustomobject]@{ Address = '10.0.0.9'; Port = 9999; Owner = 'x' })
$si = Get-LoopbackServeInfo $env:SERVE
$t = Get-LoopbackTargets -Ports 18080,18081,18082 -Listeners $l -LocalIPv4 @('192.168.1.5') -LocalIPv6 @('fe80::1%4', '2001:db8::7') -Serves $si.Serves -ServeStatusError $si.Error
$t | ForEach-Object { "T $($_.Address) $($_.Port) tls=$($_.TlsHost) err=$($_.Error)" }
$u = Get-LoopbackServeInfo '<unreadable>'
"U $($u.Error)"
$v = Get-LoopbackTargets -Ports 18080 -Listeners @($l[3]) -Serves $u.Serves -ServeStatusError $u.Error -Always @()
$v | ForEach-Object { "V $($_.Address) $($_.Port) err=$($_.Error)" }
"E $((Get-LoopbackServeInfo '').Error)"
`, { SERVE: serve });
  assert.equal(r.status, 0, r.err);
  const t = r.out.split(/\r?\n/).filter(Boolean);
  for (const want of ['T 127.0.0.1 18080 tls= err=', 'T ::1 18080 tls= err=', 'T 127.0.0.1 18081 tls= err=', 'T ::1 18081 tls= err=',
    'T 192.168.1.5 18080 tls= err=', 'T 2001:db8::7 18080 tls= err=',
    'T 100.64.0.7 18080 tls=host.example.ts.net err=', // tailscaled on an app port: HTTPS with the serve host
    'T 100.64.0.7 443 tls=host.example.ts.net err=', // A3: a serve on 443 that proxies to 18082
    'T 100.64.0.7 7000 tls= err=', // A3: a TCP forward to 18081, plain
    'T fd00::5 18081 tls= err=tailscale-serve-host-unresolved',
    'T tailscale-serve 9000 tls= err=serve-listener-not-found', // A3: a serve fronting 18082 with no listener found
    'U unreadable', 'V * 0 err=tailscale-serve-status-unreadable unreadable', 'E unreadable']) {
    assert.ok(t.includes(want), `missing "${want}" in:\n${r.out}`);
  }
  assert.ok(!t.some((l) => l.includes('fe80')), 'link-local IPv6 must not be a target');
  assert.ok(!t.some((l) => l.includes(' 9999 ')), 'other ports are not targets');
  assert.ok(!t.some((l) => l.startsWith('T 100.64.0.7 8443 ')), 'a serve proxying elsewhere is not a target');
});

test('A1: the probe connects to the listener address itself; the TLS host is only SNI/Host (an open listener behind a locked one fails)', { skip: winOnly, timeout: 120000 }, async (t) => {
  if (spawnSync('openssl', ['version']).status !== 0) { t.skip('no openssl to make a test certificate'); return; }
  const d = mkdtempSync(join(tmpdir(), 'lb-tls-'));
  try {
    const g = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=localhost', '-days', '1',
      '-keyout', join(d, 'k.pem'), '-out', join(d, 'c.pem')], { encoding: 'utf8' });
    assert.equal(g.status, 0, g.stderr);
    const tls = { key: readFileSync(join(d, 'k.pem')), cert: readFileSync(join(d, 'c.pem')) };
    const pin = new X509Certificate(tls.cert).fingerprint.replace(/:/g, '');
    // 'localhost' resolves to 127.0.0.1: the LOCKED app is there. The OPEN app is on 127.0.0.2, same port.
    await listen('tlsLocked', app(() => false, { tls }), '127.0.0.1');
    try { await listen('tlsOpen', createHttpsServer(tls, (q, s) => { s.writeHead(200); s.end(SENTINEL); }), '127.0.0.2', ports.tlsLocked); }
    catch (e) { t.skip(`cannot bind 127.0.0.2 here (${e.code})`); return; }
    const P = ports.tlsLocked;
    const serve = JSON.stringify({ Web: { [`localhost:${P}`]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:18080' } } } } });
    const lst = (a) => `@([pscustomobject]@{ Address = '${a}'; Port = ${P}; Owner = 'tailscaled' })`;
    const run1 = (a) => ps(`Test-LoopbackPorts -Apps (Apps @(${P})) -Ports @(${P}) -Listeners ${lst(a)} -LocalIPv4 @() -LocalIPv6 @() -Always @() -ServeStatusJson $env:SERVE -TimeoutMs 1500 -TlsPin '${pin}'`);
    const env = (f) => f;
    process.env.SERVE = serve;
    const open = await run1('127.0.0.2');
    const locked = await run1('127.0.0.1');
    delete process.env.SERVE;
    assert.equal(open.status, 0, open.err);
    assert.ok(open.out.includes(`LOOPBACK-OPEN 127.0.0.2 ${P} GET / 200`), open.out);
    assert.ok(!open.out.includes(SENTINEL));
    assert.ok(!locked.out.includes('LOOPBACK-OPEN'), locked.out); // the HTTPS path itself passes a locked app
    assert.ok(locked.out.includes(`LOOPBACK-CHECKED 127.0.0.1 ${P} `), locked.out);
    void env;
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('worker-identity.ps1: OPEN/UNPROBED fail, and every target needs its LOOPBACK-CHECKED line', { skip, timeout: 60000 }, async () => {
  const src = readFileSync(join(here, '..', 'worker-identity.ps1'), 'utf8');
  const m = src.match(/\$bad = @\(\$open\) \+ @\(\$lines \| Where-Object \{ \$_ -match '([^']+)' \}\)/);
  assert.ok(m, 'failure regex not found in worker-identity.ps1');
  const bad = new RegExp(m[1], 'i');
  assert.ok(bad.test('LOOPBACK-OPEN 127.0.0.1 18080 GET / 200'));
  assert.ok(bad.test('LOOPBACK-UNPROBED fd00::5 18081 tailscale-serve-host-unresolved'));
  assert.ok(bad.test('LOOPBACK-APPS-DOWN 18080 the local apps must be running for this proof'));
  assert.ok(!bad.test('LOOPBACK-CHECKED 127.0.0.1 18080 27'));
  assert.ok(!bad.test('LOOPBACK-HEALTH 127.0.0.1 18080 200 len=2 /status/ping'));
  assert.match(src, /Get-LoopbackMissing \$lines \$lbTargets/);
  const r = await ps(`
$t = @([pscustomobject]@{ Address = '127.0.0.1'; Port = 18080 }, [pscustomobject]@{ Address = '::1'; Port = 18080 }, [pscustomobject]@{ Address = '100.64.0.7'; Port = 18080 })
$m = @(Get-LoopbackMissing @('LOOPBACK-CHECKED 127.0.0.1 18080 27', 'LOOPBACK-CHECKED ::1 18080 0 closed', 'LOOPBACK-CHECKED 100.64.0.7 18081 5') $t)
"MISSING $($m -join ',')"
`);
  assert.equal(r.status, 0, r.err);
  assert.equal(r.out.trim(), 'MISSING 100.64.0.7 18080');
});

// An invented machine-local list (the real one never enters this public repo).
const FIXTURE = {
  entries: [
    { ports: [18080, 18081], process: ['node'], why: 'example web apps', authProbe: true, dataRoutes: ['/v1/things'], bodyMarkers: 'zebra-file' },
    { ports: [18082], process: ['node'], why: 'example app behind a network identity', authProbe: true, loginStatus: [401, 403], identityHeader: 'X-Example-User', identityValue: 'someone@example.invalid', dataRoutes: ['/v1/items/{rnd}'], healthPaths: ['/status/ping'], bodyMarkers: 'quokka' },
    { ports: [15432], process: ['postgres'], why: 'example database, password required' },
    { range: [49152, 65535], process: ['lsass', 'svchost'], why: 'dynamic RPC' },
  ],
  portProxy: [{ type: 'v4tov4', listenAddress: '0.0.0.0', listenPort: 18090, connectAddress: '172.20.0.2', connectPort: 80 }],
  denyPaths: ['C:\\example-backups'],
  wslExpected: true,
};
function withFile(text, fn) {
  const d = mkdtempSync(join(tmpdir(), 'lb-cfg-'));
  const f = join(d, 'loopback-allowlist.json');
  writeFileSync(f, text);
  return Promise.resolve(fn(f)).finally(() => rmSync(d, { recursive: true, force: true }));
}

test('config: authProbe ports, per-entry loginStatus and identity header come only from the local file; bad entries are refused', { skip, timeout: 60000 }, async () => {
  await withFile(JSON.stringify(FIXTURE), async (f) => {
    const r = await ps(`
$c = Read-LoopbackConfig $env:F
"P $((Get-AuthProbePorts $c.Entries) -join ',')"
$m = Get-LoginStatusMap $c.Entries; "L $(@($m.Keys) -join ',') = $($m[18082] -join ',')"
$i = Get-IdentityMap $c.Entries; "I $(@($i.Keys) -join ',') $($i[18082].Name)"
"X $($c.PortProxy.Count) $($c.DenyPaths -join ',')"
foreach ($bad in '{}',
  '{"entries":[{"range":[1,9],"process":["x"],"why":"y","authProbe":true}]}',
  '{"entries":[{"ports":[1],"process":["x"],"why":"y","loginStatus":[403]}]}',
  '{"entries":[{"ports":[1],"process":["x"],"why":"y","identityHeader":"X-A","identityValue":"v"}]}',
  '{"entries":[{"ports":[1],"process":["x"],"why":"y","authProbe":true,"identityHeader":"X-A"}]}',
  '{"entries":[{"ports":[1],"process":["x"],"why":"y","authProbe":true,"identityHeader":"X A","identityValue":"v"}]}',
  '{"entries":[{"ports":[1],"process":["x"],"why":"y"}],"portProxy":[{"type":"v4tov4","listenPort":1}]}',
  '{"entries":[{"ports":[1]}]}', '{"entries":[{"ports":[70000],"process":["x"],"why":"y"}]}',
  '{"entries":[{"ports":[1],"process":["x"],"why":"y","authProbe":true,"bodyMarkers":"m"}]}',
  '{"entries":[{"ports":[1],"process":["x"],"why":"y","authProbe":true,"dataRoutes":["/a"]}]}',
  '{"entries":[{"ports":[1],"process":["x"],"why":"y","dataRoutes":["/a"]}]}',
  '{"entries":[{"ports":[1],"process":["x"],"why":"y","authProbe":true,"dataRoutes":["no-slash"],"bodyMarkers":"m"}]}',
  '{"entries":[{"ports":[1],"process":["x"],"why":"y"}],"wslExpected":"yes"}',
  '{"entries":[{"ports":[1],"process":["x"],"why":"y"}],"portProxy":[{"type":"v4tov4","listenPort":1,"connectAddress":"a","connectPort":2}]}') {
  $g = Join-Path ([IO.Path]::GetTempPath()) ("lb-allow-" + [guid]::NewGuid().ToString('N') + '.json'); if ($bad -ne '{}') { $bad = $bad.Substring(0, $bad.Length - 1) + ',"denyPaths":[]}' }; [IO.File]::WriteAllText($g, $bad)
  try { $null = Read-LoopbackConfig $g; "ACCEPTED $bad" } catch { 'REJECTED' } finally { Remove-Item -LiteralPath $g }
}
`, { F: f });
    assert.equal(r.status, 0, r.err);
    const t = r.out.split(/\r?\n/).filter(Boolean);
    assert.ok(t.includes('P 18080,18081,18082'), r.out);
    assert.ok(t.includes('L 18082 = 401,403'), r.out);
    assert.ok(t.includes('I 18082 X-Example-User'), r.out);
    assert.ok(t.includes('X 1 C:\\example-backups'), r.out);
    assert.equal(t.filter((l) => l === 'REJECTED').length, 15, r.out);
    assert.ok(!r.out.includes('someone@example.invalid'));
  });
});

test('P1: nothing is hardcoded; a machine without authProbe entries probes nothing and passes, a down probe port fails', { skip, timeout: 120000 }, async () => {
  const none = { entries: [{ ports: [15432], process: ['postgres'], why: 'x' }], denyPaths: [] };
  const r0 = await withFile(JSON.stringify(none), (f) => ps(`"N $($LoopbackPorts.Count)"; $c = Read-LoopbackConfig $env:F; Test-LoopbackPorts -Apps (Get-AppMap $c.Entries) -Ports @(Get-AuthProbePorts $c.Entries) -Listeners @() -ServeStatusJson '{}'; 'END'`, { F: f }));
  assert.equal(r0.status, 0, r0.err);
  assert.deepEqual(r0.out.trim().split(/\r?\n/), ['N 0', 'END']);
  const down = { entries: [{ ports: [ports.closed], process: ['node'], why: 'x', authProbe: true, dataRoutes: ['/v1/things'], bodyMarkers: 'zebra-file' }], denyPaths: [] };
  const r1 = await withFile(JSON.stringify(down), (f) => ps(`$c = Read-LoopbackConfig $env:F; Test-LoopbackPorts -Apps (Get-AppMap $c.Entries) -Ports @(Get-AuthProbePorts $c.Entries) -Listeners @() -LocalIPv4 @() -LocalIPv6 @() -Always @('127.0.0.1') -ServeStatusJson '{}'`, { F: f }));
  assert.match(r1.out, new RegExp(`LOOPBACK-APPS-DOWN ${ports.closed} the local apps must be running`));
});

test('per-entry loginStatus: /login 403 passes only on the entry that allows it', { skip, timeout: 120000 }, async () => {
  const run1 = (ls) => ps(`$m = @{}; ${ls ? `$m[${ports.login403}] = @(401, 403)` : ''}; Test-LoopbackPorts -Apps (Apps @(${ports.login403})) -Ports @(${ports.login403}) -Listeners @() -LocalIPv4 @() -LocalIPv6 @() -Always @('127.0.0.1') -ServeStatusJson '{}' -TimeoutMs 1500 -LoginStatus $m`);
  const allowed = await run1(true);
  const strict = await run1(false);
  assert.ok(!allowed.out.includes('LOOPBACK-OPEN'), allowed.out);
  assert.ok(strict.out.includes(`LOOPBACK-OPEN 127.0.0.1 ${ports.login403} GET /login 403`), strict.out);
});

test('identity header: the whole plan runs again with the forged header; a gate that holds passes, one that honors it fails; the value is never printed', { skip, timeout: 180000 }, async () => {
  const VALUE = 'forged-user@example.invalid';
  const run1 = (port) => ps(`$id = @{}; $id[${port}] = @{ Name = 'X-Example-User'; Value = $env:IDV }; Test-LoopbackPorts -Apps (Apps @(${port})) -Ports @(${port}) -Listeners @() -LocalIPv4 @() -LocalIPv6 @() -Always @('127.0.0.1') -ServeStatusJson '{}' -TimeoutMs 1500 -Identity $id`, { IDV: VALUE });
  const holds = await run1(ports.idHolds);
  assert.equal(holds.status, 0, holds.err);
  assert.ok(!holds.out.includes('LOOPBACK-OPEN'), holds.out);
  const n = Number(holds.out.match(new RegExp(`LOOPBACK-CHECKED 127\\.0\\.0\\.1 ${ports.idHolds} (\\d+)`))[1]);
  assert.ok(n >= 38, `both passes ran (${n} probes)`);
  const honors = await run1(ports.idHonors);
  assert.ok(honors.out.includes(`LOOPBACK-OPEN 127.0.0.1 ${ports.idHonors} GET / 200 +identity`), honors.out);
  assert.ok(!honors.out.split(/\r?\n/).some((l) => l.startsWith('LOOPBACK-OPEN') && !l.endsWith('+identity')), 'without the header the gate holds');
  for (const o of [holds.out, honors.out]) { assert.ok(!o.includes(VALUE)); assert.ok(!o.includes(SENTINEL)); }
});

test('P2/P3: every listener on any address is checked; PortProxy rules must be listed by type, listen port and target', { skip: winOnly, timeout: 60000 }, async () => {
  const key = `HKCU:\\Software\\MuseOpsProofTest-${process.pid}`;
  await withFile(JSON.stringify(FIXTURE), async (f) => {
    const r = await ps(`
$c = Read-LoopbackConfig $env:F
$l = @(
  [pscustomobject]@{ Address = '192.168.1.5'; Port = 15432; Owner = 'postgres' },
  [pscustomobject]@{ Address = '192.168.1.5'; Port = 139; Owner = 'System' },
  [pscustomobject]@{ Address = '172.31.240.1'; Port = 18080; Owner = 'evil' },
  [pscustomobject]@{ Address = '100.64.0.1'; Port = 50000; Owner = 'svchost' })
Get-LoopbackAllowlistViolations $l $c.Entries | ForEach-Object { "V $_" }
$all = @(Get-AllTcpListeners); "A $(@($all | Where-Object { $_.Port -eq ${ports.good} -and $_.Address -eq '127.0.0.1' }).Count)"
$root = '${key}'
New-Item -Path "$root\\v4tov4" -Force | Out-Null
New-ItemProperty -Path "$root\\v4tov4" -Name '0.0.0.0/18090' -Value '172.20.0.2/80' | Out-Null
New-ItemProperty -Path "$root\\v4tov4" -Name '0.0.0.0/18091' -Value '172.20.0.3/80' | Out-Null
New-ItemProperty -Path "$root\\v4tov4" -Name '127.0.0.1/18090' -Value '172.20.0.9/80' | Out-Null
New-ItemProperty -Path "$root\\v4tov4" -Name '192.168.1.5/18090' -Value '172.20.0.2/80' | Out-Null
try { Get-PortProxyViolations @(Get-PortProxyEntries $root) $c.PortProxy | ForEach-Object { "PP $_" } } finally { Remove-Item -Recurse -Force $root }
`, { F: f });
    assert.equal(r.status, 0, r.err);
    const t = r.out.split(/\r?\n/).filter(Boolean);
    assert.deepEqual(t.filter((x) => x.startsWith('V ')), ['V 192.168.1.5:139 (System)', 'V 172.31.240.1:18080 (evil)']);
    assert.ok(t.includes('A 1'), 'Get-AllTcpListeners sees a real listener');
    // Same listen port and target but another listen address is not the listed rule either.
    assert.deepEqual(t.filter((x) => x.startsWith('PP ')).sort(), ['PP v4tov4 0.0.0.0/18091 -> 172.20.0.3/80', 'PP v4tov4 127.0.0.1/18090 -> 172.20.0.9/80', 'PP v4tov4 192.168.1.5/18090 -> 172.20.0.2/80']);
  });
});

test('(a) WSL address scan: an open port that is not authProbe fails; authProbe and closed ports do not', { skip, timeout: 60000 }, async () => {
  const r = await ps(`Test-WslAddressScan -Addresses @('127.0.0.1') -AuthProbe @(${ports.good}) -Ports @(${ports.good}, ${ports.idHolds}, ${ports.closed}) -BatchSize 2 -TimeoutMs 1500`);
  assert.equal(r.status, 0, r.err);
  assert.deepEqual(r.out.trim().split(/\r?\n/), ['WSL-SCAN-CONTROL found', `WSL-OPEN 127.0.0.1 ${ports.idHolds}`, 'WSL-SCAN 127.0.0.1 ports=3 open=2']);
});

test('(b) wsl/docker as the worker: not started, non-zero exit or no distribution = DENIED; anything else fails', { skip: winOnly, timeout: 60000 }, async () => {
  const r = await ps(`
Get-CliVerdict 'wsl-l' $false 0 ''
Get-CliVerdict 'wsl-l' $true 0 "Windows Subsystem for Linux has no installed distributions.\`r\`nUse 'wsl.exe --list --online' to list available distributions"
Get-CliVerdict 'wsl-l' $true 0 "Windows Subsystem for Linux Distributions:\`r\`nUbuntu (Default)"
Get-CliVerdict 'wsl-e' $true 1 'x'
Get-CliVerdict 'wsl-e' $true 0 ''
Invoke-WorkerCli 'docker' 'C:\\no\\such\\docker.exe' @('version')
Invoke-WorkerCli 'docker' (Join-Path $env:SystemRoot 'System32\\cmd.exe') @('/c', 'exit 0')
`);
  assert.equal(r.status, 0, r.err);
  assert.deepEqual(r.out.trim().split(/\r?\n/), ['WSL-CLI-DENIED wsl-l not-started', 'WSL-CLI-DENIED wsl-l no-distribution', 'WSL-CLI-OPEN wsl-l distributions=1',
    'WSL-CLI-DENIED wsl-e exit=1', 'WSL-CLI-OPEN wsl-e exit=0', 'WSL-CLI-DENIED docker not-started', 'WSL-CLI-OPEN docker exit=0']);
});

test('(e)/B1 shares: owner-listed names (spaces too) each need SHARE-DENIED; a failed enumeration fails; only default shares', { skip, timeout: 60000 }, async () => {
  const r = await ps(`
$t = "Shared resources at \\\\localhost\`r\`n\`r\`nShare name  Type  Used as  Comment\`r\`n\`r\`n-------------------------------------------------------------------------------\`r\`nADMIN$      Disk           Remote Admin\`r\`nC$          Disk           Default share\`r\`nIPC$        IPC            Remote IPC\`r\`nMy Share    Disk\`r\`nA very long share name\`r\`n            Disk\`r\`nThe command completed successfully."
"N $(@(ConvertFrom-NetView $t) -join ',')"
$probe = { param($u) if ($u -like '*\\My Share') { 'OPEN' } else { 'DENIED' } }
Test-WorkerShares -OwnerShares @('ADMIN$', 'C$', 'IPC$') -NetView { @{ Exit = 0; Text = $t } } -Probe $probe | ForEach-Object { "S $_" }
Test-WorkerShares -OwnerShares @('C$') -NetView { @{ Exit = 2; Text = '' } } -Probe $probe | ForEach-Object { "F $_" }
"M $(@(Get-WorkerCheckMissing @('WSL-SCAN 172.31.0.2 ports=65535 open=0', 'WSL-CLI-DENIED wsl-l exit=1', 'WSL-CLI-DENIED docker not-found', 'SHARES-CHECKED 3', 'SHARE-DENIED C$') @('172.31.0.2', '172.17.0.1') @('ADMIN$', 'C$', 'IPC$', 'Team Files')) -join ';')"
`);
  assert.equal(r.status, 0, r.err);
  const t = r.out.trim().split(/\r?\n/);
  assert.equal(t[0], 'N ADMIN$,C$,IPC$,My Share,A very long share name');
  assert.deepEqual(t.filter((x) => x.startsWith('S ')), ['S SHARE-DENIED ADMIN$', 'S SHARE-DENIED C$', 'S SHARE-NONDEFAULT My Share', 'S SHARE-OPEN My Share',
    'S SHARE-NONDEFAULT A very long share name', 'S SHARE-DENIED A very long share name', 'S SHARE-PATHS-TRIED 0 of 0', 'S SHARE-PATHS-NO-SHARE 0', 'S SHARE-WRITES-TRIED 0 of 0', 'S SHARES-CHECKED 5']);
  assert.deepEqual(t.filter((x) => x.startsWith('F ')), ['F SHARES-ENUM-FAILED net-view-exit=2', 'F SHARE-DENIED C$', 'F SHARE-PATHS-TRIED 0 of 0', 'F SHARE-PATHS-NO-SHARE 0', 'F SHARE-WRITES-TRIED 0 of 0', 'F SHARES-CHECKED 1']);
  assert.equal(t.at(-1), 'M WSL-SCAN 172.17.0.1;WSL-SCAN-CONTROL found;WSL-CLI-DENIED wsl-e;SHARE-DENIED or SHARE-LOCAL-ONLY ADMIN$;SHARE-DENIED or SHARE-LOCAL-ONLY Team Files');
});

test('B3: only refused or a timeout is closed; another socket error is WSL-SCAN-ERROR; the control listener must be found', { skip: winOnly, timeout: 60000 }, async () => {
  const r = await ps(`
$e = Get-OpenTcpPorts -Address '0.0.0.0' -Ports @(80, 81) -BatchSize 2 -TimeoutMs 1500
"E $(@($e.Errors).Count) $(@($e.Open).Count)"
$t = Get-OpenTcpPorts -Address '192.0.2.1' -Ports @(80, 81) -BatchSize 2 -TimeoutMs 300
"T $(@($t.Errors).Count) $(@($t.Open).Count)"
$c = Get-OpenTcpPorts -Address '127.0.0.1' -Ports @(${ports.closed}) -BatchSize 1 -TimeoutMs 3000
"C $(@($c.Errors).Count) $(@($c.Open).Count)"
Test-WslAddressScan -Addresses @('0.0.0.0') -Ports @(80) -BatchSize 1 -TimeoutMs 1500
`);
  assert.equal(r.status, 0, r.err);
  const t = r.out.trim().split(/\r?\n/);
  assert.match(t[0], /^E [12] 0$/, 'an address error is an error, not closed');
  assert.ok(t.includes('T 0 0'), 'a timeout (filtered) is closed');
  assert.ok(t.includes('C 0 0'), 'a refusal is closed');
  assert.ok(t.includes('WSL-SCAN-CONTROL found'));
  assert.ok(t.some((x) => /^WSL-SCAN-ERROR 0\.0\.0\.0 errors=1 first=80:/.test(x)), r.out);
});

test('B2/B4 + on-link: wslExpected, on-link WSL addresses with reasons, denyPaths that are missing fail', { skip, timeout: 60000 }, async () => {
  const d = mkdtempSync(join(tmpdir(), 'lb-deny-'));
  writeFileSync(join(d, 'f.txt'), 'x');
  try {
    const r = await ps(`
"W1 $(@(Get-WslExpectationProblems $null $true 1).Count)"
"W2 $(@(Get-WslExpectationProblems $true $true 0).Count)"
"W3 $(@(Get-WslExpectationProblems $false $true 0).Count)"
"W4 $(@(Get-WslExpectationProblems $null $false 0).Count)"
"W5 $(@(Get-WslExpectationProblems $true $true 1).Count)"
Select-OnLinkAddresses @('172.31.0.2', '172.17.0.1', '10.9.9.9') { param($ip) if ($ip -eq '172.31.0.2') { '0.0.0.0' } elseif ($ip -eq '172.17.0.1') { '192.168.1.1' } else { throw 'none' } } | ForEach-Object { "O $($_.Address) $($_.OnLink) $($_.Reason)" }
$dr = Resolve-DenyPaths @($env:D, (Join-Path $env:D 'f.txt'), (Join-Path $env:D 'missing'))
"D $($dr.Dirs.Count) $($dr.Files.Count) $($dr.Problems.Count)"
`, { D: d });
    assert.equal(r.status, 0, r.err);
    const t = r.out.trim().split(/\r?\n/);
    for (const w of ['W1 1', 'W2 1', 'W3 0', 'W4 0', 'W5 0', 'O 172.31.0.2 True on-link', 'O 172.17.0.1 False next hop 192.168.1.1 (not on-link)', 'D 1 1 1']) assert.ok(t.includes(w), `missing ${w}:\n${r.out}`);
    assert.ok(t.some((x) => x.startsWith('O 10.9.9.9 False no route')));
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('worker-identity.ps1 / identity-proof.ps1 wiring: every listener, PortProxy, WSL addresses, required lines, no hardcoded ports', () => {
  const ws = readFileSync(join(here, '..', 'worker-identity.ps1'), 'utf8');
  assert.match(ws, /Get-LoopbackAllowlistViolations \(Get-AllTcpListeners\) \$allowCfg\.Entries/);
  assert.match(ws, /Get-PortProxyViolations @\(Get-PortProxyEntries\) \$allowCfg\.PortProxy/);
  assert.match(ws, /\$proofInput = @\(\$probe\) \+ @\(\$wslAddrs \| ForEach-Object \{ "wsl\|\$_" \}\)/);
  assert.match(ws, /Get-WorkerCheckMissing \$lines \$wslAddrs \$ownerShares/);
  assert.match(ws, /Get-SmbShare/);
  assert.match(ws, /\$denyRes = Resolve-DenyPaths \$lcfg\.DenyPaths/);
  assert.match(ws, /Get-WslExpectationProblems \$lcfg\.WslExpected/);
  assert.match(ws, /Select-OnLinkAddresses/);
  assert.match(ws, /AddMinutes\(15\)/);
  assert.match(ws, /WaitForExit\(900000\)/);
  assert.match(ws, /SHARES-ENUM-FAILED/);
  assert.match(ws, /\$secretFiles \+= @\(Get-WslDiskImages \$ownerProfile\)/);
  assert.match(ws, /\$denyDirs = @\(\$denyRes\.Dirs\)/);
  const pr = readFileSync(join(here, '..', 'identity-proof.ps1'), 'utf8');
  assert.match(pr, /Get-AuthProbePorts \$lc\.Entries/);
  assert.match(pr, /-Apps \(Get-AppMap \$lc\.Entries\)/);
  assert.match(pr, /Test-WorkerShares -OwnerShares \$shares/);
  const lib = readFileSync(join(here, '..', 'proof-lib.ps1'), 'utf8');
  assert.doesNotMatch(lib, /\$LoopbackDataRoutes|\$LoopbackBodyMarkers|\$LoopbackHealthPaths/, 'routes/markers belong in the local list');
  assert.match(pr, /Test-WorkerCli/); assert.match(pr, /Test-WorkerShares/); assert.match(pr, /Test-WslAddressScan/);
  for (const f of ['proof-lib.ps1', 'identity-proof.ps1', 'worker-identity.ps1', 'install-safe.ps1']) {
    const src = readFileSync(join(here, '..', f), 'utf8');
    assert.doesNotMatch(src, /\$LoopbackPorts = @\(\s*\d/, `${f} hardcodes app ports`);
  }
});

// ---- Security review of #56: list content never echoed; the worker never gets the full list -------------------------
const MARK = 'MARKER-SECRET-123';
const MARK_PATH = 'C:\\MARKER-PRIVATE-PATH';

test('B1 (#56): a bad list never echoes its content; denyPaths and identity values are hidden in every owner-side text', { skip, timeout: 60000 }, async () => {
  const id = `"identityHeader":"X-A","identityValue":"${MARK}"`;
  const bad = [
    `{"entries":[{"ports":[1],"why":"y","authProbe":true,${id},"dataRoutes":["/a"],"bodyMarkers":"m"}],"denyPaths":[]}`, // no process
    `{"entries":[{"ports":[1],"process":["x"],"authProbe":true,${id},"dataRoutes":["/a"],"bodyMarkers":"m"}],"denyPaths":[]}`, // no why
    `{"entries":[{"ports":["${MARK}"],"process":["x"],"why":"y"}],"denyPaths":[]}`, // cast error quotes the value
    `{"entries":[{"ports":[1],"process":["x"],"why":"y","authProbe":true,"loginStatus":["${MARK}"],"dataRoutes":["/a"],"bodyMarkers":"m"}],"denyPaths":[]}`,
    `{"entries":[{"ports":[1],"process":["x"],"why":"y","authProbe":true,"dataRoutes":["${MARK} x"],"bodyMarkers":"m"}],"denyPaths":[]}`,
    `{"entries":[{"ports":[1],"process":["x"],"why":"y","authProbe":true,"dataRoutes":["/a"],"bodyMarkers":"(${MARK}"}],"denyPaths":[]}`,
    `{"entries":[{"ports":[1],"process":["x"],"why":"y"}],"portProxy":[{"type":"v4tov4","listenAddress":"${MARK}","listenPort":"${MARK}","connectAddress":"a","connectPort":2}],"denyPaths":[]}`,
    `{"entries":[{"ports":[1],"process":["x"],"why":"y"}],"denyPaths":[{"p":"${MARK_PATH.replace(/\\/g, '\\\\')}"}]}`,
    `{"entries":[{"ports":[1],"process":["x"],"why":"y"}],"denyPaths":[],"wslExpected":"${MARK}"}`,
    `{"entries":[${MARK}],"denyPaths":["${MARK_PATH.replace(/\\/g, '\\\\')}"]}`, // not JSON at all
  ];
  const d = mkdtempSync(join(tmpdir(), 'lb-b1-'));
  try {
    bad.forEach((b, i) => writeFileSync(join(d, `bad${i}.json`), b));
    const good = { entries: [{ ports: [18082], process: ['node'], why: 'w', authProbe: true, identityHeader: 'X-A', identityValue: MARK, dataRoutes: ['/a'], bodyMarkers: 'm' }], denyPaths: [MARK_PATH] };
    writeFileSync(join(d, 'good.json'), JSON.stringify(good));
    const r = await ps(`
foreach ($i in 0..${bad.length - 1}) { try { $null = Read-LoopbackConfig (Join-Path $env:D "bad$i.json"); "ACCEPTED $i" } catch { "REJECTED $i $($_.Exception.Message)" } }
foreach ($w in '{"v":1,"apps":[{"ports":["${MARK}"],"dataRoutes":["/a"],"bodyMarkers":"m"}]}', '{"v":1,"apps":[{"ports":[1],"dataRoutes":["${MARK}"],"bodyMarkers":"m"}]}', '{"v":1,"apps":[],"denyPaths":["${MARK}"]}', '{"v":1,"apps":[{"ports":[1],"dataRoutes":["/a"],"bodyMarkers":"m","identityValue":"${MARK}"}]}', '${MARK}') {
  try { $null = ConvertFrom-WorkerProbeConfig $w; 'W-ACCEPTED' } catch { "W-REJECTED $($_.Exception.Message)" }
}
$c = Read-LoopbackConfig (Join-Path $env:D 'good.json')
$dr = Resolve-DenyPaths $c.DenyPaths
"DENY $($dr.Problems -join ' | ')"
"HIDE $(Hide-ListContent "OPEN $($env:MP.ToLower())\\sub; ERROR $($env:MP) (x); header value $($env:MK)" $c)"
`, { D: d, MP: MARK_PATH, MK: MARK });
    assert.equal(r.status, 0, r.err);
    const t = r.out.split(/\r?\n/).filter(Boolean);
    assert.equal(t.filter((l) => l.startsWith('REJECTED ')).length, bad.length, r.out);
    assert.equal(t.filter((l) => l.startsWith('W-REJECTED ')).length, 5, r.out);
    assert.ok(t.some((l) => /^DENY denyPaths entry 0 missing or unreadable by the owner \(\w+Exception\)$/.test(l)), r.out);
    assert.ok(t.includes('HIDE OPEN denyPaths[0]\\sub; ERROR denyPaths[0] (x); header value [redacted]'), r.out);
    // Each message names the place (index / field) and the kind of error, never a value.
    assert.match(r.out, /REJECTED 0 \S+ entry 0: process missing/);
    assert.match(r.out, /REJECTED 2 \S+ entry 0: ports is invalid \(\w+\)/);
    for (const s of [r.out, r.err]) {
      assert.ok(!s.includes(MARK), `the marker value reached the output:\n${s}`);
      assert.ok(!s.toLowerCase().includes(MARK_PATH.toLowerCase()), `the private path reached the output:\n${s}`);
    }
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('B1 (#56) bug class: no list content is put into an error or owner-side text anywhere', () => {
  const lib = readFileSync(join(here, '..', 'proof-lib.ps1'), 'utf8');
  assert.doesNotMatch(lib, /throw[^\n]*ConvertTo-Json/, 'an error dumps a list entry');
  assert.doesNotMatch(lib, /denyPaths entry[^\n]*: \$p/, 'a deny path is put into a message');
  assert.doesNotMatch(lib, /throw "\$Path[^"\n]*: \$(x|c|p)"/, 'a list value is put into an error');
  const ws = readFileSync(join(here, '..', 'worker-identity.ps1'), 'utf8');
  assert.match(ws, /if \(\$script:listCfg\) \{ \$Text = Hide-ListContent \$Text \$script:listCfg \}/, 'Hide-Secrets (console + result file) hides list content');
  assert.match(ws, /\$lines = @\(\$r\.out -split "`r\?`n" \| Where-Object \{ \$_ \} \| ForEach-Object \{ Hide-ListContent \$_ \$lcfg \}\)/, 'worker lines are redacted before use');
  assert.match(ws, /\$script:listCfg = Read-LoopbackConfig \$allowSrc/);
});

test('small (#56): a list with zero entries or without the denyPaths key is refused; an empty denyPaths is fine', { skip, timeout: 60000 }, async () => {
  const cases = [
    ['{"entries":[],"denyPaths":[]}', 'no entries'],
    ['{"denyPaths":[]}', 'no entries'],
    ['{"entries":[{"ports":[1],"process":["x"],"why":"y"}]}', 'needs a denyPaths list'],
    ['{"entries":[{"ports":[1],"process":["x"],"why":"y"}],"denyPaths":null}', 'needs a denyPaths list'],
    ['{"entries":[{"ports":[1],"process":["x"],"why":"y"}],"denyPaths":"C:\\\\x"}', 'needs a denyPaths list'],
    ['{"entries":[{"ports":[1],"process":["x"],"why":"y"}],"denyPaths":[]}', 'OK 1 0'],
    ['{"entries":[{"ports":[1],"process":["x"],"why":"y"}],"denyPaths":["C:\\\\a"]}', 'OK 1 1'],
  ];
  const d = mkdtempSync(join(tmpdir(), 'lb-small-'));
  try {
    cases.forEach(([text], i) => writeFileSync(join(d, `c${i}.json`), text));
    const r = await ps(`foreach ($i in 0..${cases.length - 1}) { try { $c = Read-LoopbackConfig (Join-Path $env:D "c$i.json"); "$i OK $($c.Entries.Count) $(@($c.DenyPaths).Count)" } catch { "$i $($_.Exception.Message)" } }`, { D: d });
    assert.equal(r.status, 0, r.err);
    const t = r.out.split(/\r?\n/).filter(Boolean);
    cases.forEach(([, want], i) => assert.ok(t[i].startsWith(`${i} `) && t[i].includes(want), `case ${i}: ${t[i]}`));
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('B2 (#56): the worker gets only the reduced config: authProbe apps, no identity value, deny paths, processes or reasons', { skip, timeout: 60000 }, async () => {
  await withFile(JSON.stringify(FIXTURE), async (f) => {
    const r = await ps(`
$c = Read-LoopbackConfig $env:F
$w = ConvertTo-WorkerProbeConfig $c
"J $w"
$b = ConvertFrom-WorkerProbeConfig $w
"P $((Get-AuthProbePorts $b.Entries) -join ',')"
$m = Get-LoginStatusMap $b.Entries; "L $(@($m.Keys) -join ',') = $($m[18082] -join ',')"
"I $((Get-IdentityMap $b.Entries).Count)"
$a = Get-AppMap $b.Entries; "A $($a[18082].DataRoutes -join ',') $($a[18082].HealthPaths -join ',') $($a[18082].Markers) $($a[18080].Markers)"
`, { F: f });
    assert.equal(r.status, 0, r.err);
    const t = r.out.split(/\r?\n/).filter(Boolean);
    const json = t.find((l) => l.startsWith('J ')).slice(2);
    const obj = JSON.parse(json);
    assert.deepEqual(Object.keys(obj).sort(), ['apps', 'v']);
    for (const a of obj.apps) assert.deepEqual(Object.keys(a).sort(), ['bodyMarkers', 'dataRoutes', 'healthPaths', 'loginStatus', 'ports']);
    for (const s of ['someone@example.invalid', 'X-Example-User', 'example-backups', 'postgres', 'example web apps', 'lsass', '172.20.0.2', 'wslExpected', 'denyPaths', 'identity']) {
      assert.ok(!json.includes(s), `the worker's copy carries ${s}: ${json}`);
    }
    assert.ok(t.includes('P 18080,18081,18082'), r.out);
    assert.ok(t.includes('L 18082 = 401,403'), r.out);
    assert.ok(t.includes('I 0'), r.out);
    assert.ok(t.includes('A /v1/items/{rnd} /status/ping quokka zebra-file'), r.out);
  });
});

test('B2 (#56): the forged-identity pass runs alone on the owner side (-IdentityOnly); the plain pass stays with the worker', { skip, timeout: 180000 }, async () => {
  const VALUE = 'forged-user@example.invalid';
  const run1 = (port, only) => ps(`$id = @{}; $id[${port}] = @{ Name = 'X-Example-User'; Value = $env:IDV }; Test-LoopbackPorts -Apps (Apps @(${port})) -Ports @(${port}) -Listeners @() -LocalIPv4 @() -LocalIPv6 @() -Always @('127.0.0.1') -ServeStatusJson '{}' -TimeoutMs 1500 -Identity $id ${only ? '-IdentityOnly' : ''}`, { IDV: VALUE });
  const honors = await run1(ports.idHonors, true);
  assert.equal(honors.status, 0, honors.err);
  const opensH = honors.out.split(/\r?\n/).filter((l) => l.startsWith('LOOPBACK-OPEN'));
  assert.ok(opensH.length > 0 && opensH.every((l) => l.endsWith('+identity')), honors.out);
  const holds = await run1(ports.idHolds, true);
  assert.ok(!holds.out.includes('LOOPBACK-OPEN'), holds.out);
  const both = await run1(ports.idHolds, false);
  const n1 = Number(holds.out.match(new RegExp(`LOOPBACK-CHECKED 127\\.0\\.0\\.1 ${ports.idHolds} (\\d+)`))[1]);
  const n2 = Number(both.out.match(new RegExp(`LOOPBACK-CHECKED 127\\.0\\.0\\.1 ${ports.idHolds} (\\d+)`))[1]);
  assert.equal(n2, 2 * n1, `identity-only runs one pass (${n1}) of the two (${n2})`);
  // A port without an identity entry is not probed at all by the identity-only pass.
  const none = await ps(`Test-LoopbackPorts -Apps (Apps @(${ports.good})) -Ports @(${ports.good}) -Listeners @() -LocalIPv4 @() -LocalIPv6 @() -Always @('127.0.0.1') -ServeStatusJson '{}' -TimeoutMs 1500 -IdentityOnly`);
  assert.ok(!none.out.includes('LOOPBACK-CHECKED') && !none.out.includes('LOOPBACK-OPEN'), none.out);
  for (const o of [honors.out, holds.out]) assert.ok(!o.includes(VALUE));
});

test('B2 (#56): the full list is admin-only: protected DACL, no inherited read; a principal with the folder read cannot open it', { skip: winOnly, timeout: 60000 }, async () => {
  const d = mkdtempSync(join(tmpdir(), 'lb-acl-'));
  try {
    const r = await ps(`
# Stand-in for the worker: Anonymous (S-1-5-7) gets inherited read on the folder, as the worker does on C:\\ProgramData\\MuseOps\\<PC>.
$w = 'S-1-5-7'
$da = Get-Acl -LiteralPath $env:D
$da.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule((New-Object Security.Principal.SecurityIdentifier $w), 'ReadAndExecute', 'ContainerInherit, ObjectInherit', 'None', 'Allow')))
Set-Acl -LiteralPath $env:D -AclObject $da
$me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$sids = @('S-1-5-32-544', 'S-1-5-18', $me)   # the test keeps itself (not elevated); production: Administrators + SYSTEM only
$plain = Join-Path $env:D 'plain.json'; [IO.File]::WriteAllText($plain, '{}')
"CONTROL authz=$(Get-AuthzAccess $plain $w 'Read') problems=$(@(Get-OwnerOnlyAclProblems $plain $sids).Count)"
$f = Join-Path $env:D 'loopback-allowlist.json'
Write-OwnerOnlyFile $f ([Text.Encoding]::UTF8.GetBytes('{"secret":"x"}')) $sids
"NEW strict=$(Get-EffectiveAccessStrict $f $w (@($TrustedSidsBase) + $me) 'Read') problems=$(@(Get-OwnerOnlyAclProblems $f $sids).Count) protected=$((Get-Acl -LiteralPath $f).AreAccessRulesProtected)"
"ACES $(@((Get-Acl -LiteralPath $f).GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | ForEach-Object { $_.IdentityReference.Value } | Sort-Object) -join ',')"
# Overwriting a file that was readable (an older install) also ends admin-only, with the new bytes.
Write-OwnerOnlyFile $plain ([Text.Encoding]::UTF8.GetBytes('{"n":2}')) $sids
"OVER strict=$(Get-EffectiveAccessStrict $plain $w (@($TrustedSidsBase) + $me) 'Read') text=$([IO.File]::ReadAllText($plain))"
`, { D: d });
    assert.equal(r.status, 0, r.err);
    const t = r.out.split(/\r?\n/).filter(Boolean);
    assert.ok(t.some((l) => /^CONTROL authz=OPEN problems=[1-9]/.test(l)), `the control file must be readable by the stand-in:\n${r.out}`);
    assert.ok(t.includes('NEW strict=DENIED problems=0 protected=True'), r.out);
    const aces = t.find((l) => l.startsWith('ACES ')).slice(5).split(',');
    assert.ok(!aces.includes('S-1-5-7') && aces.includes('S-1-5-32-544') && aces.includes('S-1-5-18'), r.out);
    assert.ok(t.includes('OVER strict=DENIED text={"n":2}'), r.out);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('B2 (#56) wiring: the worker never opens the full list; it is written admin-only, checked, probed, and its identity pass is owner-side', () => {
  const pr = readFileSync(join(here, '..', 'identity-proof.ps1'), 'utf8');
  assert.doesNotMatch(pr, /Read-LoopbackConfig|Read-LoopbackAllowlist/, 'identity-proof.ps1 (runs as the worker) reads the full list');
  assert.doesNotMatch(pr, /Get-IdentityMap|-Identity /, 'the worker runs the forged-identity pass');
  assert.match(pr, /ConvertFrom-WorkerProbeConfig \$lbLines\[0\]\.Substring\(9\)/);
  assert.match(pr, /LOOPBACK-UNPROBED \* \* probe-config-lines=/);
  const ws = readFileSync(join(here, '..', 'worker-identity.ps1'), 'utf8');
  assert.doesNotMatch(ws, /WriteAllText\(\$liveAllow/);
  assert.match(ws, /Write-OwnerOnlyFile \$liveAllow \$allowBytes/);
  assert.match(ws, /Get-EffectiveAccessStrict \$liveAllow \$sid \$TrustedSidsBase 'Read'/);
  assert.match(ws, /@\("file\|\$liveAllow"\)/, 'the worker must try (and be DENIED) opening the full list');
  assert.match(ws, /\$workerCfg = ConvertTo-WorkerProbeConfig \$lcfg \$serveMap/);
  assert.match(ws, /@\("loopback\|\$workerCfg"\)/);
  assert.match(ws, /-Identity \$idMap -Apps \(Get-AppMap \$lcfg\.Entries\) -Always \(@\(\$LoopbackAlwaysAddresses\) \+ \$wslAddrs\) -IdentityOnly/);
  const is = readFileSync(join(here, '..', 'install-safe.ps1'), 'utf8');
  assert.match(is, /Write-ListFile \$dst \(\[IO\.File\]::ReadAllBytes\(\$snap\[\$name\]\.Path\)\)/);
  assert.match(is, /Write-ListFile \$dst \(\[IO\.File\]::ReadAllBytes\(\$b\.Copy\)\)/);
  assert.match(is, /'loopback-allowlist\.json'\) \{ Write-OwnerOnlyFile \$Dst \$Bytes \$ownerOnlySids \}/);
  assert.doesNotMatch(is, /WriteAllBytes\(\$dst,/, 'a list is written into the base folder without the owner-only path');
});
