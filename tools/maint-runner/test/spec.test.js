// The language-neutral spec and the JS validator agree; the first real manifest (PC2 worker install) is valid and pinned.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { manifestErrors, effectiveClass, RISK_ORDER, INTERPRETERS, OPERATIONS } from '../manifest.js';
import { manifestHash } from '../canon.js';
import { policy } from '../testkit/helpers.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const spec = (n) => JSON.parse(fs.readFileSync(path.join(here, '..', 'spec', n), 'utf8'));

test('schemas parse and match the validator\'s enums and required keys', () => {
  const job = spec('job-manifest.schema.json');
  assert.deepEqual(job.required.sort(), ['author', 'description', 'expires', 'id', 'kind', 'machines', 'privilege', 'risk_class', 'schema']);
  assert.deepEqual(job.properties.risk_class.enum, RISK_ORDER);
  assert.deepEqual(job.$defs.step.properties.interpreter.enum, INTERPRETERS);
  assert.deepEqual(job.properties.operation.properties.name.enum.sort(), Object.keys(OPERATIONS).sort());
  assert.equal(job.additionalProperties, false);
  const ap = spec('approval-record.schema.json');
  assert.deepEqual(ap.properties.approvals.items.oneOf.map((o) => o.properties.type.const).sort(), ['board-task', 'owner-signature', 'owner-tap', 'verdict-file']);
  const st = spec('job-status.schema.json');
  for (const s of ['pending-approval', 'queued', 'running', 'succeeded', 'failed', 'rolled-back', 'rollback-failed', 'refused']) assert.ok(st.properties.state.enum.includes(s));
  spec('job-result.schema.json');
});

test('PC2 worker install manifest (PR #48 @ 04bb365): valid, updater class, owner tap required, hash pinned', () => {
  const m = JSON.parse(fs.readFileSync(path.join(here, '..', '..', '..', 'ops', 'jobs', 'pc2-worker-install-04bb365.json'), 'utf8'));
  assert.deepEqual(manifestErrors(m), []);
  assert.equal(m.operation.params.commit, '04bb365f8c14e88ada7c57f620e55af4abf78bd7');
  assert.ok(m.operation.params.files['tools/pc2-worker/install-safe.ps1']);
  assert.equal(effectiveClass(m, policy()), 'updater');
  assert.equal(policy().required.updater.owner, 1);
  assert.equal(manifestHash(m), 'babb942018e53125388409c2f612129781e34bdb63f8f2b911c0d17f8b2f480e');
});
