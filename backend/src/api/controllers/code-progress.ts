// SPDX-License-Identifier: AGPL-3.0-only
import {
  codeBundleBonusXp,
  CodeBundleClaim,
  CodeBundleCompleteRequest,
  codeBundleMemberBase,
  CodeCompleteRequest,
  CodeReconcileItem,
  CodeReconcileRequest,
  codeSkipPenalty,
  CodeXpBreakdown,
  isCodeFinishPartial,
  PartialCodeProgressDoc,
} from "@monkeytype/schemas/codebases";
import { mapRange } from "@monkeytype/util/numbers";
import * as CodeProgressDAL from "../../dal/code-progress";
import * as UserDAL from "../../dal/user";
import { getCachedConfiguration } from "../../init/configuration";
import { getConnection } from "../../init/redis";
import MonkeyError from "../../utils/error";
import { MonkeyResponse } from "../../utils/monkey-response";
import {
  CodeBundleCompleteResponse,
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
// load. The same holds for bundles.json: bundle membership is client-reported,
// not checked against the curated definition — loading both from the corpus
// dir is the future hardening. Until manifests are ingested backend-side, the
// abuse ceiling is bounded by (a) these per-file caps and (b) the per-user
// DAILY_CODE_XP_CAP below, which caps farming regardless of forged fileIds.
// This is the proportionate control for a self-scoped (profile-XP-only)
// integrity issue.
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

/**
 * Return a previously reserved (but not awarded) amount to the daily cap.
 * Best-effort: an unrefunded reservation only tightens today's cap, it never
 * over-awards.
 */
async function refundDailyCodeXp(uid: string, amount: number): Promise<void> {
  if (amount <= 0) return;
  const redis = getConnection();
  if (redis === null) return;
  try {
    const day = new Date().toISOString().slice(0, 10); // YYYY-MM-DD (UTC)
    await redis.decrby(`code-xp-daily:${uid}:${day}`, amount);
  } catch {
    // best-effort — see docstring
  }
}

/** `"<language>/<codebase>/<fileId>"` — the per-file XP-ledger key. */
function ledgerKey(language: string, codebase: string, fileId: string): string {
  return `${language}/${codebase}/${fileId}`;
}

/**
 * `"bundle:<language>/<codebase>/<bundleId>"` — the one-time bundle-bonus
 * ledger key, sharing `awarded[]` with the per-file keys. Collision with a file
 * key is impossible: request languages are constrained to CodeSlugSchema
 * (packages/schemas/codebases.ts), which admits no `:`, so no file key can
 * start with `bundle:`.
 */
function bundleLedgerKey(
  language: string,
  codebase: string,
  bundleId: string,
): string {
  return `bundle:${language}/${codebase}/${bundleId}`;
}

/**
 * Verify a bundle claim against server-held evidence: every claimed member
 * fileId must be `completed` in the stored progress doc OR already in the
 * per-file XP ledger (covers the save-debounce race where a file was credited
 * via /complete but the doc push hasn't landed yet). On success returns the
 * member base XP mass summed from the doc-present members' stored counts;
 * ledger-only members contribute 0 (their counts are unknown server-side).
 */
function evaluateBundleClaim(
  claim: CodeBundleClaim,
  codebases: NonNullable<PartialCodeProgressDoc["codebases"]>,
  awardedKeys: ReadonlySet<string>,
): { ok: true; memberBase: number } | { ok: false } {
  const files = codebases[`${claim.language}/${claim.codebase}`]?.files;
  const members: { tokens: number; lines: number }[] = [];
  for (const fileId of new Set(claim.memberFileIds)) {
    const file = files?.[fileId];
    if (file?.completed === true) {
      members.push({ tokens: file.tokens, lines: file.lines });
    } else if (
      !awardedKeys.has(ledgerKey(claim.language, claim.codebase, fileId))
    ) {
      return { ok: false };
    }
  }
  return { ok: true, memberBase: codeBundleMemberBase(members) };
}

/** The alreadyCredited response shape (a retype earns and deducts nothing). */
async function alreadyCreditedResponse(
  uid: string,
  context: string,
): Promise<CodeCompleteResponse> {
  const { streak } = await UserDAL.getPartialUser(uid, context, ["streak"]);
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
    status: "completed" as const,
    penalty: 0,
    netXp: 0,
    upgraded: false,
    priorPartialXp: 0,
  });
}

