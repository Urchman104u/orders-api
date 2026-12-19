import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';

import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/logger.js';
import { startServer, VALID_ORDER } from './helpers.js';

async function createOrder(server, body = VALID_ORDER, headers) {
  const response = await server.postJson('/api/orders', body, headers);
  assert.equal(response.status, 201);
  return { response, order: await response.json() };
}

// Raw request, for cases fetch() cannot express (exact bodies and headers).
function rawRequest(server, { method = 'POST', path = '/api/orders', headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request(`${server.baseUrl}${path}`, { method, headers }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (text += chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: text }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

describe('orders-api over HTTP', () => {
  let server;
  before(async () => {
    server = await startServer({ ENVIRONMENT: 'test', MAX_BODY_BYTES: '1024' });
  });
  after(() => server.close());

  describe('operations endpoints', () => {
    it('describes itself at /', async () => {
      const response = await server.request('/');
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.equal(body.service, 'orders-api');
      assert.equal(body.environment, 'test');
      assert.match(body.version, /^\d+\.\d+\.\d+$/);
    });

    it('answers the liveness and readiness probes', async () => {
      assert.deepEqual(await (await server.request('/healthz/live')).json(), { status: 'ok' });
      assert.deepEqual(await (await server.request('/healthz/ready')).json(), { status: 'ready' });
    });

    it('sets security headers and echoes a safe request ID', async () => {
      const response = await server.request('/healthz/live', { headers: { 'x-request-id': 'abc-123' } });
      assert.equal(response.headers.get('x-request-id'), 'abc-123');
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.match(response.headers.get('content-security-policy'), /default-src 'none'/);
    });

    it('replaces an unsafe request ID with a generated one', async () => {
      const response = await server.request('/healthz/live', { headers: { 'x-request-id': 'bad id\twith spaces' } });
      assert.match(response.headers.get('x-request-id'), /^[0-9a-f-]{36}$/);
    });

    it('serves the OpenAPI document where the pipeline expects it', async () => {
      const response = await server.request('/v3/api-docs');
      const spec = await response.json();
      assert.equal(spec.openapi, '3.1.0');
      assert.ok(spec.paths['/api/orders'].post);
      assert.ok(spec.components.schemas.Order);
    });

    it('supports HEAD on GET routes', async () => {
      const response = await server.request('/healthz/live', { method: 'HEAD' });
      assert.equal(response.status, 200);
      assert.equal(await response.text(), '');
    });
  });

  describe('POST /api/orders', () => {
    it('creates an order with Location and ETag', async () => {
      const { response, order } = await createOrder(server);
      assert.equal(response.headers.get('location'), `/api/orders/${order.id}`);
      assert.equal(response.headers.get('etag'), '"v1"');
      assert.equal(order.status, 'pending');
      assert.equal(order.totalMinor, 1050000);
    });

    it('returns 422 with every validation error', async () => {
      const response = await server.postJson('/api/orders', { customerId: '', currency: 'naira', items: [] });
      assert.equal(response.status, 422);
      assert.match(response.headers.get('content-type'), /application\/problem\+json/);
      const problem = await response.json();
      assert.equal(problem.status, 422);
      assert.equal(problem.instance, '/api/orders');
      assert.deepEqual(problem.errors.map((error) => error.field).sort(), ['currency', 'customerId', 'items']);
    });

    it('requires a JSON content type', async () => {
      const response = await rawRequest(server, { headers: { 'content-type': 'text/plain' }, body: 'hello' });
      assert.equal(response.status, 415);
    });

    it('rejects malformed and empty JSON', async () => {
      const malformed = await rawRequest(server, { headers: { 'content-type': 'application/json' }, body: '{"a":' });
      assert.equal(malformed.status, 400);
      assert.match(JSON.parse(malformed.body).detail, /not valid JSON/);
      const empty = await rawRequest(server, { headers: { 'content-type': 'application/json; charset=utf-8' }, body: '' });
      assert.equal(empty.status, 400);
      assert.match(JSON.parse(empty.body).detail, /empty/);
    });

    it('refuses bodies over the limit, by declared length and while streaming', async () => {
      const declared = await rawRequest(server, {
        headers: { 'content-type': 'application/json', 'content-length': '5000' },
        body: 'x'.repeat(5000),
      });
      assert.equal(declared.status, 413);
      assert.equal(declared.headers.connection, 'close');

      const streamed = await rawRequest(server, {
        headers: { 'content-type': 'application/json', 'transfer-encoding': 'chunked' },
        body: `{"pad":"${'x'.repeat(2000)}"}`,
      });
      assert.equal(streamed.status, 413);
    });

    it('replays a retry with the same Idempotency-Key instead of creating a duplicate', async () => {
      const first = await createOrder(server, VALID_ORDER, { 'idempotency-key': 'checkout-42' });
      const retry = await createOrder(server, VALID_ORDER, { 'idempotency-key': 'checkout-42' });
      assert.equal(retry.order.id, first.order.id);
      assert.equal(retry.response.headers.get('idempotent-replayed'), 'true');
      assert.equal(first.response.headers.get('idempotent-replayed'), null);
    });

    it('rejects a reused Idempotency-Key with a different body, and malformed keys', async () => {
      await createOrder(server, VALID_ORDER, { 'idempotency-key': 'checkout-43' });
      const reused = await server.postJson('/api/orders', { ...VALID_ORDER, customerId: 'other' }, { 'idempotency-key': 'checkout-43' });
      assert.equal(reused.status, 422);
      const malformed = await server.postJson('/api/orders', VALID_ORDER, { 'idempotency-key': 'has space' });
      assert.equal(malformed.status, 400);
    });
  });

  describe('GET /api/orders and /api/orders/:id', () => {
    it('returns one order with its ETag, or 404', async () => {
      const { order } = await createOrder(server);
      const response = await server.request(`/api/orders/${order.id}`);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('etag'), '"v1"');
      assert.deepEqual(await response.json(), order);
      assert.equal((await server.request('/api/orders/does-not-exist')).status, 404);
    });

    it('pages through orders with nextCursor and filters by status', async () => {
      const { order } = await createOrder(server);
      await server.patchJson(`/api/orders/${order.id}`, { status: 'cancelled' });

      const page = await (await server.request('/api/orders?limit=2')).json();
      assert.equal(page.items.length, 2);
      assert.ok(page.nextCursor);
      const next = await (await server.request(`/api/orders?limit=2&cursor=${page.nextCursor}`)).json();
      assert.notEqual(next.items[0].id, page.items[0].id);

      const cancelled = await (await server.request('/api/orders?status=cancelled')).json();
      assert.ok(cancelled.items.every((item) => item.status === 'cancelled'));
      assert.ok(cancelled.items.some((item) => item.id === order.id));
    });

    it('rejects bad query parameters', async () => {
      for (const query of ['limit=0', 'limit=101', 'limit=abc', 'limit=1.5', 'status=lost', 'cursor=bm9wZQ', 'cursor=']) {
        const response = await server.request(`/api/orders?${query}`);
        assert.equal(response.status, 400, query);
      }
    });
  });

  describe('PATCH /api/orders/:id', () => {
    it('moves an order forward and returns the new ETag', async () => {
      const { order } = await createOrder(server);
      const response = await server.patchJson(`/api/orders/${order.id}`, { status: 'confirmed' }, { 'if-match': '"v1"' });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('etag'), '"v2"');
      assert.equal((await response.json()).status, 'confirmed');
      const shipped = await server.patchJson(`/api/orders/${order.id}`, { status: 'shipped' }, { 'if-match': '*' });
      assert.equal(shipped.status, 200);
    });

    it('answers 409 for a transition the lifecycle does not allow', async () => {
      const { order } = await createOrder(server);
      const response = await server.patchJson(`/api/orders/${order.id}`, { status: 'shipped' });
      assert.equal(response.status, 409);
      assert.match((await response.json()).detail, /cannot move from pending to shipped/);
    });

    it('answers 412 when If-Match is stale and 400 when it is malformed', async () => {
      const { order } = await createOrder(server);
      await server.patchJson(`/api/orders/${order.id}`, { status: 'confirmed' });
      const stale = await server.patchJson(`/api/orders/${order.id}`, { status: 'shipped' }, { 'if-match': 'W/"v1"' });
      assert.equal(stale.status, 412);
      const malformed = await server.patchJson(`/api/orders/${order.id}`, { status: 'shipped' }, { 'if-match': 'v2' });
      assert.equal(malformed.status, 400);
    });

    it('accepts only { "status": <known status> }', async () => {
      const { order } = await createOrder(server);
      for (const body of [{ status: 'lost' }, { status: 'confirmed', note: 'x' }, ['confirmed'], null]) {
        const response = await server.patchJson(`/api/orders/${order.id}`, body);
        assert.equal(response.status, 422, JSON.stringify(body));
      }
      assert.equal((await server.patchJson('/api/orders/missing', { status: 'confirmed' })).status, 404);
    });
  });

  describe('errors, metrics and logs', () => {
    it('answers 404 for unknown paths and 405 with Allow for wrong methods', async () => {
      assert.equal((await server.request('/nope')).status, 404);
      const response = await server.request('/api/orders', { method: 'DELETE' });
      assert.equal(response.status, 405);
      assert.equal(response.headers.get('allow'), 'GET, HEAD, POST');
    });

    it('answers 400 for a badly encoded path', async () => {
      const response = await rawRequest(server, { method: 'GET', path: '/api/orders/%E0%A4%A' });
      assert.equal(response.status, 400);
    });

    it('labels metrics by route pattern, never by raw path', async () => {
      const { order } = await createOrder(server);
      await server.request(`/api/orders/${order.id}`);
      const text = await (await server.request('/metrics')).text();
      assert.match(text, /http_requests_total\{method="GET",route="\/api\/orders\/:id",status="200"\} \d+/);
      assert.ok(!text.includes(order.id), 'order IDs must not become label values');
      assert.match(text, /orders_created_total\{currency="NGN"\} \d+/);
      assert.match(text, /order_status_transitions_total\{from="pending",to="confirmed"\} \d+/);
      assert.match(text, /^orders_stored \d+$/m);
      assert.match(text, /app_info\{version="[^"]+",environment="test"\} 1/);
      assert.match(text, /^process_resident_memory_bytes \d+$/m);
    });

    it('writes structured access logs; probes only at debug', async () => {
      await server.request('/healthz/live', { headers: { 'x-request-id': 'log-probe' } });
      await server.request('/nope', { headers: { 'x-request-id': 'log-404' } });
      await new Promise((resolve) => setImmediate(resolve));
      const probe = server.logs.find((line) => line.requestId === 'log-probe');
      const missing = server.logs.find((line) => line.requestId === 'log-404');
      assert.equal(probe.level, 'debug');
      assert.equal(missing.level, 'info');
      assert.equal(missing.status, '404');
      assert.equal(missing.route, 'unmatched');
      assert.equal(missing.service, 'orders-api');
    });
  });
});

describe('edge cases with a custom app', () => {
  const quietLogger = () => {
    const lines = [];
    return { lines, logger: createLogger({ level: 'debug', write: (line) => lines.push(JSON.parse(line)) }) };
  };

  async function serve(app) {
    const server = http.createServer(app.handle);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    return { baseUrl, close: () => new Promise((resolve) => server.close(resolve)) };
  }

  it('hides internal errors behind a 500 and logs them', async () => {
    const { lines, logger } = quietLogger();
    const store = { size: 0, list: () => { throw new Error('database on fire'); } };
    const app = createApp({ config: loadConfig({}), logger, store });
    const { baseUrl, close } = await serve(app);
    try {
      const response = await fetch(`${baseUrl}/api/orders`);
      assert.equal(response.status, 500);
      const problem = await response.json();
      assert.doesNotMatch(JSON.stringify(problem), /database on fire/);
      assert.ok(lines.some((line) => line.msg === 'unhandled error' && line.error.message === 'database on fire'));
    } finally {
      await close();
    }
  });

  it('answers 503 with Retry-After when the store is full', async () => {
    const { logger } = quietLogger();
    const app = createApp({ config: loadConfig({ MAX_ORDERS: '1' }), logger });
    const { baseUrl, close } = await serve(app);
    try {
      const post = () => fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(VALID_ORDER),
      });
      assert.equal((await post()).status, 201);
      const full = await post();
      assert.equal(full.status, 503);
      assert.equal(full.headers.get('retry-after'), '60');
    } finally {
      await close();
    }
  });

  it('reports draining on the readiness probe', async () => {
    const { logger } = quietLogger();
    const app = createApp({ config: loadConfig({}), logger, readiness: { ready: false } });
    const { baseUrl, close } = await serve(app);
    try {
      const response = await fetch(`${baseUrl}/healthz/ready`);
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), { status: 'draining' });
    } finally {
      await close();
    }
  });

  it('does not try to write a second response after headers were sent', async () => {
    const { lines, logger } = quietLogger();
    const store = {
      size: 0,
      list: () => {
        throw new Error('late failure');
      },
    };
    const app = createApp({ config: loadConfig({}), logger, store });
    const res = {
      headersSent: true,
      destroyed: false,
      writableFinished: false,
      statusCode: 200,
      setHeader() {},
      once() {},
    };
    await app.handle({ method: 'GET', url: '/api/orders', headers: {} }, res);
    assert.ok(lines.some((line) => line.msg === 'unhandled error'));
  });
});
