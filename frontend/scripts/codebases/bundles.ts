// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Curated file bundles for the ingestion pipeline.
 *
 * A bundle is a named, ordered set of connected files that together teach one
 * core-functionality flow of a codebase. The editorial source of truth is
 * curation/<lang>/<slug>/bundles.json (authored from generate-bundles.ts
 * candidates); the build resolves each member PATH against the freshly
 * tokenized corpus and emits the served, content-hashed `<hash>.bundles.json`
 * (see @monkeytype/schemas CodebaseBundlesSchema).
 *
 * This is build-time only (never shipped to the browser), so the CURATION
 * schema lives here rather than in @monkeytype/schemas — only the resolved,
 * served document crosses that boundary.
 */
import {
  CODE_BUNDLE_ID_REGEX,
  MAX_BUNDLE_MEMBER_FILES,
  type CodeBundle,
  type CodeBundleMember,
  type CodebaseBundles,
} from "@monkeytype/schemas/codebases";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

/** One curated bundle: metadata + ordered repo-relative member paths. */
export const CurationBundleSchema = z.object({
  /** stable kebab id — never renamed or reused (XP ledger keys on it) */
  id: z.string().regex(CODE_BUNDLE_ID_REGEX),
  name: z.string().min(3).max(80),
  shortDescription: z.string().min(10).max(200),
  longDescription: z.string().min(40).max(2000),
  /** ids of EARLIER bundles this one builds on (forward refs are invalid) */
  buildsOn: z.array(z.string()).optional(),
  /**
   * Ordered repo-relative POSIX paths: dependencies first, each test file
   * directly after the source file it tests. Kubernetes-scale flows can run
   * long; the resolve step separately enforces that the NON-TEST member count
   * stays claimable (MAX_BUNDLE_MEMBER_FILES).
   */
  files: z.array(z.string().min(1)).min(2).max(150),
});
export type CurationBundle = z.infer<typeof CurationBundleSchema>;

/** Parsed curation/<lang>/<slug>/bundles.json. Array order = relevancy order. */
export const CurationBundlesSchema = z.object({
  version: z.literal(1),
  language: z.string(),
  codebase: z.string(),
  /** the commit the bundles were authored against (informational; the build
   *  stamps the actually-ingested commit into the served doc) */
  commit: z.string(),
  /** ids retired forever (reworked/renamed flows) — never mint them again */
  retired: z.array(z.string()).default([]),
  /**
   * The count scales with project size — monorepo-scale projects (kubernetes,
   * prometheus) legitimately decompose into dozens of flows; the sidebar
   * paginates. 200 is a sanity bound, not an editorial cap.
   */
  bundles: z.array(CurationBundleSchema).min(1).max(200),
});
export type CurationBundles = z.infer<typeof CurationBundlesSchema>;

/**
 * Load + validate curation/<lang>/<slug>/bundles.json, or undefined if none.
 * Throws on a malformed file (fail loudly rather than silently drop bundles).
 */
export async function loadBundles(
  curationDir: string,
): Promise<CurationBundles | undefined> {
  const p = join(curationDir, "bundles.json");
  if (!existsSync(p)) return undefined;
  try {
    return CurationBundlesSchema.parse(JSON.parse(await readFile(p, "utf8")));
  } catch (e) {
    throw new Error(`bundles.json invalid: ${p}: ${String(e)}`);
  }
}

/** Per-file facts a bundle member resolves against (from the tokenize pass). */
export type BundleMemberFacts = {
  fileId: string;
  isTest: boolean;
  tokens: number;
  codeLines: number;
};

