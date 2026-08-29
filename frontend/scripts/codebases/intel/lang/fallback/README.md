# `lang/fallback` — the tree-sitter tier, one row for all 13 languages

Plan v3 gives every language its own source SET and a per-language directory under
`intel/lang/<lang>/`. The **fallback** tier is the one row that is genuinely shared: its "language
native program" is the tokenizer's own tree-sitter grammar (WASM), driven by data
(`../../treesitter-profiles.ts`) rather than by per-language code, so thirteen identical `deps.sh`
copies would be thirteen copies of the same six checks. This directory holds that one contract.

## What it needs

Nothing per language. Nothing compiled. Nothing system-wide.

* **node ≥ 22** — the extractor and the shared join are plain Node ESM.
* **`pnpm install --frozen-lockfile`** — the 12 `tree-sitter-*` grammar packages and
  `web-tree-sitter` come from `pnpm-lock.yaml`; the three grammars with no npm WASM
  (swift, kotlin, zig) are checked in under `frontend/scripts/codebases/wasm/`.

No compiler, no JDK/.NET/Swift/PHP/Zig runtime, no `apt`, no `brew`, no root beyond unpacking the
node tarball. That is the point of the tier: it is what still works when a precise tier's toolchain
does not.

```bash
bash deps.sh --requirements          # what this OS needs (linux x86_64 / aarch64, macos)
bash deps.sh toolchain               # verify node + 12 npm grammars + 3 vendored wasm
bash deps.sh clone <path/to/clone>   # verify a clone is indexable (no install, no network)
```

`deps.sh clone` deliberately installs nothing: the tier reads SOURCE only, so a clone with no
dependencies installed produces exactly the same sidecars as one with them.

## What it produces

`registerIntelTool(<lang>, "fallback", createTreesitterExtractor(<lang>))` for all 13 language ids
(`intel/index.ts`), i.e. `--intel=fallback` works everywhere and `--intel=auto` can always fall back.
Records carry the v2 structure (`sig` with typed parameters and per-parameter docs, `type` with
members, `declaredType`), a `def` with `where`/`path`/`line`/`pkg`/`version`/`url`, and a
`confidence` in 0..1 that says how the name was resolved. Tier is always `"fallback"`.

Dependencies are NOT indexed for the ten profile-driven grammars (no toolchain to find them):
stdlib/external symbols become `pkg` + `version` (from `package.json` / `Cargo.lock` /
`composer.json`) + a deterministic documentation URL. Go, Python and Zig keep the round-1 behaviour
of indexing GOROOT/GOMODCACHE, the venv and `zig env`'s lib dir, because locating those costs one
`go env` / `python -c` / `zig env` call.

## `INTEL_FALLBACK_HERMETIC=1` — the portability switch

Those three lookups are the ONE thing in this tier that reads the machine, and they make the
sidecar bytes a function of it: a box with a different Go — or none — produces different bytes for
the same clone. Two mechanisms keep that honest.

1. **The host toolchain is stamped into the sidecar `tool` string** (`…, go1.27.0`,
   `…, python 3.13.15`, `…, zig 0.16.0`, or `…, hermetic`), so a sidecar always declares what
   produced it and two hosts are distinguishable instead of silently different. The other ten
   languages get no stamp because they consult nothing.
2. **`INTEL_FALLBACK_HERMETIC=1` skips the three lookups entirely.** Every language is then a pure
   function of (clone bytes, grammar version, extractor version) and all 13 are byte-identical on
   any host. Measured on the round's pilots (`diff -r` of a macOS build against an
   ubuntu:24.04 arm64 container with no go/python3/zig installed): **0 diff lines on 13/13**.

The price of hermetic mode is stdlib/dependency SOURCE — signatures and docs for symbols that live
outside the clone. Measured against `ctx-eval` truth (301 targets, gopls/jedi/tsserver/
rust-analyzer/zls oracles):

| | coupled (default) | hermetic |
|---|---|---|
| go | cov 0.980 · prec 1.000 · rec 0.980 · kind 1.000 | 0.953 · 0.993 · 0.947 · 0.818 |
| python | 0.885 · 1.000 · 0.885 · 0.804 | 0.885 · 1.000 · 0.885 · 0.696 |
| zig | 1.000 · 1.000 · 1.000 · 0.978 | 0.822 · 0.919 · 0.756 · 0.892 |
| overall (5 langs) | 0.947 · 0.979 · 0.927 · 0.951 | 0.907 · 0.963 · 0.874 · 0.824 |

rust and typescript are unchanged by the switch (they never had a toolchain in this tier).

**Which to use.** A single-machine ingest should leave it off — the data is better. A reproducible
or multi-machine ingest, or any run that must diff against another box, should set it, or pin
go/python/zig from `tools.lock.json` and accept that the pin is now part of the build inputs.

## Pins

`tools.lock.json` — 20 rows: 12 npm grammars, `web-tree-sitter`, node, the 3 vendored WASM
grammars with their sha256, and the 3 OPTIONAL host toolchains (go / python / zig) that only the
corresponding language consults and that `INTEL_FALLBACK_HERMETIC=1` turns off. Every row carries the same `linux`/`macos` install line
(`pnpm install --frozen-lockfile`), which is the whole install story for this tier.
