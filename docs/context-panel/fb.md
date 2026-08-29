# P-fb — the tree-sitter FALLBACK tier (go/bubbletea, python/httpx, zig/http.zig)

Worktree `/Users/lukasz/Repos/typecoding-ctx-fb`, branch `feat/context-panel-fb` (forked from `feat/context-panel-base` @ `69aa7471a`), author `radiant.sh`. Dev server `http://localhost:3105` (PID in `results/fb/logs/vite.pid`). Nothing pushed, nothing deployed, main checkout untouched. Results: `results/fb.json`, `results/fb/{ctx,shots,perf,logs}`.

## What was built

`frontend/scripts/codebases/intel/treesitter.ts` (+ the data table `treesitter-queries.ts`) — an `IntelExtractor` with `tier: "fallback"`, registered in `INTEL_TOOLS` for **go, python and zig** (`auto` selects it because no precise extractor is registered on this branch). It is build-time only and deterministic; no language server, no indexer binary, no network:

1. **Definitions.** Every corpus file is parsed with the tokenizer's own grammar (`parseFile`, one cached parser per grammar) and a per-language symbol query captures definitions: the grammar package's vendored `queries/tags.scm` plus inline extras for Go (`const/var/type_alias/field/method_elem/parameter/short_var/range/type_switch/type_parameter/package`) and Python (`parameters/typed/default/splat`, function-local assignments, `with … as x`, `for x`, class attributes, `self.x = …`), and a **hand-written query for Zig** (`function_declaration`, `variable_declaration` guarded by a `const`/`var` keyword — the grammar also wraps plain assignments in that node —, `container_field`, `parameter`). Kinds come from the node shape (Go `struct_type`/`interface_type`; Zig `struct {}`/`enum {}`/`@import(…)` → module; file-level `const X = @import("m").Y` / `std.mem.Allocator` → alias). Signatures are cut from the source (text up to `body`, `type X struct`, first line for values, `Container.field Type` for fields). **Doc attachment is done in JS**: row-adjacent comment runs above the declaration (hopping `type (…)`/`const (…)` wrappers only when the spec has no comment of its own, dropping `//go:` / `//nolint` lines), Python docstrings (first string statement, dedented), Zig `///` / `//!`. Function-locals and parameters are captured as **scoped** symbols (visible only inside their function's rows) so `err`, `p`, `cmds` resolve to the right declaration line.
2. **Imports.** Go `import_spec` (alias = explicit name, else last path element minus `/vN`, `go-` prefix), Python `import x.y as z` / `from m import a as b` / `*`, Zig `@import` aliases. Each anchor becomes an `import` occurrence.
3. **References** on every line: identifier-shaped nodes with their syntactic context (call position, type position, selector/attribute/field chains, struct-literal keys, builtins). A **source lookahead for `(`** (after an optional `[…]`) refines `call` vs value roles for generic calls / conversions.
4. **Resolution by name, fixed ranking, recorded confidence** (spec §1 `confidence`): definition itself 1.0 → function-local/parameter in scope 0.9 → import alias / member of a package or type reached through an alias 0.9 → member of a receiver whose declared type is written in the source (`p *Program`, `self: *Response`, python `self`, `x := &T{}`, `with T() as x`) 0.85–0.9 → same file 0.85 → same package/dir 0.75 (0.7 when the only ambiguity is GOOS/GOARCH file variants) → corpus-wide unique 0.5 → ambiguous 0.35 (≤3 files) / 0.25. Chains walk **declared** field/result types (`p.ttyInput.Fd()` → `ttyInput term.File` → `term.File.Fd`; `n := time.Now(); n.Truncate(d)` → `func Now() Time`) — text, not inference. A symbol's confidence is the minimum over the name resolutions that reached it; weak matches onto a definition in the same file get a separate entry so the definition's own `def` occurrence stays exact.
5. **Dependencies reprocessed with the same parser** (owner constraint). When a reference goes through an import alias, the package is located through the pinned toolchain and its **source files are parsed with the same extractor**, so stdlib/external symbols carry a real signature + doc + `def.line`:
   - Go: `go env GOROOT/GOMODCACHE` + every `go.mod` of the clone (root, `examples/`, `tutorials/`; `replace`d clone modules map to corpus dirs); stdlib = first path element without a dot → `$GOROOT/src/<pkg>`; external = longest `require` prefix → `$GOMODCACHE/<escaped module>@<version>/<rest>`; `_test.go` and `//go:build ignore` skipped; GOOS/GOARCH-suffixed files ranked after the portable one. `builtin` (`len`, `append`, `error`, `int`) comes from `$GOROOT/src/builtin/builtin.go` with its doc.
   - Python: the venv interpreter (`INTEL_PYTHON`, default `<clone>/.venv/bin/python`, else `python3`) is asked once for `sysconfig` stdlib/purelib, `sys.stdlib_module_names` and `importlib.metadata.packages_distributions()` (module → dist@version); modules resolve to `<stdlib>/<m>.py|<m>/__init__.py` or site-packages; relative imports resolve inside the corpus. Builtins are url-only (CPython has no `.py` for them).
   - Zig: `INTEL_ZIG` (`zig env` → `lib_dir`, `version`); `@import("std")` → `lib/std/std.zig`, dotted chains follow `pub const json = @import("json.zig")` aliases file by file (`std.json.Stringify.Options` → `std/json/Stringify.zig:539`).
   - Without a toolchain the same symbols are still emitted with `pkg` + deterministic url and the qualified name as signature at confidence 0.6, and the build log says so.
6. **Deterministic output**: sorted file order, sorted candidate lists, sorted + capped (200) toolchain file sets, no timestamps/absolute paths/machine names (`fmt/errors.go`, `github.com/charmbracelet/x/term@v0.2.2/term.go`, `typing.py`, `std/json.zig`), tool string `tree-sitter fallback: tree-sitter-go 0.25.0 tags.scm+extras (web-tree-sitter 0.25.10)` / `tree-sitter-python 0.25.0 …` / `tree-sitter-zig 1.1.2 (6479aa1, vendored) hand-written query …`.

`frontend/__tests__/scripts/intel/treesitter.spec.ts` (6 tests on three tiny repos) covers doc attachment, receiver containers, locals, `self.x` fields, `from .m import X`, zig alias following across files, initializer keys, stdlib classification and a determinism check.

## How to run

```bash
export PATH=$HOME/.nvm/versions/node/v24.16.0/bin:$HOME/go/bin:$HOME/.cargo/bin:/Users/lukasz/Repos/typecoding-ctx-corpus/tools/bin:$PATH
C=/Users/lukasz/Repos/typecoding-ctx-corpus; export INTEL_PYTHON=$C/tools/venv-httpx/bin/python INTEL_ZIG=$C/tools/zig/zig-aarch64-macos-0.16.0/zig
cd /Users/lukasz/Repos/typecoding-ctx-fb/frontend
pnpm build-codebases go     bubbletea /Users/lukasz/Repos/typecoding-ctx-fb/codebase/bubbletea --intel=fallback   # 5.5 s, 574 MB
pnpm build-codebases python httpx     /Users/lukasz/Repos/typecoding-ctx-fb/codebase/httpx     --intel=fallback   # 1.9 s, 335 MB
rsync -a --exclude zig-pkg --exclude .zig-cache --exclude zig-out $C/codebase/http.zig/ <scratch>/clones/http.zig/   # see "Zig clone" below
pnpm build-codebases zig    http.zig  <scratch>/clones/http.zig --intel=fallback                                     # 4.2 s, 400 MB
pnpm build-codebases --check-intel go bubbletea   # 0 problems (same for python httpx / zig http.zig)
SERVER_OPEN=false pnpm exec vite dev --port 3105 --strictPort
node scripts/ctx-eval/capture.mjs --base=http://localhost:3105 --proto=fb --out=$RESULTS/fb && node scripts/ctx-eval/score.mjs --proto=fb --truth=$RESULTS/truth.json --capture=$RESULTS/fb
```
`--intel=auto` picks this extractor for go/python/zig on this branch (no precise tier registered). The extractor re-parses each corpus file itself (`extract()` only receives paths) — ~1–3 ms/file, so reusing the Pass-1 tree was not worth a base change.

**Zig clone:** the shared clone `codebase/http.zig` gained an untracked `zig-pkg/` directory (25 `.zig` files) from the zls truth run; built as-is the corpus becomes 58 files and the spine no longer matches prod. The build here used a filtered copy (`rsync … --exclude zig-pkg`), which reproduces the prod spine `2967c9e7a75b63bc` exactly. Production ingests from a fresh clone, so nothing to ship — but `ingest-all.sh` should never index a clone that has been built in.

## Gates

| gate | result |
|---|---|
| determinism | each corpus built twice with the final code → `diff -r files/` **byte-identical** (111 + 53 + 33 sidecars), `index.json` identical (`logs/determinism-*.diff` empty) |
| parity | `parity.mjs --base=http://localhost:3105` and `--corpus=<worktree static>`: **ok**, prodCompared, all 8 eval files identical to prod, 0 mismatches; spines `94f8b163c394a46e` / `f3f88b498394a1af` / `2967c9e7a75b63bc` = prod |
| `--check-intel` | go 0 problems / 0 warnings (111/111 files, 70.7 % typeable lines with ≥1 ref, **94.4 %** identifier segments referenced, 7,603 symbols, **55.2 % with doc**, where corpus 5,021 / stdlib 990 / external 919); python 0/0 (53/53, 81.8 % identifiers, 7,042 symbols, 10.9 % doc — httpx has few docstrings and typeshed is not consulted); zig 0/0 (33/33, 80.3 % identifiers, 5,640 symbols, 17.4 % doc) |
| `pnpm --filter @monkeytype/frontend test` | **1002/1002** (57 files; +6 new) |
| `tsc --noEmit` (frontend) | clean |
| `pnpm lint-fe` | **0 errors in every file this branch touches** (`oxlint --type-aware --type-check` on the 4 files: clean); the 46 remaining errors are pre-existing in untouched files (`scripts/code-typing-check.mjs` 15, `ctx-eval/truth-lsp.mjs` 15, `truth-ts.mjs` 4, `code-typing-profile.mjs` 4, `targets.mjs` 3, `truth.mjs` 2, `score.mjs` 1, `Logo.tsx` 1, `Theme.spec.tsx` 1 — same set as base + the truth agent's scripts) |
| `smoke.mjs :3105 /code` | fatal 1 = the backend-less `Auth failed to initialize … Failed to fetch` (identical on base/release); 0 errors attributable to the branch (`logs/smoke.txt`) |
| `code-typing-check.mjs :3105` | every typing/caret/latency assertion PASS (avg **1.43 ms**, max 4.5 ms); FAILs = the same environment ones as base (`console clean` = auth errors; the resume phase's file search) — `perf/check.txt` |
| `code-typing-profile.mjs --lang=go --cb=bubbletea --keys=600` | `perf/code-typing-profile.json`: 171/209 keystrokes in 1–2 ms, 22 in 4–8 ms, 6 above 16 ms (line transitions) — the panel is a sync map lookup per line |
| capture / score | 78/78 lines landed, 0 timeouts, 0 console errors; cold p50 **91 ms** (sidecar fetch + parse), p95 212 ms; warm p50 0 ms |

## Quality vs ground truth (`results/fb.json`, truth = gopls / jedi / zls)

Same 48 Go+Python lines as the precise prototypes (150 + 15 targets) plus the 10 Zig lines (45 targets). TypeScript/Rust targets (54) score 0 by construction — no fallback row is registered for them here.

| language | targets | coverage | precision | recall | kindMatch |
|---|---|---|---|---|---|
| go | 150 | **0.980** | **1.000** | 0.980 | 1.000 |
| python | 15 | 1.000 | 1.000 | 1.000 | 1.000 |
| zig | 45 | 0.911 | 1.000 | 0.911 | 0.976 |
| all 264 (incl. ts/rust at 0) | 264 | 0.769 | 1.000 | 0.769 | 0.995 |

By tag (all 264 targets; ts/rust drag coverage down, precision is what the fallback tier actually gets wrong — nothing it answered was wrong on these lines):

| tag | n | coverage | precision | recall | kindMatch |
|---|---|---|---|---|---|
| stdlib | 129 | 0.837 | 1.000 | 0.837 | 0.991 |
| type | 109 | 0.670 | 1.000 | 0.670 | 0.986 |
| field | 94 | 0.755 | 1.000 | 0.755 | 1.000 |
| local | 90 | 0.733 | 1.000 | 0.733 | 1.000 |
| def | 75 | 0.773 | 1.000 | 0.773 | 0.983 |
| method | 52 | 0.712 | 1.000 | 0.712 | 1.000 |
| xfile | 48 | 0.688 | 1.000 | 0.688 | 0.970 |
| ext | 35 | 0.914 | 1.000 | 0.914 | 1.000 |
| import | 28 | 0.357 | 1.000 | 0.357 | 1.000 |
| call | 23 | 0.696 | 1.000 | 0.696 | 1.000 |
| builtin | 20 | 0.750 | 1.000 | 0.750 | 1.000 |

The 8 misses on go/python/zig (out of 210 targets): `os.Stdin.Fd()` and `n.Truncate(d).Add(d).Sub(n)` (member of a **call result** / of a package variable's initializer — the chain walker only follows declared types), three Zig `@import`/`@intFromEnum` (the sidecar HAS the ref at confidence 0.7 — the panel's structural element split does not list `@builtin` segments, so the capture cannot see it: base change, below), `.headers` inside `return .{ … }` (the literal's type is the function's return type; not followed), and `init` kind `method` vs truth `function` (a Zig fn inside a struct without `self`).

Doc coverage of the candidates on the eval lines: 51 %. Every stdlib/external candidate there (fmt.Errorf, errors.New, context.WithCancel, os.LookupEnv, time.After/NewTimer, term.Restore/GetSize/IsTerminal, uv.NewCancelReader/NewTerminalReader, ansi.Mode, typing.TYPE_CHECKING, contextlib.contextmanager, std.json.fmt, std.debug.assert …) carries its real signature, doc and `def.line` from the toolchain source.

## Cost (`manual.buildTimeCost`)

| corpus | files | extract | whole build wall | peak RSS | toolchain packages parsed |
|---|---|---|---|---|---|
| go/bubbletea | 111 | 4.6 s | 5.5 s | 574 MB | 61 (1,148 files; `syscall` 189 + `x/sys/unix`+`windows` 213 dominate) |
| python/httpx | 53 | 1.0 s | 1.9 s | 335 MB | 41 modules (41 files) |
| zig/http.zig | 33 | 1.7 s | 4.2 s | 400 MB | 49 std files |

No external process; ~1–3 ms per corpus file + the referenced toolchain files, all inside the build's node process. Cost is linear in corpus files plus a bounded, toolchain-cacheable set of packages; kubernetes ≈ 5k files ≈ 30–60 s; the 131-repo corpus ≈ 10–15 CPU-minutes with no network once clones and dependency caches exist. A per-package file cap of ~30 (or skipping `syscall`/`x/sys`) would halve the Go number.

Sidecar bytes: go total 3.87 MB (p50 28.9 KB, p95 73.7 KB, max 253 KB; gzip total 737 KB, p50 5.9 KB); python 3.08 MB (p50 46 KB, p95 156 KB; gzip 408 KB); zig 2.55 MB (p50 31 KB, p95 328 KB; gzip 366 KB). Raw ≈ 0.9–1.1× the served file JSON because locals/params are symbols too; gzip ≈ 19 % of raw. Capture payload for the 78 lines: 593 KB raw / 110 KB gzip.

## Screenshots (`results/fb/shots/`)

`go_bubbletea_0026_tty_5_2{,-focus}.png` — typing `if err := term.Restore(p.ttyInput.Fd(), p.previousTtyInputState); err != nil {`: header badge **fallback**, enclosing `func (p *Program) restoreInput() error` with its doc, chips `err def · term pkg · Restore () · p param · ttyInput field · Fd () · p param · previousTtyInputState field · err local · nil id`, card "variable err — fallback 90 % — `err := term.Restore(…)` — declared in this file, line 43". `go_bubbletea_0032_tea_45_5*` (`resizeMsg := WindowSizeMsg{Width: p.width, Height: p.height}` — struct-literal keys resolve to `WindowSizeMsg.Width` in screen.go), `python_httpx_0005_api_8_70*` (`client.request(` → `Client.request` in `_client.py:771` with its docstring), `zig_http.zig_0009_response_17_1*` (`std.json.fmt(value, options)` → `std/json.zig:97` `fn fmt(value: anytype, options: Stringify.Options) …` with doc), plus the ts/rust frames showing the explicit "no metadata" state. `.txt` next to each = the panel's text.

## Precision caveats (what "fallback" means in the data)

- Resolution is **by name**; ambiguity is scored, not hidden: same-name definitions in several files → the lexicographically first at 0.35 (≤3 files) or 0.25 (more; below the panel's 0.3 threshold). On the eval lines this produced no wrong answer, but a corpus with many same-named methods (`Update`, `View`, `Init` across bubbletea's 69 examples) shows 0.25–0.35 badges on unqualified/untyped receivers.
- Receiver types are read from **declared** text only (`p *Program`, `self: *Response`, `x := &T{}`, `with T() as x`, field types, function result types). Untyped locals from arbitrary calls, tuple results, interface values, embedded-struct promotion, generics, Python duck typing and Zig comptime are out of reach → corpus-wide member search with a low confidence.
- Tokenizer-side drops (counted in the build log, never guessed): Go package identifiers in type positions are one served segment `os.` / `sync.`, Python decorators are `@contextmanager` → 1,017 (go) / 769 (python) occurrences dropped as "no segment"; the type name after the dot still resolves.
- Doc coverage is bounded by what the source carries: httpx methods mostly lack docstrings (10.9 %); typeshed/`.pyi` are not consulted.

## What shipping needs

- **`deploy/ingest-all.sh` dependency step** per language before `build-codebases … --intel=auto` (this tier needs only what the precise tiers need anyway): Go `go mod download` in every module dir (`GOFLAGS=-mod=mod GOTOOLCHAIN=auto`, go 1.27.0 on PATH — `go env GOROOT/GOMODCACHE` is the only toolchain call); Python `python3.13 -m venv .venv && .venv/bin/pip install -e .` (or `INTEL_PYTHON=`); Zig `INTEL_ZIG=<zig 0.16.0>` (`zig env`), no deps. Build from a fresh clone (no `zig-pkg/`, `target/`, `node_modules` leaks — the walker already excludes the usual dirs).
- **Tool pins** recorded in every sidecar's `tool`: web-tree-sitter 0.25.10, tree-sitter-go 0.25.0, tree-sitter-python 0.25.0, vendored tree-sitter-zig 1.1.2 (6479aa1); toolchains go1.27.0 / python 3.13.15 / zig 0.16.0 appear in `def.version`. Bumping any of them changes sidecars — treat like a grammar bump (re-ingest).
- Base plan items unchanged: `deploy/reconcile-manifests.cjs` must carry `index.intel` (3 places) or it is stripped on the next deploy; nginx: `files/*.intel.json` fall under the `.json$` catch-all (`s-maxage 1y / max-age 300`) — fine since sidecars are rebuilt with the files; `zod` strips unknown keys → `pnpm build-pkg` after the schema change (already in base).
- Extend the fallback rows: `SYMBOL_QUERIES` needs a row per remaining grammar (typescript/tsx/javascript, rust, java, c/cpp, csharp, php, swift, kotlin) — data + a small per-language branch each; kotlin/swift need hand-written queries like zig.

## Base changes needed

None were required for this branch (no base file edited except the registry `intel/index.ts`). Recommended for the base:
1. `test/code/context/elements.ts` (`splitLineElements`): treat Zig `@builtin` segments (`@import`, `@intFromEnum`) as identifier elements — the sidecar already carries refs for them (3 of the 4 zig misses).
2. Tokenizer highlights: capture Go `qualified_type` `package_identifier` and Python decorator names as their own segments (today merged into `os.` / `@name` filler). Changes served segments → only with a corpus re-ingest.
3. `check.ts` `segmentNamesSymbol` forces alias symbols to be renamed after the alias (`const HTTPConn = @import("worker.zig").HTTPConn` → symbol named `HTTPConn` pointing at worker.zig). Handled here with `asNamed`; the rule is right, just worth documenting in the spec.
4. Not needed: exposing Pass-1 trees to extractors (re-parse is ~1 ms/file).

## Not done (timebox)

- The zls-hover "precise" path for Zig was **not** prototyped; the 45 Zig truth targets were scored against tree-sitter only (coverage 0.911, precision 1.0). Given that result, Zig may not need a headless-LSP tier for the panel's purpose; Swift is untested.
- No fallback rows for typescript/rust (owned by P-ts/P-rs).
