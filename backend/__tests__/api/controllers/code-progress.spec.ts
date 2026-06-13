// SPDX-License-Identifier: AGPL-3.0-only
import { describe, it, expect, beforeEach, vi } from "vitest";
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
            { language: "go", codebase: "kubernetes", fileId: "a", tokens: 50, lines: 10, accuracy: 90 },
            { language: "go", codebase: "kubernetes", fileId: "b", tokens: 50, lines: 10, accuracy: 90 },
            { language: "go", codebase: "kubernetes", fileId: "c", tokens: 50, lines: 10, accuracy: 90 },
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
            { language: "go", codebase: "kubernetes", fileId: "a", tokens: 50, lines: 10, accuracy: 90 },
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
  });
});
