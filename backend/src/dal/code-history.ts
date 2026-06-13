// SPDX-License-Identifier: AGPL-3.0-only
import { Collection, ObjectId } from "mongodb";
import * as db from "../init/db";
import { CodebaseHistoryEntry } from "@monkeytype/schemas/codebases";

/** One code-typing run-history document per user (keyed by uid). */
export type DBCodeHistory = {
  _id: ObjectId;
  uid: string;
  entries: CodebaseHistoryEntry[];
};

/** Keep in sync with the client `HISTORY_LIMIT` in test/code/progress.ts. */
const HISTORY_CAP = 500;

const getCollection = (): Collection<DBCodeHistory> =>
  db.collection<DBCodeHistory>("code-history");

/**
 * Appends completed-run history entries for a user, keeping only the most recent
 * `HISTORY_CAP` (sorted by timestamp ascending so the cap drops the oldest).
 */
export async function appendCodeHistory(
  uid: string,
  entries: CodebaseHistoryEntry[],
): Promise<void> {
  await getCollection().updateOne(
    { uid },
    {
      $push: {
        entries: {
          $each: entries,
          $sort: { timestamp: 1 },
          $slice: -HISTORY_CAP,
        },
      },
    },
    { upsert: true },
  );
}

export async function getCodeHistory(
  uid: string,
): Promise<CodebaseHistoryEntry[]> {
  return (await getCollection().findOne({ uid }))?.entries ?? [];
}

export async function deleteCodeHistory(uid: string): Promise<void> {
  await getCollection().deleteOne({ uid });
}

export const __testing = {
  getCollection,
};