/**
 * Resolve curated bundles against the freshly tokenized corpus (`byPath`:
 * repo-relative path -> facts). Pure — no I/O.
 *
 * Per bundle: members missing from the corpus are dropped with a warning; the
 * whole bundle is dropped (warned, not fatal — the corpus moved under the
 * curation) when fewer than 2 non-test members survive or more than 1/3 of its
 * members went missing. Author errors are THROWN instead: duplicate member
 * paths, duplicate/retired bundle ids, a test file first, or `buildsOn`
 * referencing anything but an earlier bundle.
 *
 * Returns the served doc (undefined when every bundle dropped) with `commit`
 * copied from the curation file — the caller stamps the real build commit.
 */
export function resolveBundles(
  curation: CurationBundles,
  byPath: Map<string, BundleMemberFacts>,
): { doc: CodebaseBundles | undefined; warnings: string[] } {
  const warnings: string[] = [];
  const retired = new Set(curation.retired);
  const seenIds = new Set<string>();
  const survivors: CodeBundle[] = [];
  const survivorIds = new Set<string>();

  for (const b of curation.bundles) {
    if (seenIds.has(b.id)) {
      throw new Error(`bundles.json: duplicate bundle id '${b.id}'`);
    }
    if (retired.has(b.id)) {
      throw new Error(
        `bundles.json: bundle id '${b.id}' is retired — mint a new id`,
      );
    }
    for (const ref of b.buildsOn ?? []) {
      if (!seenIds.has(ref)) {
        throw new Error(
          `bundles.json: bundle '${b.id}' buildsOn '${ref}', which is not an earlier bundle`,
        );
      }
    }
    seenIds.add(b.id);

    const seenPaths = new Set<string>();
    const members: CodeBundleMember[] = [];
    let missing = 0;
    for (const path of b.files) {
      if (seenPaths.has(path)) {
        throw new Error(`bundles.json: bundle '${b.id}' lists '${path}' twice`);
      }
      seenPaths.add(path);
      const facts = byPath.get(path);
      if (facts === undefined) {
        missing++;
        warnings.push(`bundle '${b.id}': member fell out of corpus: ${path}`);
        continue;
      }
      members.push({
        fileId: facts.fileId,
        path,
        ...(facts.isTest ? { isTest: true } : {}),
        tokens: facts.tokens,
        codeLines: facts.codeLines,
      });
    }

    const nonTest = members.filter((m) => m.isTest !== true).length;
    if (nonTest < 2 || missing * 3 > b.files.length) {
      warnings.push(
        `bundle '${b.id}' invalidated (${missing}/${b.files.length} members missing, ` +
          `${nonTest} non-test left) — regenerate`,
      );
      continue;
    }
    const first = members[0];
    if (first?.isTest === true) {
      throw new Error(
        `bundles.json: bundle '${b.id}' starts with a test file (${first.path}) — ` +
          `tests must directly follow their source`,
      );
    }
    // The XP claim sends the non-test member fileIds; the request schema caps
    // them at MAX_BUNDLE_MEMBER_FILES. A bundle over that limit could never be
    // claimed, so it must not ship — split it at curation time.
    if (nonTest > MAX_BUNDLE_MEMBER_FILES) {
      throw new Error(
        `bundles.json: bundle '${b.id}' has ${nonTest} non-test members — ` +
          `the XP claim caps at ${MAX_BUNDLE_MEMBER_FILES}; split the bundle`,
      );
    }

    // A surviving bundle may reference a DROPPED earlier bundle: the ref was
    // valid curation, but the served doc must be self-consistent — filter it.
    const buildsOn = (b.buildsOn ?? []).filter((ref) => survivorIds.has(ref));
    survivors.push({
      id: b.id,
      name: b.name,
      shortDescription: b.shortDescription,
      longDescription: b.longDescription,
      ...(buildsOn.length > 0 ? { buildsOn } : {}),
      members,
    });
    survivorIds.add(b.id);
  }

  if (survivors.length === 0) return { doc: undefined, warnings };
  return {
    doc: {
      version: 1,
      language: curation.language,
      codebase: curation.codebase,
      commit: curation.commit,
      bundles: survivors,
    },
    warnings,
  };
}
