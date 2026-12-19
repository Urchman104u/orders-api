# ADR 0001: Node.js with zero runtime dependencies

- **Status:** Accepted
- **Date:** 2026-12-19

## Context

The service exists to exercise a delivery pipeline and a platform. It needs HTTP routing, JSON validation,
logging and Prometheus metrics. The usual answer is a framework plus four or five libraries, which brings a
few hundred transitive packages.

## Decision

Use Node.js 26 LTS and its standard library only (`node:http`, `node:crypto`, `node:test`), with small
in-house modules for routing, metrics and logging.

## Consequences

- No `node_modules` in the image, nothing for Dependabot to chase and no transitive CVEs: the Trivy findings
  are limited to the distroless base, and the SBOM is short enough to read.
- The in-house pieces are small (the metrics registry is about 200 lines) and fully tested, but they are
  code I own. For a larger service I would adopt Fastify and `prom-client` and accept the dependency cost.
- `node:test` with built-in V8 coverage replaces Jest/c8; the coverage flag is still marked experimental in
  Node 26, so the thresholds are deliberately below the current numbers.
- The template has no `node` app type, so the pipeline uses `container-only` and relies on ADR 0002.
