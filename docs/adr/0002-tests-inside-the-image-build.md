# ADR 0002: Tests run inside the image build

- **Status:** Accepted
- **Date:** 2026-12-19

## Context

The shared template builds images with plain `docker build` and, for `container-only` services, runs no
language-specific test step. GitHub Actions runs the tests too, but that is a different system from the one
that produces the deployable image.

## Decision

The Dockerfile's first stage runs lint, the test suite with its coverage gate, and the OpenAPI drift check.
The runtime stage copies a marker file from that stage, so BuildKit cannot skip it.

## Consequences

- No pipeline, current or future, can produce an image from code whose tests fail. The guarantee travels with
  the Dockerfile instead of depending on pipeline configuration.
- Builds take a few seconds longer; the test stage is cached when sources are unchanged.
- Tests that need external services (a real database later) would not fit this model; those belong in a
  separate integration stage against a deployed environment.
