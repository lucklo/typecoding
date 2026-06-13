// SPDX-License-Identifier: AGPL-3.0-only
import { afterAll, beforeAll, afterEach, vi } from "vitest";
import { Collection, Db, MongoClient, WithId } from "mongodb";
import { setupCommonMocks } from "../setup-common-mocks";
import { getConnection } from "../../src/init/redis";

process.env["MODE"] = "dev";
// Pin a fixed auth secret so secret-derived behavior (e.g. the blocklist HMAC
// key) is deterministic across runs/machines and no .dev-auth-secret file is
// written during tests.
process.env["BETTER_AUTH_SECRET"] =
  "test-better-auth-secret-0000000000000000";

let db: Db;
let client: MongoClient;

beforeAll(async () => {
  client = new MongoClient(process.env["TEST_DB_URL"] as string);
  await client.connect();
  db = client.db();

  vi.mock("../../src/init/db", () => ({
    __esModule: true,
    getDb: (): Db => db,
    collection: <T>(name: string): Collection<WithId<T>> =>
      db.collection<WithId<T>>(name),
    close: () => {
      //
    },
  }));

  setupCommonMocks();

  //we compare the time in mongodb to calculate premium status, so we have to use real time here
  vi.useRealTimers();
});

afterEach(async () => {
  //nothing
});

afterAll(async () => {
  await client?.close();
  // @ts-ignore
  db = undefined;
  //@ts-ignore
  client = undefined;

  await getConnection()?.quit();

  vi.resetAllMocks();
});