/**
 * Award profile XP for a finished file. XP = base × accuracy × file-streak ×
 * daily-streak (multipliers stack), where base scales with the work actually
 * typed; skipped content earns nothing and charges a flat penalty on top
 * (never multiplied), so the net can be negative — the profile total is
 * floored at 0.
 *
 * The finish STATUS is recomputed server-side from the reported counts
 * (isCodeFinishPartial), never trusted from the client:
 * - completed (≥ the typed-lines ratio): burns the once-per-file ledger slot,
 *   deducting any previously paid partial XP (the "upgrade retype" — lifetime
 *   payout converges to exactly the full award).
 * - skipped/partial (below the ratio): the completed ledger slot is NOT
 *   burnt; the net is accumulated in the partial ledger so a later full
 *   completion pays only the difference. The daily streak still advances —
 *   real practice happened.
 */
export async function completeFile(
  req: MonkeyRequest<undefined, CodeCompleteRequest>,
): Promise<CodeCompleteResponse> {
  const { uid } = req.ctx.decodedToken;
  const {
    language,
    codebase,
    fileId,
    tokens,
    lines,
    accuracy,
    fileStreak,
    skippedTokens,
    skippedLines,
  } = req.body;

  const safeTokens = Math.min(Math.max(0, tokens), MAX_TOKENS);
  const safeLines = Math.min(Math.max(0, lines), MAX_LINES);
  const safeStreak = Math.min(Math.max(1, fileStreak), MAX_FILE_STREAK);
  const acc = Math.min(Math.max(0, accuracy), 100);
  const safeSkippedTokens = Math.min(Math.max(0, skippedTokens), MAX_TOKENS);
  const safeSkippedLines = Math.min(Math.max(0, skippedLines), MAX_LINES);

  const partial = isCodeFinishPartial(safeLines, safeSkippedLines);
  const penalty = codeSkipPenalty(safeSkippedTokens, safeSkippedLines);
  const key = ledgerKey(language, codebase, fileId);

  // XP is awarded at most once per file. A retype (the file is already in the
  // ledger) earns no XP and does not advance the daily streak — the success
  // screen shows "already earned" instead of "+0 XP". The partial path checks
  // via a read first (its ledger write comes later); the race with a
  // concurrent completion is closed by recordPartialAward's awarded-$ne
  // filter, this read only keeps the streak from advancing on retypes.
  let credited: boolean;
  let priorPartialXp = 0;
  if (partial) {
    const awarded = (await CodeProgressDAL.getCodeProgress(uid))?.awarded ?? [];
    if (awarded.includes(key)) {
      return await alreadyCreditedResponse(uid, "code complete retype w/skips");
    }
  } else {
    ({ credited, priorPartialXp } =
      await CodeProgressDAL.tryCreditFileConsumingPartial(uid, key));
    if (!credited) {
      return await alreadyCreditedResponse(
        uid,
        "code complete already credited",
      );
    }
  }

  const base = Math.round(safeTokens + safeLines * 2);
  const accuracyMult = 0.5 + 0.5 * (acc / 100); // 0.5 .. 1.0
  // A partial finish breaks the file streak — enforced HERE from the
  // server-recomputed `partial`, not the (forgeable) client-reported streak,
  // mirroring why `partial` itself is recomputed. A legit client reports 1.
  const fileStreakMult = partial
    ? 1
    : 1 + Math.min((safeStreak - 1) * 0.1, 1.0); // 1.0 .. 2.0

  // Advance + read the daily-activity streak (shared with the rest of the
  // app). A zero-typed (skip-everything) finish is not practice — read the
  // streak without advancing it, closing a no-effort streak-upkeep path.
  const dailyStreak =
    safeLines > 0 || safeTokens > 0
      ? await UserDAL.updateStreak(uid, Date.now())
      : ((
          await UserDAL.getPartialUser(uid, "code complete zero typed", [
            "streak",
          ])
        ).streak?.length ?? 0);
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

  const earned = Math.max(
    0,
    Math.round(base * accuracyMult * fileStreakMult * dailyStreakMult),
  );
  // Penalty and prior-partial deduction are flat — multipliers apply to the
  // earned side only. Only a positive net reserves against the daily cap
  // (the cap tracks positive awards; a negative net bypasses it).
  const net = earned - penalty - priorPartialXp;
  let applied = net > 0 ? await reserveDailyCodeXp(uid, net) : net;

  if (partial) {
    if (applied < 0) {
      // Deduct FIRST and ledger only what actually landed: the profile floors
      // at 0, and recording a deduction the floor swallowed would later be
      // "refunded" on the upgrade — minting XP that was never taken.
      applied = await UserDAL.incrementXpClamped(uid, applied);
      const recorded = await CodeProgressDAL.recordPartialAward(
        uid,
        key,
        applied,
      );
      if (!recorded) {
        // A concurrent request fully credited the file first — return the
        // deduction we just took and report the retype.
        if (applied < 0) await UserDAL.incrementXpClamped(uid, -applied);
        return await alreadyCreditedResponse(uid, "code complete partial race");
      }
    } else {
      // Positive (or zero) net: ledger-first like the completed path, so a
      // crash between the two under-pays rather than double-pays.
      const recorded = await CodeProgressDAL.recordPartialAward(
        uid,
        key,
        applied,
      );
      if (!recorded) {
        if (applied > 0) await refundDailyCodeXp(uid, applied);
        return await alreadyCreditedResponse(uid, "code complete partial race");
      }
      await UserDAL.incrementXpClamped(uid, applied);
    }
  } else {
    await UserDAL.incrementXpClamped(uid, applied);
  }

  const breakdown: CodeXpBreakdown = {
    base,
    accuracyMult,
    fileStreakMult,
    dailyStreakMult,
  };

  return new MonkeyResponse("File completion recorded", {
    xpGained: Math.max(0, applied),
    breakdown,
    dailyStreak,
    alreadyCredited: false,
    status: partial ? ("skipped" as const) : ("completed" as const),
    penalty,
    netXp: applied,
    upgraded: !partial && priorPartialXp !== 0,
    priorPartialXp,
  });
}

