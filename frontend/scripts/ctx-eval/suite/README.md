# ctx-eval/suite — language-agnostic conformance-suite helpers (intel v3)

Run from `frontend/` against ONE built codebase dir (`static/code_sequential/<lang>/<slug>`, or a saved copy of it):

| script | suite point | output |
|---|---|---|
| `node scripts/ctx-eval/suite/schema-check.mjs --dir=<dir>` | 1 schema: parses every `files/*.intel.json` with `CodeFileIntelSchema`, the shared doc with `CodeIntelSharedSchema`, `index.json` with `CodebaseIndexSchema`, then counts the v2 fields that SURVIVE the parse (zod strips unknown keys) and exits 1 if any claimed field is absent | JSON (`ok`, `claims`, `claimsMissing`) |
| `npx tsx scripts/ctx-eval/suite/warnings.ts <dir>` | 2 `--check-intel`: same validator as the CLI, but every warning grouped by pattern with counts | JSON (`problems`, `warnings`, `groups`) |
| `node scripts/ctx-eval/suite/coverage.mjs --dir=<dir> [--stats=<stats.json>]` | 6 coverage: unique symbols per origin (corpus · stdlib · external) with % structured sig, % type-like with members, % with doc (all / exported), declared types, per-param docs, type-ref resolution, urls; `--stats` adds the extractor's identifier resolution | `coverage.json` |
| `node scripts/ctx-eval/suite/sizes.mjs --dir=<dir>` | 7 cost: sidecar bytes total / per file (min p50 p90 max mean) / gzip, shared doc bytes, ratio to the served `files/*.json` | `sizes.json` |

Determinism (3) is `diff -r` of two builds' `files/` + the shared docs; parity (4), truth (5) and capture/score (5) are the existing `ctx-eval` scripts.
