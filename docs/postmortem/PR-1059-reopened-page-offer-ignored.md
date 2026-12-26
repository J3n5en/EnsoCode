# PR-1059: Reopened phone page waited 15s for a direct connection

- **PR**: #1059
- **Date**: 2026-12-26
- **Subsystem**: pairing / direct transport

## Root Cause

A reopened page restarts its negotiation generation at 1. While the host was still negotiating gen 1 for the previous page, it treated the new gen 1 offer as a repeated delivery and dropped it. The phone only retried after its 15s timeout plus backoff.

## Non-obvious Trap

- `gen` is unique within one page, not across pages. Any host callback guarded by `gen` alone also matches the previous page: a late answer was sent to the new page, and a late SDP failure closed the new connection.
- Browser candidates carry `ufrag`, but libdatachannel candidates do not, so a missing `ufrag` must be accepted.

## Invariant / Fence Test Added

- Invariant: the host deduplicates offers by SDP, matches callbacks by peer object, and drops candidates whose `ufrag` is not in the current offer.
- Fence: `packages/pair/src/direct/link.test.ts`, `src/main/services/pairRelayHold.test.ts` (`pnpm vitest run packages/pair/src/direct src/main/services/pairRelayHold.test.ts`)
