// SPDX-License-Identifier: AGPL-3.0-only
import "dotenv/config";
import * as DB from "../src/init/db";
import { Collection, Db } from "mongodb";

import readlineSync from "readline-sync";
import { DBCodeProgress } from "../src/dal/code-progress";

/**
 * Seeds the per-user XP ledger (`awarded`) on existing `code-progress`
 * documents so pre-existing completed files are treated as ALREADY credited —
 * no retroactive XP dump when the per-file ledger ships. For every document
 * missing `awarded`, `awarded` is set to the distinct
 * `"<language>/<codebase>/<fileId>"` keys of every file already `completed` in
 * `doc.codebases`. Idempotent: documents that already have `awarded` are skipped
 * by the filter.
 */

const batchSize = 100;

let appRunning = true;
let db: Db | undefined;
let collection: Collection<DBCodeProgress>;

const filter = { awarded: { $exists: false } };

process.on("SIGINT", () => {
  console.log("\nshutting down...");
  appRunning = false;
});

if (require.main === module) {
  void main();
}

async function main(): Promise<void> {
  try {
    console.log(
      `Connecting to database ${process.env["DB_NAME"]} on ${process.env["DB_URI"]}...`,
    );

    if (!readlineSync.keyInYN("Ready to start migration?")) {
      appRunning = false;
    }

    if (appRunning) {
      await DB.connect();
      console.log("Connected to database");
      db = DB.getDb();
      if (db === undefined) {
        throw Error("db connection failed");
      }

      await migrate();
    }

    console.log(`\nMigration ${appRunning ? "done" : "aborted"}.`);
  } catch (e) {
    console.log("error occured:", { e });
  } finally {
    await DB.close();
  }
}

/** Distinct ledger keys for every completed file in a progress document. */
function completedKeys(progress: DBCodeProgress): string[] {
  const keys = new Set<string>();
  for (const cb of Object.values(progress.doc?.codebases ?? {})) {
    for (const [fileId, file] of Object.entries(cb.files)) {
      if (file.completed === true) {
        keys.add(`${cb.language}/${cb.codebase}/${fileId}`);
      }
    }
  }
  return [...keys];
}

export async function migrate(): Promise<void> {
  collection = DB.collection<DBCodeProgress>("code-progress");

  const total = await collection.countDocuments(filter);
  if (total === 0) {
    console.log("No code-progress documents to migrate.");
    return;
  }
  console.log(`Seeding ledger on ~${total} documents (batchSize=${batchSize})`);

  let migrated = 0;
  while (appRunning) {
    const batch = await collection.find(filter, { limit: batchSize }).toArray();
    if (batch.length === 0) break;

    const ops = batch.map((doc) => ({
      updateOne: {
        filter: { _id: doc._id },
        update: { $set: { awarded: completedKeys(doc) } },
      },
    }));
    await collection.bulkWrite(ops);

    migrated += batch.length;
    process.stdout.clearLine?.(0);
    process.stdout.cursorTo?.(0);
    process.stdout.write(`Migrated ${migrated}/${total} documents...`);
  }
  console.log(`\nSeeded ledger on ${migrated} documents.`);
}
