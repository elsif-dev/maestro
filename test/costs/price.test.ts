import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cost, type Price } from '../../src/costs/price.ts';

const price: Price = { input: 2, output: 10, cache_read: 0.2, cache_write: 2.5 };

test('cost sums tokens times per-million prices', () => {
  assert.equal(cost({ input: 1e6, output: 1e6 }, price), 12);
});

test('cost counts all four kinds', () => {
  assert.equal(
    cost({ input: 1e6, output: 1e6, cache_read: 1e6, cache_write: 1e6 }, price),
    14.7,
  );
});

test('missing token kinds count as zero', () => {
  assert.equal(cost({ output: 500_000 }, price), 5);
  assert.equal(cost({}, price), 0);
});

test('extra keys on tokens are ignored', () => {
  const tokens = { input: 1e6, bogus: 99 } as unknown as Parameters<typeof cost>[0];
  assert.equal(cost(tokens, price), 2);
});

test('undefined price yields null', () => {
  assert.equal(cost({ input: 1e6 }, undefined), null);
});

test('negative price yields null', () => {
  assert.equal(cost({ input: 1e6 }, { ...price, input: -1 }), null);
});

test('NaN price yields null', () => {
  assert.equal(cost({ input: 1e6 }, { ...price, output: Number.NaN }), null);
});

test('non-number price yields null', () => {
  const bad = { ...price, cache_read: '0.2' } as unknown as Price;
  assert.equal(cost({ input: 1e6 }, bad), null);
});

test('a negative rate yields null even when its token count is zero', () => {
  assert.equal(cost({ input: 1e6 }, { ...price, cache_write: -2.5 }), null);
});

test('optional cache_write_1h rate is accepted and does not affect cost', () => {
  assert.equal(cost({ input: 1e6 }, { ...price, cache_write_1h: 4 }), 2);
});

test('a negative optional cache_write_1h rate yields null', () => {
  assert.equal(cost({ input: 1e6 }, { ...price, cache_write_1h: -1 }), null);
});
