# ctx-eval — evaluation tooling for the context panel prototypes

Everything here runs against ANY prototype worktree's dev server (`--base=http://localhost:31xx`)
and the shared corpus dir (`--corpus=/Users/lukasz/Repos/typecoding-ctx-corpus/code_sequential`).
Node 24 is required: `export PATH=$HOME/.nvm/versions/node/v24.16.0/bin:$HOME/go/bin:$PATH`.

| script | what | inputs | output |
|---|---|---|---|
| `lines.json` | the fixed 78-line eval set: the 48 lines of design-runtimeEval §4.1 (bubbletea `0026_tty / 0032_tea / 0016_commands / 0019_screen` + httpx `0005_api`) + 10 each for typescript/hono `0149_hono_base` (src/hono-base.ts), rust/ripgrep `0034_search` (crates/core/search.rs), zig/http.zig `0009_response` (src/response.zig); tags (`call method field type stdlib ext local def builtin import xfile`) and one `canonicalShot` per codebase (`0026_tty/5:2`, `0032_tea/45:5`, `0005_api/8:70`, `0149_hono_base/9:1`, `0034_search/11:6`, `0009_response/17:1`). `id` = `<lang>/<slug>/<fileId>/<chunk>:<line>`. | — | — |
| `seed-sample-intel.mjs` | copies the hand-authored sample sidecars from `__tests__/fixtures/intel/` into the dev corpus (`static/code_sequential/go/bubbletea/files/`). Re-run after `pnpm dev-data`. | `--corpus` | 2 `.intel.json` files |
| `parity.mjs` | gate: served `segments[].{text,tokenType,typeable}` of the eval files == production, files contiguous, eval line texts match | `--base` or `--corpus`, `--prod`, `--skip-prod` | JSON, exit 1 on mismatch |
| `targets.mjs` | shared by the truth scripts: locate an eval line in the corpus JSON + clone (text must match byte-for-byte), enumerate identifier targets (tokenType `function\|type\|variable\|constant\|plain`, identifier shape, minus per-language keywords; Zig also `@builtin`), doc cap, merge/save/coverage helpers | — | — |
| `truth.mjs` (+ `truth-python.py`) | ground truth per target: gopls `definition -json -markdown` through one TCP daemon (Go; `-remote=auto` cannot create its socket here), jedi run from the `pyenv` venv with `environment_path` = the httpx venv (Python; with-statement receivers need the documented cache warm-up, recorded as `warmup: true`) | `--corpus`, `--clones`, `--env`, `--only=go\|python`, `--gopls-remote`, `--python`, `--python-env` | merges into `results/truth.json` |
| `truth-ts.mjs` | TypeScript truth with a tiny tsserver client over the clone's own `node_modules/typescript/lib/tsserver.js` (`quickinfo` + `definition`); lib.*.d.ts / @types/node → `stdlib`, other node_modules → `external` | `--corpus`, `--clones`, `--tsserver` | merges into `results/truth.json` |
| `truth-lsp.mjs` | Rust (rust-analyzer, waits for `experimental/serverStatus.quiescent`) and Zig (zls 0.16.0 + zig 0.16.0) truth over LSP hover + definition using the base `LspClient` (`scripts/codebases/intel/lsp.ts`); run with `node --import tsx` | `--only=rust\|zig`, `--corpus`, `--clones`, `--rust-analyzer`, `--zls`, `--zig` | merges into `results/truth.json` |
| `truth-php.mjs` | PHP truth with phpactor (pinned in `scripts/codebases/intel/lang/php/tools.lock.json`, phar in `$INTEL_TOOLS/php/` after `deps.sh toolchain`) over LSP hover + definition with the base `LspClient`; `vendor/` → `external` (`$VENDOR/<pkg>/…`), phpstorm-stubs → `stdlib` (`$STUBS/…`); the 13 php lines in `lines.json` are slim `0062_App` / `0070_MiddlewareDispatcher` / `0061_ResponseEmitter` (canonical shot `0062_App/25:16`); run with `node --import tsx` | `--corpus`, `--clones`, `--phpactor`, `--php` | merges into `results/truth.json` |
| `truth-all.sh` | runs the five truth passes in sequence into one `truth.json` | `--out=…` + any of the above | `results/truth.json` |
| `capture.mjs` | per eval line: open the file at that line on a dev server, wait for `[data-context-panel][data-state=ready]`, dump `window.__codeContext.current()/stats()`, cold + warm latency, sidecar bytes, canonical screenshots (+ focus-mode frame), console errors | `--base`, `--proto`, `--out` | `<out>/ctx/*.json`, `<out>/shots/*`, `<out>/capture.json` |
| `score.mjs` | coverage / precision / recall / kindMatch overall + per tag + per language, latency percentiles, sidecar bytes per file, tier mix, doc coverage; merges into `results/<proto>.json` keeping `manual` | `--proto`, `--truth`, `--capture`, `--perf` | `results/<proto>.json` |

Canonical screenshot of one line while typing (any prototype):

```
node scripts/code-context-shot.mjs --base=http://localhost:3100 --lang=go --cb=bubbletea --file=0002_errors --chars=45 --out=$RESULTS/<proto>/shots
```

Full pipeline for a prototype (`RESULTS=…/scratchpad/results`, port 310N):

```
node scripts/ctx-eval/parity.mjs --base=http://localhost:310N            # gate
bash scripts/ctx-eval/truth-all.sh                                       # once (truth agent, done) → $RESULTS/truth.json
node scripts/ctx-eval/capture.mjs --base=http://localhost:310N --proto=<id> --out=$RESULTS/<id>
node scripts/code-typing-check.mjs http://localhost:310N > $RESULTS/<id>/perf/check.txt
node scripts/ctx-eval/score.mjs --proto=<id> --truth=$RESULTS/truth.json --capture=$RESULTS/<id> --out=$RESULTS/<id>.json
```

Truth record shape (`results/truth.json`, keyed by line id):
`{ …line, text, sourceLine (1-based, in the clone), targets: [{ segmentIndex, text, col, truth: { where: corpus|stdlib|external|other, defPath, defLine?, signature, doc, kind, pkg?, by } | null, error? }] }`.
`defPath` is repo-relative for `corpus`; `$GOROOT/…`, `$GOMODCACHE/…`, `$STDLIB/…`, `$TSLIB/…`, `$NODE_MODULES/…`, `$RUST_SRC/<crate>/…`, `$CARGO_REGISTRY/<crate>-<ver>/…`, `$ZIG_LIB/std/…`, `builtin` otherwise;
`pkg` is the package/module/crate name score.mjs matches against a candidate's url/qualifiedName/pkg.

Scoring rules (score.mjs): a target is a segment with a truth entry; `candidate` = the first
sidecar candidate with confidence ≥ 0.3 for that segment; `correct` if the corpus def path matches
(basename), or a stdlib/external candidate's url/qualifiedName/pkg contains `truth.pkg` (fallback:
the last path segment of `defPath`) and the symbol name, or the normalised signatures are equal. Coverage = covered/targets,
precision = correct/covered, recall = correct/targets — per tag so `field` isolates the
property→function trap, `stdlib`/`ext` cross-corpus knowledge, `local` scope analysis.

The DEV hook the harnesses read: `window.__codeContext = { current(): LineContext, stats(): { providerId, prepareMs, prepareBytes, tier, tool, symbols, lineRecords, lines: [{ key, tRequest, tReady, sync }] } }`
(ContextPanel.tsx, `import.meta.env.DEV` only).
