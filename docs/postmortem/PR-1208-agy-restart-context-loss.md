# PR-1208: agy restart resume loses conversation context

- **PR**: #1208
- **Date**: 2026-12-31
- **Subsystem**: agent / agy session bridge

## Root Cause

Graceful restart resumes before the next model request after a tool batch, so the
Pi context ends with a `toolResult` and has no trailing `user` message.
`agyPriorHistoryFingerprint()` in `src/shared/agy/promptBuilder.ts` treated any
context without a trailing user as a brand-new first turn and returned `''`.
That mismatched the stored `historyFingerprint`, made `historyDiverged` true,
closed the live agy session, skipped history replay, and re-sent the previous
user request as a fresh prompt. `gcReplacedAgySession()` then pruned the old agy
conversation DB.

## Non-obvious Trap

The fingerprint cannot exclude a request by "before the trailing user" when the
request is already in flight past its tools. It must exclude the last user turn
and its partial assistant/tool output instead. Also, aborted/error assistant
replies are removed from context by restart resume; writing their fingerprint
would leave the stored value permanently mismatched.

## Invariant / Fence Test Added

- Invariant: a resume context ending in tool results resumes the same agy session,
  and aborted partial replies never overwrite the completed-history fingerprint.
- Fence: `src/shared/agy/promptBuilder.test.ts`,
  `src/agent/agy/sessionBridge.session.test.ts`
  (`npx vitest run src/shared/agy/promptBuilder.test.ts src/agent/agy/sessionBridge.session.test.ts`)
