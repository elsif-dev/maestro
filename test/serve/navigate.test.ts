import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkNavigate, checkNavigated } from '../../src/serve/navigate.ts';

const origin = 'http://127.0.0.1:4312';

test('checkNavigate rejects malformed bodies, ids, and urls', () => {
  const notPending = () => false;
  assert.deepEqual(checkNavigate(null, origin, notPending), { status: 400 });
  assert.deepEqual(checkNavigate({ url: '/docs/' }, origin, notPending), { status: 400 });
  assert.deepEqual(checkNavigate({ id: 'short', url: '/docs/' }, origin, notPending), { status: 400 });
  assert.deepEqual(checkNavigate({ id: 'navigate_123', url: 'javascript:alert(1)' }, origin, notPending), { status: 400 });
});

test('checkNavigate checks malformed urls before pending ids', () => {
  assert.deepEqual(checkNavigate({ id: 'navigate_123', url: 'javascript:alert(1)' }, origin, () => true), { status: 400 });
});

test('checkNavigate reports a pending id as a conflict', () => {
  assert.deepEqual(checkNavigate({ id: 'navigate_123', url: '/docs/' }, origin, () => true), { status: 409 });
});

test('checkNavigate returns the validated id and url', () => {
  assert.deepEqual(checkNavigate({ id: 'navigate_123', url: '/docs/' }, origin, () => false), { id: 'navigate_123', url: '/docs/' });
});

test('checkNavigated validates ids', () => {
  assert.deepEqual(checkNavigated({ id: 'navigate_123' }), { id: 'navigate_123' });
  assert.deepEqual(checkNavigated({ id: 'short' }), { status: 400 });
  assert.deepEqual(checkNavigated(null), { status: 400 });
});
