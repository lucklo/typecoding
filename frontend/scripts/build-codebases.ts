// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Code ingestion pipeline.
 *
 * Reads a repo's source, selects typeable files, tokenizes them with
 * web-tree-sitter (one grammar per file extension), applies the optional
 * editorial curation layer (order.json + chunks.json + bundles.json) and emits
 * the served `code_sequential` assets, validating every object against the
 * @monkeytype/schemas/codebases Zod schemas before writing.
 *
 * Usage (from repo root):
 *   pnpm build-pkg                                  # build runtime schemas first
 *   pnpm --filter @monkeytype/frontend build-codebases <lang> <slug> [<inputDir>] [--intel=precise|fallback|auto|off]
 *   pnpm --filter @monkeytype/frontend build-codebases --check-intel [<lang> <slug> [<clone>]] [--intel-optional]
 *   pnpm --filter @monkeytype/frontend build-codebases --check-intel <lang> <slug> <clone> --intel-ingest
 *   pnpm --filter @monkeytype/frontend build-codebases --check-intel-ledger
 *   pnpm --filter @monkeytype/frontend build-codebases --emit-catalog
 *
 * <lang>/<slug> must exist in curation/sources.json. inputDir defaults to
 * <repo>/codebase/<slug>. When absent, a small inline sample is used so the
 * pipeline always produces valid output, and clone instructions are printed.
 * --emit-catalog only regenerates static/code_catalog.json (no build).
 * --intel (default off: every existing artifact is produced exactly as before)
 * additionally runs the language's registered IntelExtractor over the clone
 * once after Pass 1 and writes a per-file `files/<fileId>.intel.json` sidecar
 * (see scripts/codebases/intel/). --check-intel validates written sidecars and
 * is the post-ingest gate: a codebase it is pointed at with no sidecars at all
 * (or under the coverage floor) is a problem, so a failed ingest cannot pass.
 * --intel-optional opts one out for a codebase built --intel=off.
 */
