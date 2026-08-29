# P-go — precise Go intel sidecar with scip-go (bubbletea)

Worktree `/Users/lukasz/Repos/typecoding-ctx-go`, branch `feat/context-panel-go` (forked from `feat/context-panel-base` @ `69aa7471a`), author `radiant.sh`. Dev server `http://localhost:3101` (PID in `results/go/logs/vite.pid`). Nothing pushed, nothing deployed; the main checkout and the base worktree are untouched; the shared clone shows only the pre-existing ` M go.sum`.

Results: `results/go.json` (score + `manual` block), `results/go/{ctx,shots,perf,perf-base,logs,sidecar-score.txt,parity.json,capture.json}`.

## 1. What was built

`frontend/scripts/codebases/intel/adapters/scip-go.ts` — a precise-tier `IntelExtractor` for Go, registered as `INTEL_TOOLS.go.precise` (so `--intel=auto` and `--intel=precise` select it). It runs **scip-go 0.2.7** (pinned; module moved to `github.com/scip-code/scip-go`) under **go1.27.0** and the **scip v0.9.0** CLI, and produces one merged SCIP index that the base's generic importer turns into `IntelFileRecords`:

1. **Every nested Go module of the clone** (bubbletea = root 40 corpus files + `examples/` 69 + `tutorials/` 2; `./...` stops at nested `go.mod`). Per module: `go mod download` + `scip-go index --module-version=<commit> --repository-remote=<origin> --go-version=go1.27.0`. Both run with `GOTOOLCHAIN=local` and `GOFLAGS="-mod=mod -modfile=<cache copy of go.mod>"`, so a stale `go.sum` at the pinned SHA never rewrites the clone (the env agent's `go.sum`/`go.mod` mutation is gone; the clone is read-only input). Document paths are re-prefixed with the module dir; cross-module symbol strings match because of the `replace … => ../` directive + the same `--module-version`.
2. **Build-tagged files** the host GOOS skips (`tty_windows.go`, `termios_bsd.go`, …) are re-indexed under a **fixed** GOOS list (linux, windows, freebsd, solaris, plan9); per file the first pass that yields a document wins. 4 of the 5 host-skipped files are covered this way; `termios_other.go` compiles on none of them.
3. **Standard library**: the set of stdlib import paths referenced by the *served* files (31 for bubbletea: bufio, bytes, cmp, context, encoding/json, errors, flag, fmt, image, image/color, io, io/fs, log, math, math/rand, net/http, os, os/exec, os/signal, path/filepath, regexp, runtime, runtime/debug, strconv, strings, sync, sync/atomic, syscall, testing, time, unicode) is indexed in **one** `scip-go index --skip-tests ./fmt ./os …` run in `$(go env GOROOT)/src` with `--module-version=go1.27.0` — 459 documents in 0.9 s. The producer symbols are byte-identical to the consumer occurrences (`scip-go gomod github.com/golang/go/src go1.27.0 fmt/Errorf().`), so signature + doc join by string.
4. **Dependencies**: `(module, version)` pairs referenced by the served files → `go list -m -json all` per consumer module maps them to the GOMODCACHE dir → one `scip-go index` per dependency with `--module-version` equal to the version key scip-go wrote into the consumer symbols (the 12-char hash of a pseudo-version, `vX.Y.Z` otherwise), again with a modfile copy. 14 of 15 referenced modules indexed (bubbles, glamour, lipgloss, colorprofile, harmonica, ultraviolet, x/ansi, x/exp/charmtone, x/exp/golden, x/term, go-colorful, cancelreader, ksuid, golang.org/x/sys); `github.com/fogleman/ease@8da417bf1776` has no `go.mod` → occurrence-only.
5. **Builtins**: scip-go emits no occurrence for predeclared identifiers (`error`, `nil`, `len`, `append`, `string`, `true` …). Identifier tokens (outside strings/comments, not selector members, not keys) with a predeclared name and no occurrence are resolved to `builtin` with signature + doc parsed from `go doc builtin.<name>` of the pinned toolchain (27 names, 1,463 occurrences; url `https://pkg.go.dev/builtin#<name>`).
6. **Source-driven refinement** of the imported records (deterministic, per file): import specs get role `import` with the quoted path covered (an aliased/versioned path — `uv "github.com/charmbracelet/ultraviolet"`, `tea "charm.land/bubbletea/v2"` — gets its own `import:<symbol>` entry so the segment text names the symbol); `call` vs `ref` by a `(`/`[…](` lookahead (function values stay `ref`); locals declared inside a `func` signature (receiver, params, named results, multi-line lists, func literals) become kind `parameter`; package symbols are named as used in the file (`tea`, `uv`, `fmt`) with `qualifiedName` = import path and signature `package uv` (gopls hover form); external package-level symbols get `pkg.Name` qualified names; interface method specifications (`Iface#Method.`, kind 67) are unified with the method form every call site uses (`Iface#Method().`).
7. `classify`: version == commit → `corpus` (path + line from the definition occurrence, served coordinates via the join); package `github.com/golang/go/src` → `stdlib` (`path` = defining file e.g. `fmt/errors.go`, `pkg` = import path, `version` = go1.27.0, `url` = `https://pkg.go.dev/<pkg>#<Name|Type.Method>`); otherwise `external` (`path` = `<module>@<full version>/<file>`, `version` = full go.mod version, pkg.go.dev url with `@version`).

Everything else is the base: `importScipIndex`, `joinIntel`, `--check-intel`, the panel, the harnesses.

## 2. How to run

```bash
export PATH=$HOME/.nvm/versions/node/v24.16.0/bin:$HOME/go/bin:/Users/lukasz/Repos/typecoding-ctx-corpus/tools/bin:$PATH
cd /Users/lukasz/Repos/typecoding-ctx-go
pnpm --filter @monkeytype/frontend build-codebases go bubbletea /Users/lukasz/Repos/typecoding-ctx-corpus/codebase/bubbletea --intel=precise   # ≈10 s warm / 18 s cold
pnpm --filter @monkeytype/frontend build-codebases --check-intel go bubbletea
cd frontend && node scripts/ctx-eval/score-sidecar.mjs --truth=$RESULTS/truth.json --only=go --misses   # sidecars vs gopls, no browser
SERVER_OPEN=false pnpm exec vite dev --port 3101 --strictPort &
node scripts/ctx-eval/parity.mjs --base=http://localhost:3101
node scripts/ctx-eval/capture.mjs --base=http://localhost:3101 --proto=go --out=$RESULTS/go --only=go/
node scripts/ctx-eval/score.mjs --proto=go --truth=$RESULTS/truth.json --capture=$RESULTS/go --lines=$RESULTS/go/lines-go.json
```
Scratch: `frontend/.cache/intel/go/<slug>/` (gitignored) holds the modfile copies and every `index.scip`; it is recreated per build. Use the **absolute** clone path — a relative one (`./codebase/bubbletea`) resolves against `frontend/` and silently builds the SAMPLE corpus.

## 3. Gates

| gate | result |
|---|---|
| determinism | two full builds → `diff -r` of the whole `go/bubbletea` dir empty (110 sidecars, `files/*.json`, `index.json`, `_hashes.json`) — `results/go/logs/determinism-diff.txt` |
| parity | `parity.mjs --corpus=<my build>` vs **prod**: all 8 eval files `prodEqual`, contiguous, line texts ok (`results/go/parity.json`); additionally all 111 `files/*.json` are byte-identical to the plain corpus after dropping the base's `startLine` |
| `--check-intel go bubbletea` | 0 problems, 0 warnings; 110/111 files with sidecar; 98.7 % of 21,320 identifier segments referenced; 71.7 % of typeable lines have ≥1 ref, 78.8 % an enclosing symbol; 59.1 % of symbols with doc; 986/995 referenced stdlib/dependency symbols carry signature + doc; `results/go/logs/check-intel.log` |
| vitest | 1,006/1,006 (57 files; new `__tests__/scripts/intel/scip-go.spec.ts`) |
| `pnpm exec tsc --noEmit` (frontend) | clean |
| `pnpm lint-fe` | 0 errors in every file this branch touches (`oxlint --type-aware --type-check` on `scripts/codebases/intel`, `scripts/ctx-eval/score-sidecar.mjs`, `__tests__/scripts/intel` clean); the 46 remaining errors are all pre-existing in untouched files (`code-typing-check.mjs` 15, `code-typing-profile.mjs` 4, `Theme.spec.tsx` 1, `Logo.tsx` 1 — identical on release; `ctx-eval/truth*.mjs`, `targets.mjs`, `score.mjs` 25 — from the truth commit) |
| `smoke.mjs :3101 /code` | the only console error is the backend-less `Auth failed to initialize … Failed to fetch`, identical on base/release; 0 failed requests (`results/go/logs/smoke.txt`) |
| `code-typing-check.mjs :3101` | every typing/caret/latency assertion PASS (avg 1.32 ms, max 4.3 ms); the 6 FAILs (`console clean` = the auth errors; the resume phase's ">80-line file" lookup) are the same 6 on base `:3100` (`results/go/perf-base/check.txt`); one run additionally flagged `smoothCaret=off → hard idle blink`, which passed on the re-run (timing flake) |
| keystroke perf | `code-typing-profile.mjs --lang=go --cb=bubbletea --keys=600` on `0032_tea` (largest sidecar, 280 KB): total p50/p95 1.0/3.0 ms with the panel open vs 1.0/2.7 ms on base `:3100` (no sidecar) → **+0.3 ms p95**; render p95 2.8 vs 2.5 ms; check avg 1.32 vs 1.09 ms (`results/go/perf/`, `results/go/perf-base/`) |
| capture + score (Go, 38 lines, 150 gopls targets) | 38/38 landed, 0 timeouts; **coverage 1.00, precision 1.00, recall 1.00, kindMatch 1.00 — every tag** (builtin 11, call 4, def 38, ext 33, field 56, local 48, method 36, stdlib 78, type 46, xfile 23); cold p50 84 ms (p95 731 ms = first page load), warm 0 ms; doc coverage of the served candidates 0.561 |
| sidecar-vs-gopls (no browser) | `score-sidecar.mjs`: 150/150 correct, kind 150/150 (`results/go/sidecar-score.txt`); the only miss on the way was the `uv` package alias (fixed by emitting the gopls hover form `package uv` as the signature) |

## 4. Screenshots

`results/go/shots/`: `go_bubbletea_0026_tty_5_2{,-focus}.png` (canonical: `if err := term.Restore(p.ttyInput.Fd(), p.previousTtyInputState); err != nil {` — enclosing `restoreInput` card with signature + doc, chips `err def · term pkg · Restore () · p param · ttyInput field · Fd () · p param · previousTtyInputState field · err local · nil id`, selected `err` card "declared in this file, line 43", tier badge `exact`), `go_bubbletea_0032_tea_45_5{,-focus}.png`, `bubbletea-0026_tty-45-off.png` (panel closed). The `.txt` next to each is the panel's text dump; `results/go/ctx/*.json` the `window.__codeContext` dumps for all 38 lines (e.g. `Restore` → `func Restore(fd uintptr, oldState *State) error` + "Restore restores the terminal connected to the given file descriptor…", external `github.com/charmbracelet/x/term@v0.2.2`, pkg.go.dev link; `Errorf` → `func Errorf(format string, a ...any) (err error)` + the fmt doc, stdlib go1.27.0).

## 5. Cost (the `manual` block in prose)

- **Wall-clock / RSS**: whole `build-codebases … --intel=precise` 18.3 s cold (GOCACHE cold) / 10.2 s warm, peak RSS 493 / 434 MB for the build process (node + tsx dominate; the base build without intel is ≈1 s). The extractor alone: 17.3 s cold / 9.1 s warm = 3 clone modules (0.3–0.5 s each) + 5 GOOS passes (0.1–0.3 s) + stdlib 31 packages (0.9 s) + 14 dependency runs (0.2–2.3 s cold, 0.2–0.3 s warm) + 14 × `go mod download` + 27 × `go doc` + 19 × `scip print --json`. scip-go itself peaks at 137 MB (root) / 269 MB (examples) cold per the env smoke and 44 / 55 MB warm; the stdlib run 94 MB; the largest dependency (x/ansi, 103 docs) 61 MB.
- **Extrapolation**: a bubbletea-sized Go repo costs 10–30 s and < 300 MB; the 10 Go codebases minus kubernetes ≈ 3–4 min. **kubernetes** (≈3,000 served files, hundreds of modules incl. `staging/`, thousands of packages) is the outlier: one `scip-go ./...` run there will take minutes and multi-GB RSS and the merged JSON would exceed what `scip print --json` + `JSON.parse` can hold — index only the packages that contain served files (the extractor already derives externals from the served files; the corpus-module pattern list is the missing knob) and read the protobuf per document. Not measured.
- **Dependency setup** (all done by the extractor except the tool installs): network once for `go mod download` (module cache `~/go/pkg/mod`) and for `go install github.com/scip-code/scip-go/cmd/scip-go@v0.2.7` + building the scip CLI from the v0.9.0 tag (`go install` fails on its replace directives); afterwards fully offline. Needs GOROOT sources (every normal Go install has them) and the **same toolchain** for the clone and stdlib indexes (`GOTOOLCHAIN=local` is forced so the symbol versions agree). The clone and the module cache are never written: `go.mod`/`go.sum` are copied to the scratch dir and every go/scip-go invocation runs with `-modfile`.
- **Sidecar bytes**: 110 files, 4.48 MB total (avg 40.7 KB, p50 33.3 KB, p95 85.7 KB, max 280 KB for `tea.go`), gzip 783 KB total (p50 6.5 KB, p95 12.9 KB); 0.68× the served `files/*.json`. Lazily fetched only when the panel is open.
- **Determinism**: ok — see gates. Normalised: per-document symbol order (scip-go permutes it; everything is keyed by symbol string and re-sorted by the join), machine-specific cgo documents (`../../Library/Caches/go-build/<hash>-d`) dropped, fixed GOOS pass order, MethodSpecification → method-form rewrite, version keys derived from the consumer symbols, no platform suffix in the tool string. What still varies by design: a different Go toolchain or OS yields a different `tool` string and, for the OS, which stdlib/dependency packages compile (see limitations).

## 6. Precision caveats

- The 150-target Go truth set is small and drawn from 4 root-package files; the corpus-wide numbers (98.7 % identifier coverage, 986/995 externals documented) are the better picture of coverage. Known holes: `_` (270 segments, no symbol by design), `.Error()` on the builtin `error` interface (10 segments — selector members are excluded from the builtin scan), 9 external symbols referenced only from windows/bsd-tagged files (their packages, e.g. `golang.org/x/sys/windows`, do not compile under the darwin host → occurrence-only: name + kind, no signature/doc), `fogleman/ease` (no go.mod).
- **Builtins by name** is the one place where a name-based rule is used at ingest time. It is sound because scip-go emits an occurrence for every identifier it resolved (a shadowing local `len` has its own occurrence and is therefore never treated as the builtin); an identifier scip-go could not resolve (a file with type errors) would be mislabelled. Nothing is guessed at runtime.
- **Parameters**: scip-go reports every local as `Variable`; `parameter` comes from the declaration site (inside a `func` signature; receivers and named results included; 16-line look-back). This matches the gopls-derived truth convention (23/23 parameters + receivers correct).
- Package identifiers point their `def` at the first file (sorted) of the package, line 1 — correct, but arbitrary for multi-file packages.
- `termios_other.go` has no sidecar (compiles under no fixed GOOS); the panel shows its explicit "no metadata for this file" state.

## 7. What shipping needs

1. **`deploy/ingest-all.sh` — Go dependency step + intel flag** (per language recipe, from `results/env-README.md` §4 + this prototype):
   ```bash
   # once per host (pin these in deploy/tools.lock or similar)
   GOBIN=$TOOLS/bin GOFLAGS= GOTOOLCHAIN=auto go install github.com/scip-code/scip-go/cmd/scip-go@v0.2.7
   git clone --depth 1 --branch v0.9.0 https://github.com/sourcegraph/scip $TOOLS/src/scip && (cd $TOOLS/src/scip && go build -o $TOOLS/bin/scip ./cmd/scip)
   # per Go codebase: nothing else — the extractor runs `go mod download` per module itself (network), then
   pnpm --filter @monkeytype/frontend build-codebases go <slug> <clone> --intel=auto
   ```
   Keep the clone until the build has finished (today `ingest-all.sh` deletes it right after; the extractor reads sources from it). `GOROOT/src` must exist on the ingest host (Debian `golang-go` ships it; the Hetzner host's Go install must be pinned to the same minor as the symbol version, go1.27.0, or the `tool` string and stdlib docs change — record it in `index.intel.tool`).
2. **`deploy/reconcile-manifests.cjs`** rebuilds `index.json` from a literal (lines 194–224): add the `intel: { tool, tier, files }` pointer in all three places or it is stripped on the next deploy (base README; plan §Ops).
3. **nginx** (`typecode.sh.conf:139`): `.json$` catch-all is `s-maxage 1y / max-age 300` — `files/<id>.intel.json` inherits it, which is right (content-addressed by `_hashes.json`); nothing to add unless the sidecar should be excluded from a cache purge rule. CF purge after a manual catalog change as usual.
4. **Schema** already in base (`packages/schemas` + `pnpm build-pkg`); `reconcile-manifests` self-heal must not drop `startLine` on chunks.
5. **kubernetes**: needs the package-subset knob + a streaming SCIP reader before it is attempted (see §5).
6. Optional hardening: GOOS-matched stdlib/dependency passes for the 9 occurrence-only externals; a `--intel-cache` dir flag instead of `frontend/.cache`.

## 8. Base changes needed (minimal patches made on this branch; list for the merge)

| file | change | why |
|---|---|---|
| `scripts/codebases/intel/scip.ts` | `SCIP_KIND_BY_NUMBER` corrected to scip.proto v0.9.0 (`61=Variable, 54=Type, 55=TypeAlias, 58=TypeParameter, 59=Union, 67=MethodSpecification, 70=TraitMethod, 76=SingletonMethod, 77/79/80/81/82 = Static*`; `MethodSpecification`/`TraitMethod` → `method` in `KIND_MAP`) | the base table had `61=Union`, `55=Type`, `56=TypeAlias`, `60=TypeParameter`, `82=Variable`… — every scip-go local (kind 61) became kind `type` |
| `scripts/codebases/intel/scip.ts` | `normalizeScipJson()` (exported; applied in `createScipExtractor`) accepts the scip CLI's snake_case field names (`relative_path`, `symbol_roles`, `enclosing_range`, `signature_documentation`, `display_name`, `external_symbols`, `position_encoding`, `tool_info`, `project_root`) alongside camelCase | `scip print --json` (v0.9.0) emits snake_case; the importer read only camelCase, so a real index yielded zero records |
| `scripts/codebases/intel/scip.ts` | `local N` SymbolInformation and definition sites are looked up **per document** | the same `local 1` string recurs in every file; the global first-wins maps gave locals another file's signature/def line |
| `scripts/codebases/intel/join.ts` | `segmentContaining()` + `qualifierSegment()`: an occurrence may land on the segment that contains it when the segment text from that offset is exactly `<ident>.` and only punctuation precedes it | the Go tokenizer glues a package qualifier and its leading punctuation to one segment in front of a qualified type (`tea.` / `(tea.` / `[]key.` / `.(tea.`); 1,012 qualifier occurrences (5 %) were dropped as "no segment" |
| `scripts/codebases/intel/check.ts` | `segmentNamesSymbol()` accepts `[^\w$]*<name>.` | paired with the join change |

No change to `context/types.ts`, the `ContextPanel` memo core, the spec'd schema shapes, or any served field of `files/<id>.json`.

Diff-size note: the pre-commit hook (`lint-staged` → `oxfmt` + `oxlint --type-aware`) reformatted the touched base files and its `curly` rule required braces on every single-statement `if`/`for` that the formatter wraps, so `git diff --stat` for `join.ts`/`check.ts`/`scip.ts` is inflated by formatting-only churn; `git diff -w 69aa7471a..HEAD` shows the semantic changes. The build output before and after the reformat was verified byte-identical.

## 9. Timebox

≈3 h of the 5 h. The 50 % checkpoint (a real sidecar with a stdlib/external symbol carrying signature + doc visible in the panel) was met at ≈1 h 20 min (`fmt.Errorf` / `term.Restore` on `0026_tty` 5:2–5:3). No environment blocker exceeded a few minutes; nothing was cut.
