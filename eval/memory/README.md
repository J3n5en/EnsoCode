# Memory v2 Evaluation & Performance Suite

Sanitized, reproducible quality evaluation (86 synthetic bilingual cases) and warmed performance benchmark (200 / 1,500 docs + 40 `.jsonl` transcripts) for EnsoCode Memory v2.

## Run

```bash
# Full quality + perf suite (human-readable)
pnpm exec tsx eval/memory/run.ts

# Deterministic JSON output for hillclimb diffing
pnpm exec tsx eval/memory/run.ts --json

# Quality only (with failing case details)
pnpm exec tsx eval/memory/run.ts --quality-only --verbose

# Perf only (custom run count / scales)
pnpm exec tsx eval/memory/run.ts --perf-only --runs 7 --scales 200,1500

# Sanitization check only (also runs automatically on every invocation)
pnpm exec tsx eval/memory/run.ts --check-sanitization
```

## Optional Local Private Datasets

Drop untracked JSON files into `eval/memory/local/*.json` (gitignored) matching `LocalDatasetExtension` in `eval/memory/types.ts` to append private corpus docs or cases. Pass `--no-local` to run strictly on the committed sanitized gold set.
