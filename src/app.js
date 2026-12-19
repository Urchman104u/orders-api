// Request handling: routing, the orders endpoints, probes, metrics, access
// logs and error mapping. Kept free of process concerns (ports, signals) so
// tests can drive it through a real HTTP server on an ephemeral port.

import { randomUUID } from 'node:crypto';

import {
  HttpError,
  readJson,
  sanitiseRequestId,
  sendJson,
  sendProblem,
  sendText,
} from './http.js';
import { CONTENT_TYPE as METRICS_CONTENT_TYPE, Registry } from './metrics.js';
import { buildOpenApi } from './openapi.js';
import {
  CapacityError,
  IdempotencyConflictError,
  InvalidCursorError,
  InvalidTransitionError,
  LIMITS,
  ORDER_STATUSES,
  OrderNotFoundError,
  OrderStore,
  validateNewOrder,
  VersionConflictError,
} from './orders.js';
import { Router } from './router.js';

const IDEMPOTENCY_KEY = /^[A-Za-z0-9_.:-]{1,128}$/;
const IF_MATCH = /^(?:W\/)?"v(\d{1,15})"$/;
// Probe and scrape traffic is logged at debug so it does not drown real requests.
const QUIET_ROUTES = new Set(['/healthz/live', '/healthz/ready', '/metrics']);

const etagFor = (order) => `"v${order.version}"`;

function toHttpError(error) {
  if (error instanceof HttpError) return error;
  if (error instanceof OrderNotFoundError) return new HttpError(404, 'Not Found', error.message);
  if (error instanceof InvalidTransitionError) return new HttpError(409, 'Conflict', error.message);
  if (error instanceof VersionConflictError) return new HttpError(412, 'Precondition Failed', error.message);
  if (error instanceof IdempotencyConflictError) return new HttpError(422, 'Unprocessable Content', error.message);
  if (error instanceof InvalidCursorError) return new HttpError(400, 'Bad Request', error.message);
  if (error instanceof CapacityError) {
    return new HttpError(503, 'Service Unavailable', error.message, { headers: { 'retry-after': '60' } });
  }
  if (error instanceof URIError) return new HttpError(400, 'Bad Request', 'The URL is not correctly encoded.');
  return undefined;
}

function validationError(errors) {
  return new HttpError(422, 'Unprocessable Content', 'The request did not pass validation.', {
    extensions: { errors },
  });
}

function parseListQuery(searchParams) {
  const status = searchParams.get('status') ?? undefined;
  if (status !== undefined && !ORDER_STATUSES.includes(status)) {
    throw new HttpError(400, 'Bad Request', `status must be one of ${ORDER_STATUSES.join(', ')}.`);
  }
  const rawLimit = searchParams.get('limit');
  let limit = LIMITS.defaultPageSize;
  if (rawLimit !== null) {
    limit = Number(rawLimit);
    if (!/^\d+$/.test(rawLimit) || limit < 1 || limit > LIMITS.maxPageSize) {
      throw new HttpError(400, 'Bad Request', `limit must be an integer from 1 to ${LIMITS.maxPageSize}.`);
    }
  }
  const cursor = searchParams.get('cursor') ?? undefined;
  if (cursor !== undefined && (cursor.length === 0 || cursor.length > 64)) {
    throw new InvalidCursorError();
  }
  return { status, limit, cursor };
}

function parseIfMatch(header) {
  if (header === undefined || header.trim() === '*') return undefined;
  const match = IF_MATCH.exec(header.trim());
  if (!match) {
    throw new HttpError(400, 'Bad Request', 'If-Match must be an ETag returned by this API, for example "v2".');
  }
  return Number(match[1]);
}

