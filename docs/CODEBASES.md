# Codebases

The catalog of source repositories the code-typing trainer ingests, one set per
supported language. **Every codebase must redistribute under a permissive
license** so the displayed source can be served and redistributed (the app
itself is AGPL-3.0; the corpus is kept permissive-only so it stays clean and
portable — see the rationale at the bottom).

Machine-readable source of truth: [`curation/sources.json`](../curation/sources.json).
The ingestion pipeline (`frontend/scripts/build-codebases.ts`) resolves every
repo/license/commit from that file and **refuses any license not on the
allowlist**.

## How the corpus is built

The corpus is generated locally and **served, not committed**
(`frontend/static/code_sequential/` is gitignored — far too large for the repo).
Data flows through three tiers:

1. **`codebase/<slug>`** — a raw clone of the upstream repo at a pinned commit
   (gitignored; local build input only).
2. **`curation/<lang>/<slug>/`** — the checked-in editorial layer: `order.json`
   (logical file progression) and `chunks.json` (chunk boundaries).
   [`curation/sources.json`](../curation/sources.json) is the catalog and
   `curation/totals.json` caches whole-codebase scale so the picker works even
   without the raw corpus present.
3. **`frontend/static/code_sequential/<lang>/<slug>/`** — the generated, served
   output: `index.json` (manifest) + `files/NNNN_*.json` (tokenized files),
   reachable in the browser at `/code_sequential/...`.

The ingestion pipeline is [`frontend/scripts/build-codebases.ts`](../frontend/scripts/build-codebases.ts)
(web-tree-sitter WASM grammars). It validates every emitted object against the
`@monkeytype/schemas/codebases` Zod schemas before writing.

### Quick sample (no clones)

To get a working trainer without cloning any source repos, build the inline
samples — a few valid snippets per catalogued codebase, enough to type against:

```bash
pnpm build-pkg                                # build the shared schemas first
pnpm --filter @monkeytype/frontend dev-data   # = build-codebases --all-samples
```

### Build a real codebase

```bash
# 1. clone the repo named in curation/sources.json into codebase/<slug>
git clone --depth 1 <repo-url> codebase/<slug>
# 2. tokenize + emit the served assets (inputDir defaults to codebase/<slug>)
pnpm build-pkg
pnpm --filter @monkeytype/frontend build-codebases <lang> <slug> [<inputDir>]
```

If `<inputDir>` is absent the pipeline falls back to the inline sample and prints
clone instructions, so the build never hard-fails. Tokenization is currently
Go-only; other languages await their tree-sitter grammar.

## Allowed licenses (SPDX)

`MIT`, `MIT-0`, `Apache-2.0`, `BSD-2-Clause`, `BSD-3-Clause`, `ISC`, `Zlib`,
`0BSD`, `Unlicense`, `BSL-1.0`, `curl`, `PostgreSQL`, `blessing` (SQLite), `X11`,
`NCSA`. Dual grants (`MIT OR Apache-2.0`) pass if either branch is permissive.

> Licenses drift (Redis is the cautionary tale). Re-verify the `LICENSE` at the
> **pinned commit** before ingesting.

## The list (10 per language, all written in the listed language)

### Python
| Repo | License |
|---|---|
| `home-assistant/core` | Apache-2.0 |
| `django/django` | BSD-3-Clause |
| `pallets/flask` | BSD-3-Clause |
| `psf/requests` | Apache-2.0 |
| `fastapi/fastapi` | MIT |
| `pandas-dev/pandas` | BSD-3-Clause |
| `numpy/numpy` | BSD-3-Clause |
| `scikit-learn/scikit-learn` | BSD-3-Clause |
| `pydantic/pydantic` | MIT |
| `Textualize/rich` | MIT |

### TypeScript
| Repo | License |
|---|---|
| `microsoft/vscode` | MIT |
| `microsoft/TypeScript` | Apache-2.0 |
| `angular/angular` | MIT |
| `vitejs/vite` | MIT |
| `nestjs/nest` | MIT |
| `microsoft/playwright` | Apache-2.0 |
| `colinhacks/zod` | MIT |
| `trpc/trpc` | MIT |
| `excalidraw/excalidraw` | MIT |
| `ReactiveX/rxjs` | Apache-2.0 |

