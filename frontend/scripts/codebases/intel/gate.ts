// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The `--check-intel` GATE, as a library.
 *
 * v3 (C2, close round): this file exists because the argv layer had no
 * regression test. `resolveCodebaseKey` (R3e), the `--intel-optional` refusal
 * on an empty corpus (R3d), the `--intel-ingest`/`--intel-optional`
 * contradiction and `--intel-expect-built` all lived inside
 * `build-codebases.ts`'s `checkIntel()`, which cannot be imported by a test:
 * the module parses `process.argv` and calls `main()` at import time, so
 * `import … from "build-codebases"` in vitest would run the dev bootstrap.
 * The 21 tests of the previous round therefore all target `check.ts`, and the
 * two fixes an operator is most likely to hit — the ones that decide whether
 * the gate can be waved through — were covered by nothing. A verifier refuted
 * a claim on exactly that point.
 *
 * Everything here is side-effect free at import: no argv, no `main()`, and
 * every path (corpus root, ledger, catalog) is a parameter, so a test drives
 * the REAL decision path over a temp corpus rather than a copy of it.
 * `build-codebases.ts` keeps only the argv → options mapping.
 */
import { readFile, writeFile } from "node:fs/promises";
import { existsSync, realpathSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import {
  checkIntelDir,
  checkIntelLedgerRegistry,
  formatIntelReport,
  parseIntelLedger,
  planIntelSweep,
} from "./check";
import { loadSources } from "../sources";
import type { LanguageId } from "../languages";

/**
 * Set of "lang/slug" that must carry intel (from `curation/intel.json`).
 *
 * v3 (trust finding N1): a missing or malformed ledger is a HARD failure of
 * whatever is asking, never an empty answer. Answering `new Set()` for both
 * ENOENT and a parse error — silently — meant one deleted tracked file turned
 * the entire `--check-intel` sweep back into its pre-gate form (measured:
 * `EXIT=0` on a corpus with a registered, built, intel-less codebase). An
 * intentionally empty ledger is the two bytes `[]`.
 */
export async function loadIntelLedger(
  ledgerPath: string,
): Promise<Set<string>> {
  let text: string;
  try {
    text = await readFile(ledgerPath, "utf8");
  } catch (e) {
    throw new Error(
      `intel ledger ${ledgerPath} is missing or unreadable (${(e as Error).message}) — ` +
        `it is a TRACKED file and the whole --check-intel gate rests on it: without it the sweep ` +
        `requires intel of nothing and exits 0 on a dead corpus. Restore it ` +
        `(git checkout curation/intel.json); an intentionally empty ledger is written as [].`,
    );
  }
  return parseIntelLedger(text, ledgerPath);
}

/**
 * v3 (C1): every "<lang>/<slug>" `curation/sources.json` catalogues, mapped to
 * the commit it PINS (`null` when the entry is not pinned yet — the schema
 * allows it and the file's own note says so).
 */
export async function catalogueCommits(
  sourcesPath: string,
): Promise<Map<string, string | null>> {
  const sources = await loadSources(sourcesPath);
  const out = new Map<string, string | null>();
  for (const [code, lang] of Object.entries(sources.languages)) {
    for (const cb of lang.codebases) out.set(`${code}/${cb.slug}`, cb.commit);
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
  // v3 (C2): resolve the ROOT first and build the candidate under it. Doing
  // `resolve(root, …)` on the raw string and only then realpath'ing the root
  // made a symlinked corpus root (macOS `/tmp` -> `/private/tmp`, an exported
  // home) throw "not one codebase directly under the corpus root" for a
  // codebase that simply is not built yet — the lexical fallback landed on the
  // un-resolved spelling while the root had been resolved. Found by the R3e
  // test below, whose temp root is exactly such a symlink.
  const realRoot = real(root);
  const dir = real(resolve(realRoot, langId, slug));
  const rel = relative(realRoot, dir);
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

export type IntelCheckOptions = {
  /** `frontend/static/code_sequential` */
  root: string;
  /** `curation/intel.json` */
  ledgerPath: string;
  /** `curation/sources.json` */
  sourcesPath: string;
  langId?: LanguageId | undefined;
  slug?: string | undefined;
  cloneDir?: string | undefined;
  intelOptional?: boolean;
  intelIngest?: boolean;
  intelExpectBuilt?: number | undefined;
  /** `--check-intel-json <file>` */
  jsonOut?: string | undefined;
  /** injectable so a test can assert on the report without capturing stdout */
  log?: (line: string) => void;
};

/**
 * `--check-intel-ledger`: validate `curation/intel.json` alone — it parses, it
 * has no duplicates, and every entry names a codebase `curation/sources.json`
 * catalogues.
 *
 * v3 (R1/R3a, rollout round): this is the half of the gate that needs NO
 * corpus on disk, which is what makes it CI-callable. The corpus is gitignored
 * and is never present in a CI checkout, so before this there was nothing
 * about intel that CI could run at all. A typo in the tracked ledger
 * (`zig/gtp_b` for `zig/gtp-b`) silently un-registers a codebase; this catches
 * it on the pull request that introduces it rather than on the ingest host
 * months later.
 */
export async function runIntelLedgerCheck(opts: {
  ledgerPath: string;
  sourcesPath: string;
  log?: (line: string) => void;
}): Promise<void> {
  const log = opts.log ?? console.log;
  const registered = await loadIntelLedger(opts.ledgerPath);
  const catalogued = await catalogueCommits(opts.sourcesPath);
  log(
    `--check-intel-ledger: ${opts.ledgerPath} registers ${registered.size} codebase(s); ` +
      `${opts.sourcesPath} catalogues ${catalogued.size}`,
  );
  for (const key of [...registered].sort()) log(`  ${key}`);
  const problems = checkIntelLedgerRegistry(
    registered,
    new Set(catalogued.keys()),
    opts.ledgerPath,
  );
  for (const p of problems) log(`  ${p}`);
  if (problems.length > 0) {
    throw new Error(`--check-intel-ledger: ${problems.length} problem(s)`);
  }
  log("--check-intel-ledger: OK — every entry names a catalogued codebase");
}

/**
 * `--check-intel [<lang> <slug> [<cloneDir>]]`: validate the intel sidecars of
 * one codebase (or of every built codebase that has any). Throws on hard
 * problems (the CLI turns that into exit 1).
 *
 * v3 (G1): the whole-corpus sweep no longer enumerates the directories that
 * HAPPEN to have a sidecar — that made the one codebase whose intel build died
 * the one codebase it skipped, and the sweep exited 0 on a broken corpus. The
 * list is now `planIntelSweep()`.
 *
 * v3 (trust findings N1/N2): the gate must be impossible to switch off by
 * accident and impossible to switch off invisibly — the ledger THROWS when it
 * is missing, `--intel-optional` can no longer exempt a REGISTERED codebase,
 * and every run states which ledger it read and what it exempted.
 *
 * v3 (C1, close round): every checked codebase's served `index.json.commit` is
 * compared with the commit `curation/sources.json` pins for it.
 */
export async function runIntelCheck(opts: IntelCheckOptions): Promise<void> {
  const log = opts.log ?? console.log;
  const {
    root,
    ledgerPath,
    sourcesPath,
    langId,
    slug,
    cloneDir,
    intelOptional = false,
    intelIngest = false,
    intelExpectBuilt,
    jsonOut,
  } = opts;
  const registered = await loadIntelLedger(ledgerPath);
  if (intelIngest && intelOptional) {
    throw new Error(
      `--check-intel: --intel-ingest and --intel-optional contradict each other. ` +
        `Inside an ingest the ledger decides which codebases must carry intel, and a codebase ` +
        `that must not is de-registered in ${ledgerPath} — not waved through in an argv.`,
    );
  }
  // C1: the pin per codebase, and (as its key set) the catalog R3a needs.
  const pins = await catalogueCommits(sourcesPath);
  // R3a: an entry naming no catalogued codebase can never be built, so the
  // sweep would file it under "not built on this host" on every host forever.
  const sweepProblems: string[] = checkIntelLedgerRegistry(
    registered,
    new Set(pins.keys()),
    ledgerPath,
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
          `${ledgerPath}, which is this corpus stating that it serves intel for it. ` +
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
      log(
        `--check-intel: INGEST gate for ${key} — intel is ${registered.has(key) ? "REQUIRED" : "not required"} ` +
          `by ${ledgerPath} (${registered.size} registered)`,
      );
    }
    if (intelOptional) exempt = [key];
    targets.push({ key, dir });
  } else {
    if (!existsSync(root)) throw new Error(`no corpus at ${root}`);
    const plan = await planIntelSweep(root, registered);
    log(
      `--check-intel: ${plan.check.length} codebase(s) to check` +
        ` (ledger ${ledgerPath}: ${registered.size} registered)` +
        `; ${plan.skipped.length} without intel and unregistered (skipped)`,
    );
    if (plan.dead.length > 0) {
      log(
        `  ${plan.dead.length} REGISTERED codebase(s) are built but carry no intel at all: ${plan.dead.join(" ")}`,
      );
    }
    if (plan.notBuilt.length > 0) {
      log(
        `  ${plan.notBuilt.length} registered codebase(s) are not built on this host (${intelIngest ? "PROBLEM under --intel-ingest" : "skipped"}): ${plan.notBuilt.join(" ")}`,
      );
    }
    for (const key of plan.unregistered) {
      log(
        `  ${key}: has intel but is NOT in ${ledgerPath} — register it, or the sweep will not require intel for it`,
      );
    }
    exempt = intelOptional ? plan.check.filter((k) => !registered.has(k)) : [];
    if (intelOptional) {
      log(
        `  --intel-optional: ${exempt.length} UNREGISTERED codebase(s) exempt from "built but no intel"` +
          `${exempt.length > 0 ? `: ${exempt.join(" ")}` : ""}; the ${registered.size} registered ` +
          `codebase(s) are NOT exempt (de-register one in ${ledgerPath} to opt it out)`,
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
    log("--check-intel: no codebase with intel sidecars found");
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
          `${ledgerPath} registers ${registered.size} (${[...registered].sort().slice(0, 5).join(", ")}${registered.size > 5 ? ", …" : ""}). ` +
          `--intel-optional exempts UNREGISTERED codebases; it cannot stand in for an empty corpus. ` +
          `An intentionally intel-free corpus is spelled by an empty ledger ([]).`
        : `--check-intel: no codebase under ${root} has any intel sidecar (pass --intel-optional if that is expected)`,
    );
  }
  let problems = sweepProblems.length;
  for (const p of sweepProblems) log(`  ${p}`);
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
      // C1: `pins.get(key)` is `undefined` for a codebase the catalog does not
      // list, `null` for one it lists without a pin, and the SHA otherwise.
      // The key is always present, so the checker never confuses "the caller
      // did not know" with "the catalog does not say".
      pinnedCommit: pins.get(key),
    });
    log(formatIntelReport(report));
    problems += report.problems.length;
    dump.push({
      dir: report.dir,
      key,
      registered: registered.has(key),
      intelRequired: intelIngest
        ? registered.has(key)
        : !intelOptional || registered.has(key),
      pinnedCommit: pins.get(key) ?? null,
      problems: report.problems,
      warnings: report.warnings,
      stats: report.stats,
    });
  }
  if (jsonOut !== undefined) {
    // N2: the run's own settings travel with the numbers, so a CI artefact from
    // a run that passed --intel-optional cannot be mistaken for a clean gate.
    const doc = {
      ledger: { path: ledgerPath, registered: [...registered].sort() },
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
    await writeFile(jsonOut, `${JSON.stringify(doc, null, 2)}\n`);
    log(`--check-intel-json: wrote ${jsonOut}`);
  }
  if (problems > 0) {
    throw new Error(`--check-intel: ${problems} problem(s)`);
  }
}
