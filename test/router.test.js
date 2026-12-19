import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { Router } from '../src/router.js';

const noop = () => {};
const router = new Router()
  .add('GET', '/', noop)
  .add('GET', '/api/orders', noop)
  .add('POST', '/api/orders', noop)
  .add('GET', '/api/orders/:id', noop)
  .add('PATCH', '/api/orders/:id', noop)
  .add('GET', '/v3/api-docs', noop);

describe('Router', () => {
  it('matches static routes, with or without a trailing slash', () => {
    assert.equal(router.match('GET', '/api/orders').route.pattern, '/api/orders');
    assert.equal(router.match('GET', '/api/orders/').route.pattern, '/api/orders');
    assert.equal(router.match('GET', '/').route.pattern, '/');
  });

  it('extracts and decodes path parameters', () => {
    const { route, params } = router.match('PATCH', '/api/orders/a%20b');
    assert.equal(route.pattern, '/api/orders/:id');
    assert.deepEqual(params, { id: 'a b' });
  });

  it('escapes regex characters in static segments', () => {
    assert.ok(router.match('GET', '/v3/api-docs'));
    assert.equal(router.match('GET', '/v3/apiXdocs'), null);
  });

  it('answers HEAD with the GET handler', () => {
    assert.equal(router.match('HEAD', '/api/orders/1').route.method, 'GET');
  });

  it('lists allowed methods when only the method is wrong', () => {
    assert.deepEqual(router.match('DELETE', '/api/orders/1'), { allowed: ['GET', 'HEAD', 'PATCH'] });
    assert.deepEqual(router.match('PUT', '/api/orders'), { allowed: ['GET', 'HEAD', 'POST'] });
  });

  it('returns null for unknown paths', () => {
    assert.equal(router.match('GET', '/nope'), null);
    assert.equal(router.match('GET', '/api/orders/1/items'), null);
  });

  it('throws URIError for malformed encoding so the app can answer 400', () => {
    assert.throws(() => router.match('GET', '/api/orders/%E0%A4%A'), URIError);
  });
});
