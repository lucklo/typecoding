// SPDX-License-Identifier: AGPL-3.0-only
import { describe, it, expect } from "vitest";
import { ObjectId } from "mongodb";
import * as CodeProgressDAL from "../../../src/dal/code-progress";

const uid = (): string => `user_${new ObjectId().toHexString()}`;

const ledger = async (forUid: string): Promise<string[]> =>
  (
    await CodeProgressDAL.__testing
      .getCollection()
      .findOne({ uid: forUid })
  )?.awarded ?? [];

describe("CodeProgressDal XP ledger", () => {
  describe("tryCreditFile", () => {
    it("credits a file once and refuses repeats", async () => {
      //GIVEN
      const u = uid();
      const key = "go/kubernetes/0001_main";

      //WHEN / THEN — first credit succeeds, ledger now holds the key
      await expect(CodeProgressDAL.tryCreditFile(u, key)).resolves.toBe(true);
      await expect(ledger(u)).resolves.toEqual([key]);

      //WHEN / THEN — second credit is a no-op (already credited)
      await expect(CodeProgressDAL.tryCreditFile(u, key)).resolves.toBe(false);
      await expect(ledger(u)).resolves.toEqual([key]);
    });

    it("credits distinct files independently", async () => {
      //GIVEN
      const u = uid();

      //WHEN
      await CodeProgressDAL.tryCreditFile(u, "go/k8s/a");
      await CodeProgressDAL.tryCreditFile(u, "go/k8s/b");

      //THEN
      await expect(ledger(u)).resolves.toEqual(
        expect.arrayContaining(["go/k8s/a", "go/k8s/b"]),
      );
    });
  });

  describe("creditFilesBatch", () => {
    it("returns only the newly-added keys", async () => {
      //GIVEN
      const u = uid();
      await CodeProgressDAL.tryCreditFile(u, "go/k8s/a");

      //WHEN — 'a' already credited, 'b'/'c' are new
      const fresh = await CodeProgressDAL.creditFilesBatch(u, [
        "go/k8s/a",
        "go/k8s/b",
        "go/k8s/c",
      ]);

      //THEN
      expect(fresh.sort()).toEqual(["go/k8s/b", "go/k8s/c"]);
      await expect(ledger(u)).resolves.toEqual(
        expect.arrayContaining(["go/k8s/a", "go/k8s/b", "go/k8s/c"]),
      );
    });

    it("dedups within the batch and is idempotent across calls", async () => {
      //GIVEN
      const u = uid();

      //WHEN — duplicate within the batch
      const first = await CodeProgressDAL.creditFilesBatch(u, [
        "go/k8s/a",
        "go/k8s/a",
        "go/k8s/b",
      ]);
      //THEN — each distinct key returned once
      expect(first.sort()).toEqual(["go/k8s/a", "go/k8s/b"]);

      //WHEN — re-crediting the same keys
      const second = await CodeProgressDAL.creditFilesBatch(u, [
        "go/k8s/a",
        "go/k8s/b",
      ]);
      //THEN — nothing newly added
      expect(second).toEqual([]);
      await expect(ledger(u)).resolves.toHaveLength(2);
    });

    it("returns [] for an empty batch", async () => {
      await expect(CodeProgressDAL.creditFilesBatch(uid(), [])).resolves.toEqual(
        [],
      );
    });
  });
});
