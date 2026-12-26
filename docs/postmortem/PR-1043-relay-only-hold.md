# PR-1043: Direct channel ignored for 3s after a relay reconnect

- **PR**: #1043
- **Date**: 2026-12-26
- **Subsystem**: pairing / direct transport

## Root Cause

Each relay rejoin resets anti-replay state on both sides, at different moments. A frame sent over direct can overtake the relay's `peer-joined` and is silently dropped by a peer still locked to the old nonce prefix. The guard was a fixed 3s of relay-only traffic that never checked whether the peers were already in sync.

## Non-obvious Trap

- Knowing that the peer has reset is not enough. Frames sealed before arming use random nonces, and the receiver drops them once it locks. The relay must be drained before switching.
- `probe-ack` skips the host's send queue. Probing right after a rejoin lets it overtake a large frame that is still being sealed, so that frame is lost. Hosts already released behave this way. The phone must see `replay-hello` first, because it stays in queue order.

## Invariant / Fence Test Added

- Invariant: leave relay-only early only after `replay-hello`, a direct pong newer than the rejoin, and an acknowledged relay drain. Otherwise keep the 3s limit.
- Fence: `src/main/services/pairRelayHold.test.ts` (`pnpm vitest run src/main/services/pairRelayHold.test.ts`)
