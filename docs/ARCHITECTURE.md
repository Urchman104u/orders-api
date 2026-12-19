# Architecture

![Delivery flow](images/delivery-flow.png)

## Code structure

| Module | Responsibility | Depends on |
|---|---|---|
| `src/server.js` | Process: config, HTTP server timeouts, listen, SIGTERM/SIGINT drain | app, config, logger |
| `src/app.js` | Routes, request IDs, access logs, metrics, mapping domain errors to HTTP | everything below |
| `src/orders.js` | Validation, status state machine, in-memory store with idempotency and versions | `node:crypto` only |
| `src/http.js` | JSON and problem responses, security headers, bounded body reads | nothing |
| `src/router.js` | Method + path matching with `:params`, 405 with `Allow` | nothing |
| `src/metrics.js` | Counters, gauges, histograms, collectors; Prometheus text format | nothing |
| `src/config.js`, `src/logger.js`, `src/openapi.js` | Environment parsing; JSON logs; OpenAPI 3.1 | nothing |

The domain (`orders.js`) knows nothing about HTTP, and `app.js` knows nothing about ports or signals. That is
what lets the integration tests start the real server on port 0 and drive it over HTTP in milliseconds.

## Request lifecycle

```text
request ─► request ID (caller's if safe, else UUID) ─► route match (404 / 405 + Allow)
        ─► handler: parse + validate ─► store ─► JSON response (+ ETag / Location)
        └─ any error ─► known domain error → 4xx problem; unknown → logged, generic 500
on close ─► http_requests_total{method,route,status} + latency histogram + one access log line
```

`route` is the **pattern** (`/api/orders/:id`), never the raw path, so order IDs cannot create unbounded
metric series.

## Shutdown sequence

```text
SIGTERM (kubelet)              t = 0      readiness → 503; still serving
endpoint removed, gateway      t ≈ 1-3 s  new requests stop arriving
drain window ends              t = 5 s    server.close(): stop accepting, finish in-flight, close idle keep-alives
hard stop                      t ≤ 25 s   remaining connections closed; exit 0
SIGKILL (grace period)         t = 30 s   never reached
```

## Delivery contract with the template and the platform

| The template uses | Value | Must match |
|---|---|---|
| `serviceName`, `k8sDeploymentName` | `orders-api` | Deployment name and **first** container name in `deploy/base` |
| `k8sServiceName`, `k8sServicePort` | `orders-api`, `80` | Service in `deploy/base` |
| `gitOpsManifestRoot` + layout | `gitops/apps/orders-api/{sandbox/<branch>,prod}/deployment.yaml` | The platform's `apps-*` ApplicationSets |
| `sandbox.namespace` (prefix), `prod.namespace` | `orders-api` → `orders-api-<branch>`, `orders-api-prod` | Kustomization namespaces, `apps` AppProject, Terraform grants |
| ConfigMap | `orders-api-config` | `envFrom` (optional) in the Deployment |
| `openApiPath` | `/v3/api-docs` | Route in `src/app.js` |

`tools/pipeline-contract/check.py` verifies the left and right columns of this repo in CI; the platform's
validator verifies its side.

## Security controls

| Control | Where |
|---|---|
| No runtime dependencies; distroless image; UID 65532; no shell | `package.json`, `Dockerfile` |
| Read-only root filesystem, all capabilities dropped, no privilege escalation, seccomp RuntimeDefault | `deploy/base/deployment.yaml` (and the CI smoke test runs the image the same way) |
| Default-deny NetworkPolicies; ingress only from the Envoy proxies; egress only DNS | `deploy/base/networkpolicy.yaml` |
| Probes and `/metrics` not published through the gateway | `deploy/base/httproute.yaml` |
| Body limits, request timeouts, strict JSON content type, unknown fields rejected | `src/http.js`, `src/orders.js` |
| No internal details in 500 responses; request ID for correlation | `src/app.js` |
| Image scanned (Trivy) in GitHub and in the pipeline; SBOM; optional cosign signing | CI, template |
| Deployed by digest; pipeline identity limited to two namespaces | template, platform Terraform |
