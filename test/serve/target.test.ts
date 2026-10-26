import { test } from 'node:test';
import assert from 'node:assert/strict';
import { UsageError } from '../../src/dispatch/launch.ts';
import { resolveTarget } from '../../src/serve/target.ts';

const services = { vite: 5173, storybook: 6006, docs: 3000 };
const assigned = { vite: 15173, storybook: 16006, docs: 13000 };

test('service name maps to assigned port', () => {
  const target = resolveTarget('vite', { services, assigned });
  assert.equal(target.href, 'http://127.0.0.1:15173/');
  assert.equal(target.hostname, '127.0.0.1');
  assert.equal(target.port, '15173');
});

test('unknown service throws and lists configured services', () => {
  assert.throws(
    () => resolveTarget('unknown', { services, assigned }),
    (err: Error) => err instanceof UsageError && err.message.includes('unknown service') && err.message.includes('vite') && err.message.includes('storybook') && err.message.includes('docs'),
  );
});

test('a stale assignment for an unconfigured service still throws unknown service', () => {
  assert.throws(
    () => resolveTarget('removed-app', { services: {}, assigned: { 'removed-app': 4567 } }),
    (err: Error) => err instanceof UsageError && err.message.includes('unknown service removed-app'),
  );
});

test('http://localhost:5173 is accepted', () => {
  const target = resolveTarget('http://localhost:5173', { services, assigned });
  assert.equal(target.href, 'http://localhost:5173/');
});

test('http://127.0.0.1:3000/app is accepted', () => {
  const target = resolveTarget('http://127.0.0.1:3000/app', { services, assigned });
  assert.equal(target.href, 'http://127.0.0.1:3000/app');
});

test('http://[::1]:8080 is accepted', () => {
  const target = resolveTarget('http://[::1]:8080', { services, assigned });
  assert.equal(target.href, 'http://[::1]:8080/');
});

test('http://example.com is refused', () => {
  assert.throws(
    () => resolveTarget('http://example.com', { services, assigned }),
    (err: Error) => err instanceof UsageError && err.message.includes('must be a localhost URL'),
  );
});

test('https://localhost:1 is refused', () => {
  assert.throws(
    () => resolveTarget('https://localhost:1', { services, assigned }),
    (err: Error) => err instanceof UsageError && err.message.includes('must be an http: URL'),
  );
});

test('http://127.0.0.2:1 is refused', () => {
  assert.throws(
    () => resolveTarget('http://127.0.0.2:1', { services, assigned }),
    (err: Error) => err instanceof UsageError && err.message.includes('must be a localhost URL'),
  );
});

test('ftp://localhost is refused', () => {
  assert.throws(
    () => resolveTarget('ftp://localhost', { services, assigned }),
    (err: Error) => err instanceof UsageError && err.message.includes('must be an http: URL'),
  );
});

test('no argument with exactly one service picks it', () => {
  const singleServices = { only: 1234 };
  const singleAssigned = { only: 2234 };
  const target = resolveTarget(undefined, { services: singleServices, assigned: singleAssigned });
  assert.equal(target.href, 'http://127.0.0.1:2234/');
});

test('no argument with zero services throws listing services', () => {
  assert.throws(
    () => resolveTarget(undefined, { services: {}, assigned: {} }),
    (err: Error) => err instanceof UsageError && err.message.includes('no services configured'),
  );
});

test('no argument with two services throws listing services', () => {
  assert.throws(
    () => resolveTarget(undefined, { services: { a: 1, b: 2 }, assigned: { a: 1001, b: 1002 } }),
    (err: Error) => err instanceof UsageError && err.message.includes('specify a service') && err.message.includes('a') && err.message.includes('b'),
  );
});