### JavaScript
| Repo | License |
|---|---|
| `facebook/react` | MIT |
| `nodejs/node` | MIT |
| `expressjs/express` | MIT |
| `mrdoob/three.js` | MIT |
| `webpack/webpack` | MIT |
| `babel/babel` | MIT |
| `lodash/lodash` | MIT |
| `axios/axios` | MIT |
| `d3/d3` | ISC |
| `eslint/eslint` | MIT |

### Java
| Repo | License |
|---|---|
| `spring-projects/spring-boot` | Apache-2.0 |
| `netty/netty` | Apache-2.0 |
| `google/guava` | Apache-2.0 |
| `apache/lucene` | Apache-2.0 |
| `ReactiveX/RxJava` | Apache-2.0 |
| `google/gson` | Apache-2.0 |
| `jenkinsci/jenkins` | MIT |
| `libgdx/libgdx` | Apache-2.0 |
| `mockito/mockito` | MIT |
| `apache/hadoop` | Apache-2.0 |

### C++
| Repo | License |
|---|---|
| `llvm/llvm-project` | Apache-2.0 WITH LLVM-exception |
| `facebook/folly` | Apache-2.0 |
| `abseil/abseil-cpp` | Apache-2.0 |
| `bitcoin/bitcoin` | MIT |
| `nlohmann/json` | MIT |
| `godotengine/godot` | MIT |
| `opencv/opencv` | Apache-2.0 |
| `protocolbuffers/protobuf` | BSD-3-Clause |
| `fmtlib/fmt` | MIT |
| `ocornut/imgui` | MIT |

### C#
| Repo | License |
|---|---|
| `dotnet/runtime` | MIT |
| `dotnet/roslyn` | MIT |
| `dotnet/aspnetcore` | MIT |
| `PowerShell/PowerShell` | MIT |
| `JamesNK/Newtonsoft.Json` | MIT |
| `dotnet/efcore` | MIT |
| `App-vNext/Polly` | BSD-3-Clause |
| `AvaloniaUI/Avalonia` | MIT |
| `DapperLib/Dapper` | Apache-2.0 |
| `dotnet/machinelearning` | MIT |

### C  (no GPL — Linux/Git deliberately excluded)
| Repo | License |
|---|---|
| `sqlite/sqlite` | blessing (public domain) |
| `curl/curl` | curl (MIT-style) |
| `postgres/postgres` | PostgreSQL |
| `lua/lua` | MIT |
| `nginx/nginx` | BSD-2-Clause |
| `libuv/libuv` | MIT |
| `facebook/zstd` | BSD-3-Clause |
| `raysan5/raylib` | Zlib |
| `openssl/openssl` | Apache-2.0 |
| `tmux/tmux` | ISC |

### Go  (no BSL/AGPL — Terraform/Grafana/Cockroach excluded)
| Repo | License |
|---|---|
| `kubernetes/kubernetes` | Apache-2.0 |
| `moby/moby` | Apache-2.0 |
| `golang/go` | BSD-3-Clause |
| `prometheus/prometheus` | Apache-2.0 |
| `gohugoio/hugo` | Apache-2.0 |
| `etcd-io/etcd` | Apache-2.0 |
| `caddyserver/caddy` | Apache-2.0 |
| `gin-gonic/gin` | MIT |
| `junegunn/fzf` | MIT |
| `traefik/traefik` | MIT |

### Rust  (no GPL — Zed excluded)
| Repo | License |
|---|---|
| `rust-lang/rust` | MIT OR Apache-2.0 |
| `BurntSushi/ripgrep` | MIT OR Unlicense |
| `tokio-rs/tokio` | MIT |
| `denoland/deno` | MIT |
| `alacritty/alacritty` | Apache-2.0 |
| `sharkdp/bat` | MIT OR Apache-2.0 |
| `sharkdp/fd` | MIT OR Apache-2.0 |
| `serde-rs/serde` | MIT OR Apache-2.0 |
| `bevyengine/bevy` | MIT OR Apache-2.0 |
| `starship/starship` | ISC |

