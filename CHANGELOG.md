# Changelog

All notable changes are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and the project uses [Semantic Versioning](https://semver.org/). The tag is also the version of `deploy/base`
that environments pull, so a manifest change ships with a release.

## [1.0.0] - 2026-12-19

### Added
- Orders API on Node.js 26 with zero runtime dependencies: create, list (keyset pagination), get and status
  changes, with idempotency keys, ETags / If-Match, RFC 9457 problem details and integer minor-unit money.
- Probes, graceful SIGTERM drain, structured logs, Prometheus metrics, OpenAPI 3.1 at `/v3/api-docs`.
- 79 tests with a coverage gate; dependency-free lint; OpenAPI drift check.
- Distroless non-root image with the tests running inside `docker build`.
- `deploy/base` Kustomize manifests that pass the platform's Kyverno policies and Pod Security `restricted`.
- `azure-pipelines.yml` extending `ci-cloud-workflow.yml` from azure-pipelines-templates v1.1.0.
- GitHub Actions: tests, container smoke test, Trivy gate and SBOM, kubeconform, pipeline contract check.
