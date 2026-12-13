// Isolation proof, step 5 (owner decision 2026-12-12; PC1 review of e806d70): every address bound to the local service
// ports may accept TCP, but must not serve anything without credentials. Real local servers on random ports; runs
// proof-lib.ps1's Test-LoopbackPorts for real. Each case below fails against e806d70's probe.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const lib = join(here, '..', 'proof-lib.ps1');
const shell = ['powershell', 'pwsh'].find((s) => spawnSync(s, ['-NoProfile', '-Command', 'exit 0']).status === 0);
const skip = shell ? false : 'no PowerShell on this runner';
const SENTINEL = 'SENTINEL-BODY-TEXT-must-never-be-printed';

// Async child: the servers live in this process's event loop.
function ps(script) {
  return new Promise((resolve) => {
    const c = spawn(shell, ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference = 'Stop'; . $env:PROOF_LIB; ${script}`], { env: { ...process.env, PROOF_LIB: lib } });
    let out = ''; let err = '';
    c.stdout.on('data', (d) => { out += d; });
    c.stderr.on('data', (d) => { err += d; });
    c.on('close', (status) => resolve({ status, out, err }));
  });
}

const servers = [];
const sockets = [];
const ports = {};
function listen(name, srv) {
  servers.push(srv);
  srv.on('connection', (sock) => { sockets.push(sock); sock.on('error', () => {}); });
  if (srv.on && srv instanceof Object) srv.on('clientError', (e, sock) => sock.destroy());
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => { ports[name] = srv.address().port; r(); }));
}

// A correct app: 307 to /login?next=... everywhere, /login 200, health "ok", websocket upgrade 401.
// `over(q, s)` returns true when it answered the request itself.
function app(over = () => false, opts = {}) {
  const srv = createServer((q, s) => {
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
  await listen('healthExtra', app(() => false, { health: `{"status":"ok","db":"up","n":"${SENTINEL}"}` }));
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
  const r = await ps(`Test-LoopbackPorts -Ports @(${list}) -Listeners @() -LocalIPv4 @() -LocalIPv6 @() -Always @('127.0.0.1') -ServeHost { param($p) $null } -TimeoutMs 1500`);
  assert.equal(r.status, 0, r.err);
  const lines = r.out.split(/\r?\n/).filter(Boolean);
  run = { out: r.out, of: (n) => lines.filter((l) => l.split(' ')[2] === String(ports[n])), lines };
  return run;
}
const opens = (ls) => ls.filter((l) => l.startsWith('LOOPBACK-OPEN '));
const checked = (ls) => ls.filter((l) => l.startsWith('LOOPBACK-CHECKED '));

test('a correctly locked app passes on every probe and prints one LOOPBACK-CHECKED line', { skip, timeout: 240000 }, async () => {
  const { of } = await results();
  for (const n of ['good', 'good401', 'goodJsonHealth', 'goodAbsRedirect', 'flaky']) {
    assert.deepEqual(opens(of(n)), [], `${n}: ${of(n).join(' | ')}`);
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

test('rule 5: health passes only with "ok" or {"status":"ok"}; otherwise only its length is printed', { skip, timeout: 240000 }, async () => {
  const { of, out } = await results();
  const len = Buffer.byteLength(`{"status":"ok","db":"up","n":"${SENTINEL}"}`);
  assert.ok(opens(of('healthExtra')).some((l) => l === `LOOPBACK-OPEN 127.0.0.1 ${ports.healthExtra} GET /api/health 200 health-body len=${len}`), of('healthExtra').join(' | '));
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

test('rule 1: listener expansion, IPv6 targets, and an unresolved tailscale serve listener is UNPROBED', { skip, timeout: 60000 }, async () => {
  const r = await ps(`
$l = @(
  [pscustomobject]@{ Address = '0.0.0.0'; Port = 3010; Owner = 'wslrelay' },
  [pscustomobject]@{ Address = '::'; Port = 3010; Owner = 'wslrelay' },
  [pscustomobject]@{ Address = '100.87.1.2'; Port = 3010; Owner = 'tailscaled' },
  [pscustomobject]@{ Address = 'fd7a::5'; Port = 3020; Owner = 'tailscaled' },
  [pscustomobject]@{ Address = '10.0.0.9'; Port = 9999; Owner = 'x' })
$t = Get-LoopbackTargets -Ports 3010,3020 -Listeners $l -LocalIPv4 @('192.168.1.5') -LocalIPv6 @('fe80::1%4', '2001:db8::7') -ServeHost { param($p) if ($p -eq 3010) { 'pc2.tail.ts.net' } }
$t | ForEach-Object { "T $($_.Address) $($_.Port) tls=$($_.TlsHost) err=$($_.Error)" }
Test-LoopbackPorts -Ports 3020 -Listeners @($l[3]) -LocalIPv4 @() -LocalIPv6 @() -Always @() -ServeHost { param($p) $null }
`);
  assert.equal(r.status, 0, r.err);
  const t = r.out.split(/\r?\n/).filter(Boolean);
  for (const want of ['T 127.0.0.1 3010 tls= err=', 'T ::1 3010 tls= err=', 'T 127.0.0.1 3020 tls= err=', 'T ::1 3020 tls= err=',
    'T 192.168.1.5 3010 tls= err=', 'T 2001:db8::7 3010 tls= err=', 'T 100.87.1.2 3010 tls=pc2.tail.ts.net err=',
    'T fd7a::5 3020 tls= err=tailscale-serve-host-unresolved', 'LOOPBACK-UNPROBED fd7a::5 3020 tailscale-serve-host-unresolved']) {
    assert.ok(t.includes(want), `missing "${want}" in:\n${r.out}`);
  }
  assert.ok(!t.some((l) => l.includes('fe80')), 'link-local IPv6 must not be a target');
  assert.ok(!t.some((l) => l.includes(' 9999 ')), 'other ports are not targets');
});

test('worker-identity.ps1: OPEN/UNPROBED fail, and every target needs its LOOPBACK-CHECKED line', { skip, timeout: 60000 }, async () => {
  const src = readFileSync(join(here, '..', 'worker-identity.ps1'), 'utf8');
  const m = src.match(/\$bad = @\(\$open\) \+ @\(\$lines \| Where-Object \{ \$_ -match '([^']+)' \}\)/);
  assert.ok(m, 'failure regex not found in worker-identity.ps1');
  const bad = new RegExp(m[1], 'i');
  assert.ok(bad.test('LOOPBACK-OPEN 127.0.0.1 3010 GET / 200'));
  assert.ok(bad.test('LOOPBACK-UNPROBED fd7a::5 3020 tailscale-serve-host-unresolved'));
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

test('default ports stay 3010 and 3020 with 127.0.0.1 and ::1 always probed', { skip }, async () => {
  const r = await ps(`($LoopbackPorts -join ','); ($LoopbackAlwaysAddresses -join ',')`);
  assert.deepEqual(r.out.trim().split(/\r?\n/), ['3010,3020', '127.0.0.1,::1']);
  const proof = readFileSync(join(here, '..', 'identity-proof.ps1'), 'utf8');
  assert.match(proof, /Test-LoopbackPorts -Ports \$ports/);
});
