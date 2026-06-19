// unit.test.ts — pure-logic guards that need no database: the data-boundary egress gate
// (13-security §4) and the queue idempotency/error-bridge contracts (15-job-queue §3.2/§10.1).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { effectiveBoundary, naReasonForBlock } from '../src/services/data-boundary.js';
import { idempotencyKey } from '../src/queue/dispatch.js';
import {
  queueCategoryForAdapterError,
  ADAPTER_ERROR_TO_QUEUE_CATEGORY,
  isRetryable,
} from '../src/queue/lanes.js';

test('data boundary: effective level is the MOST RESTRICTIVE of source and project', () => {
  assert.equal(effectiveBoundary('summaries_allowed', 'local_only'), 'local_only');
  assert.equal(
    effectiveBoundary('external_model_allowed', 'summaries_allowed'),
    'summaries_allowed',
  );
  assert.equal(
    effectiveBoundary('full_upload_allowed', 'full_upload_allowed'),
    'full_upload_allowed',
  );
});

test('data boundary: local_only is the floor that blocks raw-file egress (gate logic)', () => {
  // local_only stays the effective boundary against any project setting, and a raw-file egress needs
  // the top level — so it is always blocked. (The DB-backed assertEgressAllowed gate, which reads a
  // source's privacy_mode, is covered end-to-end by p6-exit-gate.test.ts G1.)
  assert.equal(effectiveBoundary('local_only', 'full_upload_allowed'), 'local_only');
  assert.equal(naReasonForBlock('local_only'), 'NA_USER_PRIVATE');
});

test('data boundary: a privacy block maps to NA_USER_PRIVATE at/below summaries_allowed', () => {
  assert.equal(naReasonForBlock('local_only'), 'NA_USER_PRIVATE');
  assert.equal(naReasonForBlock('metadata_only'), 'NA_USER_PRIVATE');
  assert.equal(naReasonForBlock('external_model_allowed'), 'NA_BLOCKED_BY_TERMS');
});

test('queue: idempotency key is a deterministic, content-derived sha256', () => {
  const a = idempotencyKey('fetch', ['steam_store', '1.0.0', 'app/123']);
  assert.equal(
    a,
    idempotencyKey('fetch', ['steam_store', '1.0.0', 'app/123']),
    'same parts -> same key',
  );
  assert.notEqual(
    a,
    idempotencyKey('fetch', ['steam_store', '1.0.0', 'app/124']),
    'different parts -> different key',
  );
  assert.match(a, /^[0-9a-f]{64}$/, 'hex sha256');
});

test('queue: the adapter->queue error bridge covers every adapter category', () => {
  for (const k of Object.keys(
    ADAPTER_ERROR_TO_QUEUE_CATEGORY,
  ) as (keyof typeof ADAPTER_ERROR_TO_QUEUE_CATEGORY)[]) {
    assert.ok(queueCategoryForAdapterError(k), `adapter category ${k} maps to a queue category`);
  }
  assert.equal(queueCategoryForAdapterError('policy'), 'blocked_policy');
  assert.equal(queueCategoryForAdapterError('schema'), 'schema_violation');
  assert.equal(queueCategoryForAdapterError('secret_detected'), 'secret_detected');
  assert.equal(isRetryable('rate_limit'), true);
  assert.equal(isRetryable('schema_violation'), false);
});
