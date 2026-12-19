// HTTP helpers: JSON responses, RFC 9457 problem details, bounded body reads.

export const SECURITY_HEADERS = Object.freeze({
  'x-content-type-options': 'nosniff',
  'cache-control': 'no-store',
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
  'referrer-policy': 'no-referrer',
  'cross-origin-resource-policy': 'same-origin',
});

const REQUEST_ID = /^[A-Za-z0-9._-]{1,128}$/;

export class HttpError extends Error {
  constructor(status, title, detail, { headers = {}, extensions = {}, closeConnection = false } = {}) {
    super(detail ?? title);
    this.name = 'HttpError';
    this.status = status;
    this.title = title;
    this.detail = detail;
    this.headers = headers;
    this.extensions = extensions;
    this.closeConnection = closeConnection;
  }
}

// Accept a caller's request ID only if it is safe to log and echo back.
export function sanitiseRequestId(value) {
  return typeof value === 'string' && REQUEST_ID.test(value) ? value : undefined;
}

export function sendJson(res, status, body, headers = {}, contentType = 'application/json; charset=utf-8') {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'content-type': contentType,
    'content-length': Buffer.byteLength(payload),
    ...headers,
  });
  res.end(payload);
}

export function sendText(res, status, text, contentType, headers = {}) {
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'content-type': contentType,
    'content-length': Buffer.byteLength(text),
    ...headers,
  });
  res.end(text);
}

export function sendProblem(res, error, instance) {
  const headers = { ...error.headers };
  if (error.closeConnection) {
    headers.connection = 'close';
  }
  const body = {
    type: 'about:blank',
    title: error.title,
    status: error.status,
    ...(error.detail ? { detail: error.detail } : {}),
    ...(instance ? { instance } : {}),
    ...error.extensions,
  };
  sendJson(res, error.status, body, headers, 'application/problem+json; charset=utf-8');
}

// Reads the request body into memory, refusing anything over maxBytes.
// Listeners rather than `for await`, so an oversized body can be refused with
// a 413 instead of the socket being torn down mid-request.
export function readBody(req, maxBytes) {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > maxBytes) {
    return Promise.reject(tooLarge(maxBytes));
  }

  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;

    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
    };
    const settle = (error, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve(value);
    };
    const onData = (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        req.pause();
        settle(tooLarge(maxBytes));
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => settle(null, Buffer.concat(chunks, size));
    const onError = (error) => settle(error);

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
}

export async function readJson(req, maxBytes) {
  const mediaType = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (mediaType !== 'application/json') {
    throw new HttpError(415, 'Unsupported Media Type', 'Send the request body as application/json.');
  }
  const body = await readBody(req, maxBytes);
  if (body.length === 0) {
    throw new HttpError(400, 'Bad Request', 'The request body is empty.');
  }
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    throw new HttpError(400, 'Bad Request', 'The request body is not valid JSON.');
  }
}

function tooLarge(maxBytes) {
  return new HttpError(413, 'Content Too Large', `The request body must be at most ${maxBytes} bytes.`, {
    closeConnection: true,
  });
}
