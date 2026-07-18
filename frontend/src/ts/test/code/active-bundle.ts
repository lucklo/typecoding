// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Active-bundle persistence (localStorage): which curated bundle the user is
 * working through, per project, keyed `"<language>/<codebase>"`. `null` = the
 * user explicitly chose free play; an ABSENT key = never chosen (drives the
 * first-open auto-select). Mirrors the `activeBundles` map on the synced
 * progress doc (see sync.ts); the reactive layer lives in states/code-bundle.ts.
 */
import { z } from "zod";
import { LocalStorageWithSchema } from "../../utils/local-storage-with-schema";

const ActiveBundlesSchema = z.record(z.string(), z.string().nullable());
export type ActiveBundles = z.infer<typeof ActiveBundlesSchema>;

const store = new LocalStorageWithSchema<ActiveBundles>({
  key: "codeActiveBundles",
  schema: ActiveBundlesSchema,
  fallback: {},
});

/** The `"<language>/<codebase>"` key used by this store and the sync doc. */
export function projectKey(language: string, codebase: string): string {
  return `${language}/${codebase}`;
}

/** The full active-bundle record (every project). */
export function readActiveBundles(): ActiveBundles {
  return store.get();
}

/** Persists the record as-is. */
export function writeActiveBundles(rec: ActiveBundles): void {
  store.set(rec);
}
