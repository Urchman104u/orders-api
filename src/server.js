// Process entry point: configuration, HTTP server, graceful shutdown.
//
// Shutdown follows the Kubernetes termination sequence:
//   1. SIGTERM arrives; the readiness probe starts failing at once.
//   2. Keep serving for SHUTDOWN_DRAIN_MS while the endpoint is removed from
//      the Service and the gateway stops routing new requests here.
//   3. Stop accepting connections, let in-flight requests finish, and force
//      the rest closed after SHUTDOWN_TIMEOUT_MS.
// terminationGracePeriodSeconds in the Deployment must exceed steps 2 + 3.

import { readFileSync } from 'node:fs';
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { createLogger } from './logger.js';

export function readVersion() {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  return pkg.version;
}

export function createShutdown({ server, readiness, logger, drainMs, timeoutMs }) {
  let running;
  return function shutdown(reason = 'manual') {
    running ??= (async () => {
      logger.info('shutdown started', { reason, drainMs, timeoutMs });
      readiness.ready = false;
      await delay(drainMs);
      await new Promise((resolve) => {
        const force = setTimeout(() => {
          logger.warn('shutdown timeout reached; closing remaining connections');
          server.closeAllConnections();
        }, timeoutMs);
        force.unref();
        server.close(() => {
          clearTimeout(force);
          resolve();
        });
        server.closeIdleConnections();
      });
      logger.info('shutdown complete');
    })();
    return running;
  };
}

export async function start({ env = process.env, write } = {}) {
  const config = loadConfig(env);
  const version = readVersion();
  const logger = createLogger({
    level: config.logLevel,
    base: { service: config.serviceName, version, environment: config.environment },
    ...(write ? { write } : {}),
  });

  const readiness = { ready: false };
  const app = createApp({ config, logger, version, readiness });
  const server = http.createServer(
    {
      requestTimeout: config.requestTimeoutMs,
      headersTimeout: Math.min(config.requestTimeoutMs, 10_000),
      // Longer than typical proxy idle timeouts, so the proxy closes idle
      // connections first and never reuses one this server just closed.
      keepAliveTimeout: 65_000,
    },
    app.handle,
  );

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  readiness.ready = true;

  const { port } = server.address();
  logger.info('listening', { host: config.host, port });

  const shutdown = createShutdown({
    server,
    readiness,
    logger,
    drainMs: config.shutdownDrainMs,
    timeoutMs: config.shutdownTimeoutMs,
  });
  return { server, port, config, logger, shutdown, app };
}

/* node:coverage disable */
if (import.meta.main) {
  try {
    const { logger, shutdown } = await start();
    for (const signal of ['SIGTERM', 'SIGINT']) {
      process.once(signal, () => {
        shutdown(signal).then(
          () => process.exit(0),
          (error) => {
            logger.error('shutdown failed', { error });
            process.exit(1);
          },
        );
      });
    }
    process.on('unhandledRejection', (error) => {
      logger.error('unhandled promise rejection', { error });
      process.exit(1);
    });
  } catch (error) {
    process.stderr.write(`${JSON.stringify({ time: new Date().toISOString(), level: 'error', msg: 'startup failed', error: error.message })}\n`);
    process.exitCode = 1;
  }
}
/* node:coverage enable */
