// SPDX-License-Identifier: AGPL-3.0-only
import { Collection, ObjectId, UpdateResult } from "mongodb";
import * as db from "../init/db";
import { PartialCodeProgressDoc } from "@monkeytype/schemas/codebases";
import Logger from "../utils/logger";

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
  /**
   * Server-only partial-XP ledger: cumulative NET XP already paid for files
   * finished with skips (below the completion threshold), keyed like
   * `awarded[]`. When such a file is later fully completed, the recorded
   * amount is deducted from the full award and the entry is consumed — so the
   * lifetime payout converges to exactly the full-completion XP. An ARRAY of
   * pairs rather than a Record: ledger keys contain `.` (fileIds like
   * `"concurrency.py"`), which Mongo dot-notation operators would explode
   * into nested paths.
   */
  awardedPartial?: { key: string; xp: number }[];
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
 * Record/accumulate a partial (skip-finish) NET award for a file that is NOT
 * yet fully credited. Returns false when the file is already in `awarded[]`
 * (a completed file retyped with skips earns and deducts nothing). Two-step:
 * `$inc` the existing entry via positional match, else `$push` a new one —
 * both filtered on `awarded: { $ne: key }` so a fully-paid file can never
 * accrue partial entries.
 */
export async function recordPartialAward(
  uid: string,
  key: string,
  netXp: number,
): Promise<boolean> {
  const inc = await getCollection().updateOne(
    { uid, awarded: { $ne: key }, "awardedPartial.key": key },
    { $inc: { "awardedPartial.$[entry].xp": netXp } },
    // arrayFilters, not the positional `$`: the filter has TWO array
    // conditions (`awarded`, `awardedPartial`), which makes `$` ambiguous.
    { arrayFilters: [{ "entry.key": key }] },
  );
  // matchedCount, not modifiedCount: a zero-delta accumulate (daily cap
  // exhausted) matches but modifies nothing, and is still a success.
  if (inc.matchedCount > 0) return true;
  try {
    const push = await getCollection().updateOne(
      { uid, awarded: { $ne: key }, "awardedPartial.key": { $ne: key } },
      { $push: { awardedPartial: { key, xp: netXp } } },
      { upsert: true },
    );
    return push.modifiedCount > 0 || push.upsertedCount > 0;
  } catch (e) {
    // Upsert raced a concurrent insert of the user's doc (duplicate uid):
    // the entry state is unknown — report not-recorded so the caller skips
    // the XP write rather than paying unrecorded XP.
    if (isDuplicateKeyError(e)) return false;
    throw e;
  }
}

/**
 * Atomically move `key` into `awarded[]` AND consume any partial entries for
 * it, returning the prior cumulative partial net (0 if none). `credited:
 * false` means the file was already fully credited (retype) — nothing changed.
 */
export async function tryCreditFileConsumingPartial(
  uid: string,
  key: string,
): Promise<{ credited: boolean; priorPartialXp: number }> {
  try {
    const res = await getCollection().findOneAndUpdate(
      { uid, awarded: { $ne: key } },
      { $addToSet: { awarded: key }, $pull: { awardedPartial: { key } } },
      { upsert: true, returnDocument: "before", includeResultMetadata: true },
    );
    const matched =
      res.lastErrorObject?.["updatedExisting"] === true ||
      res.lastErrorObject?.["upserted"] !== undefined;
    if (!matched) return { credited: false, priorPartialXp: 0 };
    let prior = 0;
    for (const entry of res.value?.awardedPartial ?? []) {
      if (entry.key === key) prior += entry.xp;
    }
    return { credited: true, priorPartialXp: prior };
  } catch (e) {
    // Doc exists and `key` is already awarded: the filter mismatched, and the
    // upsert then collided on the unique uid index — the retype case.
    if (isDuplicateKeyError(e)) return { credited: false, priorPartialXp: 0 };
    throw e;
  }
}

/**
 * Consume (read + remove) the partial awards for the given keys, returning
 * the prior net per key. Used by reconcile to deduct already-paid partial XP
 * from full-completion payouts. Read-then-pull is acceptable at login
 * frequency (mirrors creditFilesBatch's tolerance).
 */
export async function consumePartialAwards(
  uid: string,
  keys: string[],
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (keys.length === 0) return out;
  const wanted = new Set(keys);
  const entries =
    (
      await getCollection().findOne(
        { uid },
        { projection: { awardedPartial: 1 } },
      )
    )?.awardedPartial ?? [];
  for (const entry of entries) {
    if (!wanted.has(entry.key)) continue;
    out.set(entry.key, (out.get(entry.key) ?? 0) + entry.xp);
  }
  if (out.size > 0) {
    await getCollection().updateOne(
      { uid },
      { $pull: { awardedPartial: { key: { $in: [...out.keys()] } } } },
    );
  }
  return out;
}

function isDuplicateKeyError(e: unknown): boolean {
  return (
    typeof e === "object" &&
    e !== null &&
    (e as { code?: number }).code === 11000
  );
}

/**
 * The `$ne`-filtered upserts above (and in {@link tryCreditFile}) rely on uid
 * uniqueness: without it, a mismatched filter + upsert inserts a SECOND doc
 * for the same user instead of failing. Called at server boot like the other
 * DAL index setups.
 *
 * Resilient on purpose: if the collection already contains duplicate-uid docs
 * (a pre-index-era race), the unique build fails — that is defense-in-depth,
 * not worth killing the boot over (server.ts exits on boot errors). Fall back
 * to a plain index and log loudly so the duplicates get cleaned up manually.
 */
export async function createIndicies(): Promise<void> {
  try {
    await getCollection().createIndex({ uid: 1 }, { unique: true });
  } catch (e) {
    Logger.error(
      `code-progress unique uid index failed (duplicate uid docs?) — ` +
        `falling back to non-unique. Deduplicate and redeploy. ${String(e)}`,
    );
    await getCollection().createIndex({ uid: 1 });
  }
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
