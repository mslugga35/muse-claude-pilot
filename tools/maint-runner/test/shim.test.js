// C28: the step shim masks EVERY secret value (no minimum length) with one decoder, one pending buffer and one log file per
// stream, so a value split across chunks (even inside a multi-byte character) never reaches a log, and stdout and stderr
// never mix.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpDir } from '../testkit/helpers.js';

const SHIM = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'step-shim.js');

test('short secrets, split chunks and interleaved streams are all masked; the time limit ends a hung step with 124', () => {
  const d = tmpDir('shim');
  const script = path.join(d, 's.js');
  fs.writeFileSync(script, "const w=(s,t)=>s.write(t);w(process.stdout,'a='+process.env.SHORT+'\\n');w(process.stdout,'long='+process.env.LONG.slice(0,5));setTimeout(()=>{w(process.stdout,process.env.LONG.slice(5)+'\\n');w(process.stderr,'e='+process.env.LONG+'\\n');},50);");
  const secret = path.join(d, 'secret.json'); fs.writeFileSync(secret, JSON.stringify({ SHORT: 'q7', LONG: 'zebra-unicorn-42' }));
  const spec = path.join(d, 'spec.json'); const log = path.join(d, 'out.log'); const err = path.join(d, 'err.log');
  fs.writeFileSync(spec, JSON.stringify({ argv: [process.execPath, script], cwd: d, env: { SystemRoot: process.env.SystemRoot || '', PATH: process.env.PATH }, secret_file: secret, log_file: log, err_file: err }));
  const r = spawnSync(process.execPath, [SHIM, spec], { encoding: 'utf8' });
  assert.equal(r.status, 0);
  const text = fs.readFileSync(log, 'utf8'); const etext = fs.readFileSync(err, 'utf8');
  for (const t of [text, etext]) assert.ok(!t.includes('q7') && !t.includes('zebra') && !t.includes('unicorn-42'), t);
  assert.equal(text, 'a=[SECRET]\nlong=[SECRET]\n'); assert.equal(etext, 'e=[SECRET]\n', 'stderr has its own file');
  assert.equal(fs.existsSync(secret), false, 'the handoff is consumed');
  const hang = path.join(d, 'h.js'); fs.writeFileSync(hang, 'setTimeout(()=>{},60000)');
  fs.writeFileSync(spec, JSON.stringify({ argv: [process.execPath, hang], cwd: d, env: { SystemRoot: process.env.SystemRoot || '', PATH: process.env.PATH }, secret_file: null, log_file: null, timeout_ms: 800 }));
  assert.equal(spawnSync(process.execPath, [SHIM, spec], { encoding: 'utf8', timeout: 20000 }).status, 124);
  fs.rmSync(d, { recursive: true, force: true });
});

test('C28: a secret with multi-byte characters split inside a character, byte by byte, is still masked', () => {
  const d = tmpDir('shim8');
  const value = ['p\u00e4ss', '\u20ac\u{1F511}', 'w0rd'].join('');
  // writes the value one BYTE at a time on stdout (each chunk a fragment of a UTF-8 sequence), then a marker
  const script = path.join(d, 's.js');
  fs.writeFileSync(script, "const b=Buffer.from('v='+process.env.VAL+'!\\n','utf8');let i=0;const t=setInterval(()=>{process.stdout.write(b.subarray(i,i+1));i+=1;if(i>=b.length){clearInterval(t);process.stdout.write('ok \u00e9\\n');}},2);");
  const secret = path.join(d, 'secret.json'); fs.writeFileSync(secret, JSON.stringify({ VAL: value }));
  const spec = path.join(d, 'spec.json'); const log = path.join(d, 'out.log');
  fs.writeFileSync(spec, JSON.stringify({ argv: [process.execPath, script], cwd: d, env: { SystemRoot: process.env.SystemRoot || '', PATH: process.env.PATH }, secret_file: secret, log_file: log, err_file: null }));
  assert.equal(spawnSync(process.execPath, [SHIM, spec], { encoding: 'utf8', timeout: 20000 }).status, 0);
  assert.equal(fs.readFileSync(log, 'utf8'), 'v=[SECRET]!\nok \u00e9\n');
  fs.rmSync(d, { recursive: true, force: true });
});
