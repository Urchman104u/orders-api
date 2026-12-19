import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  CapacityError,
  decodeCursor,
  encodeCursor,
  IdempotencyConflictError,
  InvalidCursorError,
  InvalidTransitionError,
  LIMITS,
  OrderNotFoundError,
  OrderStore,
  orderTotalMinor,
  TRANSITIONS,
  validateNewOrder,
  VersionConflictError,
} from '../src/orders.js';
import { VALID_ORDER } from './helpers.js';

const fields = (result) => result.errors.map((error) => error.field);

function newStore(options = {}) {
  let id = 0;
  let clock = Date.parse('2026-01-01T00:00:00Z');
  return new OrderStore({
    newId: () => `order-${++id}`,
    now: () => new Date((clock += 1000)),
    ...options,
  });
}

const validValue = () => validateNewOrder(structuredClone(VALID_ORDER)).value;

describe('validateNewOrder', () => {
  it('accepts a valid order and returns a normalised copy', () => {
    const input = structuredClone(VALID_ORDER);
    const { value, errors } = validateNewOrder(input);
    assert.equal(errors, undefined);
    assert.deepEqual(value, VALID_ORDER);
    assert.notEqual(value.items, input.items);
  });

  it('rejects anything that is not an object', () => {
    for (const input of [null, [], 'x', 3]) {
      assert.deepEqual(fields(validateNewOrder(input)), ['(body)']);
    }
  });

  it('reports every field problem together', () => {
    const result = validateNewOrder({ customerId: 'has space', currency: 'ngn', items: [], extra: true });
    assert.deepEqual(fields(result).sort(), ['currency', 'customerId', 'extra', 'items']);
  });

  it('checks each item', () => {
    const result = validateNewOrder({
      customerId: 'c1',
      currency: 'USD',
      items: [
        'nope',
        { sku: 'A', quantity: 0, unitPriceMinor: -1, colour: 'red' },
        { sku: 'OK-1', quantity: 1.5, unitPriceMinor: 1.25 },
        { sku: 'OK-1', quantity: 1, unitPriceMinor: 1 },
        { sku: 'OK-2', quantity: LIMITS.maxQuantity + 1, unitPriceMinor: LIMITS.maxUnitPriceMinor + 1 },
      ],
    });
    assert.deepEqual(fields(result), [
      'items[0]',
      'items[1].colour',
      'items[1].sku',
      'items[1].quantity',
      'items[1].unitPriceMinor',
      'items[2].quantity',
      'items[2].unitPriceMinor',
      'items[3].sku',
      'items[4].quantity',
      'items[4].unitPriceMinor',
    ]);
    assert.match(result.errors[7].message, /more than once/);
  });

  it('caps the number of items', () => {
    const items = Array.from({ length: LIMITS.maxItems + 1 }, (_, i) => ({ sku: `SKU-${i}`, quantity: 1, unitPriceMinor: 1 }));
    assert.deepEqual(fields(validateNewOrder({ customerId: 'c', currency: 'USD', items })), ['items']);
  });
});

describe('orderTotalMinor', () => {
  it('sums quantity x unit price in integer minor units', () => {
    assert.equal(orderTotalMinor(VALID_ORDER.items), 2 * 450000 + 10 * 15000);
    assert.equal(orderTotalMinor([]), 0);
  });
});

describe('cursors', () => {
  it('round-trip and reject tampering', () => {
    assert.equal(decodeCursor(encodeCursor(42)), 42);
    assert.throws(() => decodeCursor('bm9wZQ'), InvalidCursorError);
    assert.throws(() => decodeCursor(Buffer.from('s:-1').toString('base64url')), InvalidCursorError);
  });
});

