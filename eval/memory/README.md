# Memory v2 Evaluation & Performance Suite

Sanitized, reproducible quality evaluation (`gold.json` 86 cases + `adversarial.json` 63 holdout/lifecycle cases + 1,500-doc scale quality check + `temporal.json` 25 relative-time cases) and warmed performance benchmark (200 / 1,500 docs + 40 `.jsonl` transcripts) for EnsoCode Memory v2.

## Run

```bash
# Full quality (gold) + perf suite (human-readable)
pnpm exec tsx eval/memory/run.ts

# Deterministic JSON output for hillclimb diffing
pnpm exec tsx eval/memory/run.ts --json

# Adversarial holdout suite (hard negatives, exact symbols/paths, cross-lingual, lifecycle, 1500-doc scale)
pnpm exec tsx eval/memory/run.ts --suite adversarial --quality-only --verbose

# Gold, adversarial and temporal suites
pnpm exec tsx eval/memory/run.ts --suite all --quality-only --verbose

# Relative-time queries ("上个月", "last Friday"), reference day 2026-12-04
pnpm exec tsx eval/memory/run.ts --suite temporal --quality-only --verbose

# Same, passing offline text2date ranges as updatedAfter/updatedBefore (end widened by N days)
pnpm exec tsx eval/memory/run.ts --suite all --quality-only --text2date
pnpm exec tsx eval/memory/run.ts --suite all --quality-only --text2date-pad-days 7

# Gold quality only (with failing case details)
pnpm exec tsx eval/memory/run.ts --suite gold --quality-only --verbose

# Perf only (custom run count / scales)
pnpm exec tsx eval/memory/run.ts --perf-only --runs 7 --scales 200,1500

# Sanitization guard + .gitignore + synthetic leak self-test
pnpm exec tsx eval/memory/run.ts --check-sanitization
```

## text2date ranges

`fixtures/text2date-ranges.json` holds the date ranges [text2date](https://github.com/hindsightai/text2date) 0.1.3 (model `hindsight-ai/hs-date-1`, MIT) found in every retrieval query, anchored at each suite's `referenceNowIso` day in UTC. Only the parse results are committed; no Python runtime or weights. Every query in a suite must have an entry, so regenerate after adding cases:

```bash
uv venv /tmp/t2d/.venv && uv pip install --python /tmp/t2d/.venv/bin/python text2date==0.1.3
/tmp/t2d/.venv/bin/python - eval/memory/fixtures <<'PY'
import json, sys
from datetime import date
from pathlib import Path
from text2date.runtime import Parser
root, p, suites = Path(sys.argv[1]), Parser(), {}
for s in ("gold", "adversarial", "temporal"):
    d = json.loads((root / f"{s}.json").read_text())
    a = date.fromisoformat(d["referenceNowIso"][:10])
    q = {}
    for c in d["retrievalCases"]:
        code, conf = p.code(c["query"])
        q[c["query"]] = {"code": code, "confidence": round(conf, 4), "ranges": [
            {"start": r.start and r.start.isoformat(), "end": r.end and r.end.isoformat()}
            for r in p.parse(c["query"], anchor=a, tz="UTC")]}
    suites[s] = {"anchorDate": a.isoformat(), "queries": q}
out = json.loads((root / "text2date-ranges.json").read_text())
out["suites"] = suites
(root / "text2date-ranges.json").write_text(json.dumps(out, ensure_ascii=False, indent=2) + "\n")
PY
```

## Optional Local Private Datasets

Drop untracked JSON files into `eval/memory/local/*.json` (gitignored) matching `LocalDatasetExtension` in `eval/memory/types.ts` to append private corpus docs or cases. Pass `--no-local` to run strictly on the committed sanitized gold set.
