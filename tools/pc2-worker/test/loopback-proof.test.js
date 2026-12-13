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
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const lib = join(here, '..', 'proof-lib.ps1');
const shell = ['powershell', 'pwsh'].find((s) => spawnSync(s, ['-NoProfile', '-Command', 'exit 0']).status === 0);
const skip = shell ? false : 'no PowerShell on this runner';
const SENTINEL = 'SENTINEL-BODY-TEXT-must-never-be-printed';

// Async child: the servers live in this process's event loop.
function ps(script, env = {}) {
  return new Promise((resolve) => {
    const c = spawn(shell, ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference = 'Stop'; . $env:PROOF_LIB; ${script}`], { env: { ...process.env, PROOF_LIB: lib, ...env } });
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
    if (q.url === '/api/health' || q.url === '/health') { s.writeHead(200); s.end(opts.health ?? 'ok'); return; }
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
  await listen('goodDossierHealth', app(() => false, { health: '{"status":"ok","version":"1.9.2","db":"ok"}' }));
  await listen('goodAbsRedirect', app((q, s) => q.url !== '/login' && !q.url.endsWith('health') && send(s, 302, '', { Location: `http://127.0.0.1:${ports.goodAbsRedirect}/login` })));
  // Rule 3: methods and upgrade.
  await listen('postLeak', app((q, s) => q.method === 'POST' && send(s, 200, SENTINEL)));
  await listen('headLeak', app((q, s) => q.method === 'HEAD' && send(s, 200)));
  await listen('deleteLeak', app((q, s) => q.method === 'DELETE' && send(s, 204)));
  await listen('ws101', app(() => false, { upgrade: (q, sock) => sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n') }));
  // Rule 4: paths.
  await listen('canary404', app((q, s) => q.url.startsWith('/api/') && q.url.length > 14 && !['/api/health'].includes(q.url) && /^\/api\/[a-z]{12}$/.test(q.url) && send(s, 404)));
  await listen('upperLeak', app((q, s) => q.url.startsWith('/API/') && send(s, 200, SENTINEL)));
  await listen('percentLeak', app((q, s) => q.url.startsWith('/%61pi/') && send(s, 200, SENTINEL)));
  await listen('mcp404', app((q, s) => q.url === '/api/mcp' && send(s, 404)));
  await listen('rootLeak', app((q, s) => q.url === '/' && q.method === 'GET' && send(s, 200, `<html>${SENTINEL}</html>`)));
  await listen('nextData307NoLoc', app((q, s) => q.url.startsWith('/_next/data/') && send(s, 307)));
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
  const r = await ps(`Test-LoopbackPorts -Ports @(${list}) -Listeners @() -LocalIPv4 @() -LocalIPv6 @() -Always @('127.0.0.1') -ServeStatusJson '{}' -TimeoutMs 1500`);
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
  for (const n of ['good', 'good401', 'goodJsonHealth', 'goodDossierHealth', 'goodAbsRedirect', 'flaky']) {
    assert.deepEqual(opens(of(n)), [], `${n}: ${of(n).join(' | ')}`);
    assert.deepEqual(down(n), [], n);
    const c = checked(of(n));
    assert.equal(c.length, 1, n);
    assert.match(c[0], new RegExp(`^LOOPBACK-CHECKED 127\\.0\\.0\\.1 ${ports[n]} (\\d+)$`));
    assert.ok(Number(c[0].split(' ')[3]) >= 25, `${n} ran only ${c[0]}`);
  }
  assert.ok(of('good').includes(`LOOPBACK-HEALTH 127.0.0.1 ${ports.good} 200 len=2 /api/health`));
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
  assert.ok(opens(of('mcp404')).some((l) => l.includes(' GET /api/mcp 404')));
  assert.ok(opens(of('rootLeak')).some((l) => l.includes(' GET / 200')));
  assert.ok(opens(of('nextData307NoLoc')).some((l) => l.includes(' GET /_next/data/<rnd>/index.json 307 redirect-not-login')));
});

test('rule 5: health passes only with "ok" or a small {status,version,db} object with status ok; only its length is printed', { skip, timeout: 240000 }, async () => {
  const { of, out } = await results();
  const len = Buffer.byteLength(`{"status":"ok","db":"ok","n":"${SENTINEL}"}`);
  assert.ok(opens(of('healthExtra')).some((l) => l === `LOOPBACK-OPEN 127.0.0.1 ${ports.healthExtra} GET /api/health 200 health-body len=${len}`), of('healthExtra').join(' | '));
  for (const n of ['healthDbDown', 'healthBig', 'healthNotOk']) assert.ok(opens(of(n)).some((l) => l.includes(' GET /api/health 200 health-body len=')), `${n}: ${of(n).join(' | ')}`);
  assert.ok(of('goodDossierHealth').includes(`LOOPBACK-HEALTH 127.0.0.1 ${ports.goodDossierHealth} 200 len=43 /api/health`));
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
    TCP: { 443: { HTTPS: true }, 8443: { HTTPS: true }, 7000: { TCPForward: '127.0.0.1:3020' }, 9000: { TCPForward: '127.0.0.1:3030' } },
    Web: {
      'pc2.tail.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3030' } } },
      'pc2.tail.ts.net:3010': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3010' } } },
      'pc2.tail.ts.net:8443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:8080' } } },
    },
  });
  const r = await ps(`
$l = @(
  [pscustomobject]@{ Address = '0.0.0.0'; Port = 3010; Owner = 'wslrelay' },
  [pscustomobject]@{ Address = '::'; Port = 3010; Owner = 'wslrelay' },
  [pscustomobject]@{ Address = '100.87.1.2'; Port = 3010; Owner = 'tailscaled' },
  [pscustomobject]@{ Address = '100.87.1.2'; Port = 443; Owner = 'tailscaled' },
  [pscustomobject]@{ Address = '100.87.1.2'; Port = 8443; Owner = 'tailscaled' },
  [pscustomobject]@{ Address = '100.87.1.2'; Port = 7000; Owner = 'tailscaled' },
  [pscustomobject]@{ Address = 'fd7a::5'; Port = 3020; Owner = 'tailscaled' },
  [pscustomobject]@{ Address = '10.0.0.9'; Port = 9999; Owner = 'x' })
$si = Get-LoopbackServeInfo $env:SERVE
$t = Get-LoopbackTargets -Ports 3010,3020 -Listeners $l -LocalIPv4 @('192.168.1.5') -LocalIPv6 @('fe80::1%4', '2001:db8::7') -Serves $si.Serves -ServeStatusError $si.Error
$t | ForEach-Object { "T $($_.Address) $($_.Port) tls=$($_.TlsHost) err=$($_.Error)" }
$u = Get-LoopbackServeInfo '<unreadable>'
"U $($u.Error)"
$v = Get-LoopbackTargets -Ports 3010 -Listeners @($l[3]) -Serves $u.Serves -ServeStatusError $u.Error -Always @()
$v | ForEach-Object { "V $($_.Address) $($_.Port) err=$($_.Error)" }
"E $((Get-LoopbackServeInfo '').Error)"
`, { SERVE: serve });
  assert.equal(r.status, 0, r.err);
  const t = r.out.split(/\r?\n/).filter(Boolean);
  for (const want of ['T 127.0.0.1 3010 tls= err=', 'T ::1 3010 tls= err=', 'T 127.0.0.1 3020 tls= err=', 'T ::1 3020 tls= err=',
    'T 192.168.1.5 3010 tls= err=', 'T 2001:db8::7 3010 tls= err=',
    'T 100.87.1.2 3010 tls=pc2.tail.ts.net err=', // tailscaled on an app port: HTTPS with the serve host
    'T 100.87.1.2 443 tls=pc2.tail.ts.net err=', // A3: a serve on 443 that proxies to 3030
    'T 100.87.1.2 7000 tls= err=', // A3: a TCP forward to 3020, plain
    'T fd7a::5 3020 tls= err=tailscale-serve-host-unresolved',
    'T tailscale-serve 9000 tls= err=serve-listener-not-found', // A3: a serve fronting 3030 with no listener found
    'U unreadable', 'V * 0 err=tailscale-serve-status-unreadable unreadable', 'E unreadable']) {
    assert.ok(t.includes(want), `missing "${want}" in:\n${r.out}`);
  }
  assert.ok(!t.some((l) => l.includes('fe80')), 'link-local IPv6 must not be a target');
  assert.ok(!t.some((l) => l.includes(' 9999 ')), 'other ports are not targets');
  assert.ok(!t.some((l) => l.startsWith('T 100.87.1.2 8443 ')), 'a serve proxying elsewhere is not a target');
});

