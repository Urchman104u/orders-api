import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { ConfigError } from '../src/config.js';
import { createShutdown, readVersion, start } from '../src/server.js';
import { startServer } from './helpers.js';

const healthcheck = fileURLToPath(new URL('../src/healthcheck.js', import.meta.url));

function runHealthcheck(port) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [healthcheck], { env: { ...process.env, PORT: String(port) } });
    child.on('exit', (code) => resolve(code));
  });
}

describe('server', () => {
  it('reads its version from package.json', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    assert.equal(readVersion(), pkg.version);
  });

  it('refuses to start with invalid configuration', async () => {
    await assert.rejects(start({ env: { PORT: 'eighty' }, write: () => {} }), ConfigError);
  });

  it('fails to start when the port is taken', async () => {
    const first = await startServer();
    try {
      await assert.rejects(
        start({ env: { HOST: '127.0.0.1', PORT: String(first.port), LOG_LEVEL: 'error' }, write: () => {} }),
        /EADDRINUSE/,
      );
    } finally {
      await first.close();
    }
  });

  it('drains: readiness fails first, then the server closes, and shutdown is idempotent', async () => {
    const server = await startServer({ SHUTDOWN_DRAIN_MS: '150' });
    const first = server.shutdown('SIGTERM');
    const second = server.shutdown('SIGTERM');
    assert.equal(first, second);

    // During the drain window the server still answers, but reports draining.
    const ready = await fetch(`${server.baseUrl}/healthz/ready`, { headers: { connection: 'close' } });
    assert.equal(ready.status, 503);

    await first;
    assert.equal(server.server.listening, false);
    const messages = server.logs.map((line) => line.msg);
    assert.ok(messages.indexOf('shutdown started') < messages.indexOf('shutdown complete'));
  });

  it('force-closes connections that outlive the shutdown timeout', async () => {
    const logs = [];
    const fakeServer = {
      closed: false,
      forced: false,
      close(callback) {
        this.callback = callback;
      },
      closeIdleConnections() {},
      closeAllConnections() {
        this.forced = true;
        this.callback();
      },
    };
    const logger = { info: () => {}, warn: (msg) => logs.push(msg) };
    const shutdown = createShutdown({ server: fakeServer, readiness: { ready: true }, logger, drainMs: 0, timeoutMs: 20 });
    await shutdown();
    assert.equal(fakeServer.forced, true);
    assert.match(logs[0], /shutdown timeout/);
  });

  it('container healthcheck exits 0 when healthy and 1 when not', async () => {
    const server = await startServer();
    try {
      assert.equal(await runHealthcheck(server.port), 0);
    } finally {
      await server.close();
    }
    assert.equal(await runHealthcheck(server.port), 1);
  });
});
