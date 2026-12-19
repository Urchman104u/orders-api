import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createLogger } from '../src/logger.js';

const capture = (options) => {
  const lines = [];
  const logger = createLogger({ write: (line) => lines.push(JSON.parse(line)), now: () => new Date('2026-01-01T00:00:00Z'), ...options });
  return { logger, lines };
};

describe('createLogger', () => {
  it('writes one JSON object per line with time, level and message', () => {
    const { logger, lines } = capture({ base: { service: 'orders-api' } });
    logger.info('hello', { orderId: 'o1' });
    assert.deepEqual(lines, [{ time: '2026-01-01T00:00:00.000Z', level: 'info', msg: 'hello', service: 'orders-api', orderId: 'o1' }]);
  });

  it('drops entries below the configured level', () => {
    const { logger, lines } = capture({ level: 'warn' });
    logger.debug('a');
    logger.info('b');
    logger.warn('c');
    logger.error('d');
    assert.deepEqual(lines.map((line) => line.msg), ['c', 'd']);
    assert.equal(logger.isEnabled('info'), false);
    assert.equal(logger.isEnabled('error'), true);
  });

  it('falls back to info for an unknown level', () => {
    const { logger, lines } = capture({ level: 'chatty' });
    logger.debug('hidden');
    logger.info('shown');
    assert.deepEqual(lines.map((line) => line.msg), ['shown']);
  });

  it('serialises errors with name, message and stack', () => {
    const { logger, lines } = capture();
    logger.error('failed', { error: new TypeError('boom') });
    assert.equal(lines[0].error.name, 'TypeError');
    assert.equal(lines[0].error.message, 'boom');
    assert.match(lines[0].error.stack, /TypeError: boom/);
  });

  it('child loggers add fields without changing the parent', () => {
    const { logger, lines } = capture({ base: { service: 's' } });
    logger.child({ requestId: 'r1' }).info('child');
    logger.info('parent');
    assert.equal(lines[0].requestId, 'r1');
    assert.equal(lines[0].service, 's');
    assert.equal(lines[1].requestId, undefined);
  });

  it('writes to stdout by default', (t) => {
    const write = t.mock.method(process.stdout, 'write', () => true);
    createLogger().info('to stdout');
    assert.equal(write.mock.callCount(), 1);
    assert.match(write.mock.calls[0].arguments[0], /"msg":"to stdout"/);
  });
});