### PHP  (no GPL — WordPress/Drupal excluded)
| Repo | License |
|---|---|
| `laravel/framework` | MIT |
| `symfony/symfony` | MIT |
| `composer/composer` | MIT |
| `guzzle/guzzle` | MIT |
| `sebastianbergmann/phpunit` | BSD-3-Clause |
| `Seldaek/monolog` | MIT |
| `doctrine/orm` | MIT |
| `briannesbitt/Carbon` | MIT |
| `slimphp/Slim` | MIT |
| `phpstan/phpstan` | MIT |

### Kotlin
| Repo | License |
|---|---|
| `cashapp/sqldelight` | Apache-2.0 |
| `ktorio/ktor` | Apache-2.0 |
| `square/okhttp` | Apache-2.0 |
| `Kotlin/kotlinx.coroutines` | Apache-2.0 |
| `Kotlin/kotlinx.serialization` | Apache-2.0 |
| `JetBrains/Exposed` | Apache-2.0 |
| `coil-kt/coil` | Apache-2.0 |
| `arrow-kt/arrow` | Apache-2.0 |
| `detekt/detekt` | Apache-2.0 |
| `square/leakcanary` | Apache-2.0 |

### Swift
| Repo | License |
|---|---|
| `swiftlang/swift-foundation` | Apache-2.0 |
| `apple/swift-nio` | Apache-2.0 |
| `Alamofire/Alamofire` | MIT |
| `vapor/vapor` | MIT |
| `swiftlang/swift-package-manager` | Apache-2.0 |
| `apple/swift-algorithms` | Apache-2.0 |
| `apple/swift-collections` | Apache-2.0 |
| `SnapKit/SnapKit` | MIT |
| `onevcat/Kingfisher` | MIT |
| `pointfreeco/swift-composable-architecture` | MIT |

## Deliberately excluded (non-permissive — never ingest)

These are recorded in `sources.json#excluded` so the exclusion is explicit:

- **GPL-2.0-only** (incompatible with the project's v3 license): `torvalds/linux`, `git/git`
- **GPL-3.0 / AGPL-3.0**: `grafana/grafana`, `redis/redis` (≥7.4), WordPress, Drupal, `zed-industries/zed`
- **SSPL** (not open source): `mongodb/mongo`, `elastic/elasticsearch`
- **BSL-1.1 / BUSL-1.1** (source-available, usage-restricted): `hashicorp/terraform`, `hashicorp/vault`, `cockroachdb/cockroach`, `getsentry/sentry`

## Why permissive-only for the corpus

The app is a fork of GPL-3.0 monkeytype and is itself licensed **AGPL-3.0** — so
the *application* is copyleft. The *corpus* is deliberately kept permissive-only:
ingested source is tokenized into derivative JSON we redistribute, and keeping it
permissive means that data layer stays free of viral obligations and could be
extracted or relicensed independently later. Permissive corpus only needs
attribution; copyleft/source-available sources are excluded.

## Adding a codebase

1. Add an entry under the language in `curation/sources.json` (`slug`, `repo`,
   `url`, `license` SPDX, `commit` — `null` until pinned). Non-permissive
   licenses are rejected by the build.
2. Pin a commit and verify the `LICENSE` at that commit.
3. Add the editorial curation layer under `curation/<lang>/<slug>/`
   (`order.json`, `chunks.json`).
4. Clone the repo into `codebase/<slug>` and run
   `pnpm --filter @monkeytype/frontend build-codebases <lang> <slug>` (see
   [Build a real codebase](#build-a-real-codebase) above). Tokenization is
   currently Go-only; other languages await their tree-sitter grammar.
5. Verify the generated assets appear under
   `frontend/static/code_sequential/<lang>/<slug>/` and that the codebase loads
   in the trainer (`pnpm dev`, open the language/codebase picker).