/**
 * Award the once-only completion bonus for a curated bundle. The claim is
 * verified BEFORE anything is written: every claimed member file must be
 * completed per the stored progress doc or the XP ledger, else 403 (a failed
 * claim must not burn the one-time ledger slot). The bonus is a fixed share of
 * the members' stored typing mass — no accuracy/streak multipliers (those
 * already applied to each member file's own XP) and no daily-streak advance
 * (a milestone payout, not typing activity).
 */
export async function completeBundle(
  req: MonkeyRequest<undefined, CodeBundleCompleteRequest>,
): Promise<CodeBundleCompleteResponse> {
  const { uid } = req.ctx.decodedToken;
  const { language, codebase, bundleId } = req.body;

  const stored = await CodeProgressDAL.getCodeProgress(uid);
  const codebases = stored?.doc?.codebases ?? {};
  const awarded = new Set(stored?.awarded ?? []);

  const evaluated = evaluateBundleClaim(req.body, codebases, awarded);
  if (!evaluated.ok) {
    throw new MonkeyError(403, "Bundle is not fully completed");
  }

  // The once-ever bonus is all-or-nothing: reserve the FULL amount against the
  // daily cap BEFORE burning the one-time ledger slot. A capped (or zero-mass)
  // claim leaves the slot unburnt so it retries cleanly — tomorrow, or via the
  // login reconcile — instead of forfeiting the bonus forever.
  const bonusXp = codeBundleBonusXp(evaluated.memberBase);
  if (bonusXp <= 0) {
    return new MonkeyResponse("Bundle has no awardable mass", {
      xpGained: 0,
      bonusXp: 0,
      memberBase: evaluated.memberBase,
      alreadyCredited: false,
    });
  }
  const reserved = await reserveDailyCodeXp(uid, bonusXp);
  if (reserved < bonusXp) {
    await refundDailyCodeXp(uid, reserved);
    return new MonkeyResponse("Daily XP cap reached — bonus not awarded", {
      xpGained: 0,
      bonusXp,
      memberBase: evaluated.memberBase,
      alreadyCredited: false,
    });
  }

  // The bonus is awarded at most once per bundle; a re-claim earns nothing and
  // the client shows "already earned" instead of "+0 XP".
  const credited = await CodeProgressDAL.tryCreditFile(
    uid,
    bundleLedgerKey(language, codebase, bundleId),
  );
  if (!credited) {
    await refundDailyCodeXp(uid, reserved); // a concurrent claim won the slot
    return new MonkeyResponse("Bundle already credited", {
      xpGained: 0,
      bonusXp: 0,
      memberBase: 0,
      alreadyCredited: true,
    });
  }

  await UserDAL.incrementXp(uid, reserved);

  return new MonkeyResponse("Bundle completion recorded", {
    xpGained: reserved,
    bonusXp,
    memberBase: evaluated.memberBase,
    alreadyCredited: false,
  });
}

