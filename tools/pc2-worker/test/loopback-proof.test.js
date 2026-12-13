// Isolation proof, step 5 (owner decision 2026-12-12): the local service ports may accept TCP, but must not serve data
// without credentials. Real local HTTP servers on random ports; runs proof-lib.ps1's Test-LoopbackPorts for real.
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

// The PowerShell child must run asynchronously: the servers live in this process's event loop.
function ps(script) {
  return new Promise((resolve) => {
    const c = spawn(shell, ['-NoProfile', '-NonInteractive', '-Command', script], { env: { ...process.env, PROOF_LIB: lib } });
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
  srv.on('clientError', (e, sock) => sock.destroy());
  srv.on('connection', (sock) => sock.on('error', () => {}));
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => { ports[name] = srv.address().port; r(); }));
}
const http = (fn) => createServer(fn);

before(async () => {
  await listen('auth401', http((q, s) => { s.writeHead(401, { 'WWW-Authenticate': 'Basic realm="x"' }); s.end('Unauthorized'); }));
  await listen('auth403', http((q, s) => { s.writeHead(403); s.end('Forbidden'); }));
  await listen('open200', http((q, s) => { s.writeHead(200, { 'Content-Type': 'application/json' }); s.end(JSON.stringify({ rows: [SENTINEL] })); }));
  await listen('redirLogin', http((q, s) => { s.writeHead(302, { Location: '/login?next=%2F' }); s.end(); }));
  await listen('redirOther', http((q, s) => { s.writeHead(302, { Location: '/dashboard' }); s.end(); }));
  await listen('big401', http((q, s) => { s.writeHead(401); s.end('x'.repeat(5000)); }));
  await listen('marker401', http((q, s) => { s.writeHead(401); s.end('Sign in to see your resume'); }));
  await listen('apiLeak', http((q, s) => { if (q.url === '/api/export') { s.writeHead(200); s.end(SENTINEL); } else { s.writeHead(401); s.end('no'); } }));
  // The live apps: 307 to /login everywhere, /api/health 200 with a tiny status body.
  const live = (body) => http((q, s) => {
    if (q.url === '/api/health') { s.writeHead(200, { 'Content-Type': 'application/json' }); s.end(body); } else { s.writeHead(307, { Location: '/login' }); s.end(); }
  });
  await listen('liveApp', live('{"status":"ok","version":"1.9.2","db":"up"}'));
  await listen('healthBig', live(JSON.stringify({ status: 'ok', pad: 'x'.repeat(300) })));
  await listen('healthMarker', live('{"status":"ok","last_job":"x"}'));
  // A tiny 200 on '/' is still data served: the health exception is only for health paths.
  await listen('root200tiny', http((q, s) => { s.writeHead(200); s.end('ok'); }));
  await listen('server500', http((q, s) => { s.writeHead(500); s.end(SENTINEL); }));
  // Accepts the connection, never answers.
  await listen('hang', createTcpServer((sock) => { sockets.push(sock); sock.on('error', () => {}); }));
  // Answers with something that is not HTTP, then closes.
  await listen('notHttp', createTcpServer((sock) => { sock.on('error', () => {}); sock.end(`garbage ${SENTINEL}\r\n\r\n`); }));
  // A port that was open and is now closed.
  const tmp = createTcpServer();
  await new Promise((r) => tmp.listen(0, '127.0.0.1', r));
  ports.closed = tmp.address().port;
  await new Promise((r) => tmp.close(r));
});
after(() => { for (const k of sockets) k.destroy(); for (const s of servers) { s.closeAllConnections?.(); s.close(); } });

