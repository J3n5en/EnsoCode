# Memory v2 Evaluation & Performance Suite

Sanitized, reproducible quality evaluation (`gold.json` 86 cases + `adversarial.json` 63 holdout/lifecycle cases + 1,500-doc scale quality check) and warmed performance benchmark (200 / 1,500 docs + 40 `.jsonl` transcripts) for EnsoCode Memory v2.

## Run

```bash
# Full quality (gold) + perf suite (human-readable)
pnpm exec tsx eval/memory/run.ts

# Deterministic JSON output for hillclimb diffing
pnpm exec tsx eval/memory/run.ts --json

# Adversarial holdout suite (hard negatives, exact symbols/paths, cross-lingual, lifecycle, 1500-doc scale)
pnpm exec tsx eval/memory/run.ts --suite adversarial --quality-only --verbose

# Both gold and adversarial suites
pnpm exec tsx eval/memory/run.ts --suite all --quality-only --verbose

# Gold quality only (with failing case details)
pnpm exec tsx eval/memory/run.ts --suite gold --quality-only --verbose

# Perf only (custom run count / scales)
pnpm exec tsx eval/memory/run.ts --perf-only --runs 7 --scales 200,1500

# Sanitization guard + .gitignore + synthetic leak self-test
pnpm exec tsx eval/memory/run.ts --check-sanitization
```

## Optional Local Private Datasets

Drop untracked JSON files into `eval/memory/local/*.json` (gitignored) matching `LocalDatasetExtension` in `eval/memory/types.ts` to append private corpus docs or cases. Pass `--no-local` to run strictly on the committed sanitized gold set.
