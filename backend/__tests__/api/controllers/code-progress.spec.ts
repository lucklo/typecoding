// SPDX-License-Identifier: AGPL-3.0-only
import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  codeBundleBonusXp,
  codeBundleMemberBase,
} from "@monkeytype/schemas/codebases";
import { setup } from "../../__testData__/controller-test";
import * as CodeProgressDal from "../../../src/dal/code-progress";
import * as UserDal from "../../../src/dal/user";

const { mockApp, uid } = setup();

const tryCreditFileMock = vi.spyOn(CodeProgressDal, "tryCreditFile");
const creditFilesBatchMock = vi.spyOn(CodeProgressDal, "creditFilesBatch");
const getCodeProgressMock = vi.spyOn(CodeProgressDal, "getCodeProgress");
const updateStreakMock = vi.spyOn(UserDal, "updateStreak");
const incrementXpMock = vi.spyOn(UserDal, "incrementXp");
const getPartialUserMock = vi.spyOn(UserDal, "getPartialUser");

describe("code-progress controller", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    updateStreakMock.mockResolvedValue(1);
    incrementXpMock.mockResolvedValue(undefined);
    creditFilesBatchMock.mockResolvedValue([]);
    getPartialUserMock.mockResolvedValue({ streak: { length: 0 } } as any);
  });

  describe("POST /code-progress/complete", () => {
    const body = {
      language: "go",
      codebase: "kubernetes",
      fileId: "0001_main",
      tokens: 100,
      lines: 20,
      accuracy: 100,
      seconds: 30,
      fileStreak: 1,
    };

    it("awards XP the first time a file is completed", async () => {
      //GIVEN the file is not yet in the ledger
      tryCreditFileMock.mockResolvedValue(true);

      //WHEN
      const res = await mockApp
        .post("/code-progress/complete")
        .set("Authorization", `Bearer ${uid}`)
        .send(body)
        .expect(200);

      //THEN
      expect(res.body.data.alreadyCredited).toBe(false);
      expect(res.body.data.xpGained).toBeGreaterThan(0);
      expect(tryCreditFileMock).toHaveBeenCalledWith(
        uid,
        "go/kubernetes/0001_main",
      );
      expect(incrementXpMock).toHaveBeenCalledOnce();
      expect(updateStreakMock).toHaveBeenCalledOnce();
    });

    it("awards nothing when the file was already credited (retype)", async () => {
      //GIVEN the file is already in the ledger
      tryCreditFileMock.mockResolvedValue(false);
      getPartialUserMock.mockResolvedValue({ streak: { length: 5 } } as any);

      //WHEN
      const res = await mockApp
        .post("/code-progress/complete")
        .set("Authorization", `Bearer ${uid}`)
        .send(body)
        .expect(200);

      //THEN — no XP, no streak advance, screen can show "already earned"
      expect(res.body.data.alreadyCredited).toBe(true);
      expect(res.body.data.xpGained).toBe(0);
      expect(res.body.data.dailyStreak).toBe(5);
      expect(incrementXpMock).not.toHaveBeenCalled();
      expect(updateStreakMock).not.toHaveBeenCalled();
    });
  });

  describe("POST /code-progress/complete-bundle", () => {
    const body = {
      language: "go",
      codebase: "gin",
      bundleId: "routing-core",
      memberFileIds: ["a", "b"],
    };
    // Both members completed in the stored doc, with stored typing mass.
    const storedProgress = {
      doc: {
        codebases: {
          "go/gin": {
            language: "go",
            codebase: "gin",
            files: {
              a: { completed: true, tokens: 100, lines: 20 },
              b: { completed: true, tokens: 50, lines: 10 },
            },
          },
        },
      },
      awarded: [],
    } as any;

    it("awards the one-time bonus when every member is completed", async () => {
      //GIVEN every claimed member is completed and the bundle is uncredited
      getCodeProgressMock.mockResolvedValue(storedProgress);
      tryCreditFileMock.mockResolvedValue(true);

      //WHEN
      const res = await mockApp
        .post("/code-progress/complete-bundle")
        .set("Authorization", `Bearer ${uid}`)
        .send(body)
        .expect(200);

      //THEN — bonus = fixed share of the members' stored typing mass
      const memberBase = codeBundleMemberBase([
        { tokens: 100, lines: 20 },
        { tokens: 50, lines: 10 },
      ]);
      expect(res.body.data.alreadyCredited).toBe(false);
      expect(res.body.data.memberBase).toBe(memberBase);
      expect(res.body.data.bonusXp).toBe(codeBundleBonusXp(memberBase));
      expect(res.body.data.xpGained).toBe(codeBundleBonusXp(memberBase));
      expect(tryCreditFileMock).toHaveBeenCalledWith(
        uid,
        "bundle:go/gin/routing-core",
      );
      expect(incrementXpMock).toHaveBeenCalledOnce();
      // a milestone payout, not typing activity — no daily-streak advance
      expect(updateStreakMock).not.toHaveBeenCalled();
    });

    it("rejects with 403 when a member file is not completed", async () => {
      //GIVEN member 'b' is neither completed in the doc nor in the ledger
      getCodeProgressMock.mockResolvedValue({
        doc: {
          codebases: {
            "go/gin": {
              language: "go",
              codebase: "gin",
              files: { a: { completed: true, tokens: 100, lines: 20 } },
            },
          },
        },
        awarded: [],
      } as any);

      //WHEN
      const res = await mockApp
        .post("/code-progress/complete-bundle")
        .set("Authorization", `Bearer ${uid}`)
        .send(body)
        .expect(403);

      //THEN — rejected BEFORE the one-time ledger slot is burned
      expect(res.body.message).toEqual("Bundle is not fully completed");
      expect(tryCreditFileMock).not.toHaveBeenCalled();
      expect(incrementXpMock).not.toHaveBeenCalled();
    });

    it("awards nothing when the bundle was already credited", async () => {
      //GIVEN the bundle key is already in the ledger
      getCodeProgressMock.mockResolvedValue(storedProgress);
      tryCreditFileMock.mockResolvedValue(false);

      //WHEN
      const res = await mockApp
        .post("/code-progress/complete-bundle")
        .set("Authorization", `Bearer ${uid}`)
        .send(body)
        .expect(200);

      //THEN
      expect(res.body.data.alreadyCredited).toBe(true);
      expect(res.body.data.xpGained).toBe(0);
      expect(res.body.data.bonusXp).toBe(0);
      expect(res.body.data.memberBase).toBe(0);
      expect(incrementXpMock).not.toHaveBeenCalled();
    });

    it("accepts a member present only in the XP ledger", async () => {
      //GIVEN 'b' is absent from the doc (its push is still debounced) but was
      //already XP-credited via /complete — the ledger is completion evidence
      getCodeProgressMock.mockResolvedValue({
        doc: {
          codebases: {
            "go/gin": {
              language: "go",
              codebase: "gin",
              files: { a: { completed: true, tokens: 100, lines: 20 } },
            },
          },
        },
        awarded: ["go/gin/b"],
      } as any);
      tryCreditFileMock.mockResolvedValue(true);

      //WHEN
      const res = await mockApp
        .post("/code-progress/complete-bundle")
        .set("Authorization", `Bearer ${uid}`)
        .send(body)
        .expect(200);

      //THEN — ledger-only 'b' contributes 0 to the base (counts unknown)
      const memberBase = codeBundleMemberBase([{ tokens: 100, lines: 20 }]);
      expect(res.body.data.alreadyCredited).toBe(false);
      expect(res.body.data.memberBase).toBe(memberBase);
      expect(res.body.data.xpGained).toBe(codeBundleBonusXp(memberBase));
      expect(incrementXpMock).toHaveBeenCalledOnce();
    });

    it("rejects a language that could forge a bundle ledger key", async () => {
      //WHEN the language carries the bundle: prefix (CodeSlugSchema bans `:`)
      await mockApp
        .post("/code-progress/complete-bundle")
        .set("Authorization", `Bearer ${uid}`)
        .send({ ...body, language: "bundle:go" })
        .expect(422);

      //THEN — schema validation rejected it before any ledger write
      expect(tryCreditFileMock).not.toHaveBeenCalled();
      expect(incrementXpMock).not.toHaveBeenCalled();
    });
  });

  describe("POST /code-progress/reconcile", () => {
    it("credits only files completed in stored progress and not already in the ledger", async () => {
      //GIVEN stored progress has 'a' completed, 'b' not completed; ledger empty
      getCodeProgressMock.mockResolvedValue({
        doc: {
          codebases: {
            "go/kubernetes": {
              language: "go",
              codebase: "kubernetes",
              files: {
                a: { completed: true },
                b: { completed: false },
              },
            },
          },
        },
        awarded: [],
      } as any);
      // only 'a' is a valid candidate; the DAL reports it as newly credited
      creditFilesBatchMock.mockResolvedValue(["go/kubernetes/a"]);
      updateStreakMock.mockResolvedValue(2);

      //WHEN — claim a (valid), b (not completed), c (absent from progress)
      const res = await mockApp
        .post("/code-progress/reconcile")
        .set("Authorization", `Bearer ${uid}`)
        .send({
          items: [
            {
              language: "go",
              codebase: "kubernetes",
              fileId: "a",
              tokens: 50,
              lines: 10,
              accuracy: 90,
            },
            {
              language: "go",
              codebase: "kubernetes",
              fileId: "b",
              tokens: 50,
              lines: 10,
              accuracy: 90,
            },
            {
              language: "go",
              codebase: "kubernetes",
              fileId: "c",
              tokens: 50,
              lines: 10,
              accuracy: 90,
            },
          ],
        })
        .expect(200);

      //THEN — only 'a' reserved + credited
      expect(creditFilesBatchMock).toHaveBeenCalledWith(uid, [
        "go/kubernetes/a",
      ]);
      expect(res.body.data.creditedCount).toBe(1);
      expect(res.body.data.xpGained).toBeGreaterThan(0);
      expect(incrementXpMock).toHaveBeenCalledOnce();
    });

    it("awards nothing and skips the streak when all files are already credited", async () => {
      //GIVEN 'a' is completed but already in the ledger
      getCodeProgressMock.mockResolvedValue({
        doc: {
          codebases: {
            "go/kubernetes": {
              language: "go",
              codebase: "kubernetes",
              files: { a: { completed: true } },
            },
          },
        },
        awarded: ["go/kubernetes/a"],
      } as any);
      getPartialUserMock.mockResolvedValue({ streak: { length: 7 } } as any);

      //WHEN
      const res = await mockApp
        .post("/code-progress/reconcile")
        .set("Authorization", `Bearer ${uid}`)
        .send({
          items: [
            {
              language: "go",
              codebase: "kubernetes",
              fileId: "a",
              tokens: 50,
              lines: 10,
              accuracy: 90,
            },
          ],
        })
        .expect(200);

      //THEN
      expect(res.body.data.xpGained).toBe(0);
      expect(res.body.data.creditedCount).toBe(0);
      expect(res.body.data.dailyStreak).toBe(7);
      expect(incrementXpMock).not.toHaveBeenCalled();
      expect(updateStreakMock).not.toHaveBeenCalled();
    });

    it("credits files and bundles in one batch", async () => {
      //GIVEN 'a' and 'b' completed in stored progress, nothing credited yet
      getCodeProgressMock.mockResolvedValue({
        doc: {
          codebases: {
            "go/gin": {
              language: "go",
              codebase: "gin",
              files: {
                a: { completed: true, tokens: 50, lines: 10 },
                b: { completed: true, tokens: 30, lines: 5 },
              },
            },
          },
        },
        awarded: ["go/gin/b"],
      } as any);
      // file pass reserves 'a'; bundle pass reserves the bundle key
      creditFilesBatchMock
        .mockResolvedValueOnce(["go/gin/a"])
        .mockResolvedValueOnce(["bundle:go/gin/starter"]);
      updateStreakMock.mockResolvedValue(2);

      //WHEN
      const res = await mockApp
        .post("/code-progress/reconcile")
        .set("Authorization", `Bearer ${uid}`)
        .send({
          items: [
            {
              language: "go",
              codebase: "gin",
              fileId: "a",
              tokens: 50,
              lines: 10,
              accuracy: 90,
            },
          ],
          bundles: [
            {
              language: "go",
              codebase: "gin",
              bundleId: "starter",
              memberFileIds: ["a", "b"],
            },
          ],
        })
        .expect(200);

      //THEN — one XP increment covering file XP + the flat bundle bonus
      const bundleXp = codeBundleBonusXp(
        codeBundleMemberBase([
          { tokens: 50, lines: 10 },
          { tokens: 30, lines: 5 },
        ]),
      );
      expect(creditFilesBatchMock).toHaveBeenNthCalledWith(1, uid, [
        "go/gin/a",
      ]);
      expect(creditFilesBatchMock).toHaveBeenNthCalledWith(2, uid, [
        "bundle:go/gin/starter",
      ]);
      expect(res.body.data.creditedCount).toBe(1);
      expect(res.body.data.bundlesCredited).toBe(1);
      expect(res.body.data.bundleXpGained).toBe(bundleXp);
      expect(res.body.data.xpGained).toBeGreaterThan(bundleXp);
      expect(updateStreakMock).toHaveBeenCalledOnce();
      expect(incrementXpMock).toHaveBeenCalledOnce();
      expect(incrementXpMock).toHaveBeenCalledWith(uid, res.body.data.xpGained);
    });

    it("credits a bundle without advancing the streak when no files are fresh", async () => {
      //GIVEN both members completed + already file-credited; bundle uncredited
      getCodeProgressMock.mockResolvedValue({
        doc: {
          codebases: {
            "go/gin": {
              language: "go",
              codebase: "gin",
              files: {
                a: { completed: true, tokens: 50, lines: 10 },
                b: { completed: true, tokens: 30, lines: 5 },
              },
            },
          },
        },
        awarded: ["go/gin/a", "go/gin/b"],
      } as any);
      creditFilesBatchMock
        .mockResolvedValueOnce([]) // file pass: nothing fresh
        .mockResolvedValueOnce(["bundle:go/gin/starter"]);
      getPartialUserMock.mockResolvedValue({ streak: { length: 3 } } as any);

      //WHEN
      const res = await mockApp
        .post("/code-progress/reconcile")
        .set("Authorization", `Bearer ${uid}`)
        .send({
          items: [],
          bundles: [
            {
              language: "go",
              codebase: "gin",
              bundleId: "starter",
              memberFileIds: ["a", "b"],
            },
          ],
        })
        .expect(200);

      //THEN — bundle bonus paid; streak read but NOT advanced
      const bundleXp = codeBundleBonusXp(
        codeBundleMemberBase([
          { tokens: 50, lines: 10 },
          { tokens: 30, lines: 5 },
        ]),
      );
      expect(res.body.data.xpGained).toBe(bundleXp);
      expect(res.body.data.bundleXpGained).toBe(bundleXp);
      expect(res.body.data.bundlesCredited).toBe(1);
      expect(res.body.data.creditedCount).toBe(0);
      expect(res.body.data.dailyStreak).toBe(3);
      expect(updateStreakMock).not.toHaveBeenCalled();
      expect(incrementXpMock).toHaveBeenCalledWith(uid, bundleXp);
    });

    it("silently skips an invalid bundle claim", async () => {
      //GIVEN member 'b' is neither completed in the doc nor in the ledger
      getCodeProgressMock.mockResolvedValue({
        doc: {
          codebases: {
            "go/gin": {
              language: "go",
              codebase: "gin",
              files: {
                a: { completed: true, tokens: 50, lines: 10 },
                b: { completed: false, tokens: 0, lines: 0 },
              },
            },
          },
        },
        awarded: ["go/gin/a"],
      } as any);
      creditFilesBatchMock.mockResolvedValue([]);
      getPartialUserMock.mockResolvedValue({ streak: { length: 2 } } as any);

      //WHEN
      const res = await mockApp
        .post("/code-progress/reconcile")
        .set("Authorization", `Bearer ${uid}`)
        .send({
          items: [],
          bundles: [
            {
              language: "go",
              codebase: "gin",
              bundleId: "starter",
              memberFileIds: ["a", "b"],
            },
          ],
        })
        .expect(200);

      //THEN — nothing credited, no error; the bundle claim never hit the ledger
      expect(res.body.data.xpGained).toBe(0);
      expect(res.body.data.bundlesCredited).toBe(0);
      expect(res.body.data.bundleXpGained).toBe(0);
      expect(res.body.data.dailyStreak).toBe(2);
      expect(creditFilesBatchMock).toHaveBeenCalledOnce();
      expect(incrementXpMock).not.toHaveBeenCalled();
      expect(updateStreakMock).not.toHaveBeenCalled();
    });
  });
});
