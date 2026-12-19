// Minimal method + path router with `:param` segments.
// Routes are matched in registration order. A path that exists with a
// different method yields the allowed methods, so the app can answer 405.

const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export class Router {
  #routes = [];

  add(method, pattern, handler) {
    const keys = [];
    const source = pattern
      .split('/')
      .map((segment) => {
        if (segment.startsWith(':')) {
          keys.push(segment.slice(1));
          return '([^/]+)';
        }
        return escapeRegex(segment);
      })
      .join('/');
    this.#routes.push({ method, pattern, keys, handler, regex: new RegExp(`^${source}/?$`) });
    return this;
  }

  match(method, pathname) {
    const allowed = new Set();
    for (const route of this.#routes) {
      const found = route.regex.exec(pathname);
      if (!found) continue;
      if (route.method === method || (method === 'HEAD' && route.method === 'GET')) {
        const params = {};
        route.keys.forEach((key, index) => {
          params[key] = decodeURIComponent(found[index + 1]);
        });
        return { route, params };
      }
      allowed.add(route.method);
      if (route.method === 'GET') allowed.add('HEAD');
    }
    return allowed.size > 0 ? { allowed: [...allowed].sort() } : null;
  }
}
