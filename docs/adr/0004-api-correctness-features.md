# ADR 0004: Idempotency keys, ETags and problem details from day one

- **Status:** Accepted
- **Date:** 2026-12-19

## Context

Clients of an orders API retry: on timeouts, on 503s during a rollout, from mobile networks. Two people can
change the same order at once. Error formats tend to be invented per endpoint and then frozen by clients.

## Decision

- `Idempotency-Key` on `POST /api/orders`: a retry with the same key and body returns the original order
  (`Idempotent-Replayed: true`); the same key with a different body is rejected with 422, following the IETF
  Idempotency-Key draft. Replays still work when the store is full.
- Every order has a `version`, exposed as an `ETag`; `PATCH` honours `If-Match` and answers 412 when stale.
- Status changes follow an explicit state machine; illegal moves are 409 with the allowed next states.
- All errors are RFC 9457 problem details, with an `errors` array listing every validation failure.
- Money is an integer in minor units; list endpoints use opaque keyset cursors, not offsets.

## Consequences

- Rolling updates and client retries cannot create duplicate orders or lost updates.
- These are much harder to add once clients exist, so they are cheap insurance now.
- With a real database, the idempotency record and the order must be written in one transaction; the store
  interface already returns both together.
