// SPDX-License-Identifier: AGPL-3.0-only
/**
 * One-off seed script: create (or repair) an admin account.
 *
 * Credentials are taken from the environment — there are NO hardcoded defaults.
 * Set them before running (do NOT commit real values):
 *   ADMIN_NAME (optional, default "admin"), ADMIN_EMAIL, ADMIN_PASSWORD
 * The password must satisfy the app's password policy (>=8 chars + complexity).
 *
 * Admin in this codebase = a document `{ uid }` in the `admin-uids` collection
 * (see backend/src/dal/admin-uids.ts + middlewares/permission.ts). A usable
 * account also needs (a) the better-auth `user`+`account` records and (b) the
 * monkeytype profile doc in the `users` collection keyed by uid = better-auth
 * user.id — mirroring backend/src/api/controllers/dev.ts#getOrCreateUser.
 *
 * SECURITY: rotate this password after first login. Anyone with the value can
 * sign in as a full admin.
 *
 * Run from backend/:  node --env-file=.env node_modules/tsx/dist/cli.mjs scripts/create-admin.ts
 */
import "dotenv/config";
import { betterAuth } from "better-auth";
import { mongodbAdapter } from "better-auth/adapters/mongodb";
import { bearer } from "better-auth/plugins/bearer";
import * as db from "../src/init/db";
import * as UserDal from "../src/dal/user";
import { resolveAuthSecret } from "../src/init/auth-secret";
import { PasswordSchema } from "@monkeytype/schemas/users";

const NAME = process.env["ADMIN_NAME"] ?? "admin";
const EMAIL = process.env["ADMIN_EMAIL"];
const PASSWORD = process.env["ADMIN_PASSWORD"];

function requireCredentials(): { email: string; password: string } {
  if (EMAIL === undefined || EMAIL === "") {
    throw new Error("ADMIN_EMAIL must be set (no default).");
  }
  if (PASSWORD === undefined || PASSWORD === "") {
    throw new Error("ADMIN_PASSWORD must be set (no default).");
  }
  const parsed = PasswordSchema.safeParse(PASSWORD);
  if (!parsed.success) {
    throw new Error(
      `ADMIN_PASSWORD does not meet the password policy: ${parsed.error.issues
        .map((i) => i.message)
        .join(", ")}`,
    );
  }
  return { email: EMAIL, password: PASSWORD };
}

async function main(): Promise<void> {
  const { email, password } = requireCredentials();

  await db.connect();
  const database = db.getDb();
  if (database === undefined) {
    throw new Error("Database failed to connect");
  }

  const auth = betterAuth({
    database: mongodbAdapter(database),
    // Same secret resolution as the app — never a hardcoded constant.
    secret: resolveAuthSecret(),
    baseURL: process.env["BETTER_AUTH_URL"] ?? "http://localhost:5005",
    basePath: "/api/auth",
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: false,
      // Enforce the real minimum (the password was already policy-validated).
      minPasswordLength: 8,
    },
    plugins: [bearer()],
  });
  const ctx = await auth.$context;

  // 1. Resolve the uid: reuse an existing profile if present, else sign up.
  let uid: string | undefined = (await UserDal.findByName(NAME))?.uid;

  if (uid === undefined) {
    try {
      const { user } = await auth.api.signUpEmail({
        body: { email, password, name: NAME },
      });
      uid = user.id;
      console.log(`[+] created better-auth user ${uid}`);
    } catch (e) {
      // Auth user may already exist from a partial prior run — recover its id.
      const raw = await database
        .collection("user")
        .findOne<{ id?: string; _id: unknown }>({ email });
      if (raw === null) throw e;
      uid = raw.id ?? String(raw._id);
      console.log(`[=] better-auth user already exists ${uid}`);
    }
  } else {
    console.log(`[=] profile already exists ${uid}`);
  }

  // 2. Force the password to the desired value (idempotent across re-runs).
  await ctx.internalAdapter.updatePassword(uid, await ctx.password.hash(password));
  console.log(`[+] password set`);

  // 3. Mark the email verified so nothing gates on it.
  await ctx.internalAdapter.updateUser(uid, { emailVerified: true });

  // 4. Ensure the monkeytype profile doc exists.
  const profile = await UserDal.getUsersCollection().findOne({ uid });
  if (profile === null) {
    await UserDal.addUser(NAME, email, uid);
    console.log(`[+] created users profile doc`);
  } else {
    console.log(`[=] users profile doc present`);
  }

  // 5. Grant admin.
  await database
    .collection<{ uid: string }>("admin-uids")
    .updateOne({ uid }, { $setOnInsert: { uid } }, { upsert: true });
  console.log(`[+] granted admin`);

  // 6. Verify end state.
  const adminDoc = await database.collection("admin-uids").findOne({ uid });
  const userDoc = await UserDal.getUsersCollection().findOne({ uid });
  const authUser = await ctx.internalAdapter.findUserById(uid);
  console.log("\n=== RESULT ===");
  console.log(
    JSON.stringify(
      {
        uid,
        name: userDoc?.name,
        email: userDoc?.email,
        emailVerified: authUser?.emailVerified,
        isAdmin: adminDoc !== null,
      },
      null,
      2,
    ),
  );
  console.log(
    "\n[!] SECURITY: rotate ADMIN_PASSWORD after first login — anyone with it has full admin.",
  );

  await db.close();
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