import { createHash } from "node:crypto";
import {
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { existsSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CODE_INTEL_SHARED_MAX_BYTES,
  CodeFileSchema,
  CodeFileIntelSchema,
  CodeIntelSharedSchema,
  type CodeIntelSharedRef,
  type CodeIntelSharedShardRef,
  type CodeFileIntel,
  CodebaseBundlesSchema,
  CodebaseIndexSchema,
  CodebaseSpineSchema,
  CodeCatalogSchema,
  type CodeFile,
  type CodeLine,
  type CodeIndexEntry,
  type CodebaseIndex,
} from "@monkeytype/schemas/codebases";
import {
  initTokenizer,
  tokenize,
  isTokenizerReady,
} from "./codebases/tokenize";
import {
  loadBundles,
  resolveBundles,
  type BundleMemberFacts,
} from "./codebases/bundles";
import {
  autoChunk,
  buildChunks,
  type CurationChunk,
  type CurationFile,
} from "./codebases/chunk";
import { selectExtractor } from "./codebases/intel";
import {
  checkIntelDir,
  checkIntelLedgerRegistry,
  formatIntelReport,
  parseIntelLedger,
  planIntelSweep,
} from "./codebases/intel/check";
import {
  joinIntel,
  sharePolicyOf,
  toServedIntel,
  type JoinStats,
  type SharePolicy,
} from "./codebases/intel/join";
import { buildSharedDoc, shardSharedDoc } from "./codebases/intel/shared";
import {
  normalizeExtractResult,
  parseIntelMode,
  type IntelFileRecords,
  type IntelMode,
  type IntelProvenance,
  type IntelSymbol,
} from "./codebases/intel/types";
import {
  loadCategories,
  resolveCategory,
  TIER_RANK,
  type Category,
} from "./codebases/categories";
import {
  isSelectableFile,
  fileSlug,
  grammarKeyForFile,
  MAX_FILE_BYTES,
  DECL_KEYWORDS,
  type LanguageId,
  type GrammarKey,
} from "./codebases/languages";
import { walkFiles } from "./codebases/walk";
import {
  loadSources,
  resolveCodebase,
  isPermissiveLicense,
  type SourceCodebase,
  type Sources,
} from "./codebases/sources";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const frontendDir = resolve(scriptDir, "..");
const repoRoot = resolve(frontendDir, "..");

// `--intel[=mode]` may appear anywhere; every other argument keeps its
// position (so `<lang> <slug> [<inputDir>]` parsing is unchanged).
let intelMode: IntelMode = "off";
/** `--check-intel-json <file>`: every warning + problem + the stats, as JSON */
let checkIntelJson: string | undefined;
/**
 * `--intel-optional`: accept a codebase with NO sidecars. `--check-intel` is
 * the post-ingest gate, so by default a codebase it is pointed at and finds no
 * intel in is a PROBLEM; this flag is the explicit "this one is built
 * --intel=off" escape hatch.
 *
 * v3 (trust finding N2): the flag used to turn the ledger gate off wholesale —
 * `--check-intel --intel-optional` on a corpus with a registered, built, dead
 * codebase exited 0 with 17 × `problems: 0` while still PRINTING the
 * `REGISTERED … carry no intel at all` line, so a CI job that passed it
 * globally restored pre-gate behaviour invisibly. It can no longer exempt a
 * codebase named in `curation/intel.json`: the opt-out for a registered
 * codebase is to REMOVE it from that tracked file, where the opt-out is a
 * reviewable diff instead of an argv nobody keeps. The flag now covers only
 * unregistered codebases, and every run says which ones it covered.
 */
let intelOptional = false;
/**
 * `--intel-ingest`: this `--check-intel` run is the hard gate INSIDE an ingest
 * (deploy/ingest-all.sh, after the build and before the rsync), not a bare
 * check on a synced host.
 *
 * v3 (R3b, rollout round): the two states `planIntelSweep` cannot tell apart
 * are "synced, then the local corpus was deleted" and "the build produced
 * nothing and the directory never appeared". Both land in `notBuilt` and both
 * print `not built on this host (skipped)` with `EXIT=0` — correct for the
 * first, invisible for the second. Nothing about the corpus distinguishes
 * them; only the CALLER knows which run it is. This flag is the caller saying
 * so, and it changes exactly two things:
 *  - a registered codebase with no output directory is a PROBLEM, not a skip;
 *  - `<lang> <slug>` takes its "must this carry intel?" answer from the ledger
 *    (so the ingest never needs `--intel-optional`, which N2 refuses for a
 *    registered codebase anyway).
 */
let intelIngest = false;
/**
 * `--intel-expect-built <n>`: the sweep must actually CHECK at least n
 * codebases. HIGH-3: `rm -rf static/code_sequential/<lang>/<slug>` inside a
 * gitignored directory takes a codebase out of the gate's field of view with
 * no diff anywhere; a partial or failed rsync leg does the same by accident.
 * An operator who knows how many the host serves can say so in one number.
 */
let intelExpectBuilt: number | undefined;
const rawArgs = process.argv.slice(2);
const cliArgs: string[] = rawArgs.filter((a, i) => {
  const m = /^--intel(?:=(.*))?$/.exec(a);
  if (m !== null) {
    intelMode = parseIntelMode(m[1] ?? "auto");
    return false;
  }
  if (a === "--intel-optional") {
    intelOptional = true;
    return false;
  }
  if (a === "--intel-ingest") {
    intelIngest = true;
    return false;
  }
  if (a === "--check-intel-json") {
    checkIntelJson = rawArgs[i + 1];
    return false;
  }
  if (a === "--intel-expect-built") {
    const raw = rawArgs[i + 1];
    const n = Number(raw);
    if (raw === undefined || !Number.isInteger(n) || n < 0) {
      throw new Error(
        `--intel-expect-built expects a non-negative integer, got ${JSON.stringify(raw)}`,
      );
    }
    intelExpectBuilt = n;
    return false;
  }
  return (
    rawArgs[i - 1] !== "--check-intel-json" &&
    rawArgs[i - 1] !== "--intel-expect-built"
  );
});

const SOURCES_PATH = join(repoRoot, "curation", "sources.json");
/** Ledger of (lang/slug) built + synced to prod; survives local corpus deletion. */
const LEDGER_PATH = join(repoRoot, "curation", "built.json");
/** Per-codebase totals cache ("lang/slug" -> {tokens,codeLines,files}); checked
 *  in so the catalog can carry whole-codebase scale without the (gitignored)
 *  corpus present locally. Seeded from each built index.json. */
const TOTALS_PATH = join(repoRoot, "curation", "totals.json");
/**
 * v3 (G1): the intel counterpart of {@link LEDGER_PATH} — the codebases this
 * corpus is supposed to serve context-panel intel for. `--check-intel` with no
 * arguments requires intel from every entry that is built on this host, so a
 * codebase whose intel build died with nothing on disk fails the sweep instead
 * of being silently skipped. Hand-maintained, like `built.json`; a build that
 * writes sidecars for an unregistered codebase says so.
 */
const INTEL_LEDGER_PATH = join(repoRoot, "curation", "intel.json");

/**
 * Set of "lang/slug" that must carry intel (from curation/intel.json).
 *
 * v3 (trust finding N1): a missing or malformed ledger is a HARD failure of
 * whatever is asking, never an empty answer. Answering `new Set()` for both
 * ENOENT and a parse error — silently — meant one deleted tracked file turned
 * the entire `--check-intel` sweep back into its pre-gate form (measured:
 * `EXIT=0` on a corpus with a registered, built, intel-less codebase). An
 * intentionally empty ledger is the two bytes `[]`.
 */
async function loadIntelLedger(): Promise<Set<string>> {
  let text: string;
  try {
    text = await readFile(INTEL_LEDGER_PATH, "utf8");
  } catch (e) {
    throw new Error(
      `intel ledger ${INTEL_LEDGER_PATH} is missing or unreadable (${(e as Error).message}) — ` +
        `it is a TRACKED file and the whole --check-intel gate rests on it: without it the sweep ` +
        `requires intel of nothing and exits 0 on a dead corpus. Restore it ` +
        `(git checkout curation/intel.json); an intentionally empty ledger is written as [].`,
    );
  }
  return parseIntelLedger(text, INTEL_LEDGER_PATH);
}

type OrderJson = { commit?: string; files: string[] };

/**
 * Whole-codebase tokenization: every selectable file is tokenized at build time
 * (no subset cap) so any file in the tree is immediately openable/typeable. A
 * file is skipped only if it exceeds MAX_FILE_BYTES (generated/amalgamated) or
 * the tree-sitter pass throws on it — both are rare for hand-written source,
 * since generated / vendored / test files are already excluded by selection.
 */

/**
 * Minimal self-contained samples so the pipeline runs without the raw repo
 * (dev fallback). One tiny, valid two-file snippet per catalog language, keyed
 * by {@link LanguageId}, so `build-codebases <lang> <slug>` always produces
 * loadable `code_sequential` output for ANY language — the dev trainer works
 * out of the box, no clone required. Paths use each language's real source
 * extension so file selection / grammar resolution behave like real input.
 */
const SAMPLE_BY_LANG: Record<LanguageId, Record<string, string>> = {
  go: {
    "pkg/util/errors.go": `// Package util holds small shared helpers.
package util

import "errors"

// ErrNotFound is returned when a lookup misses.
var ErrNotFound = errors.New("not found")

// IsNotFound reports whether err is ErrNotFound.
func IsNotFound(err error) bool {
	return errors.Is(err, ErrNotFound)
}
`,
    "pkg/util/strings.go": `package util

import "strings"

// Title upper-cases the first rune of s, leaving the rest unchanged.
func Title(s string) string {
	if s == "" {
		return s
	}
	return strings.ToUpper(s[:1]) + s[1:]
}
`,
  },
  python: {
    "src/util.py": `"""Small shared helpers."""


class NotFoundError(Exception):
    """Raised when a lookup misses."""


def first(items, default=None):
    """Return the first item, or default when empty."""
    for item in items:
        return item
    return default
`,
    "src/strings.py": `"""String helpers."""


def title(value: str) -> str:
    """Upper-case the first character, leaving the rest unchanged."""
    if not value:
        return value
    return value[0].upper() + value[1:]
`,
  },
  rust: {
    "src/util.rs": `//! Small shared helpers.

/// Returned when a lookup misses.
#[derive(Debug)]
pub struct NotFound;

/// Return the first item, if any.
pub fn first<T: Copy>(items: &[T]) -> Option<T> {
    items.first().copied()
}
`,
    "src/strings.rs": `//! String helpers.

/// Upper-case the first character, leaving the rest unchanged.
pub fn title(value: &str) -> String {
    let mut chars = value.chars();
    match chars.next() {
        None => String::new(),
        Some(c) => c.to_uppercase().collect::<String>() + chars.as_str(),
    }
}
`,
  },
  typescript: {
    "src/util.ts": `// Small shared helpers.

export class NotFoundError extends Error {}

/** Return the first item, or undefined when empty. */
export function first<T>(items: readonly T[]): T | undefined {
  return items[0];
}
`,
    "src/strings.ts": `// String helpers.

/** Upper-case the first character, leaving the rest unchanged. */
export function title(value: string): string {
  if (value === "") return value;
  return value[0].toUpperCase() + value.slice(1);
}
`,
  },
  javascript: {
    "src/util.js": `// Small shared helpers.

export class NotFoundError extends Error {}

/** Return the first item, or undefined when empty. */
export function first(items) {
  return items[0];
}
`,
    "src/strings.js": `// String helpers.

/** Upper-case the first character, leaving the rest unchanged. */
export function title(value) {
  if (value === "") return value;
  return value[0].toUpperCase() + value.slice(1);
}
`,
  },
  java: {
    "src/main/java/util/Errors.java": `package util;

/** Small shared helpers. */
public final class Errors {
  private Errors() {}

  /** Thrown when a lookup misses. */
  public static final class NotFoundException extends RuntimeException {
    public NotFoundException(String message) {
      super(message);
    }
  }
}
`,
    "src/main/java/util/Strings.java": `package util;

/** String helpers. */
public final class Strings {
  private Strings() {}

  /** Upper-case the first character, leaving the rest unchanged. */
  public static String title(String value) {
    if (value.isEmpty()) {
      return value;
    }
    return Character.toUpperCase(value.charAt(0)) + value.substring(1);
  }
}
`,
  },
  c: {
    "src/util.c": `/* Small shared helpers. */
#include "util.h"

int util_first(const int *items, int len, int fallback) {
  if (len <= 0) {
    return fallback;
  }
  return items[0];
}
`,
    "src/util.h": `/* Small shared helpers. */
#ifndef UTIL_H
#define UTIL_H

int util_first(const int *items, int len, int fallback);

#endif /* UTIL_H */
`,
  },
  cpp: {
    "src/util.cpp": `// Small shared helpers.
#include "util.hpp"

namespace util {

int first(const std::vector<int> &items, int fallback) {
  return items.empty() ? fallback : items.front();
}

}  // namespace util
`,
    "include/util.hpp": `// Small shared helpers.
#pragma once

#include <vector>

namespace util {

int first(const std::vector<int> &items, int fallback);

}  // namespace util
`,
  },
  csharp: {
    "src/Util.cs": `namespace Util;

// Small shared helpers.
public static class Collections
{
    // Return the first item, or fallback when empty.
    public static T First<T>(IReadOnlyList<T> items, T fallback) =>
        items.Count == 0 ? fallback : items[0];
}
`,
    "src/Strings.cs": `namespace Util;

// String helpers.
public static class Strings
{
    // Upper-case the first character, leaving the rest unchanged.
    public static string Title(string value) =>
        value.Length == 0 ? value : char.ToUpper(value[0]) + value[1..];
}
`,
  },
  kotlin: {
    "src/Util.kt": `package util

/** Thrown when a lookup misses. */
class NotFoundException(message: String) : RuntimeException(message)

/** Return the first item, or null when empty. */
fun <T> first(items: List<T>): T? = items.firstOrNull()
`,
    "src/Strings.kt": `package util

/** Upper-case the first character, leaving the rest unchanged. */
fun title(value: String): String =
    if (value.isEmpty()) value
    else value[0].uppercaseChar() + value.substring(1)
`,
  },
  php: {
    "src/Util.php": `<?php

declare(strict_types=1);

namespace App;

/** Thrown when a lookup misses. */
final class NotFoundException extends RuntimeException
{
}
`,
    "src/Strings.php": `<?php

declare(strict_types=1);

namespace App;

/** String helpers. */
final class Strings
{
    /** Upper-case the first character, leaving the rest unchanged. */
    public static function title(string $value): string
    {
        if ($value === '') {
            return $value;
        }

        return strtoupper($value[0]) . substr($value, 1);
    }
}
`,
  },
  swift: {
    "Sources/Util.swift": `// Small shared helpers.

/// Thrown when a lookup misses.
struct NotFoundError: Error {}

/// Return the first item, or nil when empty.
func first<T>(_ items: [T]) -> T? {
    return items.first
}
`,
    "Sources/Strings.swift": `// String helpers.

/// Upper-case the first character, leaving the rest unchanged.
func title(_ value: String) -> String {
    guard let head = value.first else { return value }
    return head.uppercased() + value.dropFirst()
}
`,
  },
  zig: {
    "src/util.zig": `//! Small shared helpers.
const std = @import("std");

/// Returned when a lookup misses.
pub const NotFoundError = error{NotFound};

/// Returns the first item of the slice, or null when empty.
pub fn first(comptime T: type, items: []const T) ?T {
    if (items.len == 0) return null;
    return items[0];
}

test "first returns null on empty" {
    const empty: []const u8 = &.{};
    try std.testing.expect(first(u8, empty) == null);
}
`,
    "src/strings.zig": `const std = @import("std");

/// Upper-cases the first byte of s, leaving the rest unchanged.
/// Caller owns the returned slice.
pub fn title(allocator: std.mem.Allocator, s: []const u8) ![]u8 {
    const out = try allocator.dupe(u8, s);
    if (out.len > 0) out[0] = std.ascii.toUpper(out[0]);
    return out;
}
`,
  },
};

type ResolvedSource = {
  /** processing order: curated files first, then the rest path-sorted */
  rels: string[];
  commit: string;
  read: (rel: string) => Promise<string>;
  sample: boolean;
};

/**
 * Resolve the full ordered file list for ingestion. When the raw repo exists we
 * walk the whole tree (order.json is an optional priority hint, not the
 * enumeration); otherwise we fall back to the inline SAMPLE.
 */
async function resolveSource(
  langId: LanguageId,
  inputDir: string,
  curationDir: string,
  codebase: SourceCodebase,
): Promise<ResolvedSource> {
  if (existsSync(inputDir)) {
    const order = await loadOrder(curationDir);
    for (const rel of order.files) {
      if (!isSelectableFile(langId, rel)) {
        throw new Error(`order.json references non-selectable file: ${rel}`);
      }
      if (!existsSync(join(inputDir, rel))) {
        throw new Error(`order.json references missing file: ${rel}`);
      }
    }
    const curatedSet = new Set(order.files);
    const walked = await walkFiles(inputDir, langId);
    const rels = [...order.files, ...walked.filter((r) => !curatedSet.has(r))];
    const commit =
      (await readCommit(inputDir)) ?? order.commit ?? codebase.commit ?? "HEAD";
    return {
      rels,
      commit,
      read: async (rel) => readFile(join(inputDir, rel), "utf8"),
      sample: false,
    };
  }
  printPopulateInstructions(inputDir, codebase);
  const sampleFiles = SAMPLE_BY_LANG[langId];
  return {
    rels: Object.keys(sampleFiles),
    commit: "SAMPLE",
    read: async (rel) => sampleFiles[rel] ?? "",
    sample: true,
  };
}

async function readCommit(inputDir: string): Promise<string | undefined> {
  const head = join(inputDir, ".git", "HEAD");
  if (!existsSync(head)) return undefined;
  try {
    const ref = (await readFile(head, "utf8")).trim();
    if (ref.startsWith("ref:")) {
      const refPath = join(inputDir, ".git", ref.slice(4).trim());
      return existsSync(refPath)
        ? (await readFile(refPath, "utf8")).trim()
        : undefined;
    }
    return ref;
  } catch {
    return undefined;
  }
}

async function loadOrder(curationDir: string): Promise<OrderJson> {
  const p = join(curationDir, "order.json");
  if (!existsSync(p)) return { files: [] };
  return JSON.parse(await readFile(p, "utf8")) as OrderJson;
}

async function loadCuration(
  curationDir: string,
): Promise<Map<string, CurationFile["chunks"]>> {
  const p = join(curationDir, "chunks.json");
  const map = new Map<string, CurationFile["chunks"]>();
  if (!existsSync(p)) return map;
  const data = JSON.parse(await readFile(p, "utf8")) as CurationFile[];
  for (const f of data) map.set(f.path, f.chunks);
  return map;
}

/** Set of "lang/slug" already built + synced (from curation/built.json). */
async function loadLedger(): Promise<Set<string>> {
  if (!existsSync(LEDGER_PATH)) return new Set();
  try {
    const arr = JSON.parse(await readFile(LEDGER_PATH, "utf8")) as string[];
    return new Set(arr);
  } catch {
    return new Set();
  }
}

type CodebaseTotals = { tokens: number; codeLines: number; files: number };

/** Map of "lang/slug" -> whole-codebase totals (from curation/totals.json). */
async function loadTotals(): Promise<Record<string, CodebaseTotals>> {
  if (!existsSync(TOTALS_PATH)) return {};
  try {
    return JSON.parse(await readFile(TOTALS_PATH, "utf8")) as Record<
      string,
      CodebaseTotals
    >;
  } catch {
    return {};
  }
}

function printPopulateInstructions(
  inputDir: string,
  codebase: SourceCodebase,
): void {
  const pin = codebase.commit ?? "<commit>";
  console.warn(
    [
      "",
      `No raw source at ${inputDir} — using inline SAMPLE input.`,
      `To build against real ${codebase.repo} source:`,
      `  mkdir -p ${dirname(inputDir)}`,
      `  git clone --depth 1 --revision ${pin} \\`,
      `    ${codebase.url} ${inputDir}`,
      "  (or: git clone + git checkout <commit> for older git)",
      `Then re-run this script. The commit SHA + ${codebase.license} license`,
      "are captured into the emitted index.json / file json automatically.",
      "",
    ].join("\n"),
  );
}

function pad4(n: number): string {
  return String(n).padStart(4, "0");
}

/** Median of a list of token counts (>= 1, so log() is always safe). */
function medianTokens(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  if (s.length === 0) return 1;
  const mid = Math.floor(s.length / 2);
  const m =
    s.length % 2 === 0
      ? ((s[mid - 1] ?? 0) + (s[mid] ?? 0)) / 2
      : (s[mid] ?? 1);
  return Math.max(1, m);
}

/**
 * Serialize a generated asset compactly with a trailing newline. These are
 * machine-generated and large; minifying keeps the served footprint down.
 */
function jsonDoc(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

/**
 * Emit the project-picker catalog (`static/code_catalog.json`) from sources.json.
 * Languages are sorted by code; codebases keep source order. A codebase is
 * `available` iff it's in the built ledger (synced to prod) OR its tokenized
 * `index.json` exists locally — so deleting the local corpus after sync (the
 * streaming workflow) does not flip it back to unavailable.
 */
async function emitCatalog(sources: Sources): Promise<void> {
  const built = await loadLedger();
  const totals = await loadTotals();
  const zeroTotals: CodebaseTotals = { tokens: 0, codeLines: 0, files: 0 };
  const languages = [];
  for (const [code, lang] of Object.entries(sources.languages).sort(
    ([a], [b]) => a.localeCompare(b),
  )) {
    const codebases = [];
    for (const cb of lang.codebases) {
      codebases.push({
        slug: cb.slug,
        repo: cb.repo,
        available:
          built.has(`${code}/${cb.slug}`) ||
          existsSync(
            join(
              frontendDir,
              "static",
              "code_sequential",
              code,
              cb.slug,
              "index.json",
            ),
          ),
        totals: totals[`${code}/${cb.slug}`] ?? zeroTotals,
        bundles: await countCurationBundles(code, cb.slug),
      });
    }
    languages.push({ code, displayName: lang.displayName, codebases });
  }
  const catalog = CodeCatalogSchema.parse({ languages });

  await writeFile(
    join(frontendDir, "static", "code_catalog.json"),
    jsonDoc(catalog),
  );

  const codebaseCount = catalog.languages.reduce(
    (n, l) => n + l.codebases.length,
    0,
  );
  const availableCount = catalog.languages.reduce(
    (n, l) => n + l.codebases.filter((c) => c.available).length,
    0,
  );
  console.log(
    `Wrote code_catalog.json: ${catalog.languages.length} languages, ${codebaseCount} codebases (${availableCount} available)`,
  );
}

/**
 * Best-effort curated-bundle count for the catalog (0 when absent/malformed).
 * Advisory only — the served per-codebase index.json stays authoritative.
 */
async function countCurationBundles(
  code: string,
  slug: string,
): Promise<number> {
  try {
    const doc = await loadBundles(join(repoRoot, "curation", code, slug));
    return doc?.bundles.length ?? 0;
  } catch {
    return 0; // a malformed bundles.json must not break catalog emission
  }
}

/**
 * Emit curation/<lang>/<slug>/listing.json: the selectable file tree with each
 * file's size and resolved category, so categories.json can be authored against
 * a real listing. Cheap (no tokenization). Needs a populated clone at inputDir.
 * listing.json is gitignored (a regenerable transient input).
 */
async function emitListing(langId: LanguageId, slug: string): Promise<void> {
  const sources = await loadSources(SOURCES_PATH);
  const codebase = resolveCodebase(sources, langId, slug);
  const curationDir = join(repoRoot, "curation", langId, slug);
  const defaultInput = join(repoRoot, "codebase", slug);
  const inputDir = resolve(cliArgs[3] ?? defaultInput);
  if (!existsSync(inputDir)) {
    throw new Error(
      `--emit-listing needs a populated clone at ${inputDir} ` +
        `(clone ${codebase.url} first)`,
    );
  }
  const rules = await loadCategories(curationDir);
  const commit = (await readCommit(inputDir)) ?? codebase.commit ?? "HEAD";
  const walked = await walkFiles(inputDir, langId);
  const files: { path: string; bytes: number; category: Category }[] = [];
  for (const rel of walked) {
    const { size } = await stat(join(inputDir, rel));
    files.push({
      path: rel,
      bytes: size,
      category: resolveCategory(rel, langId, rules),
    });
  }
  await mkdir(curationDir, { recursive: true });
  await writeFile(
    join(curationDir, "listing.json"),
    jsonDoc({
      language: langId,
      codebase: slug,
      commit,
      count: files.length,
      files,
    }),
  );
  const n = (c: Category): number =>
    files.filter((f) => f.category === c).length;
  console.log(
    `Wrote listing.json: ${files.length} files (core ${n("core")}, tests ${n("tests")}, others ${n("others")}, excluded ${n("excluded")}) to ${curationDir}`,
  );
}

/** Lazily initialise the grammar for a file; cache failures to skip its kind. */
async function ensureGrammar(
  key: GrammarKey,
  failed: Set<GrammarKey>,
): Promise<boolean> {
  if (failed.has(key)) return false;
  if (isTokenizerReady(key)) return true;
  try {
    await initTokenizer(key);
    return true;
  } catch (e) {
    failed.add(key);
    console.warn(`grammar '${key}' failed to initialise: ${String(e)}`);
    return false;
  }
}

async function build(langId: LanguageId, slug: string): Promise<void> {
  const sources = await loadSources(SOURCES_PATH);
  const codebase = resolveCodebase(sources, langId, slug);

  // License gate: never ingest a non-permissive source into the served corpus.
  if (!isPermissiveLicense(codebase.license, sources.allowedLicenses)) {
    throw new Error(
      `refusing to ingest ${codebase.repo}: license '${codebase.license}' is ` +
        `not on the permissive allowlist (${sources.allowedLicenses.join(", ")})`,
    );
  }

  const REPO = `github.com/${codebase.repo}`;
  const LICENSE = codebase.license;
  const curationDir = join(repoRoot, "curation", langId, slug);
  const outputDir = join(
    frontendDir,
    "static",
    "code_sequential",
    langId,
    slug,
  );
  const defaultInput = join(repoRoot, "codebase", slug);

  const inputDir = resolve(cliArgs[2] ?? defaultInput);
  // A missing clone silently becomes the inline SAMPLE build; with intel on
  // that is never what the caller meant (every round-1 prototype hit it with a
  // relative path resolved against frontend/), so fail loudly instead.
  if (intelMode !== "off" && !existsSync(inputDir)) {
    throw new Error(
      `--intel=${intelMode} needs a populated clone at ${inputDir} (not found; pass an ABSOLUTE clone path — a relative one resolves against ${process.cwd()})`,
    );
  }
  const { rels, commit, read, sample } = await resolveSource(
    langId,
    inputDir,
    curationDir,
    codebase,
  );
  const curation = await loadCuration(curationDir);
  const categoryRules = await loadCategories(curationDir);

  // Intel needs a real clone to index; a SAMPLE build has none. Probe the
  // extractor BEFORE touching the output dir so a missing tool fails fast and
  // leaves the previous build intact.
  const intelOn = intelMode !== "off" && !sample;
  if (intelMode !== "off" && sample) {
    console.warn(
      `intel: --intel=${intelMode} ignored for the SAMPLE build of ${langId}/${slug} (no clone to index)`,
    );
  }
  const selectedIntel = intelOn
    ? await selectExtractor(langId, intelMode, (m) => console.log(m))
    : undefined;
  // N5: whatever this run must confess about the machine that produced it.
  const intelProvenance = await selectedIntel?.extractor.provenance?.();
  if (intelProvenance !== undefined) {
    console.warn(
      `intel: ${langId}/${slug} is being built ${intelProvenance.portable ? "on a non-target host" : "NON-PORTABLY"}` +
        `${intelProvenance.overrides.length > 0 ? ` (override ${intelProvenance.overrides.join(", ")})` : ""}` +
        ` — ${intelProvenance.note}`,
    );
  }

  const filesDir = join(outputDir, "files");
  if (existsSync(filesDir)) {
    await rm(filesDir, { recursive: true, force: true });
  }
  await mkdir(filesDir, { recursive: true });
  // orphaned <hash>.spine.json / <hash>.bundles.json from prior builds
  await removeStaleSpines(outputDir);

  // Pass 1: tokenize every selectable file (grammars initialised lazily). Keep
  // the tokenized lines in memory so we can order by substance before writing.
  // The whole-repo file-size cap + test/generated exclusions bound this; a
  // single repo's corpus is well within memory.
  type Tokenized = {
    rel: string;
    grammarKey: GrammarKey;
    category: Exclude<Category, "excluded">;
    lines: CodeLine[];
    tokens: number;
    codeLines: number;
    /** kept only when intel is on: the join slices identifiers from it
     *  (kubernetes-scale re-reads from disk instead — noted, not needed here) */
    source?: string;
  };

  const failedGrammars = new Set<GrammarKey>();
  const tokenizedFiles: Tokenized[] = [];
  let skippedCount = 0;

  for (const rel of rels) {
    const grammarKey = grammarKeyForFile(langId, rel);
    if (grammarKey === undefined) {
      skippedCount++;
      continue;
    }
    // Editorial role: drop "excluded" entirely; the rest are tiered for ordering.
    const category = resolveCategory(rel, langId, categoryRules);
    if (category === "excluded") {
      skippedCount++;
      continue;
    }
    const source = await read(rel);
    if (Buffer.byteLength(source, "utf8") > MAX_FILE_BYTES) {
      skippedCount++; // generated/amalgamated/minified — not idiomatic to type
      continue;
    }
    if (!(await ensureGrammar(grammarKey, failedGrammars))) {
      skippedCount++;
      continue;
    }
    try {
      const lines = tokenize(grammarKey, source);
      const tokens = lines.reduce((n, l) => n + l.tokenCount, 0);
      if (tokens === 0) {
        skippedCount++; // empty file (e.g. blank __init__.py) — nothing to type
        continue;
      }
      const codeLines = lines.filter((l) => l.hasCode).length;
      tokenizedFiles.push({
        rel,
        grammarKey,
        category,
        lines,
        tokens,
        codeLines,
        ...(intelOn ? { source } : {}),
      });
    } catch (e) {
      skippedCount++;
      console.warn(`tokenize failed for ${rel}: ${String(e)} — skipped`);
    }
    if (
      !sample &&
      tokenizedFiles.length % 500 === 0 &&
      tokenizedFiles.length > 0
    ) {
      console.log(`  …tokenized ${tokenizedFiles.length} files`);
    }
  }

  if (tokenizedFiles.length === 0) {
    throw new Error(
      `no typeable files produced for ${langId}/${slug} — check the input dir / selection rules`,
    );
  }

  // Sequence by ROLE first (core -> tests -> others), then within each tier by
  // closeness to that TIER's MEDIAN file size (in language tokens): each tier
  // opens with its "typical" file, and both the giant files (overwhelming) and
  // the trivial one-liners (pointless) sink to the tier's end. Distance is
  // measured on a log (ratio) scale because file sizes are heavily right-skewed
  // — that way a file 10x smaller and one 10x larger than the median are equally
  // "far", so BOTH extremes trail (a linear |x-median| would bury only the large
  // ones and leave tiny files near the front). Ties broken by path for
  // deterministic, host-independent output.
  const medianByTier: Record<Exclude<Category, "excluded">, number> = {
    core: medianTokens(
      tokenizedFiles.filter((t) => t.category === "core").map((t) => t.tokens),
    ),
    tests: medianTokens(
      tokenizedFiles.filter((t) => t.category === "tests").map((t) => t.tokens),
    ),
    others: medianTokens(
      tokenizedFiles
        .filter((t) => t.category === "others")
        .map((t) => t.tokens),
    ),
  };
  const dist = (tokens: number, median: number): number =>
    Math.abs(Math.log(tokens) - Math.log(median));
  tokenizedFiles.sort(
    (a, b) =>
      TIER_RANK[a.category] - TIER_RANK[b.category] ||
      dist(a.tokens, medianByTier[a.category]) -
        dist(b.tokens, medianByTier[b.category]) ||
      (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0),
  );

  // Intel extraction: ONCE per codebase, after Pass 1 (it needs the final
  // file list) and before Pass 2 (whose coordinates the join consumes).
  // Chunk boundaries + fileIds are pure functions of the sorted file list, so
  // they are precomputed here for every file — corpus definitions in file A
  // need file B's coordinates.
  let intel:
    | {
        tool: string;
        tier: "precise" | "fallback";
        records: Map<string, IntelFileRecords>;
        fileIdByPath: Map<string, string>;
        chunkDefsByPath: Map<string, CurationChunk[]>;
        stats: JoinStats;
        files: number;
        /** v2: share policy + the records every stub points at */
        policy: SharePolicy;
        shared: Map<string, IntelSymbol>;
        /** every symbol id any sidecar carries */
        fileSymbolIds: Set<string>;
      }
    | undefined;
  if (selectedIntel !== undefined) {
    {
      const { extractor, tool } = selectedIntel;
      console.log(`intel: ${extractor.id} (${extractor.tier}) — ${tool}`);
      const t0 = Date.now();
      const { records, shared: extractorShared } = normalizeExtractResult(
        await extractor.extract({
          inputDir,
          language: langId,
          slug,
          files: tokenizedFiles.map((t) => t.rel),
          log: (m) => console.log(`  ${m}`),
        }),
      );
      console.log(
        `intel: extracted ${records.size} file record(s) (${extractorShared.size} pre-shared symbol(s)) in ${((Date.now() - t0) / 1000).toFixed(1)}s`,
      );
      const fileIdByPath = new Map<string, string>();
      const chunkDefsByPath = new Map<string, CurationChunk[]>();
      tokenizedFiles.forEach((tf, i) => {
        fileIdByPath.set(tf.rel, `${pad4(i + 1)}_${fileSlug(tf.rel)}`);
        chunkDefsByPath.set(
          tf.rel,
          curation.get(tf.rel) ??
            autoChunk(tf.lines, DECL_KEYWORDS[tf.grammarKey]),
        );
      });
      intel = {
        tool,
        tier: extractor.tier,
        records,
        fileIdByPath,
        chunkDefsByPath,
        stats: {
          occurrences: 0,
          refs: 0,
          lines: 0,
          symbols: 0,
          symbolsWithDoc: 0,
          droppedOutsideChunks: 0,
          droppedNonTypeable: 0,
          droppedNoSegment: 0,
          droppedDuplicate: 0,
          droppedUnknownSymbol: 0,
          droppedMultiline: 0,
          addedSymbols: 0,
          sharedSymbols: 0,
          aliases: 0,
          aliasedRefs: 0,
          unnamedRefs: 0,
        },
        files: 0,
        policy: sharePolicyOf(process.env["INTEL_SHARED_POLICY"]),
        shared: new Map(),
        fileSymbolIds: new Set(),
      };
      console.log(`intel: share policy '${intel.policy.id}'`);
    }
  }

  // Pass 2: assign order/fileId in sequence and write each file's JSON.
  const hashes: Record<string, string> = {};
  const spine: CodeIndexEntry[] = [];
  /** path -> facts, for resolving curated bundle members against THIS build */
  const byPath = new Map<string, BundleMemberFacts>();
  let totalTokens = 0;
  let totalCodeLines = 0;

  for (let i = 0; i < tokenizedFiles.length; i++) {
    const tf = tokenizedFiles[i];
    if (tf === undefined) continue;
    const orderNum = i + 1;
    const fileId = `${pad4(orderNum)}_${fileSlug(tf.rel)}`;
    const curated = curation.get(tf.rel);
    const chunkDefs =
      intel?.chunkDefsByPath.get(tf.rel) ??
      curated ??
      autoChunk(tf.lines, DECL_KEYWORDS[tf.grammarKey]);
    const chunks = buildChunks(fileId, tf.lines, chunkDefs);

    const file: CodeFile = {
      order: orderNum,
      fileId,
      original: { path: tf.rel, repo: REPO, commit },
      license: LICENSE,
      length: {
        tokens: tf.tokens,
        codeLines: tf.codeLines,
        totalLines: tf.lines.length,
      },
      chunks,
    };
    const json = jsonDoc(CodeFileSchema.parse(file)); // fail loudly on mismatch
    hashes[`files/${fileId}.json`] = sha256(json);
    await writeFile(join(filesDir, `${fileId}.json`), json);

    // Intel sidecar: joined against THIS file's chunk coordinates, written
    // next to the file and registered in _hashes like every other artifact.
    // A file the extractor produced nothing for gets no sidecar (the panel
    // renders its explicit "no metadata" state) — never an empty guess.
    if (intel !== undefined && tf.source !== undefined) {
      const records = intel.records.get(tf.rel);
      if (records !== undefined) {
        const {
          intel: doc,
          stats,
          sharedIds,
          sharedSymbols,
        } = joinIntel(records, {
          source: tf.source,
          lines: tf.lines,
          chunkDefs,
          fileId,
          meta: {
            language: langId,
            codebase: slug,
            commit,
            tool: intel.tool,
            tier: intel.tier,
          },
          corpus: {
            fileIdByPath: intel.fileIdByPath,
            chunkDefsByPath: intel.chunkDefsByPath,
          },
          policy: intel.policy,
        });
        for (const k of Object.keys(stats) as (keyof JoinStats)[]) {
          intel.stats[k] += stats[k];
        }
        if (doc.lines.length > 0) {
          const served = toServedIntel(doc, sharedIds);
          const intelJson = jsonDoc(CodeFileIntelSchema.parse(served));
          hashes[`files/${fileId}.intel.json`] = sha256(intelJson);
          await writeFile(join(filesDir, `${fileId}.intel.json`), intelJson);
          intel.files++;
          registerShared(intel, served, sharedSymbols);
        }
      }
    }

    spine.push({
      order: orderNum,
      fileId,
      path: tf.rel,
      isTest: tf.category === "tests",
    });
    byPath.set(tf.rel, {
      fileId,
      isTest: tf.category === "tests",
      tokens: tf.tokens,
      codeLines: tf.codeLines,
    });
    totalTokens += tf.tokens;
    totalCodeLines += tf.codeLines;
  }
  const tokenizedCount = spine.length;

  // Content-addressed spine (immutable, cacheable forever) + tiny bootstrap
  // index.json that points at it (revalidated). Both deterministic.
  const spineJson = jsonDoc(CodebaseSpineSchema.parse(spine));
  const spineHash = sha256(spineJson).slice(0, 16);
  const spineName = `${spineHash}.spine.json`;
  hashes[spineName] = sha256(spineJson);
  await writeFile(join(outputDir, spineName), spineJson);

  // Curated bundles, resolved against THIS build's corpus and emitted as a
  // second content-hashed immutable asset. Skipped for sample builds — bundle
  // members reference real repo paths a sample can never contain.
  let bundlesName: string | undefined;
  if (!sample) {
    const curatedBundles = await loadBundles(curationDir);
    if (curatedBundles !== undefined) {
      const { doc, warnings } = resolveBundles(curatedBundles, byPath);
      for (const w of warnings) console.warn(`bundles: ${w}`);
      if (doc === undefined) {
        console.warn(
          `bundles: all ${curatedBundles.bundles.length} bundle(s) invalidated — regenerate bundles.json`,
        );
      } else {
        doc.commit = commit; // stamp the actually-ingested commit
        const bundlesJson = jsonDoc(CodebaseBundlesSchema.parse(doc));
        bundlesName = `${sha256(bundlesJson).slice(0, 16)}.bundles.json`;
        hashes[bundlesName] = sha256(bundlesJson);
        await writeFile(join(outputDir, bundlesName), bundlesJson);
        const memberCount = doc.bundles.reduce(
          (n, b) => n + b.members.length,
          0,
        );
        const droppedCount = curatedBundles.bundles.length - doc.bundles.length;
        console.log(
          `Wrote ${doc.bundles.length} bundle(s) (${memberCount} members, ` +
            `${droppedCount} dropped, ${warnings.length} warning(s)); ${bundlesName}`,
        );
      }
    }
  }

  // v2: the shared symbol table every stub points at (content-hashed,
  // immutable like the spine), only when some sidecar wrote a stub.
  let intelSharedRef: CodeIntelSharedRef | undefined;
  let intelSharedBytes = 0;
  let intelSharedShards = 0;
  if (intel !== undefined && intel.shared.size > 0) {
    const sharedDoc = buildSharedDoc(
      {
        language: langId,
        codebase: slug,
        commit,
        tool: intel.tool,
        tier: intel.tier,
      },
      intel.shared,
      {
        fileIdByPath: intel.fileIdByPath,
        chunkDefsByPath: intel.chunkDefsByPath,
      },
      intel.fileSymbolIds,
    );
    // v3 (intel-spec-v2 §2): one document while it fits under the cap, a
    // prefix partition of the sorted ids above it. `index.intelShared` is the
    // filename in the first case and the shard manifest in the second.
    const docs = shardSharedDoc(sharedDoc);
    intelSharedShards = docs.length;
    const refs: CodeIntelSharedShardRef[] = [];
    for (const doc of docs) {
      const sharedJson = jsonDoc(CodeIntelSharedSchema.parse(doc));
      const name = `${sha256(sharedJson).slice(0, 16)}.intel-shared.json`;
      hashes[name] = sha256(sharedJson);
      await writeFile(join(outputDir, name), sharedJson);
      intelSharedBytes += Buffer.byteLength(sharedJson);
      refs.push({
        from: doc.shard?.from ?? "",
        file: name,
        symbols: Object.keys(doc.symbols).length,
      });
    }
    const first = refs[0];
    intelSharedRef =
      docs.length === 1 && first !== undefined
        ? first.file
        : { version: 1, shards: refs };
  }

  const index: CodebaseIndex = CodebaseIndexSchema.parse({
    version: 1,
    language: langId,
    codebase: slug,
    repo: REPO,
    commit,
    license: LICENSE,
    totals: {
      tokens: totalTokens,
      codeLines: totalCodeLines,
      files: spine.length,
    },
    spine: spineName,
    ...(bundlesName === undefined ? {} : { bundles: bundlesName }),
    ...(intel === undefined || intel.files === 0
      ? {}
      : { intel: { tool: intel.tool, tier: intel.tier, files: intel.files } }),
    ...(intelSharedRef === undefined ? {} : { intelShared: intelSharedRef }),
  });
  const indexJson = jsonDoc(index);
  hashes["index.json"] = sha256(indexJson);
  await writeFile(join(outputDir, "index.json"), indexJson);
  await writeFile(join(outputDir, "_hashes.json"), jsonDoc(hashes));
  await writeIntelBuildRecord(outputDir, intelProvenance);

  if (intel !== undefined) {
    const s = intel.stats;
    const dropped =
      s.droppedOutsideChunks +
      s.droppedNonTypeable +
      s.droppedNoSegment +
      s.droppedDuplicate +
      s.droppedUnknownSymbol +
      s.droppedMultiline;
    console.log(
      `Wrote ${intel.files} intel sidecar(s) [${intel.tier}]: ${s.lines} line record(s), ${s.refs} ref(s), ` +
        `${s.symbols} symbol(s) (${s.symbolsWithDoc} with doc); ${dropped} of ${s.occurrences} occurrence(s) dropped ` +
        `(outside chunks ${s.droppedOutsideChunks}, non-typeable ${s.droppedNonTypeable}, no segment ${s.droppedNoSegment}, ` +
        `duplicate ${s.droppedDuplicate}, unknown symbol ${s.droppedUnknownSymbol}, multi-line ${s.droppedMultiline})`,
    );
    const sharedNote =
      intelSharedRef === undefined
        ? ""
        : typeof intelSharedRef === "string"
          ? ` in ${intelSharedRef} (${intelSharedBytes} bytes)`
          : ` in ${intelSharedShards} shard(s) (${intelSharedBytes} bytes total, ` +
            `cap ${CODE_INTEL_SHARED_MAX_BYTES} B/shard)`;
    console.log(
      `intel v2 [${intel.policy.id}]: ${s.addedSymbols} symbol(s) added for drillable type chips, ${s.sharedSymbols} stub(s); shared table ${intel.shared.size} record(s)${sharedNote}`,
    );
    console.log(
      `intel v3: ${s.aliases} import alias binding(s) written, ${s.aliasedRefs} ref(s) spelled with one` +
        `${s.unnamedRefs > 0 ? `; ${s.unnamedRefs} ref(s) name neither the symbol nor a declared alias` : ""}`,
    );
    // v3 (G1): the sweep requires intel from the codebases the ledger names.
    // An unregistered one is checked but never REQUIRED, so a later build that
    // dies leaves no trace — the same silent-drop shape as a codebase missing
    // from CODE_PROJECTS. Say it at the moment the sidecars are written.
    if (
      intel.files > 0 &&
      !(await loadIntelLedger()).has(`${langId}/${slug}`)
    ) {
      console.warn(
        `intel: ${langId}/${slug} is NOT in ${INTEL_LEDGER_PATH} — add it, or --check-intel will not require intel for this codebase`,
      );
    }
  }

  const suffix = sample ? " (SAMPLE input)" : ` @ ${commit}`;
  const skipped = skippedCount > 0 ? ` (${skippedCount} skipped)` : "";
  console.log(
    `Wrote ${tokenizedCount} tokenized file(s)${skipped} of ${rels.length} total (${totalTokens} tokens, ${totalCodeLines} code lines); spine ${spineName} to ${outputDir}${suffix}`,
  );

  await emitCatalog(sources);
}

async function main(): Promise<void> {
  const a = cliArgs[0];
  if (a === "--emit-catalog") {
    await emitCatalog(await loadSources(SOURCES_PATH));
    return;
  }
  if (a === "--emit-listing") {
    const lang = cliArgs[1] as LanguageId | undefined;
    const cb = cliArgs[2];
    if (lang === undefined || cb === undefined) {
      throw new Error(
        "usage: build-codebases --emit-listing <lang> <slug> [<inputDir>]",
      );
    }
    await emitListing(lang, cb);
    return;
  }
  if (a === "--check-categories") {
    await checkCategories();
    return;
  }
  if (a === "--check-bundles") {
    await checkBundles();
    return;
  }
  if (a === "--check-intel-ledger") {
    await checkIntelLedger();
    return;
  }
  if (a === "--check-intel") {
    await checkIntel(
      cliArgs[1] as LanguageId | undefined,
      cliArgs[2],
      cliArgs[3],
    );
    return;
  }
  if (a === "--all-samples") {
    // Dev bootstrap: build the inline SAMPLE for EVERY catalogued codebase so
    // the trainer loads any project the picker offers, no clone required.
    const sources = await loadSources(SOURCES_PATH);
    let built = 0;
    for (const [langId, lang] of Object.entries(sources.languages)) {
      for (const cb of lang.codebases) {
        await build(langId as LanguageId, cb.slug);
        built++;
      }
    }
    console.log(`Built ${built} sample codebase(s).`);
    return;
  }
  const langId = a as LanguageId | undefined;
  const slug = cliArgs[1];
  if (langId === undefined || slug === undefined) {
    throw new Error(
      "usage: build-codebases <lang> <slug> [<inputDir>] | " +
        "--emit-listing <lang> <slug> [<inputDir>] | --emit-catalog | " +
        "--check-categories | --check-bundles | --check-intel-ledger | " +
        "--check-intel [<lang> <slug> [<clone>]] " +
        "[--intel-optional] [--intel-ingest] [--intel-expect-built <n>] [--check-intel-json <file>]",
    );
  }
  await build(langId, slug);
}

/**
 * Path segments that strongly suggest a file is NOT core (illustrative, data,
 * generated, vendored). Used only to FLAG core-tier files for review — never to
 * auto-categorize. `docs?`/`doc` here catches doc-embedded code the per-dir
 * OTHERS list deliberately leaves alone.
 */
const SUSPECT_CORE_RE =
  /(^|\/)(docs?|examples?|samples?|demos?|tutorials?|snippets?|cookbooks?|recipes?|playgrounds?|sandboxe?s?|fixtures?|testdata|mocks?|generated|vendored?|third[_-]?party|contrib)(\/|$)/i;

/**
 * Pre-flight every curation/<lang>/<slug>/categories.json against its on-disk
 * listing.json using the REAL resolveCategory (zero drift from the build), so
 * problems are caught before a full re-clone+ingest. Flags: malformed file,
 * a codebase left with no openable files or no core tier, >50% excluded, and
 * non-core-looking files still in the core tier (would pollute the opening).
 */
async function checkCategories(): Promise<void> {
  const curationRoot = join(repoRoot, "curation");
  let problems = 0;
  let withRules = 0;
  for (const l of await readdir(curationRoot, { withFileTypes: true })) {
    if (!l.isDirectory()) continue;
    const langId = l.name as LanguageId;
    const langDir = join(curationRoot, langId);
    for (const s of await readdir(langDir, { withFileTypes: true })) {
      if (!s.isDirectory()) continue;
      const slug = s.name;
      const cdir = join(langDir, slug);
      const listingPath = join(cdir, "listing.json");
      if (!existsSync(listingPath)) continue;

      let rules;
      try {
        rules = await loadCategories(cdir);
      } catch (e) {
        console.error(`PARSE ERROR ${langId}/${slug}: ${String(e)}`);
        problems++;
        continue;
      }
      if (rules !== undefined) withRules++;

      const listing = JSON.parse(await readFile(listingPath, "utf8")) as {
        files: { path: string; bytes: number }[];
      };
      const tally = { core: 0, tests: 0, others: 0, excluded: 0 };
      let candidates = 0;
      let suspectCore = 0;
      const suspectSamples: string[] = [];
      for (const f of listing.files) {
        if (f.bytes > MAX_FILE_BYTES) continue; // auto-skipped at build
        if (!isSelectableFile(langId, f.path)) continue; // mirror build selection
        candidates++;
        const cat = resolveCategory(f.path, langId, rules);
        tally[cat]++;
        // core-tier files whose PATH screams non-core (examples/docs/data/gen)
        // would pollute a project's opening — surface them for review.
        if (cat === "core" && SUSPECT_CORE_RE.test(f.path)) {
          suspectCore++;
          if (suspectSamples.length < 3) suspectSamples.push(f.path);
        }
      }
      const kept = tally.core + tally.tests + tally.others;
      const flags: string[] = [];
      if (kept === 0) flags.push("ALL-EXCLUDED");
      else if (tally.core === 0) flags.push("NO-CORE");
      if (candidates > 0 && tally.excluded / candidates > 0.5) {
        flags.push(
          `EXCLUDED-${Math.round((tally.excluded / candidates) * 100)}%`,
        );
      }
      if (suspectCore > 0) flags.push(`SUSPECT-CORE-${suspectCore}`);
      if (flags.length > 0) problems++;
      console.log(
        `${langId}/${slug}: core ${tally.core} tests ${tally.tests} ` +
          `others ${tally.others} excl ${tally.excluded} (of ${candidates})` +
          `${rules === undefined ? " [builtin]" : ""}` +
          `${flags.length > 0 ? `  <<< ${flags.join(" ")}` : ""}` +
          `${suspectCore > 0 ? `\n      e.g. ${suspectSamples.join(", ")}` : ""}`,
      );
    }
  }
  const verdict = problems > 0 ? " — REVIEW before ingest" : " — all OK";
  console.log(
    `\n${withRules} with categories.json; ${problems} flagged${verdict}`,
  );
}

/**
 * Pre-flight every curation/<lang>/<slug>/bundles.json before a re-ingest,
 * mirroring the build's member resolution as closely as a listing allows.
 * Always checked: id rules (duplicates, retired ids), buildsOn ordering, and
 * the tests-follow rule (kept simple: a bundle must not OPEN with a test).
 * When listing.json is present, every member path is cross-checked too: it must
 * exist in the tree, be selectable, be under the build's size cap and not
 * resolve to the excluded tier ("others" members are warned, not flagged).
 */
async function checkBundles(): Promise<void> {
  const curationRoot = join(repoRoot, "curation");
  let problems = 0;
  let withBundles = 0;
  for (const l of await readdir(curationRoot, { withFileTypes: true })) {
    if (!l.isDirectory()) continue;
    const langId = l.name as LanguageId;
    const langDir = join(curationRoot, langId);
    for (const s of await readdir(langDir, { withFileTypes: true })) {
      if (!s.isDirectory()) continue;
      const slug = s.name;
      const cdir = join(langDir, slug);
      if (!existsSync(join(cdir, "bundles.json"))) continue;
      withBundles++;

      let doc;
      let rules;
      try {
        doc = await loadBundles(cdir);
        rules = await loadCategories(cdir);
      } catch (e) {
        console.error(`PARSE ERROR ${langId}/${slug}: ${String(e)}`);
        problems++;
        continue;
      }
      if (doc === undefined) continue; // unreachable (existsSync above)

      const flags: string[] = [];
      const warns: string[] = [];
      const samples: string[] = [];
      const flagPath = (flag: string, path: string): void => {
        flags.push(flag);
        if (samples.length < 3) samples.push(path);
      };

      // id rules + buildsOn ordering (mirrors resolveBundles' hard errors)
      const retired = new Set(doc.retired);
      const earlier = new Set<string>();
      for (const b of doc.bundles) {
        if (earlier.has(b.id)) flags.push(`DUP-ID:${b.id}`);
        if (retired.has(b.id)) flags.push(`RETIRED-ID:${b.id}`);
        for (const ref of b.buildsOn ?? []) {
          if (!earlier.has(ref)) flags.push(`BUILDS-ON-FWD:${b.id}->${ref}`);
        }
        earlier.add(b.id);
      }

      // per-member checks (listing-backed where a listing exists)
      const listingPath = join(cdir, "listing.json");
      const listed = existsSync(listingPath)
        ? new Map(
            (
              JSON.parse(await readFile(listingPath, "utf8")) as {
                files: { path: string; bytes: number }[];
              }
            ).files.map((f) => [f.path, f]),
          )
        : undefined;
      let memberCount = 0;
      let testCount = 0;
      for (const b of doc.bundles) {
        const seen = new Set<string>();
        let nonTest = 0;
        for (const [i, path] of b.files.entries()) {
          memberCount++;
          if (seen.has(path)) flagPath(`DUP-MEMBER:${b.id}`, path);
          seen.add(path);
          const cat = resolveCategory(path, langId, rules);
          if (cat === "tests") testCount++;
          else nonTest++;
          if (i === 0 && cat === "tests") {
            flagPath(`FIRST-IS-TEST:${b.id}`, path);
          }
          if (listed === undefined) continue;
          const entry = listed.get(path);
          if (entry === undefined) {
            flagPath(`MISSING:${b.id}`, path);
            continue;
          }
          if (entry.bytes > MAX_FILE_BYTES) flagPath(`TOO-BIG:${b.id}`, path);
          if (!isSelectableFile(langId, path)) {
            flagPath(`NOT-SELECTABLE:${b.id}`, path);
          }
          if (cat === "excluded") flagPath(`EXCLUDED-MEMBER:${b.id}`, path);
          else if (cat === "others") warns.push(`others-member:${b.id}`);
        }
        // resolveBundles silently drops bundles with < 2 NON-TEST members —
        // a [code + test] pair passes the 2-file schema minimum but dies at
        // build. Surface it here so it can never ship silently.
        if (nonTest < 2) flags.push(`THIN:${b.id}(${nonTest} non-test)`);
      }

      if (flags.length > 0) problems++;
      const shown = [...flags, ...warns.map((w) => `warn:${w}`)];
      console.log(
        `${langId}/${slug}: ${doc.bundles.length} bundles, ${memberCount} members ` +
          `(${testCount} tests)${listed === undefined ? " [no listing]" : ""}` +
          `${shown.length > 0 ? `  <<< ${shown.join(" ")}` : ""}` +
          `${samples.length > 0 ? `\n      e.g. ${samples.join(", ")}` : ""}`,
      );
    }
  }
  const verdict = problems > 0 ? " — REVIEW before ingest" : " — all OK";
  console.log(
    `\n${withBundles} with bundles.json; ${problems} flagged${verdict}`,
  );
}

/**
 * `--check-intel [<lang> <slug> [<cloneDir>]]`: validate the intel sidecars of
 * one codebase (or of every built codebase that has any). Exit 1 on hard
 * problems. `<cloneDir>` enables the S2 rule that a corpus `def.path` must
 * exist in the clone; `--check-intel-json <file>` dumps every warning and
 * problem so a reported breakdown is reproducible.
 *
 * v3: pointed at ONE codebase, this is the post-ingest gate, so finding no
 * sidecars at all is a problem — pass `--intel-optional` for a codebase that
 * really is built `--intel=off`.
 *
 * v3 (G1): the whole-corpus sweep no longer enumerates the directories that
 * HAPPEN to have a sidecar — that made the one codebase whose intel build died
 * the one codebase it skipped, and the sweep exited 0 on a broken corpus. The
 * list is now `planIntelSweep()`: the intel ledger `curation/intel.json` plus
 * anything whose index declares intel or that carries an intel artefact. A
 * registered codebase that is built and has NO intel is checked, and fails.
 *
 * v3 (trust findings N1/N2): the gate must be impossible to switch off by
 * accident and impossible to switch off invisibly.
 *  - the ledger is read with {@link loadIntelLedger}, which THROWS on a missing
 *    or malformed file instead of answering "nothing is registered";
 *  - `--intel-optional` can no longer exempt a REGISTERED codebase, in either
 *    form. De-registering is the opt-out, and it is a diff in a tracked file;
 *  - every run states, on stdout and in `--check-intel-json`, which ledger it
 *    read, how many entries it had, and exactly which codebases the flag
 *    exempted — so an artefact from a run that was waved through says so.
 */
/** Every "<lang>/<slug>" `curation/sources.json` catalogues. */
async function cataloguedCodebases(): Promise<Set<string>> {
  const sources = await loadSources(SOURCES_PATH);
  const out = new Set<string>();
  for (const [code, lang] of Object.entries(sources.languages)) {
    for (const cb of lang.codebases) out.add(`${code}/${cb.slug}`);
  }
  return out;
}

/**
 * v3 (R3e, rollout round): the ledger key and the checked directory, derived
 * from the SAME resolution.
 *
 * `checkIntel` refused `--intel-optional` on a RAW `<lang>/<slug>` string and
 * then checked `join(root, lang, slug)`, which normalises. So `zig gtp-b` was
 * refused (`EXIT=1`) while `zig ./gtp-b`, `zig gtp-b/`, `zig GTP-B` (APFS) and
 * `zig ../zig/gtp-b` all reached the identical REGISTERED, dead directory with
 * `EXIT=0, problems: 0`, and the `--check-intel-json` artefact then asserted
 * `registered: false` for a codebase the ledger it printed two lines below did
 * list. Resolving first — `realpathSync.native` so a case-insensitive
 * filesystem folds too — makes those five spellings one key, and anything that
 * is not a codebase directly under the corpus root an error instead of a fresh
 * key.
 */
export function resolveCodebaseKey(
  root: string,
  langId: string,
  slug: string,
): { key: string; dir: string } {
  const real = (p: string): string => {
    try {
      return realpathSync.native(p);
    } catch {
      return resolve(p); // not built yet: the lexical path is all there is
    }
  };
  const dir = real(resolve(root, langId, slug));
  const rel = relative(real(root), dir);
  const parts = rel.split(sep);
  if (
    rel === "" ||
    rel.startsWith("..") ||
    parts.length !== 2 ||
    parts.some((p) => p === "")
  ) {
    throw new Error(
      `--check-intel: "${langId}" "${slug}" resolves to ${dir}, which is not one codebase ` +
        `directly under the corpus root ${root} (relative: "${rel}"). Pass the plain <lang> <slug> ` +
        `as they appear in curation/intel.json — a path-shaped argument would be checked under one ` +
        `name and looked up in the ledger under another.`,
    );
  }
  return { key: `${parts[0]}/${parts[1]}`, dir };
}

/**
 * `--check-intel-ledger`: validate `curation/intel.json` alone — it parses, it
 * has no duplicates, and every entry names a codebase `curation/sources.json`
 * catalogues.
 *
 * v3 (R1/R3a, rollout round): this is the half of the gate that needs NO
 * corpus on disk, which is what makes it CI-callable. The corpus is gitignored
 * and is never present in a CI checkout, so before this there was nothing
 * about intel that CI could run at all — `grep -rn build-codebases
 * .github/workflows/` had no hits, `frontend/package.json` exposed no
 * check-intel script, and the deploy called neither. A typo in the tracked
 * ledger (`zig/gtp_b` for `zig/gtp-b`) silently un-registers a codebase; this
 * catches it on the pull request that introduces it rather than on the ingest
 * host months later.
 */
async function checkIntelLedger(): Promise<void> {
  const registered = await loadIntelLedger();
  const catalogued = await cataloguedCodebases();
  console.log(
    `--check-intel-ledger: ${INTEL_LEDGER_PATH} registers ${registered.size} codebase(s); ` +
      `${SOURCES_PATH} catalogues ${catalogued.size}`,
  );
  for (const key of [...registered].sort()) console.log(`  ${key}`);
  const problems = checkIntelLedgerRegistry(
    registered,
    catalogued,
    INTEL_LEDGER_PATH,
  );
  for (const p of problems) console.log(`  ${p}`);
  if (problems.length > 0) {
    throw new Error(`--check-intel-ledger: ${problems.length} problem(s)`);
  }
  console.log("--check-intel-ledger: OK — every entry names a catalogued codebase");
}

async function checkIntel(
  langId: LanguageId | undefined,
  slug: string | undefined,
  cloneDir?: string,
): Promise<void> {
  const root = join(frontendDir, "static", "code_sequential");
  const registered = await loadIntelLedger();
  if (intelIngest && intelOptional) {
    throw new Error(
      `--check-intel: --intel-ingest and --intel-optional contradict each other. ` +
        `Inside an ingest the ledger decides which codebases must carry intel, and a codebase ` +
        `that must not is de-registered in ${INTEL_LEDGER_PATH} — not waved through in an argv.`,
    );
  }
  // R3a: an entry naming no catalogued codebase can never be built, so the
  // sweep would file it under "not built on this host" on every host forever.
  const sweepProblems: string[] = checkIntelLedgerRegistry(
    registered,
    await cataloguedCodebases(),
    INTEL_LEDGER_PATH,
  );
  const targets: { key: string; dir: string }[] = [];
  let exempt: string[] = [];
  if (langId !== undefined && slug !== undefined) {
    // R3e: N2's refusal compared the RAW `<lang>/<slug>` against the ledger but
    // then resolved a normalised path, so `./gtp-b`, `gtp-b/`, `GTP-B` and
    // `../zig/gtp-b` all reached the same REGISTERED, dead directory with
    // `--intel-optional` and `EXIT=0` (measured, four spellings). The key now
    // comes from the resolved directory, so the string the ledger is asked
    // about and the directory that is checked can no longer disagree.
    const { key, dir } = resolveCodebaseKey(root, langId, slug);
    if (intelOptional && registered.has(key)) {
      throw new Error(
        `--check-intel: --intel-optional cannot exempt ${key} — it is REGISTERED in ` +
          `${INTEL_LEDGER_PATH}, which is this corpus stating that it serves intel for it. ` +
          `To build it --intel=off, REMOVE it from the ledger: the opt-out then lives in a ` +
          `tracked file as a reviewable diff, instead of in an argv nobody keeps.`,
      );
    }
    if (intelIngest && !existsSync(dir)) {
      throw new Error(
        `--check-intel --intel-ingest: ${key} has no output directory at ${dir}. ` +
          `Inside an ingest that cannot mean "synced and deleted" — nothing has been synced yet — ` +
          `so the build produced nothing.`,
      );
    }
    if (intelIngest) {
      console.log(
        `--check-intel: INGEST gate for ${key} — intel is ${registered.has(key) ? "REQUIRED" : "not required"} ` +
          `by ${INTEL_LEDGER_PATH} (${registered.size} registered)`,
      );
    }
    if (intelOptional) exempt = [key];
    targets.push({ key, dir });
  } else {
    if (!existsSync(root)) throw new Error(`no corpus at ${root}`);
    const plan = await planIntelSweep(root, registered);
    console.log(
      `--check-intel: ${plan.check.length} codebase(s) to check` +
        ` (ledger ${INTEL_LEDGER_PATH}: ${registered.size} registered)` +
        `; ${plan.skipped.length} without intel and unregistered (skipped)`,
    );
    if (plan.dead.length > 0) {
      console.log(
        `  ${plan.dead.length} REGISTERED codebase(s) are built but carry no intel at all: ${plan.dead.join(" ")}`,
      );
    }
    if (plan.notBuilt.length > 0) {
      console.log(
        `  ${plan.notBuilt.length} registered codebase(s) are not built on this host (${intelIngest ? "PROBLEM under --intel-ingest" : "skipped"}): ${plan.notBuilt.join(" ")}`,
      );
    }
    for (const key of plan.unregistered) {
      console.log(
        `  ${key}: has intel but is NOT in ${INTEL_LEDGER_PATH} — register it, or the sweep will not require intel for it`,
      );
    }
    exempt = intelOptional ? plan.check.filter((k) => !registered.has(k)) : [];
    if (intelOptional) {
      console.log(
        `  --intel-optional: ${exempt.length} UNREGISTERED codebase(s) exempt from "built but no intel"` +
          `${exempt.length > 0 ? `: ${exempt.join(" ")}` : ""}; the ${registered.size} registered ` +
          `codebase(s) are NOT exempt (de-register one in ${INTEL_LEDGER_PATH} to opt it out)`,
      );
    }
    targets.push(...plan.check.map((k) => ({ key: k, dir: join(root, k) })));
    if (intelIngest && plan.notBuilt.length > 0) {
      // R3b: inside an ingest "the directory is not here" cannot mean "synced
      // and deleted" — nothing has been synced yet.
      sweepProblems.push(
        `--check-intel --intel-ingest: ${plan.notBuilt.length} registered codebase(s) have no output directory: ` +
          `${plan.notBuilt.join(" ")} — inside an ingest that is a build that produced nothing, not a synced host`,
      );
    }
    if (intelExpectBuilt !== undefined && plan.check.length < intelExpectBuilt) {
      sweepProblems.push(
        `--check-intel --intel-expect-built ${intelExpectBuilt}: only ${plan.check.length} codebase(s) to check under ${root} — ` +
          `${intelExpectBuilt - plan.check.length} fewer than this host is declared to serve (a deleted directory or a half-finished rsync leaves no diff anywhere)`,
      );
    }
  }
  if (targets.length === 0) {
    console.log("--check-intel: no codebase with intel sidecars found");
    // R3d: `--intel-optional` used to exit 0 here whatever the ledger said, so
    // a corpus whose every directory had gone (measured: 3 registered, all
    // deleted) reported success. The flag exempts UNREGISTERED codebases; it
    // cannot answer for a ledger that names codebases and finds none of them.
    if (intelOptional && registered.size === 0) {
      return;
    }
    throw new Error(
      intelOptional
        ? `--check-intel --intel-optional: no codebase under ${root} has any intel sidecar, but ` +
          `${INTEL_LEDGER_PATH} registers ${registered.size} (${[...registered].sort().slice(0, 5).join(", ")}${registered.size > 5 ? ", …" : ""}). ` +
          `--intel-optional exempts UNREGISTERED codebases; it cannot stand in for an empty corpus. ` +
          `An intentionally intel-free corpus is spelled by an empty ledger ([]).`
        : `--check-intel: no codebase under ${root} has any intel sidecar (pass --intel-optional if that is expected)`,
    );
  }
  let problems = sweepProblems.length;
  for (const p of sweepProblems) console.log(`  ${p}`);
  const dump: unknown[] = [];
  for (const { key, dir } of targets) {
    const report = await checkIntelDir(dir, {
      ...(cloneDir === undefined ? {} : { cloneDir }),
      // N2: the flag relaxes only what the ledger does not claim.
      // R3b: inside an ingest the LEDGER is the sole authority — the ingest
      // never passes --intel-optional (they are refused together), so a
      // codebase that must not carry intel is de-registered, in a tracked file.
      requireIntel: intelIngest
        ? registered.has(key)
        : !intelOptional || registered.has(key),
    });
    console.log(formatIntelReport(report));
    problems += report.problems.length;
    dump.push({
      dir: report.dir,
      key,
      registered: registered.has(key),
      intelRequired: intelIngest
        ? registered.has(key)
        : !intelOptional || registered.has(key),
      problems: report.problems,
      warnings: report.warnings,
      stats: report.stats,
    });
  }
  if (checkIntelJson !== undefined) {
    // N2: the run's own settings travel with the numbers, so a CI artefact from
    // a run that passed --intel-optional cannot be mistaken for a clean gate.
    const doc = {
      ledger: { path: INTEL_LEDGER_PATH, registered: [...registered].sort() },
      intelOptional,
      intelIngest,
      ...(intelExpectBuilt === undefined ? {} : { intelExpectBuilt }),
      exempt,
      // R3a/R3b/HIGH-3: problems that belong to the RUN, not to one codebase
      // (a ledger entry naming nothing, a registered codebase missing during an
      // ingest, fewer codebases than the host declares). They count towards the
      // exit code, so an artefact whose `codebases` are all clean can still be
      // a failed run — this field says why.
      sweepProblems,
      codebases: dump,
    };
    await writeFile(checkIntelJson, `${JSON.stringify(doc, null, 2)}\n`);
    console.log(`--check-intel-json: wrote ${checkIntelJson}`);
  }
  if (problems > 0) {
    throw new Error(`--check-intel: ${problems} problem(s)`);
  }
}

/**
 * v3 (trust finding N5): write `<codebase>/intel-build.json` when — and only
 * when — this build had something to confess.
 *
 * The cc override `INTEL_CC_ALLOW_STDLIB_MISMATCH=1` used to leave the artefact
 * indistinguishable from a legal one: `index.intel.tool` named only the TARGET
 * pin, and `--check-intel` on the result exited 0 with 0 problems even though
 * ~22 of its 94 files differ from the build on a legal host.
 *
 * NOT in `index.json`: `deploy/reconcile-manifests.cjs` rebuilds that file from
 * a literal (`version, language, codebase, repo, commit, license, totals,
 * spine`, plus `bundles`) on every deploy where a manifest changes, so `intel`
 * and `intelShared` — and anything else added there — are dropped. A separate
 * file in the same directory is never read or rewritten by that script.
 *
 * Written only for a non-default build, so an ordinary corpus gains no file and
 * stays byte-identical across ingest hosts (the A1 cross-architecture property).
 * A stale record from a previous non-default build is removed.
 */
async function writeIntelBuildRecord(
  outputDir: string,
  prov: IntelProvenance | undefined,
): Promise<void> {
  const path = join(outputDir, "intel-build.json");
  if (prov === undefined) {
    if (existsSync(path)) await rm(path, { force: true });
    return;
  }
  await writeFile(
    path,
    `${JSON.stringify({ version: 1, ...prov }, null, 2)}\n`,
  );
  console.warn(
    `intel: wrote ${path} — this corpus records ${prov.portable ? "a non-target ingest host" : "that it is NOT portable"}` +
      ` and --check-intel will ${prov.portable ? "report" : "FAIL"} it`,
  );
}

/** Delete orphaned content-hashed `<hash>.spine.json` / `<hash>.bundles.json`
 *  files left by previous builds. */
/** v2: remember the shared records this sidecar's stubs point at and every
 *  id the sidecar carries (a shared record may only reference those). */
function registerShared(
  intel: { shared: Map<string, IntelSymbol>; fileSymbolIds: Set<string> },
  served: CodeFileIntel,
  sharedSymbols: Map<string, IntelSymbol>,
): void {
  for (const [id, sym] of sharedSymbols) {
    if (!intel.shared.has(id)) intel.shared.set(id, sym);
  }
  for (const s of served.symbols) intel.fileSymbolIds.add(s.id);
}

async function removeStaleSpines(dir: string): Promise<void> {
  if (!existsSync(dir)) return;
  for (const name of await readdir(dir)) {
    if (
      name.endsWith(".spine.json") ||
      name.endsWith(".bundles.json") ||
      name.endsWith(".intel-shared.json")
    ) {
      await rm(join(dir, name), { force: true });
    }
  }
}

function sha256(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
