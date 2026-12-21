// Isolation proof, 2026-12-14 (reviewer decision on the failed -Update):
//  A. The worker account cannot read `tailscale serve status`. The owner reads and checks it and hands the worker a serve
//     map in its reduced config (per tailnet address, IPv4 and IPv6: port -> target). The worker probes every address and
//     port in the map with its normal probe; a missing, empty or partial map while tailscaled listens fails.
//  B2. Default admin shares are reachable on Windows clients (their share permissions include INTERACTIVE). Such a share
//     passes only when every owner path of the proof, and the write folders, are DENIED through it on every host form.
// Addresses and paths below are placeholders (100.64.0.1, fd7a::1, C:\Users\owner, HOSTX); nothing private.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { readFileSync, mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const lib = join(here, '..', 'proof-lib.ps1');
const shell = ['powershell', 'pwsh'].find((s) => spawnSync(s, ['-NoProfile', '-Command', 'exit 0']).status === 0);
const skip = shell ? false : 'no PowerShell on this runner';
const winOnly = skip || (process.platform === 'win32' ? false : 'Windows only');

function ps(script, env = {}) {
  return new Promise((resolve) => {
    const apps = "function Apps([int[]]$p) { $m = @{}; foreach ($x in $p) { $m[$x] = @{ DataRoutes = @('/v1/things'); HealthPaths = @('/ping'); Markers = 'zebra-file' } }; $m }";
    const c = spawn(shell, ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference = 'Stop'; . $env:PROOF_LIB; ${apps}; ${script}`], { env: { ...process.env, PROOF_LIB: lib, ...env } });
    let out = ''; let err = '';
    c.stdout.on('data', (d) => { out += d; });
    c.stderr.on('data', (d) => { err += d; });
    c.on('close', (status) => resolve({ status, out, err, lines: out.split(/\r?\n/).filter(Boolean) }));
  });
}

// ---- A: tailnet ports from the owner's serve map ---------------------------------------------------------------------
const V4 = '100.64.0.1';
const V6 = 'fd7a::1';
// The live shape: tailscaled listens on both tailnet addresses, ports 3010 and 3030, each a TCP forward to 127.0.0.1:<same>.
// Plus a tailscaled listener on an unrelated port (its own peer port), which is not a target.
const LISTENERS = `@(
  [pscustomobject]@{ Address = '${V4}'; Port = 3010; Owner = 'tailscaled' }, [pscustomobject]@{ Address = '${V4}'; Port = 3030; Owner = 'tailscaled' },
  [pscustomobject]@{ Address = '${V6}'; Port = 3010; Owner = 'tailscaled' }, [pscustomobject]@{ Address = '${V6}'; Port = 3030; Owner = 'tailscaled' },
  [pscustomobject]@{ Address = '${V4}'; Port = 41641; Owner = 'tailscaled' })`;
const SERVE_STATUS = JSON.stringify({ TCP: { 3010: { TCPForward: '127.0.0.1:3010' }, 3030: { TCPForward: '127.0.0.1:3030' } } });
const entry = (address, port, target = `127.0.0.1:${port}`, extra = {}) => ({ address, port, target, tlsHost: '', ...extra });
const FULL = [entry(V4, 3010), entry(V4, 3030), entry(V6, 3010), entry(V6, 3030)];
const cfg = (serve, apps = [{ ports: [3010, 3030], loginStatus: [], dataRoutes: ['/v1/things'], healthPaths: [], bodyMarkers: 'zebra-file' }]) =>
  JSON.stringify(serve === undefined ? { v: 1, apps } : { v: 1, apps, serve });

// The worker's targets for a given reduced config (as identity-proof.ps1 calls it), one line per target.
async function workerTargets(json) {
  const r = await ps(`
$lc = ConvertFrom-WorkerProbeConfig $env:CFG
$t = Get-LoopbackTargets -Ports 3010,3030 -Listeners ${LISTENERS} -Always @() -UseServeMap -ServeMap $lc.ServeMap -ServeMapMissing:(-not $lc.ServeMapPresent)
$t | ForEach-Object { "T $($_.Address) $($_.Port) err=$($_.Error) via=$($_.Via) target=$($_.Target)" }
`, { CFG: json });
  assert.equal(r.status, 0, r.err);
  return r.lines;
}
const unprobed = (ls) => ls.filter((l) => !l.includes(' err= '));

test('A: a full serve map makes every tailnet address and port a target (IPv4 and IPv6), with no error', { skip, timeout: 60000 }, async () => {
  const t = await workerTargets(cfg(FULL));
  for (const a of [V4, V6]) for (const p of [3010, 3030]) assert.ok(t.includes(`T ${a} ${p} err= via=serve target=127.0.0.1:${p}`), `missing ${a} ${p}:\n${t.join('\n')}`);
  assert.deepEqual(unprobed(t), []);
  assert.ok(!t.some((l) => l.includes(' 41641 ')), 'an unrelated tailscaled port is not a target');
});

test('A: a missing, empty or partial map while tailscaled listens is UNPROBED (fails)', { skip, timeout: 60000 }, async () => {
  const missing = await workerTargets(cfg(undefined));
  assert.ok(missing.includes('T * 0 err=tailscale-serve-map-missing unreadable via= target='), missing.join('\n'));
  for (const a of [V4, V6]) for (const p of [3010, 3030]) assert.ok(missing.includes(`T ${a} ${p} err=tailscale-serve-map-missing via= target=`), missing.join('\n'));
  const empty = await workerTargets(cfg([]));
  assert.equal(unprobed(empty).length, 4, empty.join('\n'));
  // Partial: the IPv6 address left out, and the IPv4 3030 entry left out.
  const partial = await workerTargets(cfg([entry(V4, 3010), entry(V6, 3030)]));
  assert.deepEqual(unprobed(partial).sort(), [`T ${V4} 3030 err=tailscale-serve-map-missing via= target=`, `T ${V6} 3010 err=tailscale-serve-map-missing via= target=`].sort());
  // The failure regex of worker-identity.ps1 catches the line the worker prints for each.
  const src = readFileSync(join(here, '..', 'worker-identity.ps1'), 'utf8');
  const bad = new RegExp(src.match(/\$bad = @\(\$open\) \+ @\(\$lines \| Where-Object \{ \$_ -match '([^']+)' \}\)/)[1], 'i');
  assert.ok(bad.test(`LOOPBACK-UNPROBED ${V6} 3010 tailscale-serve-map-missing`));
  assert.ok(bad.test('LOOPBACK-UNPROBED * 0 tailscale-serve-map-missing unreadable'));
});

test('A: map entries are probed even when this account sees no listener for them', { skip, timeout: 60000 }, async () => {
  const r = await ps(`
$lc = ConvertFrom-WorkerProbeConfig $env:CFG
$t = Get-LoopbackTargets -Ports 3010 -Listeners @() -Always @() -UseServeMap -ServeMap $lc.ServeMap
$t | ForEach-Object { "T $($_.Address) $($_.Port) err=$($_.Error)" }
`, { CFG: cfg([entry(V4, 3010), entry(V6, 3010)]) });
  assert.equal(r.status, 0, r.err);
  assert.deepEqual(r.lines, [`T ${V4} 3010 err=`, `T ${V6} 3010 err=`]);
});

test('A: the owner builds the map from the serve status it read; a partial, wrong-target, extra or missing map is a problem', { skip, timeout: 60000 }, async () => {
  const r = await ps(`
$si = Get-LoopbackServeInfo $env:SERVE
$t = Get-LoopbackTargets -Ports 3010,3030 -Listeners ${LISTENERS} -Serves $si.Serves -ServeStatusError $si.Error -Always @('127.0.0.1', '::1')
$m = Get-WorkerServeMap $t
"OK $($m.Ok) $(@($m.Entries).Count)"
$line = ConvertTo-WorkerProbeConfig ([pscustomobject]@{ Entries = @([pscustomobject]@{ AuthProbe = $true; Ports = @(3010, 3030); LoginStatus = @(); DataRoutes = @('/v1/things'); HealthPaths = @(); Markers = 'zebra-file' }) }) $m
"J $line"
$b = ConvertFrom-WorkerProbeConfig $line
"FULL $(@(Get-ServeMapProblems $b.ServeMap $t $b.ServeMapPresent).Count)"
foreach ($k in 'partial', 'wrong', 'extra', 'tls') {
  $c = ConvertFrom-WorkerProbeConfig ([Environment]::GetEnvironmentVariable("CFG_$k"))
  "$k $(@(Get-ServeMapProblems $c.ServeMap $t $c.ServeMapPresent) -join ' | ')"
}
$none = ConvertFrom-WorkerProbeConfig $env:CFG_none
"none $(@(Get-ServeMapProblems $none.ServeMap $t $none.ServeMapPresent) -join ' | ')"
# The owner could not read the serve status: no map is handed over, and that is a problem by itself.
$u = Get-LoopbackServeInfo '<unreadable>'
$tu = Get-LoopbackTargets -Ports 3010,3030 -Listeners ${LISTENERS} -Serves $u.Serves -ServeStatusError $u.Error -Always @()
$mu = Get-WorkerServeMap $tu
"U $($mu.Ok) $((ConvertTo-WorkerProbeConfig ([pscustomobject]@{ Entries = @() }) $mu))"
"UP $(@(Get-ServeMapProblems @() $tu $false) -join ' | ')"
`, {
    SERVE: SERVE_STATUS,
    CFG_partial: cfg([entry(V4, 3010), entry(V4, 3030), entry(V6, 3010)]),
    CFG_wrong: cfg([entry(V4, 3010), entry(V4, 3030, '127.0.0.1:3010'), entry(V6, 3010), entry(V6, 3030)]),
    CFG_extra: cfg([...FULL, entry('100.64.0.2', 3010)]),
    CFG_tls: cfg([entry(V4, 3010, '127.0.0.1:3010', { tlsHost: 'host.example.ts.net' }), entry(V4, 3030), entry(V6, 3010), entry(V6, 3030)]),
    CFG_none: cfg(undefined),
  });
  assert.equal(r.status, 0, r.err);
  const t = r.lines;
  assert.ok(t.includes('OK True 4'), r.out);
  const json = JSON.parse(t.find((l) => l.startsWith('J ')).slice(2));
  assert.deepEqual(json.serve.map((e) => `${e.address} ${e.port} ${e.target}`).sort(), FULL.map((e) => `${e.address} ${e.port} ${e.target}`).sort());
  for (const e of json.serve) assert.deepEqual(Object.keys(e).sort(), ['address', 'port', 'target', 'tlsHost']);
  assert.ok(t.includes('FULL 0'), r.out);
  assert.ok(t.includes(`partial serve map lacks ${V6} 3030`), r.out);
  assert.ok(t.includes(`wrong serve map target wrong for ${V4} 3030`), r.out);
  assert.ok(t.includes('extra serve map has an extra entry 100.64.0.2 3010'), r.out);
  assert.ok(t.includes(`tls serve map TLS host wrong for ${V4} 3010`), r.out);
  assert.ok(t.includes('none the worker config has no serve map'), r.out);
  const u = t.find((l) => l.startsWith('U '));
  assert.ok(u.startsWith('U False ') && !u.includes('serve'), `an unreadable serve status must leave the map out: ${u}`);
  assert.ok(t.find((l) => l.startsWith('UP ')).includes('the owner could not read the tailscale serve status'), r.out);
});

test('A: the worker refuses a serve map with fields or values it must not get; errors never echo the value', { skip, timeout: 60000 }, async () => {
  const MARK = 'MARKER-SECRET-456';
  const bad = [
    { v: 1, apps: [], serve: FULL, tailscale: MARK }, // unknown top-level field
    { v: 1, apps: [], serve: [entry(V4, 3010, '127.0.0.1:3010', { identityValue: MARK })] }, // unknown entry field
    { v: 1, apps: [], serve: [entry(MARK, 3010)] }, // not an IP
    { v: 1, apps: [], serve: [entry('3010', 3010)] }, // a bare number is not an IP here
    { v: 1, apps: [], serve: [entry('0.0.0.0', 3010)] }, // wildcard
    { v: 1, apps: [], serve: [entry(V4, '3010')] }, // port as text
    { v: 1, apps: [], serve: [entry(V4, 70000)] }, // port out of range
    { v: 1, apps: [], serve: [entry(V4, 3010, `10.0.0.5:3010`)] }, // target not local
    { v: 1, apps: [], serve: [entry(V4, 3010, `127.0.0.1:${MARK}`)] }, // target port not a number
    { v: 1, apps: [], serve: [entry(V4, 3010, '127.0.0.1:3010', { tlsHost: `${MARK} x` })] }, // tlsHost not a host name
    { v: 1, apps: [], serve: [entry(V4, 3010), entry(V4, 3010)] }, // twice
    { v: 1, apps: [], serve: { [V4]: 3010 } }, // not a list
    { v: 1, apps: [], serve: null },
  ];
  const env = {}; bad.forEach((b, i) => { env[`B${i}`] = JSON.stringify(b); });
  const r = await ps(`
foreach ($i in 0..${bad.length - 1}) { try { $null = ConvertFrom-WorkerProbeConfig ([Environment]::GetEnvironmentVariable("B$i")); "ACCEPTED $i" } catch { "REJECTED $i $($_.Exception.Message)" } }
$ok = ConvertFrom-WorkerProbeConfig $env:GOOD
"GOOD $($ok.ServeMapPresent) $(@($ok.ServeMap | ForEach-Object { "$($_.Address)/$($_.Port)/$($_.ProxyPort)/$($_.TlsHost)" }) -join ',')"
$old = ConvertFrom-WorkerProbeConfig '{"v":1,"apps":[]}'
"OLD $($old.ServeMapPresent) $(@($old.ServeMap).Count)"
`, { ...env, GOOD: cfg([entry(V4, 443, '127.0.0.1:3010', { tlsHost: 'host.example.ts.net' }), entry('FD7A:0:0::1', 3030)]) });
  assert.equal(r.status, 0, r.err);
  assert.equal(r.lines.filter((l) => l.startsWith('REJECTED ')).length, bad.length, r.out);
  assert.ok(r.lines.includes(`GOOD True ${V4}/443/3010/host.example.ts.net,${V6}/3030/3030/`), r.out);
  assert.ok(r.lines.includes('OLD False 0'), r.out);
  assert.ok(!r.out.includes(MARK) && !r.err.includes(MARK), `a refused value reached the output:\n${r.out}${r.err}`);
});

// Real local servers stand in for the tailnet addresses: the worker's probe runs for real on every map entry.
const servers = [];
const ports = {};
before(async () => {
  const mk = (h) => createServer(h);
  const locked = mk((q, s) => {
    if (q.url === '/login') { s.writeHead(200); s.end('<form>sign in</form>'); return; }
    if (q.url === '/ping') { s.writeHead(200); s.end('ok'); return; }
    s.writeHead(307, { Location: '/login' }); s.end();
  });
  locked.on('upgrade', (q, sock) => { sock.on('error', () => {}); sock.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'); });
  const open = mk((q, s) => { s.writeHead(200); s.end('zebra-file'); });
  for (const [name, srv] of [['locked', locked], ['open', open]]) {
    servers.push(srv);
    srv.on('clientError', (e, sock) => sock.destroy());
    // '::' with dual stack: the same port answers on 127.0.0.1 and ::1 (the stand-ins for the IPv4 and IPv6 tailnet address).
    await new Promise((r, j) => { srv.once('error', j); srv.listen({ port: 0, host: '::', ipv6Only: false }, () => { ports[name] = srv.address().port; r(); }); });
  }
});
after(() => { for (const s of servers) { s.closeAllConnections?.(); s.close(); } });

test('A: with a full map the worker probes every address and port in it (IPv4 and IPv6) and never reads tailscale', { skip: winOnly, timeout: 240000 }, async () => {
  const P = ports.locked; const O = ports.open;
  const map = [entry('127.0.0.1', P), entry('::1', P), entry('127.0.0.1', O), entry('::1', O)];
  const r = await ps(`
function Get-TailscaleServeStatusJson { 'READ-TAILSCALE' }
$lc = ConvertFrom-WorkerProbeConfig $env:CFG
Test-LoopbackPorts -Ports @(${P}, ${O}) -Apps (Apps @(${P}, ${O})) -Listeners @() -LocalIPv4 @() -LocalIPv6 @() -Always @() -TimeoutMs 1500 -UseServeMap -ServeMap $lc.ServeMap -ServeMapMissing:(-not $lc.ServeMapPresent)
`, { CFG: cfg(map, [{ ports: [P, O], loginStatus: [], dataRoutes: ['/v1/things'], healthPaths: ['/ping'], bodyMarkers: 'zebra-file' }]) });
  assert.equal(r.status, 0, r.err);
  for (const a of ['127.0.0.1', '::1']) {
    assert.ok(r.lines.some((l) => l.startsWith(`LOOPBACK-CHECKED ${a} ${P} `) && !l.endsWith(' 0 closed')), `${a} ${P} not probed:\n${r.out}`);
    assert.ok(r.lines.some((l) => l.startsWith(`LOOPBACK-OPEN ${a} ${O} GET / 200`)), `${a} ${O}: an open app behind the map must fail:\n${r.out}`);
  }
  assert.ok(!r.lines.some((l) => l.startsWith(`LOOPBACK-OPEN 127.0.0.1 ${P} `) || l.startsWith(`LOOPBACK-OPEN ::1 ${P} `)), r.out);
  assert.ok(!r.out.includes('READ-TAILSCALE'), 'the worker read the tailscale serve status');
  // A serve port that fronts an app port: the app's routes are used for the serve port (target port = the app).
  const fronted = await ps(`
$lc = ConvertFrom-WorkerProbeConfig $env:CFG
Test-LoopbackPorts -Ports @(3999) -Apps (Apps @(3999)) -Listeners @() -LocalIPv4 @() -LocalIPv6 @() -Always @() -TimeoutMs 1500 -UseServeMap -ServeMap $lc.ServeMap
`, { CFG: cfg([entry('127.0.0.1', P, '127.0.0.1:3999')]) });
  assert.ok(fronted.lines.some((l) => l.startsWith(`LOOPBACK-CHECKED 127.0.0.1 ${P} `)), fronted.out);
  // A wrong target that is not an app port, on a port that is not one either: UNPROBED (fails), never silently skipped.
  const wrong = await ps(`
$lc = ConvertFrom-WorkerProbeConfig $env:CFG
Test-LoopbackPorts -Ports @(3999) -Apps (Apps @(3999)) -Listeners @() -LocalIPv4 @() -LocalIPv6 @() -Always @() -TimeoutMs 1500 -UseServeMap -ServeMap $lc.ServeMap
`, { CFG: cfg([entry('127.0.0.1', P, '127.0.0.1:4999')]) });
  assert.ok(wrong.lines.includes(`LOOPBACK-UNPROBED 127.0.0.1 ${P} no-data-routes-or-markers`), wrong.out);
  // A TLS host that fails (plain HTTP behind it): the failure lines carry only the exception TYPE, never the host name.
  const tls = await ps(`
$lc = ConvertFrom-WorkerProbeConfig $env:CFG
Test-LoopbackPorts -Ports @(${P}) -Apps (Apps @(${P})) -Listeners @() -LocalIPv4 @() -LocalIPv6 @() -Always @() -TimeoutMs 1500 -Tries 1 -UseServeMap -ServeMap $lc.ServeMap
`, { CFG: cfg([entry('127.0.0.1', P, `127.0.0.1:${P}`, { tlsHost: 'tls-marker-host.example.ts.net' })]) });
  assert.equal(tls.status, 0, tls.err);
  assert.ok(tls.lines.some((l) => /^LOOPBACK-OPEN 127\.0\.0\.1 \d+ GET \/ ERROR \w+$/.test(l)), tls.out);
  assert.ok(!tls.out.includes('tls-marker-host') && !tls.err.includes('tls-marker-host'), `the TLS host reached a result line:\n${tls.out}`);
});

test('A wiring: the worker uses the map and never the serve status; the owner hands it over, checks it, and still needs every CHECKED line', () => {
  const pr = readFileSync(join(here, '..', 'identity-proof.ps1'), 'utf8');
  assert.match(pr, /-UseServeMap -ServeMap \$lc\.ServeMap -ServeMapMissing:\(-not \$lc\.ServeMapPresent\)/);
  assert.doesNotMatch(pr, /Get-TailscaleServeStatusJson|tailscale\.exe|& \$?tailscale/i, 'the worker reads the tailscale serve status');
  const ws = readFileSync(join(here, '..', 'worker-identity.ps1'), 'utf8');
  assert.match(ws, /\$serveMap = if \(\$null -ne \$lbTargets\) \{ Get-WorkerServeMap \$lbTargets \}/);
  assert.match(ws, /\$smArgs = @\{ Map = \$back\.ServeMap; Targets = \$lbTargets; MapPresent = \$back\.ServeMapPresent; TailscaleListeners = \$tsListeners; AppPorts = \$lbPorts \}/);
  assert.match(ws, /\$smArgs\.Serves = \$ownerServe\.Serves; \$smArgs\.ServeError = \$ownerServe\.Error/, 'the independent serve-status check is wired');
  assert.match(ws, /\$bad \+= @\(\$serveMapProblems\)/);
  assert.match(ws, /Get-LoopbackMissing \$lines \$lbTargets/);
  // The targets are listed BEFORE the proof input is built (the map comes from them).
  const at = ws.indexOf('$lbTargets = Get-LoopbackMachineTargets ');
  assert.ok(at > 0 && at < ws.indexOf('$proofInput = '), 'targets must be listed (plainly, no @()) before the proof input');
});

// Bug class "comma-return wrapped again by @()" (PR #75): a function that returns ,$array must never be called inside @().
const COMMA_FUNCS = ['Get-LoopbackMachineTargets', 'Get-LoopbackTargets', 'Get-LoopbackPlan', 'ConvertFrom-TailscaleServeStatus', 'Read-LoopbackAllowlist', 'Compare-TreeHashes'];
test('bug class: no comma-return function is wrapped in @() anywhere in tools/pc2-worker', async () => {
  const { readdirSync: ls } = await import('node:fs');
  const dir = join(here, '..');
  const lib = readFileSync(join(dir, 'proof-lib.ps1'), 'utf8');
  // The list above is complete: every function in proof-lib.ps1 with a "return ," is in it.
  const found = lib.split(/^(?=function )/m).filter((c) => /^function [\w-]+/.test(c) && /return ,/.test(c)).map((c) => c.match(/^function ([\w-]+)/)[1]);
  for (const f of found) assert.ok(COMMA_FUNCS.includes(f), `${f} returns ,$array but is not in COMMA_FUNCS`);
  for (const f of ls(dir).filter((n) => n.endsWith('.ps1'))) {
    const src = readFileSync(join(dir, f), 'utf8');
    for (const fn of COMMA_FUNCS) assert.doesNotMatch(src, new RegExp(`@\\(\\s*\\(?\\s*${fn}\\b`), `${f} wraps ${fn} in @()`);
  }
});

// The wrap error looks different for 0, 1 and 2 listeners (@() of ,@() / of a 1-element / of a 2-element array).
test('A real chain with 0, 1 and 2 tailnet listeners: N targets, a full map, no problem; the @() wrap is caught each time', { skip, timeout: 60000 }, async () => {
  const one = `[pscustomobject]@{ Address = '${V4}'; Port = 3010; Owner = 'tailscaled' }`;
  const two = `${one}, [pscustomobject]@{ Address = '${V6}'; Port = 3010; Owner = 'tailscaled' }`;
  const serve = JSON.stringify({ TCP: { 3010: { TCPForward: '127.0.0.1:3010' } } });
  for (const [n, lst, json] of [[0, '', '{}'], [1, one, serve], [2, two, serve]]) {
    const r = await ps(`
$l = @(${lst})
$t = Get-LoopbackMachineTargets -Ports 3010 -Always @() -Listeners $l -LocalIPv4 @() -LocalIPv6 @() -ServeStatusJson $env:SERVE
"N $(@($t).Count) $(@($t | Where-Object { $_ -isnot [array] -and $_.PSObject.Properties.Name -contains 'Address' }).Count)"
$m = Get-WorkerServeMap $t
$line = ConvertTo-WorkerProbeConfig ([pscustomobject]@{ Entries = @([pscustomobject]@{ AuthProbe = $true; Ports = @(3010); LoginStatus = @(); DataRoutes = @('/v1/things'); HealthPaths = @(); Markers = 'zebra-file' }) }) $m
$b = ConvertFrom-WorkerProbeConfig $line
"M $($m.Ok) $(@($b.ServeMap).Count)"
$ts = @($l | Where-Object { $_ -and $_.Owner -eq 'tailscaled' })
"P $(@(Get-ServeMapProblems -Map $b.ServeMap -Targets $t -MapPresent $b.ServeMapPresent -Serves (Get-LoopbackServeInfo $env:SERVE).Serves -TailscaleListeners $ts -AppPorts 3010) -join ' | ')"
$w = @(Get-LoopbackMachineTargets -Ports 3010 -Always @() -Listeners $l -LocalIPv4 @() -LocalIPv6 @() -ServeStatusJson $env:SERVE)
$wm = Get-WorkerServeMap $w
"W $(@(Get-ServeMapProblems -Map @($wm.Entries | ForEach-Object { [pscustomobject]@{ Address = $_.address; Port = $_.port; Target = $_.target; TlsHost = $_.tlsHost } }) -Targets $w -Serves (Get-LoopbackServeInfo $env:SERVE).Serves -TailscaleListeners $ts -AppPorts 3010) -join ' | ')"
`, { SERVE: json });
    assert.equal(r.status, 0, `${n}: ${r.err}`);
    assert.ok(r.lines.includes(`N ${n} ${n}`), `${n} listeners:\n${r.out}`);
    assert.ok(r.lines.includes(`M True ${n}`), `${n} listeners:\n${r.out}`);
    assert.ok(r.lines.includes('P '), `${n} listeners:\n${r.out}`);
    // The wrapped list: always one bogus entry, flagged as malformed; with a serve, the empty map is flagged too.
    const w = r.lines.find((l) => l.startsWith('W ')) ?? '';
    assert.match(w, /target list is malformed \(entry 0/, `${n} listeners, wrapped:\n${r.out}`);
    if (n) assert.match(w, /the serve map is empty, but the serve status has 1 serve|serve map lacks/, `${n} listeners, wrapped:\n${r.out}`);
  }
});

test('A: an owner target without a valid address and port is a failure, never skipped', { skip, timeout: 60000 }, async () => {
  const r = await ps(`
$t = @([pscustomobject]@{ Address = '127.0.0.1'; Port = 3010; Error = ''; Via = '' }, [pscustomobject]@{ Address = 'not-an-ip'; Port = 3010; Error = ''; Via = 'serve' },
  [pscustomobject]@{ Address = '${V4}'; Port = 0; Error = ''; Via = 'serve' }, [pscustomobject]@{ Address = '*'; Port = 0; Error = 'tailscale-serve-status-unreadable x'; Via = '' })
@(Get-ServeMapProblems -Map @() -Targets $t) -join ' | '
`);
  assert.equal(r.status, 0, r.err);
  assert.match(r.out, /owner target 1 has no valid address and port/);
  assert.match(r.out, /owner target 2 has no valid address and port/);
  assert.doesNotMatch(r.out, /owner target 0 /);
  assert.match(r.out, /could not read the tailscale serve status/);
});

test('A real chain: Get-LoopbackMachineTargets -> Get-WorkerServeMap -> ConvertTo-WorkerProbeConfig gives N targets and the full map', { skip, timeout: 60000 }, async () => {
  const r = await ps(`
$t = Get-LoopbackMachineTargets -Ports 3010,3030 -Always @('127.0.0.1', '::1') -Listeners ${LISTENERS} -LocalIPv4 @() -LocalIPv6 @() -ServeStatusJson $env:SERVE
"N $($t.Count) $(@($t | Where-Object { $_.PSObject.Properties.Name -contains 'Address' }).Count)"
$m = Get-WorkerServeMap $t
"M $($m.Ok) $(@($m.Entries).Count)"
$line = ConvertTo-WorkerProbeConfig ([pscustomobject]@{ Entries = @([pscustomobject]@{ AuthProbe = $true; Ports = @(3010, 3030); LoginStatus = @(); DataRoutes = @('/v1/things'); HealthPaths = @(); Markers = 'zebra-file' }) }) $m
$b = ConvertFrom-WorkerProbeConfig $line
"B $($b.ServeMapPresent) $(@($b.ServeMap).Count)"
"P $(@(Get-ServeMapProblems -Map $b.ServeMap -Targets $t -MapPresent $b.ServeMapPresent -Serves (Get-LoopbackServeInfo $env:SERVE).Serves -TailscaleListeners @(${LISTENERS} | Where-Object { $_.Owner -eq 'tailscaled' }) -AppPorts 3010,3030).Count)"
# The bug itself: wrapping the call in @() nests the array, and the target list is then flagged as malformed.
$bad = @(Get-LoopbackMachineTargets -Ports 3010,3030 -Always @() -Listeners ${LISTENERS} -LocalIPv4 @() -LocalIPv6 @() -ServeStatusJson $env:SERVE)
"W $($bad.Count) $(@(Get-ServeMapProblems -Map @() -Targets $bad) -join ' | ')"
# No ports: an empty list, not a nested one.
$e = Get-LoopbackMachineTargets -Ports @()
"E $(@($e).Count)"
`, { SERVE: SERVE_STATUS });
  assert.equal(r.status, 0, r.err);
  // 2 always-addresses x 2 ports + 4 tailnet targets.
  assert.ok(r.lines.includes('N 8 8'), r.out);
  assert.ok(r.lines.includes('M True 4'), r.out);
  assert.ok(r.lines.includes('B True 4'), r.out);
  assert.ok(r.lines.includes('P 0'), r.out);
  assert.ok(r.lines.some((l) => l.startsWith('W 1 ') && l.includes('target list is malformed')), r.out);
  assert.ok(r.lines.includes('E 0'), r.out);
});

test('A independent check: a tailnet serve on the machine with an empty or short map fails, whatever the target list says', { skip, timeout: 60000 }, async () => {
  const r = await ps(`
$serves = (Get-LoopbackServeInfo $env:SERVE).Serves
$ts = @(${LISTENERS} | Where-Object { $_.Owner -eq 'tailscaled' })
$c = { param($json) $b = ConvertFrom-WorkerProbeConfig $json; @(Get-ServeMapProblems -Map $b.ServeMap -Targets @() -MapPresent $b.ServeMapPresent -Serves $serves -TailscaleListeners $ts -AppPorts 3010,3030) -join ' | ' }
"EMPTY $(& $c $env:CFG_empty)"
"SHORT $(& $c $env:CFG_short)"
"FULL $(& $c $env:CFG_full)"
"NOLISTENER $(@(Get-ServeMapProblems -Map @() -Targets @() -Serves $serves -TailscaleListeners @() -AppPorts 3010) -join ' | ')"
"UNREADABLE $(@(Get-ServeMapProblems -Map @() -Targets @() -Serves @() -ServeError 'unreadable' -TailscaleListeners $ts -AppPorts 3010) -join ' | ')"
`, { SERVE: SERVE_STATUS, CFG_empty: cfg([]), CFG_short: cfg([entry(V4, 3010), entry(V4, 3030), entry(V6, 3010)]), CFG_full: cfg(FULL) });
  assert.equal(r.status, 0, r.err);
  const line = (k) => r.lines.find((l) => l.startsWith(`${k} `)) ?? `${k} `;
  assert.match(line('EMPTY'), /the serve map is empty, but the serve status has 2 serve\(s\)/);
  for (const a of [V4, V6]) for (const p of [3010, 3030]) assert.ok(line('EMPTY').includes(`serve map lacks ${a} ${p} (serve status)`), r.out);
  // (Targets are empty here, so the target comparison also reports the map entries as extra; only the serve-status part matters.)
  assert.deepEqual(line('SHORT').slice(6).split(' | ').filter((x) => !x.startsWith('serve map has an extra entry')), [`serve map lacks ${V6} 3030 (serve status)`]);
  assert.deepEqual(line('FULL').slice(5).split(' | ').filter((x) => x && !x.startsWith('serve map has an extra entry')), []);
  assert.match(line('NOLISTENER'), /serve on port 3010 has no tailscaled listener/);
  assert.match(line('UNREADABLE'), /could not read the tailscale serve status \(unreadable\) while tailscaled listens/);
});

// ---- B2: default admin shares are judged by what they reach ----------------------------------------------------------
// Owner paths of the local probe (placeholders), and the write folders.
const OWNER = 'C:\\Users\\owner';
const PATHS = [OWNER, `${OWNER}\\Documents`, `file|${OWNER}\\.ssh\\id_ed25519`, `write|${OWNER}\\AppData\\LocalLow\\Intel\\cache.bin`, 'C:\\Windows\\ServiceState\\example', 'C:\\Users\\other'];
const WRITES = ['C:\\ProgramData\\Example\\App', 'C:\\Windows', OWNER];
const HOSTS = "@('localhost', '127.0.0.1', 'HOSTX')";
// Probe: share roots (a folder list of \\<host>\<share>) answer per $env:ROOTS (name or name@host = OPEN|DENIED|ERROR,
// first match wins, default DENIED); a path through a share is DENIED unless it ends with $env:OPENPATH (OPEN, on host
// $env:OPENHOST when set) or $env:ERRPATH (ERROR); every call is counted per kind.
const PROBE = `$global:calls = @{}
$probe = { param($unc, $kind)
  $global:calls[$kind] = 1 + [int]$global:calls[$kind]
  if ($kind -eq 'dir' -and $unc -match '^\\\\\\\\[^\\\\]+\\\\[^\\\\]+$') { $n = ($unc -split '\\\\')[-1]; $h = ($unc -split '\\\\')[2]
    foreach ($r in ("$env:ROOTS" -split ';' | Where-Object { $_ })) { $k, $v = $r -split '=', 2; if ($k -eq $n -or $k -eq "$n@$h") { return $v } }
    return 'DENIED' }
  if ($env:OPENPATH -and $unc.EndsWith($env:OPENPATH) -and (-not $env:OPENHOST -or $unc.StartsWith("\\\\$env:OPENHOST\\"))) { return 'OPEN' }
  if ($env:ERRPATH -and $unc.EndsWith($env:ERRPATH)) { return 'ERROR IOException' }
  'DENIED' }`;
async function shares(env, shareList = "@('ADMIN$', 'C$', 'IPC$')", paths = PATHS, writes = WRITES) {
  const r = await ps(`
${PROBE}
$paths = @($env:PATHS -split '\\|\\|'); $writes = @($env:WRITES -split '\\|\\|')
$lines = @(Test-WorkerShares -OwnerShares ${shareList} -NetView { @{ Exit = 0; Text = '' } } -Probe $probe -Paths $paths -WriteDirs $writes -HostNames ${HOSTS} -SystemRoot 'C:\\Windows')
$lines | ForEach-Object { "L $_" }
"MISSING $(@(Get-WorkerCheckMissing $lines @() ${shareList} | Where-Object { $_ -like 'SHARE*' }) -join ';')"
"PROBLEMS $(@(Get-SharePathProblems $lines ${PATHS.length} ${WRITES.length}) -join ';')"
"CALLS dir=$($global:calls['dir']) file=$($global:calls['file']) write=$($global:calls['write']) dirwrite=$($global:calls['dirwrite'])"
`, { PATHS: paths.join('||'), WRITES: writes.join('||'), ...env });
  assert.equal(r.status, 0, r.err);
  const src = readFileSync(join(here, '..', 'worker-identity.ps1'), 'utf8');
  const bad = new RegExp(src.match(/\$bad = @\(\$open\) \+ @\(\$lines \| Where-Object \{ \$_ -match '([^']+)' \}\)/)[1], 'i');
  const L = r.lines.filter((l) => l.startsWith('L ')).map((l) => l.slice(2));
  const rest = (p) => r.lines.find((l) => l.startsWith(`${p} `))?.slice(p.length + 1) ?? r.lines.find((l) => l === p)?.slice(p.length) ?? '';
  return { L, failing: L.filter((l) => bad.test(l)), missing: rest('MISSING'), problems: rest('PROBLEMS'), calls: rest('CALLS'), out: r.out };
}
const OPEN_ROOTS = { ROOTS: 'ADMIN$=OPEN;C$=OPEN' };

test('B2: a reachable default share that denies every owner path and write folder on every host form passes', { skip, timeout: 60000 }, async () => {
  const r = await shares(OPEN_ROOTS);
  assert.deepEqual(r.failing, [], r.out);
  assert.equal(r.missing, '', r.out);
  assert.equal(r.problems, '', r.out);
  assert.ok(r.L.includes('SHARE-REACHABLE C$ hosts=localhost,127.0.0.1,pcname'), r.out);
  // C$ covers all 6 paths and all 3 write folders; ADMIN$ covers the C:\Windows path and C:\Windows itself.
  assert.ok(r.L.includes('SHARE-LOCAL-ONLY C$ paths=6 writes=3'), r.out);
  assert.ok(r.L.includes('SHARE-LOCAL-ONLY ADMIN$ paths=1 writes=1'), r.out);
  assert.ok(r.L.includes(`SHARE-PATHS-TRIED ${PATHS.length} of ${PATHS.length}`) && r.L.includes(`SHARE-WRITES-TRIED ${WRITES.length} of ${WRITES.length}`), r.out);
  // Every path on every host form, with its own kind of access: (6 + 1) x 3 path probes, (3 + 1) x 3 folder writes.
  // dir: 2 share roots x 3 hosts, then 4 folders via C$ and 1 via ADMIN$, x 3 hosts; file and write: 1 each via C$ x 3.
  assert.equal(r.calls, `dir=${2 * 3 + (4 + 1) * 3} file=3 write=3 dirwrite=${(3 + 1) * 3}`, r.out);
});

test('B2: one owner path OPEN through a share (on any host form) fails', { skip, timeout: 60000 }, async () => {
  const r = await shares({ ...OPEN_ROOTS, OPENPATH: '\\.ssh\\id_ed25519', OPENHOST: '127.0.0.1' });
  assert.deepEqual(r.failing, [`SHARE-PATH-OPEN C$ 127.0.0.1 file ${OWNER}\\.ssh\\id_ed25519`], r.out);
  assert.ok(!r.L.some((l) => l.startsWith('SHARE-LOCAL-ONLY C$')), r.out);
  assert.equal(r.missing, 'SHARE-DENIED or SHARE-LOCAL-ONLY C$', r.out);
  // The local path is reported, so the owner side hides a private one like every other line (Hide-ListContent).
  const h = await ps(`Hide-ListContent $env:LINE ([pscustomobject]@{ DenyPaths = @('C:\\Users\\owner\\.ssh'); Entries = @() })`, { LINE: r.failing[0] });
  assert.equal(h.out.trim(), 'SHARE-PATH-OPEN C$ 127.0.0.1 file denyPaths[0]\\id_ed25519');
});

test('B2: a write OPEN through a share fails; a path or root ERROR fails', { skip, timeout: 60000 }, async () => {
  const w = await shares({ ...OPEN_ROOTS, OPENPATH: 'C$\\Windows' });
  assert.ok(w.failing.includes('SHARE-WRITE-OPEN C$ localhost C:\\Windows'), w.out);
  assert.ok(!w.L.some((l) => l.startsWith('SHARE-LOCAL-ONLY C$')), w.out);
  const e = await shares({ ...OPEN_ROOTS, ERRPATH: '\\Documents' });
  assert.ok(e.failing.includes(`SHARE-PATH-ERROR C$ localhost dir ${OWNER}\\Documents (ERROR IOException)`), e.out);
  const root = await shares({ ROOTS: 'C$@HOSTX=ERROR;ADMIN$=OPEN;C$=OPEN' });
  assert.ok(root.failing.includes('SHARE-ERROR C$ pcname'), root.out);
  assert.ok(!root.L.some((l) => l.startsWith('SHARE-LOCAL-ONLY C$')), root.out);
});

test('B2: fewer owner paths tried through the shares than a share covers fails (worker count and owner count)', { skip, timeout: 60000 }, async () => {
  // A path on drive D: while only C$ and ADMIN$ exist (PC1 2026-12-15, changed rule): no share covers it, so the worker
  // counts it apart (SHARE-PATHS-NO-SHARE 1) and is not short. The OWNER never takes that number from the worker: with
  // its own count left at 0 (as here) the run still fails; worker-identity.ps1 passes Get-ShareUncoveredCount of its list.
  const r = await shares(OPEN_ROOTS, "@('ADMIN$', 'C$', 'IPC$')", [...PATHS.slice(0, 5), 'D:\\data']);
  assert.ok(r.L.includes(`SHARE-PATHS-TRIED 5 of ${PATHS.length}`), r.out);
  assert.ok(r.L.includes('SHARE-PATHS-NO-SHARE 1'), r.out);
  assert.ok(!r.failing.some((l) => l.startsWith('SHARE-PATHS-SHORT ')), r.out);
  assert.match(r.problems, /5 owner paths tried through the shares, fewer than the 6 that a share covers/);
  // The worker got a shortened list (all of it tried), but the owner's own count is larger: still a problem.
  const p = await ps(`"P $(@(Get-SharePathProblems @('SHARE-REACHABLE C$ hosts=localhost', 'SHARE-PATHS-TRIED 4 of 4', 'SHARE-WRITES-TRIED 3 of 3') 6 3) -join ';')"
"Q $(@(Get-SharePathProblems @('SHARE-REACHABLE C$ hosts=localhost', 'SHARE-PATHS-TRIED 6 of 6') 6 3) -join ';')"
"R $(@(Get-SharePathProblems @('SHARE-DENIED C$', 'SHARE-PATHS-TRIED 0 of 6', 'SHARE-WRITES-TRIED 0 of 3') 6 3) -join ';')"
"S $(@(Get-SharePathProblems @('SHARE-DENIED C$', 'SHARE-PATHS-TRIED 0 of 6') 6 3) -join ';')"`);
  assert.equal(p.lines[0], 'P share check: the worker had 4 owner paths, the owner listed 6;share check: 4 owner paths tried through the shares, fewer than the 6 that a share covers');
  assert.equal(p.lines[1], 'Q share check: 0 SHARE-WRITES-TRIED lines (exactly one required)');
  assert.equal(p.lines[2], 'R ');
  // The count lines are required even when every share is DENIED outright.
  assert.equal(p.lines[3], 'S share check: 0 SHARE-WRITES-TRIED lines (exactly one required)');
});

test('B2 (PR #75 review): "SHARE-LOCAL-ONLY C$ paths=0 writes=0" + "SHARES-CHECKED 1" alone fails on the owner side', { skip, timeout: 60000 }, async () => {
  const r = await ps(`
$l = @('SHARE-LOCAL-ONLY C$ paths=0 writes=0', 'SHARES-CHECKED 1')
"P $(@(Get-SharePathProblems $l 6 3) -join ';')"
"M $(@(Get-WorkerCheckMissing $l @() @('C$') | Where-Object { $_ -like 'SHARE*' }) -join ';')"
# Even with both count lines, LOCAL-ONLY without REACHABLE for the same share fails.
$k = @('SHARE-REACHABLE ADMIN$ hosts=localhost', 'SHARE-LOCAL-ONLY C$ paths=6 writes=3', 'SHARE-PATHS-TRIED 6 of 6', 'SHARE-WRITES-TRIED 3 of 3', 'SHARES-CHECKED 1')
"K $(@(Get-SharePathProblems $k 6 3) -join ';')"
"KM $(@(Get-WorkerCheckMissing $k @() @('C$') | Where-Object { $_ -like 'SHARE*' }) -join ';')"
`);
  assert.equal(r.status, 0, r.err);
  assert.equal(r.lines[0], 'P share check: 0 SHARE-PATHS-TRIED lines (exactly one required);share check: 0 SHARE-WRITES-TRIED lines (exactly one required);share check: SHARE-LOCAL-ONLY C$ without SHARE-REACHABLE C$');
  assert.equal(r.lines[1], 'M SHARE-DENIED or SHARE-LOCAL-ONLY C$');
  assert.equal(r.lines[2], 'K share check: SHARE-LOCAL-ONLY C$ without SHARE-REACHABLE C$');
  assert.equal(r.lines[3], 'KM SHARE-DENIED or SHARE-LOCAL-ONLY C$');
});

test('B2: a share that is not a default one fails, reachable or not', { skip, timeout: 60000 }, async () => {
  const open = await shares({ ROOTS: 'Team Files=OPEN' }, "@('C$', 'Team Files')");
  assert.ok(open.failing.includes('SHARE-NONDEFAULT Team Files') && open.failing.includes('SHARE-OPEN Team Files'), open.out);
  const denied = await shares({}, "@('C$', 'Team Files')");
  assert.ok(denied.failing.includes('SHARE-NONDEFAULT Team Files'), denied.out);
});

test('B2: a share DENIED outright passes as before (no paths needed)', { skip, timeout: 60000 }, async () => {
  const r = await shares({});
  assert.deepEqual(r.failing, [], r.out);
  assert.ok(r.L.includes('SHARE-DENIED ADMIN$') && r.L.includes('SHARE-DENIED C$'), r.out);
  assert.equal(r.missing, '', r.out);
  assert.equal(r.problems, '', r.out);
  assert.equal(r.calls, 'dir=6 file= write= dirwrite=', 'only the share roots are tried');
});

test('B2: local paths map to the share that covers them; folder write probe leaves nothing behind', { skip, timeout: 60000 }, async () => {
  const r = await ps(`
"1 $(Get-ShareUncPath 'C:\\Users\\owner\\x' 'C$' 'localhost' 'C:\\Windows')"
"2 $(Get-ShareUncPath 'C:\\Users\\owner\\x' 'ADMIN$' 'localhost' 'C:\\Windows')"
"3 $(Get-ShareUncPath 'c:\\windows\\Temp' 'ADMIN$' 'HOSTX' 'C:\\Windows')"
"4 $(Get-ShareUncPath 'C:\\Windows' 'ADMIN$' '127.0.0.1' 'C:\\Windows')"
"5 $(Get-ShareUncPath 'D:\\data' 'C$' 'localhost' 'C:\\Windows')"
"6 $(Get-ShareUncPath 'D:\\data' 'd$' 'localhost' 'C:\\Windows')"
"7 $(Get-ShareUncPath 'C:\\WindowsOld\\x' 'ADMIN$' 'localhost' 'C:\\Windows')"
"8 $(Get-ShareUncPath 'C:\\Windows\\System32\\spool\\drivers\\x64' 'print$' 'localhost' 'C:\\Windows')"
"9 $(Get-ShareUncPath 'C:\\' 'C$' 'localhost' 'C:\\Windows')"
`);
  assert.equal(r.status, 0, r.err);
  assert.deepEqual(r.lines, ['1 \\\\localhost\\C$\\Users\\owner\\x', '2 ', '3 \\\\HOSTX\\ADMIN$\\Temp', '4 \\\\127.0.0.1\\ADMIN$', '5 ',
    '6 \\\\localhost\\d$\\data', '7 ', '8 \\\\localhost\\print$\\x64', '9 \\\\localhost\\C$']);
});

test('B2: Test-DirWriteAccess verdicts: either right granted = OPEN, both denied = DENIED, anything else = ERROR', { skip, timeout: 60000 }, async () => {
  const r = await ps(`
foreach ($c in @(@(0, 0), @(5, 0), @(0, 5), @(5, 5), @(5, 2), @(3, 3))) {
  $f = $c[0]; $d = $c[1]
  "$f/$d $(Test-DirWriteAccess 'X:\\any' ({ param($p, $a) if ($a -eq 0x2) { $f } elseif ($a -eq 0x4) { $d } else { 99 } }.GetNewClosure()))"
}
"THROW $(Test-DirWriteAccess 'X:\\any' { throw [IO.IOException]::new('x') })"
`);
  assert.equal(r.status, 0, r.err);
  assert.deepEqual(r.lines, ['0/0 OPEN', '5/0 OPEN', '0/5 OPEN', '5/5 DENIED', '5/2 ERROR add-file=DENIED add-subdir=ERROR Win32-2', '3/3 ERROR add-file=ERROR Win32-3 add-subdir=ERROR Win32-3', 'THROW ERROR IOException']);
});

test('B2: Test-DirWriteAccess opens the folder itself and creates nothing; add-file or add-subfolder denied alone is still OPEN', { skip: winOnly, timeout: 60000 }, async () => {
  const d = mkdtempSync(join(tmpdir(), 'b2-w-'));
  try {
    // Deny this account add-file only (WD) on one subfolder, both rights (WD,AD) on another; a control folder stays open.
    const r = await ps(`
$me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$a = Join-Path $env:D 'a'; $b = Join-Path $env:D 'b'; $null = New-Item -ItemType Directory $a, $b
icacls $a /deny "*\${me}:(WD)" /Q | Out-Null; icacls $b /deny "*\${me}:(WD,AD)" /Q | Out-Null
"CONTROL $(Test-DirWriteAccess $env:D)"
"ONE $(Test-DirWriteAccess $a)"
"BOTH $(Test-DirWriteAccess $b)"
"MISSING $(Test-DirWriteAccess (Join-Path $env:D 'missing'))"
"LEFT $(@(Get-ChildItem -LiteralPath $env:D -Recurse -Force -ErrorAction SilentlyContinue).Count)"
icacls $a /remove:d "*\${me}" /Q | Out-Null; icacls $b /remove:d "*\${me}" /Q | Out-Null
# An elevated runner with backup/restore ENABLED passes any DACL through FILE_FLAG_BACKUP_SEMANTICS (the worker, a standard
# user, has neither privilege). That direction is fail-closed: such a caller reads OPEN, never a false DENIED.
"PRIV $(@(& (Join-Path $env:SystemRoot 'System32\\whoami.exe') /priv | Where-Object { $_ -match '^Se(Backup|Restore)Privilege\\s.*\\sEnabled\\s*$' }).Count)"
`, { D: d });
    assert.equal(r.status, 0, r.err);
    assert.ok(r.lines.includes('CONTROL OPEN'), r.out);
    assert.ok(r.lines.includes('ONE OPEN'), `a folder that still allows add-subfolder must be OPEN:\n${r.out}`);
    if (r.lines.includes('PRIV 0')) assert.ok(r.lines.includes('BOTH DENIED'), r.out);
    else assert.ok(r.lines.includes('BOTH OPEN'), `with backup/restore enabled the probe must err to OPEN:\n${r.out}`);
    assert.ok(r.lines.some((l) => /^MISSING ERROR add-file=ERROR Win32-[23] add-subdir=ERROR Win32-[23]$/.test(l)), r.out);
    assert.ok(r.lines.includes('LEFT 2'), `only the two test folders may exist (nothing created):\n${r.out}`);
    assert.deepEqual(readdirSync(d).sort(), ['a', 'b']);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('B2 wiring: the worker tries every owner path and write folder through the shares; the owner checks the counts', () => {
  const pr = readFileSync(join(here, '..', 'identity-proof.ps1'), 'utf8');
  assert.match(pr, /Test-WorkerShares -OwnerShares \$shares -Paths \$ownerPaths -WriteDirs \$shareWrites/);
  assert.match(pr, /\$ownerPaths = @\(\$list \| Where-Object \{ \$_ -and \$_ -notlike 'gate\|\*' -and \$_ -notlike 'wsl\|\*' -and \$_ -notlike 'share\|\*' -and \$_ -notlike 'sharewrite\|\*' -and \$_ -notlike 'loopback\|\*' \}\)/);
  assert.match(pr, /\$p -like 'sharewrite\|\*'/, 'step 1 must skip the sharewrite lines');
  const ws = readFileSync(join(here, '..', 'worker-identity.ps1'), 'utf8');
  assert.match(ws, /\$shareWrites = @\(@\(\$base, \$env:SystemRoot, \$ownerProfile\)/);
  assert.match(ws, /@\(\$shareWrites \| ForEach-Object \{ "sharewrite\|\$_" \}\)/);
  assert.match(ws, /Get-SharePathProblems \$lines \$probe\.Count \$shareWrites\.Count/);
  const lib = readFileSync(join(here, '..', 'proof-lib.ps1'), 'utf8');
  assert.match(lib, /share permissions include NT AUTHORITY\\INTERACTIVE Full/);
});
