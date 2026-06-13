// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Grant admin to an EXISTING user, looked up by email. Idempotent and
 * grant-only — it never creates an account or touches the password (unlike
 * create-admin.ts). Use this to promote a real, already-signed-up user.
 *
 * Admin in this codebase = a document `{ uid }` in the `admin-uids` collection
 * (see backend/src/dal/admin-uids.ts + middlewares/permission.ts). Note that
 * admin endpoints additionally require the `admin.endpointsEnabled` flag = true
 * in the `configuration` doc.
 *
 * Run from backend/:
 *   node --env-file=.env node_modules/tsx/dist/cli.mjs scripts/grant-admin.ts <email>
 * or: pnpm --filter @monkeytype/backend grant-admin <email>
 */
import "dotenv/config";
import * as db from "../src/init/db";
import * as UserDal from "../src/dal/user";

async function main(): Promise<void> {
  const email = process.argv[2];
  if (email === undefined || email === "") {
    console.error("Usage: grant-admin <email>");
    process.exit(1);
  }

  await db.connect();
  const database = db.getDb();
  if (database === undefined) {
    throw new Error("Database failed to connect");
  }

  const user = await UserDal.getUsersCollection().findOne({ email });
  if (user === null) {
    console.error(`[!] no user found with email ${email}`);
    await db.close();
    process.exit(1);
  }
  const { uid } = user;

  await database
    .collection<{ uid: string }>("admin-uids")
    .updateOne({ uid }, { $setOnInsert: { uid } }, { upsert: true });

  console.log(
    JSON.stringify(
      { uid, name: user.name, email: user.email, isAdmin: true },
      null,
      2,
    ),
  );
  console.log(`[+] granted admin to ${email}`);

  await db.close();
}

main()
  .then(() => process.exit(0))
  .catch((e: unknown) => {
    console.error(e);
    process.exit(1);
  });
