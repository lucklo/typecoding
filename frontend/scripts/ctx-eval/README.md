# ctx-eval — evaluation tooling for the context panel prototypes

Everything here runs against ANY prototype worktree's dev server (`--base=http://localhost:31xx`)
and the shared corpus dir (`--corpus=/Users/lukasz/Repos/typecoding-ctx-corpus/code_sequential`).
Node 24 is required: `export PATH=$HOME/.nvm/versions/node/v24.16.0/bin:$HOME/go/bin:$PATH`.

| script | what | inputs | output |
|---|---|---|---|
| `lines.json` | the fixed 48-line eval set (design-runtimeEval §4.1): bubbletea `0026_tty / 0032_tea / 0016_commands / 0019_screen` + httpx `0005_api`, with tags (`call method field type stdlib ext local def builtin import xfile`) and `canonicalShot` flags. Append lines for other codebases with the same shape. | — | — |
| `seed-sample-intel.mjs` | copies the hand-authored sample sidecars from `__tests__/fixtures/intel/` into the dev corpus (`static/code_sequential/go/bubbletea/files/`). Re-run after `pnpm dev-data`. | `--corpus` | 2 `.intel.json` files |
| `parity.mjs` | gate: served `segments[].{text,tokenType,typeable}` of the eval files == production, files contiguous, eval line texts match | `--base` or `--corpus`, `--prod`, `--skip-prod` | JSON, exit 1 on mismatch |
| `truth.mjs` (+ `truth-python.py`) | ground truth per identifier segment: gopls `definition -json -markdown` (Go), jedi (Python, venv python from `results/env.json` → `jediPython`) | `--corpus`, `--clones`, `--env`, `--only=go\|python` | `results/truth.json` |
| `capture.mjs` | per eval line: open the file at that line on a dev server, wait for `[data-context-panel][data-state=ready]`, dump `window.__codeContext.current()/stats()`, cold + warm latency, sidecar bytes, canonical screenshots (+ focus-mode frame), console errors | `--base`, `--proto`, `--out` | `<out>/ctx/*.json`, `<out>/shots/*`, `<out>/capture.json` |
| `score.mjs` | coverage / precision / recall / kindMatch overall + per tag + per language, latency percentiles, sidecar bytes per file, tier mix, doc coverage; merges into `results/<proto>.json` keeping `manual` | `--proto`, `--truth`, `--capture`, `--perf` | `results/<proto>.json` |

Canonical screenshot of one line while typing (any prototype):

```
node scripts/code-context-shot.mjs --base=http://localhost:3100 --lang=go --cb=bubbletea --file=0002_errors --chars=45 --out=$RESULTS/<proto>/shots
```

Full pipeline for a prototype (`RESULTS=…/scratchpad/results`, port 310N):

```
node scripts/ctx-eval/parity.mjs --base=http://localhost:310N            # gate
node scripts/ctx-eval/truth.mjs --corpus=… --clones=…                    # once (env agent) → $RESULTS/truth.json
node scripts/ctx-eval/capture.mjs --base=http://localhost:310N --proto=<id> --out=$RESULTS/<id>
node scripts/code-typing-check.mjs http://localhost:310N > $RESULTS/<id>/perf/check.txt
node scripts/ctx-eval/score.mjs --proto=<id> --truth=$RESULTS/truth.json --capture=$RESULTS/<id> --out=$RESULTS/<id>.json
```

Scoring rules (score.mjs): a target is a segment with a truth entry; `candidate` = the first
sidecar candidate with confidence ≥ 0.3 for that segment; `correct` if the corpus def path matches
(basename), or a stdlib/external candidate's url/qualifiedName/pkg contains the truth package's last
segment and the symbol name, or the normalised signatures are equal. Coverage = covered/targets,
precision = correct/covered, recall = correct/targets — per tag so `field` isolates the
property→function trap, `stdlib`/`ext` cross-corpus knowledge, `local` scope analysis.

The DEV hook the harnesses read: `window.__codeContext = { current(): LineContext, stats(): { providerId, prepareMs, prepareBytes, tier, tool, symbols, lineRecords, lines: [{ key, tRequest, tReady, sync }] } }`
(ContextPanel.tsx, `import.meta.env.DEV` only).