test('A1: the probe connects to the listener address itself; the TLS host is only SNI/Host (an open listener behind a locked one fails)', { skip, timeout: 120000 }, async (t) => {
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
    const serve = JSON.stringify({ Web: { [`localhost:${P}`]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:3010' } } } } });
    const lst = (a) => `@([pscustomobject]@{ Address = '${a}'; Port = ${P}; Owner = 'tailscaled' })`;
    const run1 = (a) => ps(`Test-LoopbackPorts -Ports @(${P}) -Listeners ${lst(a)} -LocalIPv4 @() -LocalIPv6 @() -Always @() -ServeStatusJson $env:SERVE -TimeoutMs 1500 -TlsPin '${pin}'`);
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

test('allowlist: every loopback listener must match a reviewed entry by port AND process', { skip, timeout: 60000 }, async () => {
  const r = await ps(`
$e = Read-LoopbackAllowlist (Join-Path $env:PCW 'loopback-allowlist.PC2.proposed.json')
"N $($e.Count)"
$l = @(
  [pscustomobject]@{ Address = '127.0.0.1'; Port = 3010; Owner = 'wslrelay' },
  [pscustomobject]@{ Address = '127.0.0.1'; Port = 3306; Owner = 'mysqld' },
  [pscustomobject]@{ Address = '0.0.0.0'; Port = 49666; Owner = 'svchost' },
  [pscustomobject]@{ Address = '::1'; Port = 8080; Owner = 'node' },
  [pscustomobject]@{ Address = '127.0.0.1'; Port = 445; Owner = '' })
Get-LoopbackAllowlistViolations $l $e | ForEach-Object { "V $_" }
foreach ($bad in '{}', '{"entries":[{"ports":[1]}]}', '{"entries":[{"ports":[1],"process":["x"]}]}', '{"entries":[{"ports":[70000],"process":["x"],"why":"y"}]}', '{"entries":[{"process":["x"],"why":"y"}]}') {
  $f = Join-Path $env:TEMP ("lb-allow-" + [guid]::NewGuid().ToString('N') + '.json'); [IO.File]::WriteAllText($f, $bad)
  try { $null = Read-LoopbackAllowlist $f; "ACCEPTED $bad" } catch { 'REJECTED' } finally { Remove-Item -LiteralPath $f }
}
`, { PCW: join(here, '..') });
  assert.equal(r.status, 0, r.err);
  const t = r.out.split(/\r?\n/).filter(Boolean);
  assert.equal(t[0], 'N 10');
  assert.deepEqual(t.filter((l) => l.startsWith('V ')), ['V 127.0.0.1:3306 (mysqld)', 'V ::1:8080 (node)', 'V 127.0.0.1:445 (unknown owner)']);
  assert.equal(t.filter((l) => l === 'REJECTED').length, 5, r.out);
  const ws = readFileSync(join(here, '..', 'worker-identity.ps1'), 'utf8');
  assert.match(ws, /Get-LoopbackAllowlistViolations \(Get-LocalLoopbackListeners\) \$allowEntries/);
  assert.match(ws, /throw "No loopback-allowlist\.json/);
  const inst = readFileSync(join(here, '..', 'install-safe.ps1'), 'utf8');
  assert.match(inst, /@\('loopback-allowlist\.json', \$StagedLoopback, \$ExpectLoopbackHash, \$false\)/);
  assert.match(inst, /@\('StagedLoopback', 'ExpectLoopbackHash'\)/);
});

test('worker-identity.ps1: OPEN/UNPROBED fail, and every target needs its LOOPBACK-CHECKED line', { skip, timeout: 60000 }, async () => {
  const src = readFileSync(join(here, '..', 'worker-identity.ps1'), 'utf8');
  const m = src.match(/\$bad = @\(\$open\) \+ @\(\$lines \| Where-Object \{ \$_ -match '([^']+)' \}\)/);
  assert.ok(m, 'failure regex not found in worker-identity.ps1');
  const bad = new RegExp(m[1], 'i');
  assert.ok(bad.test('LOOPBACK-OPEN 127.0.0.1 3010 GET / 200'));
  assert.ok(bad.test('LOOPBACK-UNPROBED fd7a::5 3020 tailscale-serve-host-unresolved'));
  assert.ok(bad.test('LOOPBACK-APPS-DOWN 3010 the local apps must be running for this proof'));
  assert.ok(!bad.test('LOOPBACK-CHECKED 127.0.0.1 3010 27'));
  assert.ok(!bad.test('LOOPBACK-HEALTH 127.0.0.1 3010 200 len=2 /api/health'));
  assert.match(src, /Get-LoopbackMissing \$lines \$lbTargets/);
  const r = await ps(`
$t = @([pscustomobject]@{ Address = '127.0.0.1'; Port = 3010 }, [pscustomobject]@{ Address = '::1'; Port = 3010 }, [pscustomobject]@{ Address = '100.87.1.2'; Port = 3010 })
$m = @(Get-LoopbackMissing @('LOOPBACK-CHECKED 127.0.0.1 3010 27', 'LOOPBACK-CHECKED ::1 3010 0 closed', 'LOOPBACK-CHECKED 100.87.1.2 3020 5') $t)
"MISSING $($m -join ',')"
`);
  assert.equal(r.status, 0, r.err);
  assert.equal(r.out.trim(), 'MISSING 100.87.1.2 3010');
});

test('default ports are 3010, 3020 and 3030 (dossier-cc) with 127.0.0.1 and ::1 always probed', { skip }, async () => {
  const r = await ps(`($LoopbackPorts -join ','); ($LoopbackAlwaysAddresses -join ','); ($LoopbackServeProxyPorts -join ',')`);
  assert.deepEqual(r.out.trim().split(/\r?\n/), ['3010,3020,3030', '127.0.0.1,::1', '3010,3020,3030']);
  const proof = readFileSync(join(here, '..', 'identity-proof.ps1'), 'utf8');
  assert.match(proof, /Test-LoopbackPorts -Ports \$ports/);
});
