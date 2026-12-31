# EnsoCode

## Working Rules

- Keep changes minimal and scoped to the request.
- Place unit tests next to the module they test (`*.test.ts` / `*.test.tsx` in `src/` and `packages/`, `*.test.mjs` in `scripts/`).
- Check `docs/postmortem/` before changing critical paths (turn/session protocols, updater/release packaging, computer-use, pairing crypto, IPC/layer boundaries). Record non-obvious production or CI traps using [docs/postmortem/README.md](docs/postmortem/README.md).
- Follow [docs/design-system.md](docs/design-system.md) (Compact Rail Craft 2B, shared `src/renderer/components/ui/enso-card.tsx` primitives, semantic theme tokens only, **100% feature parity — never drop existing controls/states/shortcuts**) when designing or refactoring UI. Track component progress in [docs/tool-cards-redesign.md](docs/tool-cards-redesign.md) and verify Light/Dark + viewports in `pnpm showcase`.
- Run `pnpm typecheck && pnpm lint && pnpm test:changed` before finishing. Run `pnpm test:formal` when changing agent, session, or turn protocols.

## Core Invariants & Test Fences

1. **Optimistic Delivery & Echo Convergence**
   - Optimistic user sends, delivery echoes, withdraws, and snapshot reconciliations must converge without duplicate or dropped timeline messages.
   - Fence: `src/renderer/stores/sessions/deliveryEcho.formal.test.ts` (`pnpm test:formal`).

2. **Worker Turn-Phase State Machine**
   - `SessionSupervisor` turn transitions, steering/follow-up commands, timers, and restart boundaries must preserve phase safety across all interleavings.
   - Fence: `src/agent/turnPhase.formal.test.ts` (`pnpm test:formal`).

3. **Subagent & Coworker Run Ledger Recovery**
   - `AgentService` child lifecycle, background-task holds, worker crashes, upstream faults, and Main-process restarts from ledger state must converge without orphaned runs.
   - Fence: `src/main/services/agentService.formal.test.ts` (`pnpm test:formal`).

4. **Cross-Layer IPC, Tool Schema & i18n Contracts**
   - `IPC_CHANNELS` names are unique and wired across Main and Preload; every agent tool emits valid typed JSON Schema; new renderer `t('...')` literals include Chinese entries in `src/shared/i18n.ts`.
   - Fences: `src/tooling/ipcContract.test.ts`, `src/tooling/toolSchemaContract.test.ts`, `src/tooling/i18nContract.test.ts`.

5. **Process & Layer Import Boundaries**
   - Core Main services, `src/agent/**`, `src/renderer/**`, and the entire headless `@ensocode/server` static/dynamic import graph must never import `electron` directly (use `@platform` / `window.electronAPI`); pi SDK private-API hooks stay pinned and re-audited on SDK upgrades.
   - Fences: `src/server/electronBoundary.test.ts`, `src/tooling/layerBoundaries.test.ts`, `biome.json` (`noRestrictedImports`).

6. **Packaged Native Modules & Binaries**
   - Packaged Electron builds must load native addons (`better-sqlite3` FTS5, `classic-level`, `node-pty`, `node-datachannel`, `koffi`, `pi-tui`) and execute unpacked binaries (`ripgrep`, `rtk`) for the target architecture.
   - Fences: `scripts/smoke-packaged-natives.cjs` (run in `.github/workflows/desktop-build.yml`), `src/tooling/packagedArch.test.ts`, `src/tooling/stripPackagedNatives.test.ts`.

7. **Computer-Use Security & Target Leases**
   - App identities reject relative/`..`/malformed paths and dirty bundle IDs, require explicit user authorization, refuse automation on password managers/credential stores and Windows Security credential prompts (macOS OS authentication prompts and Windows UAC via the authorized SYSTEM helper service are allowed), and serialize shared target access via leases.
   - Fences: `src/main/services/computer/appAuthorization.test.ts`, `src/main/services/computer/protectedSetting.test.ts`, `src/main/services/computer/leaseTable.test.ts`.

8. **Pairing Transport Cryptography & Replay Protection**
   - Remote frames use AES-256-GCM with fresh nonces and reject wrong keys or tampered tags; post-handshake channels enforce monotonic counters to drop replayed or rolled-back frames.
   - Fences: `packages/pair/src/crypto.test.ts`, `packages/pair/src/replay.test.ts`, `packages/pair/src/handshake.test.ts`.

9. **Release Feed & Artifact Integrity**
   - `UPDATE_FEED` stays synced with `electron-builder.yml`; stable (`latest*.yml`) and beta (`beta*.yml`) releases must pass cross-platform version parity, pre-upload size/SHA-512 checks, and post-publish HTTP 200 byte-size checks (with `Range: bytes=0-0` fallback).
   - Fences: `pnpm verify:release` (`scripts/verify-release-feed.mjs`, `scripts/verify-release-feed.test.mjs`), `src/main/services/updater/updateFeed.test.ts`, `.github/workflows/build.yml`, `.github/workflows/beta.yml`.
