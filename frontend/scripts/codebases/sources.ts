// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Loader + validation for the codebase source catalog (`curation/sources.json`).
 *
 * The catalog is the single source of truth for which repos may be ingested and
 * under which license. Every codebase the build pipeline touches is looked up
 * here and gated through `isPermissiveLicense` — non-permissive sources (GPL,
 * AGPL, SSPL, BSL, …) are refused so they can never leak into the served corpus.
 */
import { readFile } from "node:fs/promises";
import { z } from "zod";

export const SourceCodebaseSchema = z.object({
  /** Slug used for the output path + curation dir (e.g. "kubernetes"). */
  slug: z.string().min(1),
  /** GitHub "owner/name". */
  repo: z.string().regex(/^[^/]+\/[^/]+$/, "repo must be 'owner/name'"),
  url: z.string().url(),
  /** SPDX expression — gated against `allowedLicenses`. */
  license: z.string().min(1),
  /** Pinned ingestion commit SHA, or null until pinned. */
  commit: z.string().nullable(),
});
export type SourceCodebase = z.infer<typeof SourceCodebaseSchema>;

export const SourceLanguageSchema = z.object({
  displayName: z.string().min(1),
  codebases: z.array(SourceCodebaseSchema).min(1),
});

export const SourcesSchema = z.object({
  allowedLicenses: z.array(z.string().min(1)).min(1),
  languages: z.record(SourceLanguageSchema),
});
export type Sources = z.infer<typeof SourcesSchema>;

/** Parse + validate the catalog. Throws (with Zod detail) on any malformed entry. */
export async function loadSources(path: string): Promise<Sources> {
  return SourcesSchema.parse(JSON.parse(await readFile(path, "utf8")));
}

/**
 * True if every required term of an SPDX expression is on the allowlist.
 *
 * Disjunctions ("MIT OR Apache-2.0", "MIT/Unlicense") pass when ANY branch is
 * allowed (you may pick the permissive one). Everything else must have ALL of
 * its terms allowed. `WITH <exception>` clauses are ignored. Case-insensitive.
 */
export function isPermissiveLicense(spdx: string, allowed: string[]): boolean {
  const allow = new Set(allowed.map((s) => s.toLowerCase()));
  const terms = spdx
    .replace(/\bWITH\b[\s\S]*$/i, "") // drop license exceptions
    .split(/\s+OR\s+|\s+AND\s+|[/,()]/i)
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
  if (terms.length === 0) return false;
  const isChoice = /\bOR\b|\//i.test(spdx);
  return isChoice
    ? terms.some((t) => allow.has(t))
    : terms.every((t) => allow.has(t));
}

/** Find a codebase entry, throwing a clear error if language/slug is unknown. */
export function resolveCodebase(
  sources: Sources,
  language: string,
  slug: string,
): SourceCodebase {
  const lang = sources.languages[language];
  if (lang === undefined) {
    const known = Object.keys(sources.languages).join(", ");
    throw new Error(
      `sources.json: unknown language '${language}' (have: ${known})`,
    );
  }
  const cb = lang.codebases.find((c) => c.slug === slug);
  if (cb === undefined) {
    const known = lang.codebases.map((c) => c.slug).join(", ");
    throw new Error(
      `sources.json: language '${language}' has no codebase '${slug}' (have: ${known})`,
    );
  }
  return cb;
}
