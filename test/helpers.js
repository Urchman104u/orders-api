import { start } from '../src/server.js';

export const VALID_ORDER = Object.freeze({
  customerId: 'cust-001',
  currency: 'NGN',
  items: [
    { sku: 'BOOK-001', quantity: 2, unitPriceMinor: 450000 },
    { sku: 'PEN-RED', quantity: 10, unitPriceMinor: 15000 },
  ],
});

// Starts the real server on an ephemeral port with logs captured in memory.
export async function startServer(env = {}) {
  const logs = [];
  const instance = await start({
    env: { HOST: '127.0.0.1', PORT: '0', LOG_LEVEL: 'debug', SHUTDOWN_DRAIN_MS: '0', SHUTDOWN_TIMEOUT_MS: '1000', ...env },
    write: (line) => logs.push(JSON.parse(line)),
  });
  const baseUrl = `http://127.0.0.1:${instance.port}`;
  return {
    ...instance,
    baseUrl,
    logs,
    request: (path, init) => fetch(`${baseUrl}${path}`, init),
    postJson: (path, body, headers = {}) =>
      fetch(`${baseUrl}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
      }),
    patchJson: (path, body, headers = {}) =>
      fetch(`${baseUrl}${path}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
      }),
    close: () => instance.shutdown('test'),
  };
}
