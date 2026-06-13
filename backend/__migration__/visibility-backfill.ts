// SPDX-License-Identifier: AGPL-3.0-only
import "dotenv/config";
import * as DB from "../src/init/db";
import readlineSync from "readline-sync";
import { DBUser } from "../src/dal/user";

/**
 * Backfill `visibility: "public"` onto every user document that predates the
 * field, so the public-profile gate (controllers/user.ts#getProfile) and the
 * account Consents dropdown read a concrete value instead of relying on the
 * "absent === public" fallback. Idempotent: only touches docs missing the field.
 *
 * Run locally against dev:
 *   cd backend && node --env-file=.env node_modules/tsx/dist/cli.mjs \
 *     __migration__/visibility-backfill.ts
 * On prod (after deploy):
 *   ssh typecode "cd /opt/typecode/backend && node --env-file=.env \
 *     node_modules/tsx/dist/cli.mjs __migration__/visibility-backfill.ts"
 */
const filter = { visibility: { $exists: false } };

if (require.main === module) {
  void main();
}

async function main(): Promise<void> {
  try {
    console.log(
      `Connecting to database ${process.env["DB_NAME"]} on ${process.env["DB_URI"]}...`,
    );

    if (
      !readlineSync.keyInYN("Backfill missing user.visibility to 'public'?")
    ) {
      console.log("Aborted.");
      return;
    }

    await DB.connect();
    console.log("Connected to database");

    const users = DB.collection<DBUser>("users");
    const toMigrate = await users.countDocuments(filter);
    console.log(`Users missing visibility: ${toMigrate}`);

    if (toMigrate === 0) {
      console.log("Nothing to backfill.");
      return;
    }

    const result = await users.updateMany(filter, {
      $set: { visibility: "public" },
    });
    console.log(`Backfilled visibility on ${result.modifiedCount} user(s).`);
  } catch (e) {
    console.log("error occured:", { e });
  } finally {
    await DB.close();
  }
}