describe('OrderStore', () => {
  it('creates pending orders with totals, versions and timestamps', () => {
    const store = newStore();
    const { order, replayed } = store.create(validValue());
    assert.equal(replayed, false);
    assert.equal(order.id, 'order-1');
    assert.equal(order.status, 'pending');
    assert.equal(order.version, 1);
    assert.equal(order.totalMinor, 1050000);
    assert.equal(order.createdAt, order.updatedAt);
    assert.equal(store.size, 1);
  });

  it('returns copies, so callers cannot mutate stored state', () => {
    const store = newStore();
    const { order } = store.create(validValue());
    order.status = 'shipped';
    store.get('order-1').items[0].quantity = 999;
    assert.equal(store.get('order-1').status, 'pending');
    assert.equal(store.get('order-1').items[0].quantity, 2);
  });

  it('throws when an order does not exist', () => {
    const store = newStore();
    assert.throws(() => store.get('missing'), OrderNotFoundError);
    assert.throws(() => store.transition('missing', 'confirmed'), OrderNotFoundError);
  });

  it('replays an idempotent create and refuses a reused key with a different body', () => {
    const store = newStore();
    const first = store.create(validValue(), { idempotencyKey: 'k1' });
    const again = store.create(validValue(), { idempotencyKey: 'k1' });
    assert.equal(again.replayed, true);
    assert.deepEqual(again.order, first.order);
    assert.equal(store.size, 1);

    const different = { ...validValue(), customerId: 'someone-else' };
    assert.throws(() => store.create(different, { idempotencyKey: 'k1' }), IdempotencyConflictError);
  });

  it('enforces its capacity, but still replays idempotent retries when full', () => {
    const store = newStore({ maxOrders: 1 });
    store.create(validValue(), { idempotencyKey: 'only' });
    assert.throws(() => store.create(validValue()), CapacityError);
    assert.equal(store.create(validValue(), { idempotencyKey: 'only' }).replayed, true);
  });

  it('pages in creation order with an opaque cursor and filters by status', () => {
    const store = newStore();
    for (let i = 0; i < 5; i += 1) store.create(validValue());
    store.transition('order-2', 'cancelled');

    const page1 = store.list({ limit: 2 });
    assert.deepEqual(page1.items.map((order) => order.id), ['order-1', 'order-2']);
    const page2 = store.list({ limit: 2, cursor: page1.nextCursor });
    assert.deepEqual(page2.items.map((order) => order.id), ['order-3', 'order-4']);
    const page3 = store.list({ limit: 2, cursor: page2.nextCursor });
    assert.deepEqual(page3.items.map((order) => order.id), ['order-5']);
    assert.equal(page3.nextCursor, null);

    assert.deepEqual(store.list({ status: 'cancelled' }).items.map((order) => order.id), ['order-2']);
    assert.equal(store.list({ status: 'pending', limit: 4 }).nextCursor, null);
    assert.equal(store.list().items.length, 5);
  });

  it('follows the status lifecycle and bumps the version on each change', () => {
    const store = newStore();
    store.create(validValue());
    const confirmed = store.transition('order-1', 'confirmed', { expectedVersion: 1 });
    assert.equal(confirmed.from, 'pending');
    assert.equal(confirmed.order.version, 2);
    assert.notEqual(confirmed.order.updatedAt, confirmed.order.createdAt);
    assert.equal(store.transition('order-1', 'shipped').order.status, 'shipped');
    assert.throws(() => store.transition('order-1', 'cancelled'), (error) => {
      assert.ok(error instanceof InvalidTransitionError);
      assert.match(error.message, /none \(final state\)/);
      return true;
    });
  });

  it('refuses a change based on a stale version', () => {
    const store = newStore();
    store.create(validValue());
    store.transition('order-1', 'confirmed');
    assert.throws(() => store.transition('order-1', 'shipped', { expectedVersion: 1 }), (error) => {
      assert.ok(error instanceof VersionConflictError);
      assert.equal(error.actual, 2);
      return true;
    });
  });

  it('defines no way out of the final states', () => {
    assert.deepEqual(TRANSITIONS.shipped, []);
    assert.deepEqual(TRANSITIONS.cancelled, []);
    assert.throws(() => newStore().transition('x', 'pending'), OrderNotFoundError);
  });

  it('uses random UUIDs and the wall clock by default', () => {
    const { order } = new OrderStore().create(validValue());
    assert.match(order.id, /^[0-9a-f-]{36}$/);
    assert.ok(Math.abs(Date.parse(order.createdAt) - Date.now()) < 5000);
  });
});
