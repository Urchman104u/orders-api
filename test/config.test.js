import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ConfigError, loadConfig } from '../src/config.js';

describe('loadConfig', () => {
  it('uses safe defaults when nothing is set', () => {
    const config = loadConfig({});
    assert.equal(config.serviceName, 'orders-api');
    assert.equal(config.environment, 'local');
    assert.equal(config.host, '0.0.0.0');
    assert.equal(config.port, 8080);
    assert.equal(config.logLevel, 'info');
    assert.equal(config.maxBodyBytes, 65536);
    assert.equal(config.maxOrders, 10000);
    assert.equal(config.shutdownDrainMs, 5000);
    assert.ok(Object.isFrozen(config));
  });

  it('reads overrides, trimming and normalising the log level', () => {
    const config = loadConfig({
      SERVICE_NAME: ' orders ',
      ENVIRONMENT: 'sandbox',
      PORT: '9090',
      LOG_LEVEL: ' WARN ',
      MAX_ORDERS: '5',
      SHUTDOWN_DRAIN_MS: '0',
    });
    assert.equal(config.serviceName, 'orders');
    assert.equal(config.environment, 'sandbox');
    assert.equal(config.port, 9090);
    assert.equal(config.logLevel, 'warn');
    assert.equal(config.maxOrders, 5);
    assert.equal(config.shutdownDrainMs, 0);
  });

  it('treats empty strings as unset', () => {
    assert.equal(loadConfig({ PORT: '  ', SERVICE_NAME: '' }).port, 8080);
  });

  it('reports every problem at once', () => {
    assert.throws(
      () => loadConfig({ PORT: '70000', LOG_LEVEL: 'verbose', MAX_BODY_BYTES: '1.5', REQUEST_TIMEOUT_MS: 'abc' }),
      (error) => {
        assert.ok(error instanceof ConfigError);
        assert.equal(error.problems.length, 4);
        assert.match(error.message, /PORT must be an integer between 0 and 65535/);
        assert.match(error.message, /LOG_LEVEL must be one of debug, info, warn, error/);
        return true;
      },
    );
  });
});
