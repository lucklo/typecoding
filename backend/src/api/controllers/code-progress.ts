// SPDX-License-Identifier: AGPL-3.0-only
import {
  CodeCompleteRequest,
  CodeReconcileItem,
  CodeReconcileRequest,
  CodeXpBreakdown,
  PartialCodeProgressDoc,
} from "@monkeytype/schemas/codebases";
import { mapRange } from "@monkeytype/util/numbers";
import * as CodeProgressDAL from "../../dal/code-progress";
import * as UserDAL from "../../dal/user";
import { getCachedConfiguration } from "../../init/configuration";
import { getConnection } from "../../init/redis";
import { MonkeyResponse } from "../../utils/monkey-response";
import {
  CodeCompleteResponse,
  CodeReconcileResponse,
  GetCodeProgressResponse,
} from "@monkeytype/contracts/code-progress";
import { MonkeyRequest } from "../types";

export async function getCodeProgress(
  req: MonkeyRequest,
): Promise<GetCodeProgressResponse> {
  const { uid } = req.ctx.decodedToken;
  const data = (await CodeProgressDAL.getCodeProgress(uid))?.doc ?? null;

  return new MonkeyResponse("Code progress retrieved", data);
}

export async function saveCodeProgress(
  req: MonkeyRequest<undefined, PartialCodeProgressDoc>,
): Promise<MonkeyResponse> {
  const { uid } = req.ctx.decodedToken;

  await CodeProgressDAL.saveCodeProgress(uid, req.body);

  return new MonkeyResponse("Code progress updated", null);
}

// Anti-abuse caps on the client-reported work. XP is server-computed, but the
// token/line/streak INPUTS are still client-reported. The request schema already
// bounds them (packages/schemas/codebases.ts); these mirror those bounds as a
// second clamp at the point of use.
//
// LIMITATION: we cannot yet validate `fileId` existence or recompute
// tokens/lines against an authoritative server-side codebase manifest, because
// the manifest (index.json) is a frontend static asset the backend does not
// load. Until manifests are ingested backend-side, the abuse ceiling is bounded
// by (a) these per-file caps and (b) the per-user DAILY_CODE_XP_CAP below, which
// caps farming regardless of forged fileIds. This is the proportionate control
// for a self-scoped (profile-XP-only) integrity issue.
const MAX_TOKENS = 20_000;
const MAX_LINES = 6_000;
const MAX_FILE_STREAK = 100;
const MAX_RECONCILE_ITEMS = 5000;

// Hard ceiling on code-derived XP a single user can earn per (UTC) day. Normal
// play stays well under this; it bounds any farming via forged completions.
const DAILY_CODE_XP_CAP = 100_000;

/**
 * Reserve up to `requested` code-XP against the user's daily cap and return how
 * much may actually be awarded (the rest is dropped). Uses a Redis daily counter
 * so it holds across requests and PM2 forks. Fails OPEN (awards the full amount)
 * when Redis is unavailable, so XP still works in environments without Redis.
 */
async function reserveDailyCodeXp(
  uid: string,
  requested: number,
): Promise<number> {
  if (requested <= 0) return 0;
  const redis = getConnection();
  if (redis === null) return requested;
  try {
    const day = new Date().toISOString().slice(0, 10); // YYYY-MM-DD (UTC)
    const key = `code-xp-daily:${uid}:${day}`;
    const newTotal = await redis.incrby(key, requested);
    if (newTotal === requested) {
      await redis.expire(key, 86_400 + 3_600); // ~25h, covers the whole day
    }
    if (newTotal <= DAILY_CODE_XP_CAP) return requested;
    const granted = Math.max(0, requested - (newTotal - DAILY_CODE_XP_CAP));
    // Return the un-granted portion so the counter reflects only awarded XP.
    if (requested - granted > 0) await redis.decrby(key, requested - granted);
    return granted;
  } catch {
    return requested;
  }
}

/** `"<language>/<codebase>/<fileId>"` — the per-file XP-ledger key. */
function ledgerKey(language: string, codebase: string, fileId: string): string {
  return `${language}/${codebase}/${fileId}`;
}

/**
 * Award profile XP for a completed file. XP = base × accuracy × file-streak ×
 * daily-streak (multipliers stack), where base scales with the work typed.
 * Advances the daily-activity streak (reusing the shared streak machinery) and
 * returns the gained XP + breakdown + new daily-streak length.
 */
