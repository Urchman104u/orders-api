// Orders domain: validation, status lifecycle and an in-memory store.
//
// Money is held in minor units (cents, kobo) as integers, never floats.
// The store is deliberately in-memory: the point of this service is the
// delivery pipeline around it. Swapping in a database means implementing the
// same five methods (see docs/ARCHITECTURE.md, "What I would add next").

import { createHash, randomUUID } from 'node:crypto';

export const ORDER_STATUSES = Object.freeze(['pending', 'confirmed', 'shipped', 'cancelled']);

// Allowed status changes. Terminal states have no way out.
export const TRANSITIONS = Object.freeze({
  pending: Object.freeze(['confirmed', 'cancelled']),
  confirmed: Object.freeze(['shipped', 'cancelled']),
  shipped: Object.freeze([]),
  cancelled: Object.freeze([]),
});

export const LIMITS = Object.freeze({
  maxItems: 50,
  maxQuantity: 1_000,
  maxUnitPriceMinor: 100_000_000,
  maxPageSize: 100,
  defaultPageSize: 20,
});

const CUSTOMER_ID = /^[A-Za-z0-9_-]{1,64}$/;
const CURRENCY = /^[A-Z]{3}$/;
const SKU = /^[A-Z0-9][A-Z0-9-]{1,31}$/;
const NEW_ORDER_FIELDS = new Set(['customerId', 'currency', 'items']);
const ITEM_FIELDS = new Set(['sku', 'quantity', 'unitPriceMinor']);

export class OrderNotFoundError extends Error {
  constructor(id) {
    super(`Order ${id} does not exist.`);
    this.name = 'OrderNotFoundError';
  }
}

export class InvalidTransitionError extends Error {
  constructor(from, to) {
    const allowed = TRANSITIONS[from];
    super(`An order cannot move from ${from} to ${to}. Allowed: ${allowed.length ? allowed.join(', ') : 'none (final state)'}.`);
    this.name = 'InvalidTransitionError';
    this.from = from;
    this.to = to;
  }
}

export class VersionConflictError extends Error {
  constructor(expected, actual) {
    super(`The order is at version ${actual}, not ${expected}. Re-read it and retry.`);
    this.name = 'VersionConflictError';
    this.expected = expected;
    this.actual = actual;
  }
}

export class CapacityError extends Error {
  constructor(max) {
    super(`The store already holds the maximum of ${max} orders.`);
    this.name = 'CapacityError';
  }
}

export class IdempotencyConflictError extends Error {
  constructor() {
    super('This Idempotency-Key was already used with a different request body.');
    this.name = 'IdempotencyConflictError';
  }
}

export class InvalidCursorError extends Error {
  constructor() {
    super('The cursor is not valid. Use the nextCursor value from a previous page.');
    this.name = 'InvalidCursorError';
  }
}

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isIntegerInRange = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;

// Returns { value } with a normalised order, or { errors: [{ field, message }] }.
export function validateNewOrder(input) {
  if (!isPlainObject(input)) {
    return { errors: [{ field: '(body)', message: 'must be a JSON object' }] };
  }

  const errors = [];
  for (const field of Object.keys(input)) {
    if (!NEW_ORDER_FIELDS.has(field)) errors.push({ field, message: 'is not a recognised field' });
  }

  const { customerId, currency, items } = input;
  if (typeof customerId !== 'string' || !CUSTOMER_ID.test(customerId)) {
    errors.push({ field: 'customerId', message: 'must be 1-64 characters: letters, digits, "_" or "-"' });
  }
  if (typeof currency !== 'string' || !CURRENCY.test(currency)) {
    errors.push({ field: 'currency', message: 'must be a three-letter ISO 4217 code in capitals, e.g. NGN or USD' });
  }

  if (!Array.isArray(items) || items.length === 0 || items.length > LIMITS.maxItems) {
    errors.push({ field: 'items', message: `must be an array of 1-${LIMITS.maxItems} items` });
  } else {
    const seen = new Set();
    items.forEach((item, index) => {
      const at = `items[${index}]`;
      if (!isPlainObject(item)) {
        errors.push({ field: at, message: 'must be an object' });
        return;
      }
      for (const field of Object.keys(item)) {
        if (!ITEM_FIELDS.has(field)) errors.push({ field: `${at}.${field}`, message: 'is not a recognised field' });
      }
      if (typeof item.sku !== 'string' || !SKU.test(item.sku)) {
        errors.push({ field: `${at}.sku`, message: 'must be 2-32 characters: capitals, digits or "-"' });
      } else if (seen.has(item.sku)) {
        errors.push({ field: `${at}.sku`, message: 'appears more than once; combine the quantities' });
      } else {
        seen.add(item.sku);
      }
      if (!isIntegerInRange(item.quantity, 1, LIMITS.maxQuantity)) {
        errors.push({ field: `${at}.quantity`, message: `must be an integer from 1 to ${LIMITS.maxQuantity}` });
      }
      if (!isIntegerInRange(item.unitPriceMinor, 0, LIMITS.maxUnitPriceMinor)) {
        errors.push({
          field: `${at}.unitPriceMinor`,
          message: `must be an integer amount in minor units from 0 to ${LIMITS.maxUnitPriceMinor}`,
        });
      }
    });
  }

  if (errors.length > 0) {
    return { errors };
  }
  return {
    value: {
      customerId,
      currency,
      items: items.map(({ sku, quantity, unitPriceMinor }) => ({ sku, quantity, unitPriceMinor })),
    },
  };
}

