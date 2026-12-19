// Runtime configuration, read once at start-up from environment variables.
//
// In the cluster these come from two places:
//   - the Deployment spec (PORT, SERVICE_NAME)
//   - the ConfigMap <service>-config that the delivery pipeline writes before
//     each rollout (ENVIRONMENT, LOG_LEVEL, ...)
// Invalid values stop the process at start-up instead of failing later.

export const LOG_LEVELS = Object.freeze(['debug', 'info', 'warn', 'error']);

export class ConfigError extends Error {
  constructor(problems) {
    super(`Invalid configuration: ${problems.join('; ')}`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

function readInteger(env, name, fallback, { min, max }, problems) {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    problems.push(`${name} must be an integer between ${min} and ${max} (got "${raw}")`);
    return fallback;
  }
  return value;
}

export function loadConfig(env = process.env) {
  const problems = [];

  const logLevel = (env.LOG_LEVEL ?? 'info').trim().toLowerCase();
  if (!LOG_LEVELS.includes(logLevel)) {
    problems.push(`LOG_LEVEL must be one of ${LOG_LEVELS.join(', ')} (got "${env.LOG_LEVEL}")`);
  }

  const config = {
    serviceName: env.SERVICE_NAME?.trim() || 'orders-api',
    environment: env.ENVIRONMENT?.trim() || 'local',
    host: env.HOST?.trim() || '0.0.0.0',
    port: readInteger(env, 'PORT', 8080, { min: 0, max: 65535 }, problems),
    logLevel,
    maxBodyBytes: readInteger(env, 'MAX_BODY_BYTES', 64 * 1024, { min: 1024, max: 1024 * 1024 }, problems),
    maxOrders: readInteger(env, 'MAX_ORDERS', 10_000, { min: 1, max: 1_000_000 }, problems),
    requestTimeoutMs: readInteger(env, 'REQUEST_TIMEOUT_MS', 10_000, { min: 1_000, max: 120_000 }, problems),
    // How long to keep serving after SIGTERM while the readiness probe fails,
    // so Kubernetes and the gateway stop sending new traffic first.
    shutdownDrainMs: readInteger(env, 'SHUTDOWN_DRAIN_MS', 5_000, { min: 0, max: 60_000 }, problems),
    // Hard stop for in-flight requests once draining is over.
    shutdownTimeoutMs: readInteger(env, 'SHUTDOWN_TIMEOUT_MS', 20_000, { min: 1_000, max: 120_000 }, problems),
  };

  if (problems.length > 0) {
    throw new ConfigError(problems);
  }
  return Object.freeze(config);
}
