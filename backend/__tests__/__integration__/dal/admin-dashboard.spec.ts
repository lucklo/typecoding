// SPDX-License-Identifier: AGPL-3.0-only
import { describe, it, expect } from "vitest";
import { ObjectId } from "mongodb";
import * as db from "../../../src/init/db";
import * as AdminDashboardDAL from "../../../src/dal/admin-dashboard";

const NOW = 1_700_000_000_000;
const DAY_MS = 24 * 60 * 60 * 1000;

const uid = (): string => `user_${new ObjectId().toHexString()}`;

async function insertUser(u: {
  uid: string;
  name: string;
  email: string;
  addedAt: number;
}): Promise<void> {
  await db.collection("users").insertOne(u as never);
}

async function findRow(
  rows: Awaited<ReturnType<typeof AdminDashboardDAL.listUsers>>["users"],
  forUid: string,
): Promise<(typeof rows)[number]> {
  const row = rows.find((r) => r.uid === forUid);
  if (row === undefined) throw new Error(`row for ${forUid} not in page`);
  return row;
}

describe("AdminDashboardDal listUsers per-user activity", () => {
  it("counts files typed from the durable XP ledger even when the synced progress doc has no completed flags", async () => {
    // GIVEN a user who completed 8 files (server XP ledger = 8 keys) but later
    // synced a reset progress doc whose `completed` flags are all false — the
    // exact bug: the table used to read 0 for this user.
    const u = uid();
    await insertUser({
      uid: u,
      name: "reset-user",
      email: "r@x",
      addedAt: NOW,
    });

    const awarded = Array.from(
      { length: 8 },
      (_, i) => `python/fastapi/000${i}_f`,
    );
    await db.collection("code-progress").insertOne({
      uid: u,
      awarded,
      doc: {
        codebases: {
          "python/fastapi": {
            language: "python",
            codebase: "fastapi",
            typedTokens: 1234,
            typedLines: 99,
            totalTokens: 50000,
            totalLines: 9000,
            // doc says nothing is completed (reset / partial sync)
            files: Object.fromEntries(
              awarded.map((_, i) => [
                `000${i}_f`,
                { tokens: 10, lines: 2, completed: false, chunksCompleted: 1 },
              ]),
            ),
          },
        },
      },
    } as never);

    // WHEN
    const { users } = await AdminDashboardDAL.listUsers(0, 500, NOW);
    const row = await findRow(users, u);

    // THEN — files typed reflects the ledger, not the wiped flags.
    expect(row.filesTyped).toBe(8);
    expect(row.tokensTyped).toBe(1234);
  });

  it("unions the ledger with client `completed` flags (legacy files predating the ledger still count)", async () => {
    const u = uid();
    await insertUser({
      uid: u,
      name: "union-user",
      email: "u@x",
      addedAt: NOW,
    });

    await db.collection("code-progress").insertOne({
      uid: u,
      awarded: ["go/k8s/a"], // ledger has 'a'
      doc: {
        codebases: {
          "go/k8s": {
            language: "go",
            codebase: "k8s",
            typedTokens: 7,
            typedLines: 1,
            totalTokens: 100,
            totalLines: 20,
            files: {
              a: { tokens: 5, lines: 1, completed: true, chunksCompleted: 2 },
              b: { tokens: 2, lines: 1, completed: true, chunksCompleted: 1 }, // completed but NOT in ledger
              c: { tokens: 0, lines: 0, completed: false, chunksCompleted: 0 },
            },
          },
        },
      },
    } as never);

    const { users } = await AdminDashboardDAL.listUsers(0, 500, NOW);
    const row = await findRow(users, u);

    expect(row.filesTyped).toBe(2); // {a} ∪ {a,b} = {a,b}
    expect(row.tokensTyped).toBe(7);
  });

  it("sums only the last-30-day tokens from history", async () => {
    const u = uid();
    await insertUser({
      uid: u,
      name: "history-user",
      email: "h@x",
      addedAt: NOW,
    });

    await db.collection("code-history").insertOne({
      uid: u,
      entries: [
        {
          language: "py",
          codebase: "f",
          fileId: "1",
          chunksCompleted: 1,
          tokens: 100,
          lines: 5,
          accuracy: 90,
          seconds: 10,
          timestamp: NOW - 1000,
        },
        {
          language: "py",
          codebase: "f",
          fileId: "2",
          chunksCompleted: 1,
          tokens: 50,
          lines: 3,
          accuracy: 95,
          seconds: 8,
          timestamp: NOW - 5 * DAY_MS,
        },
        {
          language: "py",
          codebase: "f",
          fileId: "3",
          chunksCompleted: 1,
          tokens: 999,
          lines: 50,
          accuracy: 80,
          seconds: 60,
          timestamp: NOW - 40 * DAY_MS,
        },
      ],
    } as never);

    const { users } = await AdminDashboardDAL.listUsers(0, 500, NOW);
    const row = await findRow(users, u);

    expect(row.tokensTyped30d).toBe(150); // 100 + 50; the 40-day-old 999 is excluded
  });

  it("reports zeroes for a user with no code-progress or history", async () => {
    const u = uid();
    await insertUser({
      uid: u,
      name: "fresh-user",
      email: "f@x",
      addedAt: NOW,
    });

    const { users } = await AdminDashboardDAL.listUsers(0, 500, NOW);
    const row = await findRow(users, u);

    expect(row.filesTyped).toBe(0);
    expect(row.tokensTyped).toBe(0);
    expect(row.tokensTyped30d).toBe(0);
  });
});
