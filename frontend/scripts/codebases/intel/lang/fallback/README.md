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

Dependencies are NOT indexed (no toolchain to find them): stdlib/external symbols become `pkg` +
`version` (from `package.json` / `Cargo.lock` / `composer.json` / `go.mod`) + a deterministic
documentation URL. Go, Python and Zig CAN additionally index GOROOT/GOMODCACHE, the venv and
`zig env`'s lib dir — one `go env` / `python -c` / `zig env` call — but that is **off by default**;
see the next section.

## Hermetic by default · `INTEL_FALLBACK_COUPLED=1` — the portability switch

Those three lookups are the ONE thing in this tier that reads the machine, and they make the
sidecar bytes a function of it: a box with a different Go — or none — produces different bytes for
the same clone (measured: **109 of 111** go/bubbletea sidecars differ), and the content they select
is platform-flavoured (`zerrors_darwin_amd64.go`, `syscall_darwin.go`). The round's portability
gate says nothing OS- or host-specific may reach a sidecar, so:

1. **The default is hermetic**: the three lookups are skipped, every language is a pure function of
   (clone bytes, grammar version, extractor version), and all 13 are byte-identical on any host.
   Measured on the round's pilots (`diff -r` of a macOS build against an ubuntu:24.04 arm64
   container with no go/python3/zig installed): **0 diff lines on 13/13**.
2. **`INTEL_FALLBACK_COUPLED=1` opts back in** for a single-machine ingest that wants stdlib and
   dependency SOURCE and accepts host-dependent bytes. The host toolchain is then **stamped into
   the sidecar `tool` string** (`…, go1.27.0`, `…, python 3.13.15`, `…, zig 0.16.0`; hermetic
   stamps `…, hermetic`), so a sidecar always declares what produced it and two hosts are
   distinguishable instead of silently different. The other ten languages get no stamp because they
   consult nothing, in either mode.

The price of hermetic mode is stdlib/dependency SOURCE — signatures and docs for symbols that live
outside the clone. Measured against `ctx-eval` truth (301 targets, gopls/jedi/tsserver/
rust-analyzer/zls oracles), same extractor, both modes:

| | hermetic (default) | coupled (`INTEL_FALLBACK_COUPLED=1`) |
|---|---|---|
| go | cov 0.953 · prec 0.993 · rec 0.947 · kind 0.818 | 0.980 · 1.000 · 0.980 · 1.000 |
| python | 0.885 · 1.000 · 0.885 · 0.696 | 0.885 · 1.000 · 0.885 · 0.804 |
| zig | 0.822 · 0.919 · 0.756 · 0.892 | 1.000 · 1.000 · 1.000 · 0.978 |
| overall (5 langs) | 0.900 · 0.978 · 0.880 · 0.834 | 0.940 · 0.993 · 0.934 · 0.961 |

rust and typescript are unchanged by the switch (they never had a toolchain in this tier).

**Which to use.** A reproducible, re-runnable or multi-machine ingest — and any run that must diff
against another box — uses the default. A single-machine ingest that wants the richer data sets
`INTEL_FALLBACK_COUPLED=1`, pins go/python/zig from `tools.lock.json` rows 18–20 and treats the pin
as a build input.

## Pins

`tools.lock.json` — 20 rows: 12 npm grammars, `web-tree-sitter`, node, the 3 vendored WASM
grammars with their sha256 (verified by `deps.sh toolchain`, not merely looked for), and the 3
OPTIONAL host toolchains (go / python / zig) that only the corresponding language consults and only
under `INTEL_FALLBACK_COUPLED=1`. Every row carries the same `linux`/`macos` install line
(`pnpm install --frozen-lockfile`), which is the whole install story for this tier.
