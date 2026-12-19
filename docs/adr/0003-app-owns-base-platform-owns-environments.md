# ADR 0003: The app owns deploy/base; the platform owns environments and the digest

- **Status:** Accepted
- **Date:** 2026-12-19

## Context

Someone must own the Kubernetes manifests. If the app repo owns everything, the platform team has no review
point for namespaces, hostnames or policy, and CI commits to the repo that triggers CI. If the platform repo
owns everything, every probe or memory-limit change becomes a cross-team ticket.

## Decision

- `deploy/base` lives here and is released with the code (git tag = manifest version).
- Each environment in `aks-gitops-platform/gitops/apps/orders-api/` pulls the base at a tag and adds only the
  namespace, hostname, replica floor and the image.
- The pipeline owns exactly one line: the image digest in each environment's `deployment.yaml`.

## Consequences

- Image promotion (frequent, automated) and manifest promotion (deliberate, a `?ref=` bump in a reviewed PR)
  are separate, and each environment can be on a different manifest version.
- Rollback of either is a `git revert` in the platform repo.
- The contract between the two repos (names, ports, container order, OpenAPI path) is checked by CI on both
  sides, because a mismatch would otherwise only surface during a deployment.
- `deploy/examples/local` mirrors an environment folder so CI here proves the base still composes.