export function orderTotalMinor(items) {
  return items.reduce((total, item) => total + item.quantity * item.unitPriceMinor, 0);
}

export const encodeCursor = (sequence) => Buffer.from(`s:${sequence}`, 'utf8').toString('base64url');

export function decodeCursor(cursor) {
  const match = /^s:(\d{1,15})$/.exec(Buffer.from(cursor, 'base64url').toString('utf8'));
  if (!match) {
    throw new InvalidCursorError();
  }
  return Number(match[1]);
}

const fingerprint = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export class OrderStore {
  #records = new Map();
  #idempotency = new Map();
  #sequence = 0;
  #maxOrders;
  #now;
  #newId;

  constructor({ maxOrders = 10_000, now = () => new Date(), newId = randomUUID } = {}) {
    this.#maxOrders = maxOrders;
    this.#now = now;
    this.#newId = newId;
  }

  get size() {
    return this.#records.size;
  }

  // `value` must come from validateNewOrder. With an idempotency key, a retry
  // of the same request returns the original order instead of a duplicate.
  create(value, { idempotencyKey } = {}) {
    const requestFingerprint = idempotencyKey ? fingerprint(value) : undefined;
    if (idempotencyKey) {
      const previous = this.#idempotency.get(idempotencyKey);
      if (previous) {
        if (previous.fingerprint !== requestFingerprint) {
          throw new IdempotencyConflictError();
        }
        return { order: this.get(previous.id), replayed: true };
      }
    }
    if (this.#records.size >= this.#maxOrders) {
      throw new CapacityError(this.#maxOrders);
    }

    const timestamp = this.#now().toISOString();
    const order = {
      id: this.#newId(),
      customerId: value.customerId,
      currency: value.currency,
      items: structuredClone(value.items),
      totalMinor: orderTotalMinor(value.items),
      status: 'pending',
      version: 1,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    this.#sequence += 1;
    this.#records.set(order.id, { order, sequence: this.#sequence });
    if (idempotencyKey) {
      this.#idempotency.set(idempotencyKey, { id: order.id, fingerprint: requestFingerprint });
    }
    return { order: structuredClone(order), replayed: false };
  }

  get(id) {
    const record = this.#records.get(id);
    if (!record) {
      throw new OrderNotFoundError(id);
    }
    return structuredClone(record.order);
  }

  // Keyset pagination in creation order. The cursor is opaque to clients.
  list({ status, limit = LIMITS.defaultPageSize, cursor } = {}) {
    const after = cursor ? decodeCursor(cursor) : 0;
    const items = [];
    let lastSequence;
    let more = false;
    for (const { order, sequence } of this.#records.values()) {
      if (sequence <= after || (status && order.status !== status)) continue;
      if (items.length === limit) {
        more = true;
        break;
      }
      items.push(structuredClone(order));
      lastSequence = sequence;
    }
    return { items, nextCursor: more ? encodeCursor(lastSequence) : null };
  }

  // Optimistic concurrency: pass the version the caller last saw (If-Match)
  // and the change is refused if someone else changed the order meanwhile.
  transition(id, to, { expectedVersion } = {}) {
    const record = this.#records.get(id);
    if (!record) {
      throw new OrderNotFoundError(id);
    }
    const { order } = record;
    if (expectedVersion !== undefined && expectedVersion !== order.version) {
      throw new VersionConflictError(expectedVersion, order.version);
    }
    if (!TRANSITIONS[order.status].includes(to)) {
      throw new InvalidTransitionError(order.status, to);
    }
    const from = order.status;
    order.status = to;
    order.version += 1;
    order.updatedAt = this.#now().toISOString();
    return { order: structuredClone(order), from };
  }
}