export async function completeFile(
  req: MonkeyRequest<undefined, CodeCompleteRequest>,
): Promise<CodeCompleteResponse> {
  const { uid } = req.ctx.decodedToken;
  const { language, codebase, fileId, tokens, lines, accuracy, fileStreak } =
    req.body;

  // XP is awarded at most once per file. A retype (the file is already in the
  // ledger) earns no XP and does not advance the daily streak — the success
  // screen shows "already earned" instead of "+0 XP".
  const credited = await CodeProgressDAL.tryCreditFile(
    uid,
    ledgerKey(language, codebase, fileId),
  );
  if (!credited) {
    const { streak } = await UserDAL.getPartialUser(
      uid,
      "code complete already credited",
      ["streak"],
    );
    return new MonkeyResponse("File already credited", {
      xpGained: 0,
      breakdown: {
        base: 0,
        accuracyMult: 0,
        fileStreakMult: 0,
        dailyStreakMult: 0,
      },
      dailyStreak: streak?.length ?? 0,
      alreadyCredited: true,
    });
  }

  const safeTokens = Math.min(Math.max(0, tokens), MAX_TOKENS);
  const safeLines = Math.min(Math.max(0, lines), MAX_LINES);
  const safeStreak = Math.min(Math.max(1, fileStreak), MAX_FILE_STREAK);
  const acc = Math.min(Math.max(0, accuracy), 100);

  const base = Math.round(safeTokens + safeLines * 2);
  const accuracyMult = 0.5 + 0.5 * (acc / 100); // 0.5 .. 1.0
  const fileStreakMult = 1 + Math.min((safeStreak - 1) * 0.1, 1.0); // 1.0 .. 2.0

  // Advance + read the daily-activity streak (shared with the rest of the app).
  const dailyStreak = await UserDAL.updateStreak(uid, Date.now());
  const xpStreak = (await getCachedConfiguration()).users.xp.streak;
  const dailyStreakMult = xpStreak.enabled
    ? 1 +
      mapRange(
        dailyStreak,
        0,
        xpStreak.maxStreakDays,
        0,
        xpStreak.maxStreakMultiplier,
        true,
      )
    : 1;

  const computedXp = Math.max(
    0,
    Math.round(base * accuracyMult * fileStreakMult * dailyStreakMult),
  );
  const xpGained = await reserveDailyCodeXp(uid, computedXp);
  await UserDAL.incrementXp(uid, xpGained);

  const breakdown: CodeXpBreakdown = {
    base,
    accuracyMult,
    fileStreakMult,
    dailyStreakMult,
  };

  return new MonkeyResponse("File completion recorded", {
    xpGained,
    breakdown,
    dailyStreak,
    alreadyCredited: false,
  });
}

/**
 * Award profile XP for files completed while signed out, exactly once. Called on
 * login after the local progress has been merged + pushed. For each claimed file
 * that is genuinely `completed` in the persisted progress doc and not already in
 * the XP ledger, award XP (flat file-streak multiplier — historical work has no
 * trustworthy live streak), advance the daily streak ONCE for the whole batch,
 * and add the files to the ledger. Idempotent across logins/devices/storage
 * resets: re-claiming a ledgered file awards nothing.
 */
export async function reconcileFiles(
  req: MonkeyRequest<undefined, CodeReconcileRequest>,
): Promise<CodeReconcileResponse> {
  const { uid } = req.ctx.decodedToken;
  const stored = await CodeProgressDAL.getCodeProgress(uid);
  const codebases = stored?.doc?.codebases ?? {};
  const already = new Set(stored?.awarded ?? []);

  // Candidates: files actually completed in persisted progress, not yet
  // credited, deduped by key (anti-abuse — a forged/uncompleted fileId is
  // rejected here, and an inflated count is bounded by the caps below).
  const candidates = new Map<string, CodeReconcileItem>();
  for (const it of req.body.items.slice(0, MAX_RECONCILE_ITEMS)) {
    const key = ledgerKey(it.language, it.codebase, it.fileId);
    if (already.has(key) || candidates.has(key)) continue;
    const file = codebases[`${it.language}/${it.codebase}`]?.files?.[it.fileId];
    if (file?.completed === true) candidates.set(key, it);
  }

  // Reserve the keys atomically; award XP only for the ones we actually added
  // (guards against a concurrent reconcile crediting some between read & write).
  const fresh = await CodeProgressDAL.creditFilesBatch(uid, [
    ...candidates.keys(),
  ]);

  if (fresh.length === 0) {
    const { streak } = await UserDAL.getPartialUser(
      uid,
      "code reconcile nothing",
      ["streak"],
    );
    return new MonkeyResponse("Nothing to reconcile", {
      xpGained: 0,
      creditedCount: 0,
      breakdown: {
        base: 0,
        accuracyMult: 1,
        fileStreakMult: 1,
        dailyStreakMult: 1,
      },
      dailyStreak: streak?.length ?? 0,
    });
  }

  // One daily-streak advance for the whole batch.
  const dailyStreak = await UserDAL.updateStreak(uid, Date.now());
  const xpStreak = (await getCachedConfiguration()).users.xp.streak;
  const dailyStreakMult = xpStreak.enabled
    ? 1 +
      mapRange(
        dailyStreak,
        0,
        xpStreak.maxStreakDays,
        0,
        xpStreak.maxStreakMultiplier,
        true,
      )
    : 1;

  let total = 0;
  for (const key of fresh) {
    const it = candidates.get(key);
    if (it === undefined) continue;
    const safeTokens = Math.min(Math.max(0, it.tokens), MAX_TOKENS);
    const safeLines = Math.min(Math.max(0, it.lines), MAX_LINES);
    const acc = Math.min(Math.max(0, it.accuracy), 100);
    const base = Math.round(safeTokens + safeLines * 2);
    const accuracyMult = 0.5 + 0.5 * (acc / 100);
    // fileStreakMult = 1.0 — no live session streak for historical completions.
    total += Math.max(0, Math.round(base * accuracyMult * dailyStreakMult));
  }

  const granted = await reserveDailyCodeXp(uid, total);
  await UserDAL.incrementXp(uid, granted);

  return new MonkeyResponse("Files reconciled", {
    xpGained: granted,
    creditedCount: fresh.length,
    breakdown: { base: 0, accuracyMult: 1, fileStreakMult: 1, dailyStreakMult },
    dailyStreak,
  });
}
