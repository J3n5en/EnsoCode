# EnsoCode

- Keep changes minimal and scoped to the request.
- Place unit tests (`*.test.ts` / `*.test.tsx`) next to the module they test.
- Run `pnpm typecheck && pnpm lint && pnpm test:changed` before finishing (and `pnpm test:formal` when changing agent/session turn protocols).
