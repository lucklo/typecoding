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
const tryCreditConsumingMock = vi.spyOn(
  CodeProgressDal,
  "tryCreditFileConsumingPartial",
);
const recordPartialAwardMock = vi.spyOn(CodeProgressDal, "recordPartialAward");
const consumePartialAwardsMock = vi.spyOn(
  CodeProgressDal,
  "consumePartialAwards",
);
const creditFilesBatchMock = vi.spyOn(CodeProgressDal, "creditFilesBatch");
const getCodeProgressMock = vi.spyOn(CodeProgressDal, "getCodeProgress");
const updateStreakMock = vi.spyOn(UserDal, "updateStreak");
const incrementXpMock = vi.spyOn(UserDal, "incrementXp");
const incrementXpClampedMock = vi.spyOn(UserDal, "incrementXpClamped");
const getPartialUserMock = vi.spyOn(UserDal, "getPartialUser");

describe("code-progress controller", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    updateStreakMock.mockResolvedValue(1);
    incrementXpMock.mockResolvedValue(undefined);
    // Default: the whole delta lands (profile far from the 0 floor).
    incrementXpClampedMock.mockImplementation(async (_uid, xp) => xp);
    creditFilesBatchMock.mockResolvedValue([]);
    consumePartialAwardsMock.mockResolvedValue(new Map());
    recordPartialAwardMock.mockResolvedValue(true);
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
      tryCreditConsumingMock.mockResolvedValue({
        credited: true,
        priorPartialXp: 0,
      });

      //WHEN
      const res = await mockApp
        .post("/code-progress/complete")
        .set("Authorization", `Bearer ${uid}`)
        .send(body)
        .expect(200);

      //THEN
      expect(res.body.data.alreadyCredited).toBe(false);
      expect(res.body.data.status).toBe("completed");
      expect(res.body.data.penalty).toBe(0);
      expect(res.body.data.xpGained).toBeGreaterThan(0);
      expect(res.body.data.netXp).toBe(res.body.data.xpGained);
      expect(tryCreditConsumingMock).toHaveBeenCalledWith(
        uid,
        "go/kubernetes/0001_main",
      );
      expect(incrementXpClampedMock).toHaveBeenCalledOnce();
      expect(updateStreakMock).toHaveBeenCalledOnce();
    });

    it("awards nothing when the file was already credited (retype)", async () => {
      //GIVEN the file is already in the ledger
      tryCreditConsumingMock.mockResolvedValue({
        credited: false,
        priorPartialXp: 0,
      });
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
      expect(incrementXpClampedMock).not.toHaveBeenCalled();
      expect(updateStreakMock).not.toHaveBeenCalled();
    });

    it("charges the skip penalty on a completion WITH skips (≥90% typed)", async () => {
      //GIVEN 20 typed lines vs 1 skipped (95% typed → still completed)
      tryCreditConsumingMock.mockResolvedValue({
        credited: true,
        priorPartialXp: 0,
      });

      //WHEN
      const res = await mockApp
        .post("/code-progress/complete")
        .set("Authorization", `Bearer ${uid}`)
        .send({ ...body, skippedTokens: 30, skippedLines: 1 })
        .expect(200);

      //THEN — completed status, flat penalty deducted from the earned XP
      const penalty = Math.round(0.5 * (30 + 2 * 1));
      const b = res.body.data.breakdown;
      const earned = Math.round(
        b.base * b.accuracyMult * b.fileStreakMult * b.dailyStreakMult,
      );
      expect(res.body.data.status).toBe("completed");
      expect(res.body.data.penalty).toBe(penalty);
      expect(res.body.data.netXp).toBe(earned - penalty);
      expect(recordPartialAwardMock).not.toHaveBeenCalled();
    });

    it("records a partial award for a sub-threshold (skipped) finish", async () => {
      //GIVEN 5 typed vs 20 skipped lines (20% typed → partial)
      getCodeProgressMock.mockResolvedValue({ awarded: [] } as any);

      //WHEN
      const res = await mockApp
        .post("/code-progress/complete")
        .set("Authorization", `Bearer ${uid}`)
        .send({
          ...body,
          lines: 5,
          skippedTokens: 200,
          skippedLines: 20,
        })
        .expect(200);

      //THEN — skipped status; earned-minus-penalty accumulated in the partial
      // ledger (NOT the completed ledger); the daily streak still advances.
      const penalty = Math.round(0.5 * (200 + 2 * 20));
      const b = res.body.data.breakdown;
      const earned = Math.round(
        b.base * b.accuracyMult * b.fileStreakMult * b.dailyStreakMult,
      );
      expect(res.body.data.status).toBe("skipped");
      expect(res.body.data.penalty).toBe(penalty);
      expect(res.body.data.netXp).toBe(earned - penalty);
      expect(res.body.data.alreadyCredited).toBe(false);
      expect(tryCreditConsumingMock).not.toHaveBeenCalled();
      expect(recordPartialAwardMock).toHaveBeenCalledWith(
        uid,
        "go/kubernetes/0001_main",
        earned - penalty,
      );
      expect(incrementXpClampedMock).toHaveBeenCalledWith(
        uid,
        earned - penalty,
      );
      expect(updateStreakMock).toHaveBeenCalledOnce();
    });

    it("goes net-negative when the penalty outweighs the earned XP", async () => {
      //GIVEN barely any typing and a huge skipped mass
      getCodeProgressMock.mockResolvedValue({ awarded: [] } as any);

      //WHEN
      const res = await mockApp
        .post("/code-progress/complete")
        .set("Authorization", `Bearer ${uid}`)
        .send({
          ...body,
          tokens: 1,
          lines: 1,
          skippedTokens: 500,
          skippedLines: 50,
        })
        .expect(200);

      //THEN — netXp negative, xpGained floored at 0, the negative applied
      // FIRST and the partial ledger records the applied amount.
      expect(res.body.data.status).toBe("skipped");
      expect(res.body.data.netXp).toBeLessThan(0);
      expect(res.body.data.xpGained).toBe(0);
      expect(incrementXpClampedMock).toHaveBeenCalledWith(
        uid,
        res.body.data.netXp,
      );
      expect(recordPartialAwardMock).toHaveBeenCalledWith(
        uid,
        "go/kubernetes/0001_main",
        res.body.data.netXp,
      );
    });

    it("ledgers only the deduction that actually landed (0-XP profile)", async () => {
      //GIVEN a profile already at the 0-XP floor: the deduction is swallowed
      getCodeProgressMock.mockResolvedValue({ awarded: [] } as any);
      incrementXpClampedMock.mockResolvedValue(0);

      //WHEN — a skip-heavy partial with a large penalty
      const res = await mockApp
        .post("/code-progress/complete")
        .set("Authorization", `Bearer ${uid}`)
        .send({
          ...body,
          tokens: 1,
          lines: 1,
          skippedTokens: 500,
          skippedLines: 50,
        })
        .expect(200);

      //THEN — the ledger records 0, not the phantom debt: a later upgrade
      // must not "refund" a deduction that never hit the profile (XP mint).
      expect(recordPartialAwardMock).toHaveBeenCalledWith(
        uid,
        "go/kubernetes/0001_main",
        0,
      );
      expect(res.body.data.netXp).toBe(0);
      expect(res.body.data.xpGained).toBe(0);
    });

    it("forces fileStreakMult to 1 on a partial finish (server-enforced)", async () => {
      //GIVEN a forged partial request claiming a 100-file streak
      getCodeProgressMock.mockResolvedValue({ awarded: [] } as any);

      //WHEN
      const res = await mockApp
        .post("/code-progress/complete")
        .set("Authorization", `Bearer ${uid}`)
        .send({
          ...body,
          lines: 5,
          fileStreak: 100,
          skippedTokens: 200,
          skippedLines: 20,
        })
        .expect(200);

      //THEN — the multiplier is recomputed from the server-decided partial
      expect(res.body.data.status).toBe("skipped");
      expect(res.body.data.breakdown.fileStreakMult).toBe(1);
    });

    it("does not advance the daily streak on a zero-typed skip-all finish", async () => {
      //GIVEN nothing typed at all — Ctrl+Enter through the whole file
      getCodeProgressMock.mockResolvedValue({ awarded: [] } as any);
      getPartialUserMock.mockResolvedValue({ streak: { length: 4 } } as any);

      //WHEN
      const res = await mockApp
        .post("/code-progress/complete")
        .set("Authorization", `Bearer ${uid}`)
        .send({
          ...body,
          tokens: 0,
          lines: 0,
          skippedTokens: 100,
          skippedLines: 20,
        })
        .expect(200);

      //THEN — not practice: streak read (4) but never advanced
      expect(res.body.data.status).toBe("skipped");
      expect(res.body.data.dailyStreak).toBe(4);
      expect(updateStreakMock).not.toHaveBeenCalled();
    });

    it("treats a partial finish of an already-completed file as a retype", async () => {
      //GIVEN the file is already fully credited
      getCodeProgressMock.mockResolvedValue({
        awarded: ["go/kubernetes/0001_main"],
      } as any);
      getPartialUserMock.mockResolvedValue({ streak: { length: 3 } } as any);

      //WHEN
      const res = await mockApp
        .post("/code-progress/complete")
        .set("Authorization", `Bearer ${uid}`)
        .send({ ...body, lines: 5, skippedTokens: 200, skippedLines: 20 })
        .expect(200);

      //THEN — nothing earned, nothing deducted, streak untouched
      expect(res.body.data.alreadyCredited).toBe(true);
      expect(res.body.data.netXp).toBe(0);
      expect(recordPartialAwardMock).not.toHaveBeenCalled();
      expect(incrementXpClampedMock).not.toHaveBeenCalled();
      expect(updateStreakMock).not.toHaveBeenCalled();
    });

    it("deducts previously paid partial XP on the upgrade completion", async () => {
      //GIVEN a prior partial award of 40 XP for this file
      tryCreditConsumingMock.mockResolvedValue({
        credited: true,
        priorPartialXp: 40,
      });

      //WHEN — a clean full completion
      const res = await mockApp
        .post("/code-progress/complete")
        .set("Authorization", `Bearer ${uid}`)
        .send(body)
        .expect(200);

      //THEN — lifetime payout converges to exactly the full award
      const b = res.body.data.breakdown;
      const earned = Math.round(
        b.base * b.accuracyMult * b.fileStreakMult * b.dailyStreakMult,
      );
      expect(res.body.data.status).toBe("completed");
      expect(res.body.data.upgraded).toBe(true);
      expect(res.body.data.priorPartialXp).toBe(40);
      expect(res.body.data.netXp).toBe(earned - 40);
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

    it("deducts previously paid partial XP from a reconciled completion", async () => {
      //GIVEN 'a' completed in stored progress with a 10-XP prior partial award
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
        awarded: [],
      } as any);
      creditFilesBatchMock.mockResolvedValue(["go/kubernetes/a"]);
      consumePartialAwardsMock.mockResolvedValue(
        new Map([["go/kubernetes/a", 10]]),
      );
      updateStreakMock.mockResolvedValue(1);

      const item = {
        language: "go",
        codebase: "kubernetes",
        fileId: "a",
        tokens: 50,
        lines: 10,
        accuracy: 100,
      };

      //WHEN
      const res = await mockApp
        .post("/code-progress/reconcile")
        .set("Authorization", `Bearer ${uid}`)
        .send({ items: [item] })
        .expect(200);

      //THEN — full XP minus the consumed partial (acc 100 → no accuracy loss)
      const gross = Math.round(
        (item.tokens + 2 * item.lines) *
          res.body.data.breakdown.dailyStreakMult,
      );
      expect(consumePartialAwardsMock).toHaveBeenCalledWith(uid, [
        "go/kubernetes/a",
      ]);
      expect(res.body.data.xpGained).toBe(gross - 10);
    });

    it("charges the skip penalty on reconciled completions-with-skips", async () => {
      //GIVEN a completed-with-skips file reconciled after signed-out play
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
        awarded: [],
      } as any);
      creditFilesBatchMock.mockResolvedValue(["go/kubernetes/a"]);
      updateStreakMock.mockResolvedValue(1);

      //WHEN — the item reports the completing run's skip counts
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
              accuracy: 100,
              skippedTokens: 20,
              skippedLines: 1,
            },
          ],
        })
        .expect(200);

      //THEN — same flat penalty as a live completion (no evasion via login)
      const gross = Math.round(
        (50 + 2 * 10) * res.body.data.breakdown.dailyStreakMult,
      );
      const penalty = Math.round(0.5 * (20 + 2 * 1));
      expect(res.body.data.xpGained).toBe(gross - penalty);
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
