// SPDX-License-Identifier: AGPL-3.0-only
import { Collection } from "mongodb";
import * as db from "../init/db";
import { createHmac } from "crypto";
import { User } from "@monkeytype/schemas/users";
import { WithObjectId } from "../utils/misc";
import { resolveAuthSecret } from "../init/auth-secret";

type BlocklistEntryProperties = Pick<User, "name" | "email">;

type BlocklistEntry = {
  _id: string;
  usernameHash?: string;
  emailHash?: string;
  timestamp: number;
};

type DBBlocklistEntry = WithObjectId<BlocklistEntry>;

// Export for use in tests
export const getCollection = (): Collection<DBBlocklistEntry> =>
  db.collection("blocklist");

export async function add(user: BlocklistEntryProperties): Promise<void> {
  const timestamp = Date.now();
  const inserts: Promise<unknown>[] = [];

  const usernameHash = hash(user.name);
  const emailHash = hash(user.email);
  inserts.push(
    getCollection().replaceOne(
      { usernameHash },
      {
        usernameHash,
        timestamp,
      },
      { upsert: true },
    ),
    getCollection().replaceOne(
      { emailHash },
      {
        emailHash,
        timestamp,
      },
      { upsert: true },
    ),
  );

  await Promise.all(inserts);
}

export async function remove(
  user: Partial<BlocklistEntryProperties>,
): Promise<void> {
  const filter = getFilter(user);
  if (filter.length === 0) return;
  await getCollection().deleteMany({ $or: filter });
}

export async function contains(
  user: Partial<BlocklistEntryProperties>,
): Promise<boolean> {
  const filter = getFilter(user);
  if (filter.length === 0) return false;

  return (
    (await getCollection().countDocuments({
      $or: filter,
    })) !== 0
  );
}
// Keyed (HMAC) hash rather than a plain SHA-256, so the stored digests of
// blocked emails/usernames cannot be reversed/confirmed offline by anyone who
// only has DB read access (a plain unsalted hash of an email is trivially
// reversible for known/targeted values). Determinism — needed for lookups — is
// preserved because the key is fixed. Keyed off the server secret by default;
// set BLOCKLIST_HASH_SECRET to rotate independently.
// NOTE: changing the key invalidates existing blocklist digests — entries must
// be re-added after a key change.
function blocklistHashSecret(): string {
  return process.env["BLOCKLIST_HASH_SECRET"] ?? resolveAuthSecret();
}

export function hash(value: string): string {
  return createHmac("sha256", blocklistHashSecret())
    .update(value.toLocaleLowerCase())
    .digest("hex");
}

function getFilter(
  user: Partial<BlocklistEntryProperties>,
): Partial<DBBlocklistEntry>[] {
  const filter: Partial<DBBlocklistEntry>[] = [];
  if (user.email !== undefined) {
    filter.push({ emailHash: hash(user.email) });
  }
  if (user.name !== undefined) {
    filter.push({ usernameHash: hash(user.name) });
  }
  return filter;
}

export async function createIndicies(): Promise<void> {
  await getCollection().createIndex(
    { usernameHash: 1 },
    {
      unique: true,
      partialFilterExpression: { usernameHash: { $exists: true } },
    },
  );
  await getCollection().createIndex(
    { emailHash: 1 },
    {
      unique: true,
      partialFilterExpression: { emailHash: { $exists: true } },
    },
  );
}
