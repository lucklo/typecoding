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

## Pins

`tools.lock.json` — 17 rows: 12 npm grammars, `web-tree-sitter`, node, and the 3 vendored WASM
grammars with their sha256. Every row carries the same `linux`/`macos` install line
(`pnpm install --frozen-lockfile`), which is the whole install story for this tier.
