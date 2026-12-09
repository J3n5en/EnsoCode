# pi-observational-memory 3.1.4

Vendored from `npm:pi-observational-memory@3.1.4` (MIT, integrity `sha512-jgQbFyLMs4wWhkf6F0voOgzMwtIXsb8+ks0MsPKpPxkdpyMX5E/el6Mk/vJ40m8GlKwBIsCKjL1r7Z2U8dCtmA==`).

Do not edit `vendor/` to add Enso behavior. Wrap in `extension.ts`:
- map Enso `smartCompactModel` onto `runtime.config.model`
- map Enso `continuousMemoryTrigger` onto `compactAfterTokens*`, unless the user set any `compactAfterTokens*` key under `observational-memory` in a pi settings file
- empty/error compact → Enso verified fallback (never `undefined` on overflow)
- record the trigger (estimated tokens, threshold) so the supervisor can log why a compaction started
- scrub secrets (`@shared/redactSecrets`) from observation / reflection `content` before the consolidation pipeline appends them
- give each consolidation run an AbortController keyed by sessionManager: `cancelContinuousMemory` aborts the worker model requests and drops the run's remaining appends

Local divergences from upstream:
- (approved exception, token cost) the reflector skips when observation coverage has not moved past the latest reflection, and over-budget reflections (`reflectionsPoolMaxTokens`) are rewritten by `agents/reflector/consolidate.ts` into an `om.reflections.consolidated` entry that supersedes them in fold/projection while staying recallable. `session-ledger/active-reflections.ts` caps the rest at twice the budget as a fallback.
- Pi system messages are not memory sources (`tokens.ts` `isSystemMessageEntry`, used by serialize, progress and recall).
- The observer puts the current time after reflections and observations so the prefix stays cacheable (upstream #103), and agent loops use pi-agent-core's `finishTurn` and a system message instead of `systemPrompt`.
- `runtime.ts` resolves a virtual session model to its direct member; `typebox` is imported directly.
