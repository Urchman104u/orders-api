// Container HEALTHCHECK for `docker run` (the image has no shell or curl).
// Kubernetes ignores HEALTHCHECK and uses the probes in the Deployment.
const port = process.env.PORT ?? '8080';

try {
  const response = await fetch(`http://127.0.0.1:${port}/healthz/live`, { signal: AbortSignal.timeout(2_000) });
  process.exitCode = response.ok ? 0 : 1;
} catch {
  process.exitCode = 1;
}
