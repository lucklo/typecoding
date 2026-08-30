// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Swift precise-tier adapter (plan v3 §2): it only PROBES the pinned toolchain
 * and RUNS the language-native driver (`swiftintel.ts`), then hands the records
 * to the shared join. All Swift knowledge lives in the driver; all coordinate
 * work lives in join.ts.
 *
 * Sources (tools.lock.json): Apple Swift 6.3.3 toolchain —
 * `swift-symbolgraph-extract` (SymbolKit 0.6.0) for structured signatures,
 * docs, members and definition locations; `sourcekit-lsp`
 * (`textDocument/symbolInfo` + `hover` + `documentSymbol`) for occurrences,
 * locals and enclosing ranges; SwiftPM (`swift package describe`,
 * `Package.resolved`, `.build/workspace-state.json`) for origin and versions.
 *
 * Prerequisite (deps.sh): the clone is resolved and BUILT
 * (`swift build --build-tests`) — half of the served Swift files are `Tests/`
 * and sourcekit-lsp/symbol graphs both read the build products.
 *
 * Env: `SWIFT_TOOLCHAIN_BIN` (else `$INTEL_TOOLS/swift/toolchain.env`, else
 * `xcrun --find swift`), `INTEL_TOOLS`, `INTEL_SWIFT_JOBS` (LSP requests in
 * flight, default 4), `INTEL_WORK_DIR` (symbol-graph scratch, default
 * `<clone>/.build/swiftintel`).
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  IntelExtractInput,
  IntelExtractor,
  IntelExtractResult,
  IntelFileRecords,
  IntelSymbol,
} from "../../types";
import { readToolsLock } from "../tools";
import { intelToolsSwiftDir, runSwiftIntel, type SwiftIntelDoc } from "./swiftintel";

const HERE = dirname(fileURLToPath(import.meta.url));
const LOCK = join(HERE, "tools.lock.json");

/** The toolchain bin dir this host will use (same rule as swiftintel/deps.sh). */
export function swiftToolchainBin(): string {
  const env = process.env["SWIFT_TOOLCHAIN_BIN"];
  if (env !== undefined && env !== "") {
    return env;
  }
  const envFile = join(intelToolsSwiftDir(), "toolchain.env");
  if (existsSync(envFile)) {
    for (const line of readFileSync(envFile, "utf8").split("\n")) {
      const m = /^SWIFT_TOOLCHAIN_BIN=(.*)$/.exec(line.trim());
      if (m?.[1] !== undefined && m[1] !== "") {
        return m[1];
      }
    }
  }
  return dirname(
    execFileSync("xcrun", ["--find", "swift"], { encoding: "utf8" }).trim(),
  );
}

async function probe(): Promise<string> {
  const rows = await readToolsLock(LOCK);
  const pinned = rows.find((r) => r.tool === "swift")?.version;
  const bin = swiftToolchainBin();
  for (const t of ["swift", "sourcekit-lsp", "swift-symbolgraph-extract"]) {
    if (!existsSync(join(bin, t))) {
      throw new Error(
        `swift intel: ${join(bin, t)} missing — run frontend/scripts/codebases/intel/lang/swift/deps.sh toolchain`,
      );
    }
  }
  const version = execFileSync(join(bin, "swift"), ["--version"], {
    encoding: "utf8",
  });
  const found = /Swift version ([0-9.]+)/.exec(version)?.[1];
  if (found === undefined) {
    throw new Error(`swift intel: cannot read the toolchain version from '${version.trim()}'`);
  }
  if (pinned !== undefined && found !== pinned) {
    throw new Error(
      `swift intel: toolchain is Swift ${found}, tools.lock.json pins ${pinned} (symbol graphs and USRs are toolchain-specific)`,
    );
  }
  // macOS: the SDK version is EMITTED (def.version of every SDK-module
  // symbol), so it is a pin like the compiler, not a host reading (fix F2)
  const sdkPin = rows.find((r) => r.tool === "macos-sdk")?.version;
  if (sdkPin !== undefined && process.platform === "darwin") {
    const sdk = execFileSync("xcrun", ["--show-sdk-version"], {
      encoding: "utf8",
    }).trim();
    if (sdk !== sdkPin) {
      throw new Error(
        `swift intel: the selected SDK is macOS ${sdk}, tools.lock.json pins ${sdkPin} (SDK symbols carry it as def.version)`,
      );
    }
  }
  // Every component of the emitted tool string comes from the LOCK, never
  // from the host: the toolchain is Apple's on macOS and swift.org's on
  // Linux, so it is named "Swift <version>" on both (fix F4).
  const v = (t: string): string => rows.find((r) => r.tool === t)?.version ?? "?";
  return [
    `swift-symbolgraph-extract ${v("swift-symbolgraph-extract")}`,
    `sourcekit-lsp ${v("sourcekit-lsp")}`,
    `swiftintel ${v("swiftintel")}`,
    `Swift ${v("swift")}`,
    `tree-sitter-swift ${v("tree-sitter-swift")}`,
  ].join(" / ");
}

/** swiftintel's JSON document → the shared build-side records. */
export function recordsFromDoc(doc: SwiftIntelDoc): IntelExtractResult {
  const all = new Map<string, IntelSymbol>(Object.entries(doc.symbols));
  const lookup = (id: string): IntelSymbol | undefined => all.get(id);
  const records = new Map<string, IntelFileRecords>();
  for (const [path, rec] of Object.entries(doc.files)) {
    const symbols = new Map<string, IntelSymbol>();
    const use = (id: string): void => {
      const s = all.get(id);
      if (s !== undefined) {
        symbols.set(id, s);
      }
    };
    for (const o of rec.occurrences) {
      use(o.symbolId);
    }
    for (const e of rec.enclosing) {
      use(e.symbolId);
    }
    records.set(path, {
      path,
      symbols,
      occurrences: rec.occurrences.map((o) => ({
        line: o.line,
        col: o.col,
        length: o.length,
        symbolId: o.symbolId,
        role: o.role,
      })),
      enclosing: rec.enclosing.map((e) => ({
        line: e.line,
        endLine: e.endLine,
        symbolId: e.symbolId,
      })),
      lookup,
    });
  }
  return { records, shared: new Map() };
}

async function extract(input: IntelExtractInput): Promise<IntelExtractResult> {
  const work =
    process.env["INTEL_WORK_DIR"] ?? join(input.inputDir, ".build", "swiftintel");
  const doc = await runSwiftIntel(
    {
      clone: input.inputDir,
      out: join(work, "records.json"),
      work,
      jobs: Number(process.env["INTEL_SWIFT_JOBS"] ?? "4"),
      quiet: false,
      fileList: input.files.filter((f) => f.endsWith(".swift")),
    },
    input.log,
  );
  input.log(
    `swift intel: ${Object.keys(doc.files).length} file(s), ${Object.keys(doc.symbols).length} symbol(s), ` +
      `${doc.stats["occurrences"] ?? 0} occurrence(s), ${doc.stats["segmentsUnresolved"] ?? 0} unresolved segment(s); ` +
      `graphs ${Math.round((doc.stats["msGraphs"] ?? 0) / 100) / 10}s, lsp ${Math.round((doc.stats["msLsp"] ?? 0) / 100) / 10}s`,
  );
  return recordsFromDoc(doc);
}

export const swiftIntelExtractor: IntelExtractor = {
  id: "swiftintel",
  tier: "precise",
  deps: { script: join(HERE, "deps.sh") },
  truth: { script: "ctx-eval/truth-lsp.mjs --only=swift", languages: ["swift"] },
  probe,
  extract,
};
