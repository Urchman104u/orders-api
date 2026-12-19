// OpenAPI 3.1 description of the API, served at /v3/api-docs.
// The delivery pipeline's optional API Management step imports the live spec
// from that path, so the published contract always matches the running code.

import { LIMITS, ORDER_STATUSES } from './orders.js';

const problem = (description) => ({
  description,
  content: { 'application/problem+json': { schema: { $ref: '#/components/schemas/Problem' } } },
});

export function buildOpenApi({ version, serviceName = 'orders-api' }) {
  return {
    openapi: '3.1.0',
    info: {
      title: 'Orders API',
      version,
      description: `${serviceName}: create orders and move them through pending -> confirmed -> shipped (or cancelled).`,
      license: { name: 'MIT', identifier: 'MIT' },
    },
    servers: [{ url: '/' }],
    tags: [{ name: 'orders' }, { name: 'operations' }],
    paths: {
      '/api/orders': {
        get: {
          tags: ['orders'],
          operationId: 'listOrders',
          summary: 'List orders, oldest first, one page at a time',
          parameters: [
            { name: 'status', in: 'query', schema: { type: 'string', enum: [...ORDER_STATUSES] } },
            {
              name: 'limit',
              in: 'query',
              schema: { type: 'integer', minimum: 1, maximum: LIMITS.maxPageSize, default: LIMITS.defaultPageSize },
            },
            { name: 'cursor', in: 'query', schema: { type: 'string' }, description: 'nextCursor from the previous page' },
          ],
          responses: {
            200: {
              description: 'A page of orders',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/OrderPage' } } },
            },
            400: problem('Invalid query parameter'),
          },
        },
        post: {
          tags: ['orders'],
          operationId: 'createOrder',
          summary: 'Create an order',
          parameters: [
            {
              name: 'Idempotency-Key',
              in: 'header',
              required: false,
              schema: { type: 'string', pattern: '^[A-Za-z0-9_.:-]{1,128}$' },
              description: 'Retries with the same key and body return the original order instead of a duplicate.',
            },
          ],
          requestBody: {
            required: true,
            content: { 'application/json': { schema: { $ref: '#/components/schemas/NewOrder' } } },
          },
          responses: {
            201: {
              description: 'Created (or replayed, see the Idempotent-Replayed header)',
              headers: {
                Location: { schema: { type: 'string' } },
                ETag: { schema: { type: 'string' } },
              },
              content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } },
            },
            400: problem('Malformed request'),
            413: problem('Body too large'),
            415: problem('Body is not JSON'),
            422: problem('Validation failed, or Idempotency-Key reused with a different body'),
            503: problem('Store is full'),
          },
        },
      },
      '/api/orders/{id}': {
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        get: {
          tags: ['orders'],
          operationId: 'getOrder',
          summary: 'Get one order',
          responses: {
            200: {
              description: 'The order',
              headers: { ETag: { schema: { type: 'string' } } },
              content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } },
            },
            404: problem('No such order'),
          },
        },
        patch: {
          tags: ['orders'],
          operationId: 'changeOrderStatus',
          summary: 'Move an order to a new status',
          parameters: [
            {
              name: 'If-Match',
              in: 'header',
              required: false,
              schema: { type: 'string' },
              description: 'ETag from a previous read; the change is refused if the order changed since.',
            },
          ],
          requestBody: {
            required: true,
            content: { 'application/json': { schema: { $ref: '#/components/schemas/StatusChange' } } },
          },
          responses: {
            200: {
              description: 'The updated order',
              headers: { ETag: { schema: { type: 'string' } } },
              content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } },
            },
            400: problem('Malformed request'),
            404: problem('No such order'),
            409: problem('Transition not allowed from the current status'),
            412: problem('If-Match does not match the current version'),
            422: problem('Validation failed'),
          },
        },
      },
      '/healthz/live': {
        get: { tags: ['operations'], operationId: 'liveness', summary: 'Liveness probe', responses: { 200: { description: 'Process is up' } } },
      },
      '/healthz/ready': {
        get: {
          tags: ['operations'],
          operationId: 'readiness',
          summary: 'Readiness probe',
          responses: { 200: { description: 'Accepting traffic' }, 503: { description: 'Draining for shutdown' } },
        },
      },
      '/metrics': {
        get: { tags: ['operations'], operationId: 'metrics', summary: 'Prometheus metrics', responses: { 200: { description: 'Text exposition format' } } },
      },
    },
    components: {
      schemas: {
        NewOrder: {
          type: 'object',
          additionalProperties: false,
          required: ['customerId', 'currency', 'items'],
          properties: {
            customerId: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,64}$' },
            currency: { type: 'string', pattern: '^[A-Z]{3}$', examples: ['NGN', 'USD'] },
            items: { type: 'array', minItems: 1, maxItems: LIMITS.maxItems, items: { $ref: '#/components/schemas/OrderItem' } },
          },
        },
        OrderItem: {
          type: 'object',
          additionalProperties: false,
          required: ['sku', 'quantity', 'unitPriceMinor'],
          properties: {
            sku: { type: 'string', pattern: '^[A-Z0-9][A-Z0-9-]{1,31}$' },
            quantity: { type: 'integer', minimum: 1, maximum: LIMITS.maxQuantity },
            unitPriceMinor: {
              type: 'integer',
              minimum: 0,
              maximum: LIMITS.maxUnitPriceMinor,
              description: 'Price in minor units (kobo, cents) to avoid floating-point money.',
            },
          },
        },
        Order: {
          type: 'object',
          required: ['id', 'customerId', 'currency', 'items', 'totalMinor', 'status', 'version', 'createdAt', 'updatedAt'],
          properties: {
            id: { type: 'string', format: 'uuid' },
            customerId: { type: 'string' },
            currency: { type: 'string' },
            items: { type: 'array', items: { $ref: '#/components/schemas/OrderItem' } },
            totalMinor: { type: 'integer' },
            status: { type: 'string', enum: [...ORDER_STATUSES] },
            version: { type: 'integer', minimum: 1 },
            createdAt: { type: 'string', format: 'date-time' },
            updatedAt: { type: 'string', format: 'date-time' },
          },
        },
        OrderPage: {
          type: 'object',
          required: ['items', 'nextCursor'],
          properties: {
            items: { type: 'array', items: { $ref: '#/components/schemas/Order' } },
            nextCursor: { type: ['string', 'null'] },
          },
        },
        StatusChange: {
          type: 'object',
          additionalProperties: false,
          required: ['status'],
          properties: { status: { type: 'string', enum: [...ORDER_STATUSES] } },
        },
        Problem: {
          type: 'object',
          description: 'RFC 9457 problem details',
          required: ['type', 'title', 'status'],
          properties: {
            type: { type: 'string' },
            title: { type: 'string' },
            status: { type: 'integer' },
            detail: { type: 'string' },
            instance: { type: 'string' },
            errors: {
              type: 'array',
              items: {
                type: 'object',
                required: ['field', 'message'],
                properties: { field: { type: 'string' }, message: { type: 'string' } },
              },
            },
          },
        },
      },
    },
  };
}
