# orders-api

[![ci](https://github.com/Urchman104u/orders-api/actions/workflows/ci.yml/badge.svg)](https://github.com/Urchman104u/orders-api/actions/workflows/ci.yml)
![Node.js 26 LTS](https://img.shields.io/badge/Node.js-26_LTS-339933?logo=nodedotjs&logoColor=white)
![Zero runtime dependencies](https://img.shields.io/badge/runtime_dependencies-0-success)
![Distroless](https://img.shields.io/badge/image-distroless_nonroot-4285F4)
![Azure Pipelines](https://img.shields.io/badge/Azure_Pipelines-templates_v1.1.0-0078D7?logo=azurepipelines&logoColor=white)
![Argo CD](https://img.shields.io/badge/Argo_CD-GitOps-EF7B4D?logo=argo&logoColor=white)
![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)

A small, production-shaped **Orders REST API** and the **end-to-end delivery path** around it: from `git push`,
through my reusable [Azure Pipelines templates](https://github.com/Urchman104u/azure-pipelines-templates), to a
verified rollout on my [AKS GitOps platform](https://github.com/Urchman104u/aks-gitops-platform), with no
`kubectl apply` anywhere.

The service is deliberately simple. The point is everything a real service needs to be **safe to ship**: tests
that gate the image build, a minimal non-root image, health probes and graceful shutdown that match Kubernetes,
metrics, a published API contract, image promotion by digest, least-privilege deploy rights and one-commit rollback.

![Delivery flow](docs/images/delivery-flow.png)

## What it demonstrates

| Area | Implementation |
|---|---|
| **API design** | Validation with every error reported at once (RFC 9457 problem details), **idempotent creates** (`Idempotency-Key`), **optimistic concurrency** (`ETag` / `If-Match` → 412), a status state machine (409 on illegal moves), keyset pagination with opaque cursors, money in integer minor units |
| **Runtime behaviour** | Structured JSON logs with request IDs, Prometheus metrics labelled by route pattern (no cardinality blow-up), body size limits (413), request timeouts, security headers |
| **Kubernetes fit** | Startup/readiness/liveness probes; on SIGTERM readiness fails first, then the app drains and closes, all inside `terminationGracePeriodSeconds` |
| **Supply chain** | **Zero runtime dependencies**, distroless Node.js 26 image as UID 65532; tests, lint and the OpenAPI drift check run **inside `docker build`**, so no pipeline can produce an image from failing code; Trivy gate + CycloneDX SBOM |
| **Delivery** | `azure-pipelines.yml` extends `ci-cloud-workflow.yml@v1.1.0`: build → scan → push → ConfigMap → **commit the image digest to GitOps** → wait for Argo CD → rollout status. Prod waits for an approval |
| **Platform contract** | `deploy/base` (Kustomize) is released with the code; the platform pulls it at a tag. A CI check proves `azure-pipelines.yml` matches the template's parameters **at the pinned tag**, and that the names it uses exist in the manifests |
| **Least privilege** | The pipeline identity has AcrPush and AKS RBAC Writer on **its own two namespaces only** (Terraform in the platform repo). Argo CD applies everything else |

## Quick start (local)

Requires Node.js 24 or later. There is nothing to install.

```bash
npm start                           # http://localhost:8080
npm test                            # 79 unit + integration tests
npm run test:ci                     # same, with the coverage gate (lines 90, branches 85, functions 90)
npm run lint
```

```bash
curl -s -X POST localhost:8080/api/orders \
  -H 'content-type: application/json' -H 'idempotency-key: demo-1' \
  -d '{"customerId":"c-42","currency":"NGN","items":[{"sku":"BOOK-001","quantity":2,"unitPriceMinor":450000}]}'

curl -s localhost:8080/api/orders?limit=10
curl -s -X PATCH localhost:8080/api/orders/<id> -H 'content-type: application/json' \
  -H 'if-match: "v1"' -d '{"status":"confirmed"}'
curl -s localhost:8080/metrics
```

With Docker:

```bash
docker build -t orders-api .        # fails if any test fails
docker run --rm -p 8080:8080 --read-only --cap-drop ALL orders-api
```

## API

Full contract: [docs/openapi.json](docs/openapi.json) (also served live at `/v3/api-docs`, where the pipeline's
optional API Management step imports it from).

| Method | Path | Notes |
|---|---|---|
| `POST` | `/api/orders` | 201 + `Location` + `ETag`. Retry with the same `Idempotency-Key` returns the original order (`Idempotent-Replayed: true`); same key, different body → 422 |
| `GET` | `/api/orders` | `?status=&limit=1-100&cursor=`; returns `{ items, nextCursor }` |
| `GET` | `/api/orders/{id}` | 200 + `ETag`, or 404 |
| `PATCH` | `/api/orders/{id}` | `{ "status": … }`; `pending → confirmed → shipped`, or `→ cancelled`. 409 on an illegal move, 412 on a stale `If-Match` |
| `GET` | `/healthz/live`, `/healthz/ready` | Probes; ready returns 503 while draining |
| `GET` | `/metrics` | Prometheus text format |

Errors are `application/problem+json` (RFC 9457), with an `errors` array for validation failures and the
`x-request-id` echoed on every response.

## Configuration

| Variable | Default | Source in the cluster |
|---|---|---|
| `PORT` | `8080` | Deployment |
| `LOG_LEVEL` | `info` | ConfigMap `orders-api-config`, written by the pipeline (`appConfig`) |
| `ENVIRONMENT` | `local` | ConfigMap (the template sets `sandbox` or `prod`) |
| `MAX_BODY_BYTES` / `MAX_ORDERS` / `REQUEST_TIMEOUT_MS` | 64 KiB / 10,000 / 10 s | defaults |
| `SHUTDOWN_DRAIN_MS` / `SHUTDOWN_TIMEOUT_MS` | 5 s / 20 s | Deployment (grace period is 30 s) |

Invalid values stop the process at start-up with every problem listed.

## How a change reaches production

1. Push to `dev`. GitHub Actions runs lint, tests, the image build and smoke test, Trivy, kubeconform and the
   pipeline contract check. Azure Pipelines builds the same image (tests inside), scans it and pushes it to ACR.
2. PrepareCluster checks its own RBAC in `orders-api-dev` and writes ConfigMap `orders-api-config`.
3. Promote commits `image: <acr>.azurecr.io/orders-api@sha256:…` to
   `aks-gitops-platform/gitops/apps/orders-api/sandbox/dev/deployment.yaml` (`[skip ci]`).
4. Argo CD syncs; Kyverno admits the pod (pinned image, probes, limits, hardened context); the rollout runs with
   `maxUnavailable: 0`. VerifyRollout waits until the Deployment shows that exact digest, then for rollout status.
5. Merge to `main`: the same steps into `orders-api-prod`, after an approval on the `orders-api-prod` environment.

**Rollback:** `git revert` the Promote commit in the platform repo. Argo CD redeploys the previous digest; nothing
is rebuilt.

Setting it up for real (Azure DevOps project, service connections, self-hosted agent, Terraform grants):
[docs/SETUP.md](docs/SETUP.md).

## Repository layout

```text
src/            server, app (routes, errors, access logs), orders domain, metrics, config, logger, OpenAPI
test/           node:test unit and integration tests (real HTTP server on an ephemeral port)
deploy/base     Kustomize base: Deployment, Service, HPA, PDB, NetworkPolicies, HTTPRoute, ServiceAccount
deploy/examples/local   an environment shaped like the platform's, rendered in CI
tools/pipeline-contract check.py + tests: azure-pipelines.yml vs the template at the pinned tag
scripts/        dependency-free lint, OpenAPI export/drift check
docs/           architecture, setup, ADRs, interview breakdown, openapi.json, diagram
Dockerfile      verify stage (lint, tests, coverage, drift) → distroless runtime
azure-pipelines.yml   the delivery pipeline (extends the shared template)
```

## Design decisions

| ADR | Decision |
|---|---|
| [0001](docs/adr/0001-zero-dependency-node-service.md) | Node.js with zero runtime dependencies |
| [0002](docs/adr/0002-tests-inside-the-image-build.md) | Tests run inside `docker build` |
| [0003](docs/adr/0003-app-owns-base-platform-owns-environments.md) | The app owns `deploy/base`; the platform owns environments and the digest |
| [0004](docs/adr/0004-api-correctness-features.md) | Idempotency keys, ETags and problem details from day one |

## Testing

| Layer | What | Where |
|---|---|---|
| Unit | config, logger, router, metrics, orders domain | `npm test` |
| Integration | every endpoint over real HTTP, limits, idempotency, concurrency, metrics labels, logs, shutdown, healthcheck | `npm test` |
| Coverage gate | lines 90 % · branches 85 % · functions 90 % (currently ~100 / 97 / 99) | `npm run test:ci`, CI, `docker build` |
| Container | hadolint, non-root user, smoke test with `--read-only --cap-drop ALL`, SIGTERM exit 0, Trivy, SBOM | CI |
| Manifests | yamllint, `kubectl kustomize`, kubeconform (Kubernetes + Gateway API schemas) | CI |
| Pipeline | `azure-pipelines.yml` vs the template's parameters at the pinned tag + 15 unit tests | CI |

## What I would add next

- A real database (PostgreSQL Flexible Server via workload identity) behind the same five store methods, with
  migrations as a pre-sync Argo CD hook
- OpenTelemetry traces, and SLO-based alerts on the existing metrics
- Progressive delivery (Argo Rollouts canary gated on error rate)
- Image signing on by default, with the platform's signature policy in Deny mode

## Related projects

- [azure-pipelines-templates](https://github.com/Urchman104u/azure-pipelines-templates): the pipeline this repo extends
- [aks-gitops-platform](https://github.com/Urchman104u/aks-gitops-platform): the cluster it runs on
- [azure-private-windows-vm-iac](https://github.com/Urchman104u/azure-private-windows-vm-iac): Terraform + Ansible for a private Windows VM

## License

[MIT](LICENSE)
