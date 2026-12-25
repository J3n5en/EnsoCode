# Postmortems

Check this directory before modifying critical paths (turn/session protocols, updater/release packaging, computer-use security, pairing crypto, IPC/layer boundaries).

## Naming & Scope

- File name: `PR-<number>-<short-kebab-slug>.md` (example: `PR-946-release-feed-mismatch.md`).
- Keep entries brief (< 40 lines). Capture the trap a future engineer would hit again, not a chronological incident diary.
- Every postmortem must point to a concrete invariant, lint rule, CI gate, or fence test added so the regression cannot silently return.

## Template

```markdown
# PR-<number>: <Short Title>

- **PR**: #<number>
- **Date**: YYYY-MM-DD
- **Subsystem**: <e.g. updater / turn-protocol / computer-use / pairing>

## Root Cause

One concise paragraph naming the exact mechanism that failed and where the assumption broke.

## Non-obvious Trap

The subtle interaction, platform quirk, or ordering constraint that made this easy to miss during review or local testing.

## Invariant / Fence Test Added

- Invariant: <one-line rule now enforced>
- Fence: `<path/to/test-or-gate>` (`<command that runs it>`)
```