/**
 * Award profile XP for files completed while signed out, exactly once. Called on
 * login after the local progress has been merged + pushed. For each claimed file
 * that is genuinely `completed` in the persisted progress doc and not already in
 * the XP ledger, award XP (flat file-streak multiplier — historical work has no
 * trustworthy live streak), advance the daily streak ONCE for the whole batch,
 * and add the files to the ledger. Uncredited bundle claims are then verified
 * against the post-credit ledger + doc and their one-time bonuses awarded (no
 * streak advance for bundle-only batches). Idempotent across logins/devices/
 * storage resets: re-claiming a ledgered file or bundle awards nothing.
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

  // Deduct partial XP already paid for any of these files (partial-finished
  // while signed in, then fully retyped signed out) — else the full award here
  // would double-pay the partial portion.
  const priorPartials = await CodeProgressDAL.consumePartialAwards(uid, fresh);

  // Bundle pass, AFTER file crediting so files credited in this very request
  // count as completion evidence. Invalid or already-credited claims are
  // silently skipped — reconcile is best-effort, not an error surface.
  const creditedFileKeys = new Set([...already, ...fresh]);
  const bundleBonuses = new Map<string, number>();
  for (const claim of req.body.bundles) {
    const key = bundleLedgerKey(claim.language, claim.codebase, claim.bundleId);
    if (already.has(key) || bundleBonuses.has(key)) continue;
    const evaluated = evaluateBundleClaim(claim, codebases, creditedFileKeys);
    if (evaluated.ok) {
      bundleBonuses.set(key, codeBundleBonusXp(evaluated.memberBase));
    }
  }
  // Fund each bundle against the daily cap BEFORE burning its once-ever ledger
  // slot (all-or-nothing per bundle, like completeBundle): an unfunded or
  // zero-mass claim is left unburnt for a future reconcile instead of being
  // forfeited at a reduced amount.
  const fundedKeys: string[] = [];
  for (const [key, bonus] of bundleBonuses) {
    if (bonus <= 0) continue;
    const granted = await reserveDailyCodeXp(uid, bonus);
    if (granted < bonus) {
      await refundDailyCodeXp(uid, granted);
      continue;
    }
    fundedKeys.push(key);
  }
  const freshBundles =
    fundedKeys.length > 0
      ? await CodeProgressDAL.creditFilesBatch(uid, fundedKeys)
      : [];
  // Keys funded but lost to a concurrent reconcile: return their reservation.
  const freshBundleSet = new Set(freshBundles);
  for (const key of fundedKeys) {
    if (!freshBundleSet.has(key)) {
      await refundDailyCodeXp(uid, bundleBonuses.get(key) ?? 0);
    }
  }

  if (fresh.length === 0 && freshBundles.length === 0) {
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
      bundlesCredited: 0,
      bundleXpGained: 0,
    });
  }

  // One daily-streak advance for the whole batch — but only when file work was
  // credited. A bundle-only batch is a milestone payout, not typing activity,
  // so it reads the current streak without advancing it.
  let dailyStreak: number;
  let dailyStreakMult = 1;
  if (fresh.length > 0) {
    dailyStreak = await UserDAL.updateStreak(uid, Date.now());
    const xpStreak = (await getCachedConfiguration()).users.xp.streak;
    dailyStreakMult = xpStreak.enabled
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
  } else {
    const { streak } = await UserDAL.getPartialUser(
      uid,
      "code reconcile bundles only",
      ["streak"],
    );
    dailyStreak = streak?.length ?? 0;
  }

  let fileTotal = 0;
  for (const key of fresh) {
    const it = candidates.get(key);
    if (it === undefined) continue;
    const safeTokens = Math.min(Math.max(0, it.tokens), MAX_TOKENS);
    const safeLines = Math.min(Math.max(0, it.lines), MAX_LINES);
    const acc = Math.min(Math.max(0, it.accuracy), 100);
    const safeSkippedTokens = Math.min(
      Math.max(0, it.skippedTokens),
      MAX_TOKENS,
    );
    const safeSkippedLines = Math.min(Math.max(0, it.skippedLines), MAX_LINES);
    const base = Math.round(safeTokens + safeLines * 2);
    const accuracyMult = 0.5 + 0.5 * (acc / 100);
    // Same flat skip penalty as a live completion — a signed-out completion
    // with skips must not evade it via the reconcile path.
    const penalty = codeSkipPenalty(safeSkippedTokens, safeSkippedLines);
    // fileStreakMult = 1.0 — no live session streak for historical completions.
    const gross = Math.max(
      0,
      Math.round(base * accuracyMult * dailyStreakMult),
    );
    // Per-file floor at 0: reconcile is an award path and never deducts. A
    // NEGATIVE prior partial (a deduction that actually landed live) raises
    // the term above gross — that is the refund leg of the converge-to-full
    // invariant, not an error.
    fileTotal += Math.max(0, gross - penalty - (priorPartials.get(key) ?? 0));
  }

  // Bundle bonuses are flat (no multipliers), pre-clamped per bundle, and were
  // already reserved against the daily cap in the funding pass above.
  let bundleGranted = 0;
  for (const key of freshBundles) bundleGranted += bundleBonuses.get(key) ?? 0;

  const fileGranted = await reserveDailyCodeXp(uid, fileTotal);
  await UserDAL.incrementXp(uid, fileGranted + bundleGranted);

  return new MonkeyResponse("Files reconciled", {
    xpGained: fileGranted + bundleGranted,
    creditedCount: fresh.length,
    breakdown: { base: 0, accuracyMult: 1, fileStreakMult: 1, dailyStreakMult },
    dailyStreak,
    bundlesCredited: freshBundles.length,
    bundleXpGained: bundleGranted,
  });
}