export function createApp({
  config,
  logger,
  version = '0.0.0',
  store = new OrderStore({ maxOrders: config.maxOrders }),
  registry = new Registry(),
  readiness = { ready: true },
}) {
  // ---- Metrics ---------------------------------------------------------------
  // `route` is the route PATTERN, never the raw path, so order IDs cannot
  // explode the number of time series.
  const httpRequests = registry.counter('http_requests_total', 'HTTP requests served.', ['method', 'route', 'status']);
  const httpDuration = registry.histogram(
    'http_request_duration_seconds',
    'HTTP request latency in seconds.',
    ['method', 'route'],
  );
  const ordersCreated = registry.counter('orders_created_total', 'Orders created (idempotent replays excluded).', ['currency']);
  const orderTransitions = registry.counter('order_status_transitions_total', 'Order status changes.', ['from', 'to']);
  const ordersStored = registry.gauge('orders_stored', 'Orders currently held in the store.');
  const heapUsed = registry.gauge('nodejs_heap_used_bytes', 'V8 heap in use.');
  const residentMemory = registry.gauge('process_resident_memory_bytes', 'Resident set size.');
  const uptime = registry.gauge('process_uptime_seconds', 'Seconds since the process started.');
  const info = registry.gauge('app_info', 'Build information; the value is always 1.', ['version', 'environment']);
  info.set({ version, environment: config.environment }, 1);
  registry.addCollector(() => {
    const memory = process.memoryUsage();
    heapUsed.set({}, memory.heapUsed);
    residentMemory.set({}, memory.rss);
    uptime.set({}, Math.round(process.uptime()));
    ordersStored.set({}, store.size);
  });

  const openApi = buildOpenApi({ version, serviceName: config.serviceName });

  // ---- Routes ------------------------------------------------------------------
  const router = new Router()
    .add('GET', '/', ({ res }) => {
      sendJson(res, 200, { service: config.serviceName, version, environment: config.environment });
    })
    .add('GET', '/healthz/live', ({ res }) => sendJson(res, 200, { status: 'ok' }))
    .add('GET', '/healthz/ready', ({ res }) => {
      if (readiness.ready) sendJson(res, 200, { status: 'ready' });
      else sendJson(res, 503, { status: 'draining' });
    })
    .add('GET', '/metrics', ({ res }) => sendText(res, 200, registry.render(), METRICS_CONTENT_TYPE))
    .add('GET', '/v3/api-docs', ({ res }) => sendJson(res, 200, openApi))
    .add('GET', '/api/orders', ({ res, url }) => {
      sendJson(res, 200, store.list(parseListQuery(url.searchParams)));
    })
    .add('POST', '/api/orders', async ({ req, res }) => {
      const idempotencyKey = req.headers['idempotency-key'];
      if (idempotencyKey !== undefined && !IDEMPOTENCY_KEY.test(idempotencyKey)) {
        throw new HttpError(400, 'Bad Request', 'Idempotency-Key must be 1-128 characters: letters, digits, "_", ".", ":" or "-".');
      }
      const { value, errors } = validateNewOrder(await readJson(req, config.maxBodyBytes));
      if (errors) throw validationError(errors);

      const { order, replayed } = store.create(value, { idempotencyKey });
      if (!replayed) ordersCreated.inc({ currency: order.currency });
      sendJson(res, 201, order, {
        location: `/api/orders/${order.id}`,
        etag: etagFor(order),
        ...(replayed ? { 'idempotent-replayed': 'true' } : {}),
      });
    })
    .add('GET', '/api/orders/:id', ({ res, params }) => {
      const order = store.get(params.id);
      sendJson(res, 200, order, { etag: etagFor(order) });
    })
    .add('PATCH', '/api/orders/:id', async ({ req, res, params }) => {
      const expectedVersion = parseIfMatch(req.headers['if-match']);
      const body = await readJson(req, config.maxBodyBytes);
      const fields = body !== null && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : null;
      if (!fields || fields.length !== 1 || fields[0] !== 'status' || !ORDER_STATUSES.includes(body.status)) {
        throw validationError([{ field: 'status', message: `send exactly { "status": one of ${ORDER_STATUSES.join(', ')} }` }]);
      }
      const { order, from } = store.transition(params.id, body.status, { expectedVersion });
      orderTransitions.inc({ from, to: order.status });
      sendJson(res, 200, order, { etag: etagFor(order) });
    });

  // ---- Request pipeline ----------------------------------------------------------
  async function handle(req, res) {
    const started = process.hrtime.bigint();
    const requestId = sanitiseRequestId(req.headers['x-request-id']) ?? randomUUID();
    res.setHeader('x-request-id', requestId);
    const log = logger.child({ requestId });

    let route = 'unmatched';
    let pathname = req.url;

    res.once('close', () => {
      const seconds = Number(process.hrtime.bigint() - started) / 1e9;
      const status = res.writableFinished ? String(res.statusCode) : 'aborted';
      httpRequests.inc({ method: req.method, route, status });
      httpDuration.observe({ method: req.method, route }, seconds);
      const fields = { method: req.method, route, path: pathname, status, durationMs: Math.round(seconds * 1000) };
      if (QUIET_ROUTES.has(route)) log.debug('request', fields);
      else log.info('request', fields);
    });

    try {
      const url = new URL(req.url, 'http://localhost');
      pathname = url.pathname;
      const match = router.match(req.method, url.pathname);
      if (!match) {
        throw new HttpError(404, 'Not Found', `There is no resource at ${url.pathname}.`);
      }
      if (match.allowed) {
        throw new HttpError(405, 'Method Not Allowed', `Use ${match.allowed.join(', ')} on ${url.pathname}.`, {
          headers: { allow: match.allowed.join(', ') },
        });
      }
      route = match.route.pattern;
      await match.route.handler({ req, res, url, params: match.params });
    } catch (error) {
      const httpError = toHttpError(error);
      if (!httpError) {
        log.error('unhandled error', { error });
      }
      if (res.headersSent || res.destroyed) {
        return;
      }
      sendProblem(res, httpError ?? new HttpError(500, 'Internal Server Error', 'Something went wrong. Quote the x-request-id when reporting it.'), pathname);
    }
  }

  return { handle, registry, store, readiness, openApi };
}
