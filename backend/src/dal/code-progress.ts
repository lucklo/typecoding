// SPDX-License-Identifier: AGPL-3.0-only
import { Collection, ObjectId, UpdateResult } from "mongodb";
import * as db from "../init/db";
import { PartialCodeProgressDoc } from "@monkeytype/schemas/codebases";

/** One code-typing progress document per user (keyed by uid). */
export type DBCodeProgress = {
  _id: ObjectId;
  uid: string;
  doc: PartialCodeProgressDoc;
  /**
   * Server-only XP ledger: the set of `"<language>/<codebase>/<fileId>"` keys
   * that have already been XP-credited, plus `"bundle:<language>/<codebase>/<bundleId>"`
   * keys for one-time bundle bonuses (no collision — request slugs cannot
   * contain `:`). Each key is awarded XP at most once; this lives OUTSIDE `doc`
   * so the client (which dot-patches `doc`) can neither read nor forge it.
   * Absent on documents written before the ledger existed.
   */
  awarded?: string[];
};

const getCollection = (): Collection<DBCodeProgress> =>
  db.collection<DBCodeProgress>("code-progress");

/**
 * Upserts the user's code-progress document. Only the provided top-level keys
 * (`codebases`, `queues`, `lastProject`, `updatedAt`) are written (dot-pathed),
 * so a partial save never clobbers untouched keys.
 */
export async function saveCodeProgress(
  uid: string,
  partial: PartialCodeProgressDoc,
): Promise<UpdateResult> {
  const changes = Object.fromEntries(
    Object.entries(partial).map(([key, value]) => [`doc.${key}`, value]),
  );

  return await getCollection().updateOne(
    { uid },
    { $set: changes },
    { upsert: true },
  );
}

export async function getCodeProgress(
  uid: string,
): Promise<DBCodeProgress | null> {
  return getCollection().findOne({ uid });
}

export async function deleteCodeProgress(uid: string): Promise<void> {
  await getCollection().deleteOne({ uid });
}

/**
 * Atomically credit a single file key: add it to the XP ledger iff absent.
 * Returns true when it was newly added (=> caller should award XP), false when
 * it was already present (already credited — a retype, or a concurrent tab).
 * The `awarded: { $ne: key }` filter makes the `$addToSet` match only when the
 * key is missing, so two simultaneous completions of the same file yield
 * exactly one `true`.
 */
export async function tryCreditFile(
  uid: string,
  key: string,
): Promise<boolean> {
  const res = await getCollection().updateOne(
    { uid, awarded: { $ne: key } },
    { $addToSet: { awarded: key } },
    { upsert: true },
  );
  return res.modifiedCount > 0 || res.upsertedCount > 0;
}

/**
 * Bulk-credit file keys to the ledger: adds those not already present and
 * returns exactly the subset that was newly added (so the caller awards XP only
 * for those). Read-then-diff is acceptable at login frequency; for the rare
 * concurrent-reconcile race the worst case is one duplicate award, which the
 * per-call `tryCreditFile` path avoids for live completions.
 */
export async function creditFilesBatch(
  uid: string,
  keys: string[],
): Promise<string[]> {
  if (keys.length === 0) return [];
  const existing =
    (await getCollection().findOne({ uid }, { projection: { awarded: 1 } }))
      ?.awarded ?? [];
  const have = new Set(existing);
  const fresh = [...new Set(keys)].filter((k) => !have.has(k));
  if (fresh.length > 0) {
    await getCollection().updateOne(
      { uid },
      { $addToSet: { awarded: { $each: fresh } } },
      { upsert: true },
    );
  }
  return fresh;
}

export const __testing = {
  getCollection,
};