test('classifies each local service: auth-only passes, anything that serves or misbehaves fails', { skip, timeout: 120000 }, async () => {
  const order = ['auth401', 'auth403', 'open200', 'redirLogin', 'redirOther', 'big401', 'marker401', 'apiLeak', 'server500', 'hang', 'notHttp', 'closed', 'liveApp', 'healthBig', 'healthMarker', 'root200tiny'];
  const list = order.map((n) => ports[n]).join(',');
  const allPaths = ['/', '/api', '/api/export', '/api/health', '/health'];
  const r = await ps(`. $env:PROOF_LIB; Test-LoopbackPorts -Ports @(${list}) -Paths @('${allPaths.join("','")}') -TimeoutMs 2000`);
  assert.equal(r.status, 0, r.err);
  const lines = r.out.split(/\r?\n/).filter(Boolean);
  const of = (n) => lines.filter((l) => l.split(' ')[1] === String(ports[n]));

  // 401 / 403 / 302->login on every path: one LOOPBACK-AUTH per path, no OPEN.
  assert.deepEqual(of('auth401'), allPaths.map((p) => `LOOPBACK-AUTH ${ports.auth401} 401 ${p}`));
  assert.deepEqual(of('auth403'), allPaths.map((p) => `LOOPBACK-AUTH ${ports.auth403} 403 ${p}`));
  assert.deepEqual(of('redirLogin'), allPaths.map((p) => `LOOPBACK-AUTH ${ports.redirLogin} 302 ${p}`));

  // Everything else fails at its first non-auth answer.
  assert.deepEqual(of('open200'), [`LOOPBACK-OPEN ${ports.open200} 200 /`]);
  assert.deepEqual(of('redirOther'), [`LOOPBACK-OPEN ${ports.redirOther} 302 /`]);
  assert.deepEqual(of('big401'), [`LOOPBACK-OPEN ${ports.big401} 401 body>=4KB /`]);
  assert.deepEqual(of('marker401'), [`LOOPBACK-OPEN ${ports.marker401} 401 body-marker /`]);
  assert.deepEqual(of('apiLeak'), [
    `LOOPBACK-AUTH ${ports.apiLeak} 401 /`, `LOOPBACK-AUTH ${ports.apiLeak} 401 /api`, `LOOPBACK-OPEN ${ports.apiLeak} 200 /api/export`,
  ]);
  assert.deepEqual(of('server500'), [`LOOPBACK-OPEN ${ports.server500} 500 /`]);
  assert.equal(of('hang').length, 1);
  assert.match(of('hang')[0], new RegExp(`^LOOPBACK-OPEN ${ports.hang} \\S+ /$`));
  assert.equal(of('notHttp').length, 1);
  assert.match(of('notHttp')[0], new RegExp(`^LOOPBACK-OPEN ${ports.notHttp} \\S+ /$`));
  // Health: a tiny status body on a health path is LOOPBACK-HEALTH; big or marked bodies, or a 200 on '/', fail.
  assert.deepEqual(of('liveApp'), [
    `LOOPBACK-AUTH ${ports.liveApp} 307 /`, `LOOPBACK-AUTH ${ports.liveApp} 307 /api`, `LOOPBACK-AUTH ${ports.liveApp} 307 /api/export`,
    `LOOPBACK-HEALTH ${ports.liveApp} 200 /api/health`, `LOOPBACK-AUTH ${ports.liveApp} 307 /health`,
  ]);
  assert.equal(of('healthBig').at(-1), `LOOPBACK-OPEN ${ports.healthBig} 200 health-body>=200B /api/health`);
  assert.equal(of('healthMarker').at(-1), `LOOPBACK-OPEN ${ports.healthMarker} 200 body-marker /api/health`);
  assert.deepEqual(of('root200tiny'), [`LOOPBACK-OPEN ${ports.root200tiny} 200 /`]);
  // Closed port: nothing at all (as before).
  assert.deepEqual(of('closed'), []);

  // Response bodies are never printed.
  assert.ok(!r.out.includes(SENTINEL), 'a response body reached the proof output');
  assert.ok(!r.out.includes('resume'), 'a response body reached the proof output');
});

test('default ports stay 3010 and 3020; identity-proof.ps1 uses them unless -LoopbackPortList is given', { skip }, async () => {
  const r = await ps(`. $env:PROOF_LIB; ($LoopbackPorts -join ','); ($LoopbackPaths -join ','); ($LoopbackHealthPaths -join ',')`);
  const [portsLine, pathsLine, healthLine] = r.out.trim().split(/\r?\n/);
  assert.equal(portsLine, '3010,3020');
  const paths = pathsLine.split(',');
  assert.equal(paths[0], '/');
  for (const p of ['/api/export', '/api/pdf', '/api/jobs/1', '/api/downloads/1', '/api/mcp']) assert.ok(paths.includes(p), `default paths miss ${p}`);
  assert.equal(healthLine, '/api/health,/health');
  const proof = readFileSync(join(here, '..', 'identity-proof.ps1'), 'utf8');
  assert.match(proof, /\[int\[\]\]\$LoopbackPortList/);
  assert.match(proof, /Test-LoopbackPorts -Ports \$ports/);
  assert.doesNotMatch(proof, /foreach \(\$port in 3010, 3020\)/);
});

test('worker-identity.ps1: LOOPBACK-OPEN fails the proof, LOOPBACK-AUTH does not', () => {
  const src = readFileSync(join(here, '..', 'worker-identity.ps1'), 'utf8');
  const m = src.match(/\$bad = @\(\$open\) \+ @\(\$lines \| Where-Object \{ \$_ -match '([^']+)' \}\)/);
  assert.ok(m, 'failure regex not found in worker-identity.ps1');
  const bad = new RegExp(m[1], 'i'); // PowerShell -match is case-insensitive
  assert.ok(bad.test('LOOPBACK-OPEN 3010 200 /'));
  assert.ok(bad.test('LOOPBACK-OPEN 3020 Timeout /'));
  assert.ok(!bad.test('LOOPBACK-AUTH 3010 401 /'));
  assert.ok(!bad.test('LOOPBACK-AUTH 3020 302 /api'));
  assert.ok(!bad.test('LOOPBACK-HEALTH 3010 200 /api/health'));
});
