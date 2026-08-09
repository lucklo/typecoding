// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Backend sync for code-typing progress + queue. localStorage is the local-
 * first source of truth; this layer pushes a debounced full snapshot to the
 * server and, on login, merges the server document back in (monotonic for
 * progress, union for queues) so multiple devices converge.
 */
import { debounce } from "throttle-debounce";
import {
  CodeProgressDoc,
  PartialCodeProgressDoc,
  CodebaseProgress,
  CodebaseHistoryEntry,
  CodeBundleClaim,
  CodeBundleCompleteResponseData,
  CodeCompleteRequest,
  CodeCompleteResponseData,
  CodeReconcileItem,
  CodeReconcileResponseData,
  hasFileActivity,
  MAX_BUNDLE_MEMBER_FILES,
} from "@monkeytype/schemas/codebases";
import Ape from "../../ape";
import { getBundles, getManifest } from "../../controllers/codebase-controller";
import { adoptServerActiveBundles } from "../../states/code-bundle";
import {
  hasStoredProject,
  project,
  setProject,
} from "../../states/code-project";
import { notifyServerProgressMerged } from "../../states/code-sync";
import { isAuthenticated } from "../../states/core";
import { showErrorNotification } from "../../states/notifications";
import { projectKey, readActiveBundles } from "./active-bundle";
import { buildIsTestById, computeBundleProgress } from "./bundle-progress";
import { CODE_PROJECTS } from "./projects";
import {
  readProgress,
  findResumeProject,
  mergeServerProgress,
  mergeServerHistory,
  getAllProgress,
  getHistory,
} from "./progress";
import { getQueue, writeQueue } from "./queue";

/**
 * Whether a codebase has any real progress (vs a zeroed placeholder). Reading
 * an untouched codebase returns an all-zero `emptyProgress`; syncing those would
 * push a doc carrying an entry for EVERY catalogued codebase, bloating the
 * server doc and flooding the profile with empty 0/0 cards. Exported for the
 * trainer's first-open bundle auto-select (only fresh projects auto-select).
 */
export function hasProgress(p: CodebaseProgress): boolean {
  return (
    p.typedTokens > 0 ||
    p.typedLines > 0 ||
    Object.values(p.files).some(
      (f) =>
        f.completed ||
        // A skip-heavy file can be finished with zero credited work — it must
        // still sync (its skipped flag gates re-serving on other devices).
        f.skipped === true ||
        // hasFileActivity also covers a file whose only evidence is time on the
        // clock or a resume cursor. Without it a codebase where the user only
        // ever typed part of a chunk never reaches the server, and "log in
        // elsewhere and resume" fails for exactly the sessions that need it.
        hasFileActivity(f),
    )
  );
}

/**
 * Assemble the sync document from localStorage. Only codebases the user has
 * actually touched (or has a non-empty queue for) are included — never a zeroed
 * placeholder for every catalogued project.
 */
function buildLocalDoc(): CodeProgressDoc {
  const codebases: Record<string, CodebaseProgress> = {};
  const queues: Record<string, string[]> = {};
  for (const p of CODE_PROJECTS) {
    const key = projectKey(p.language, p.codebase);
    const progress = readProgress(p.language, p.codebase);
    const queue = getQueue(p.language, p.codebase).fileIds;
    if (hasProgress(progress)) codebases[key] = progress;
    if (queue.length > 0) queues[key] = queue;
  }
  const doc: CodeProgressDoc = {
    codebases,
    queues,
    // The project this device is in, so a fresh device has something to land on
    // before it has any per-file recency of its own.
    lastProject: { ...project() },
    updatedAt: Date.now(),
  };
  // Only carry the active-bundle map when non-empty (same bloat-avoidance as
  // queues: users who never touched bundles don't push an empty record).
  const activeBundles = readActiveBundles();
  if (Object.keys(activeBundles).length > 0) doc.activeBundles = activeBundles;
  return doc;
}

async function pushDoc(doc: PartialCodeProgressDoc): Promise<void> {
  const res = await Ape.codeProgress.save({ body: doc });
  if (res.status !== 200) {
    showErrorNotification("Failed to sync code progress", { response: res });
  }
}

const debouncedPush = debounce(1500, () => {
  if (!isAuthenticated()) return;
  void pushDoc(buildLocalDoc());
});

/** Schedule a debounced push of the local snapshot to the server. */
export function queueCodeProgressSync(): void {
  debouncedPush();
}

/**
 * Push the local snapshot NOW, bypassing the debounce. Used before a bundle
 * claim: /complete-bundle validates every member against the SERVER-side doc,
 * so the just-finished file must land there first or the claim 403s (and a
 * ledger-only member would contribute 0 mass, permanently shrinking the
 * one-time bonus). Resolves when the push completes; no-op when signed out.
 */
export async function flushCodeProgressSync(): Promise<void> {
  if (!isAuthenticated()) return;
  await pushDoc(buildLocalDoc());
}

/**
 * Award XP for a completed file (server-authoritative: XP + daily streak are
 * persisted to the profile). Returns the award data, or null when not signed in
 * or the request fails — the success screen then shows a local estimate without
 * persisting. Never throws.
 */
export async function awardCompletion(
  req: CodeCompleteRequest,
): Promise<CodeCompleteResponseData | null> {
  if (!isAuthenticated()) return null;
  try {
    const res = await Ape.codeProgress.complete({ body: req });
    if (res.status !== 200) return null;
    return res.body.data;
  } catch {
    return null;
  }
}

/**
 * Claim the one-time completion bonus for a bundle (server-authoritative and
 * idempotent — a re-claim returns alreadyCredited with 0 XP). Returns the award
 * data, or null when not signed in or the request fails — the success screen
 * then keeps its local estimate without persisting. Never throws.
 */
export async function awardBundleCompletion(
  claim: CodeBundleClaim,
): Promise<CodeBundleCompleteResponseData | null> {
  if (!isAuthenticated()) return null;
  try {
    const res = await Ape.codeProgress.completeBundle({ body: claim });
    if (res.status !== 200) return null;
    return res.body.data;
  } catch {
    return null;
  }
}

function mergeServerDoc(server: PartialCodeProgressDoc): void {
  const serverCodebases = server.codebases ?? {};
  const serverQueues = server.queues ?? {};
  if (server.activeBundles !== undefined) {
    adoptServerActiveBundles(server.activeBundles);
  }
  // Captured BEFORE the merge writes any of it to localStorage: "did this
  // device know anything on its own?" (see adoptResumeProject).
  const hadLocalProgress = getAllProgress().some(hasProgress);
  for (const p of CODE_PROJECTS) {
    const key = projectKey(p.language, p.codebase);

    const sp = serverCodebases[key];
    // Skip zeroed placeholder entries left in older server docs — merging them
    // would persist an empty entry to localStorage (mergeServerProgress writes),
    // re-polluting the very list this filtering removes.
    if (sp !== undefined && hasProgress(sp)) {
      mergeServerProgress(p.language, p.codebase, sp);
    }

    const sq = serverQueues[key];
    if (sq !== undefined) {
      // Union: keep local order, append server-only ids, drop completed.
      const local = getQueue(p.language, p.codebase);
      const merged = [...local.fileIds];
      for (const id of sq) if (!merged.includes(id)) merged.push(id);
      const prog = readProgress(p.language, p.codebase);
      writeQueue({
        language: p.language,
        codebase: p.codebase,
        fileIds: merged.filter((id) => prog.files[id]?.completed !== true),
      });
    }
  }

  adoptResumeProject(hadLocalProgress, server.lastProject);
  // Consumers (the trainer's file pick) re-read the merged localStorage.
  notifyServerProgressMerged();
}

/**
 * On a device that has never had a project picked in it AND knew no progress of
 * its own — a fresh browser, a cleared cache, a second machine — switch to the
 * project holding the work the user was actually in the middle of. Without this
 * the login half of "always resume my in-progress file" is unfixable: the
 * merged progress is right there in storage, but on a codebase nobody looks at.
 *
 * Prefers the most recently typed unfinished file over the pushed
 * `lastProject`, which is only a fallback for accounts whose progress predates
 * per-file recency. Both guards matter: a user who has been typing here must
 * never be yanked to whatever their other device last opened.
 */
function adoptResumeProject(
  hadLocalProgress: boolean,
  serverLastProject: CodeProgressDoc["lastProject"],
): void {
  if (hadLocalProgress || hasStoredProject()) return;
  const target = findResumeProject(getAllProgress()) ?? serverLastProject;
  if (target === undefined) return;
  // Guard against a decommissioned codebase in an old doc — selecting one would
  // 404 the manifest fetch and dead-end the loader.
  const known = CODE_PROJECTS.some(
    (p) => p.language === target.language && p.codebase === target.codebase,
  );
  if (!known) return;
  const current = project();
  if (
    target.language === current.language &&
    target.codebase === current.codebase
  ) {
    return;
  }
  setProject({ language: target.language, codebase: target.codebase });
}

/**
 * Best-effort: persist completed-run history entries to the server. Never
 * throws and never blocks typing — a sync failure is silently ignored (the
 * entries remain in localStorage and reconcile on the next login).
 */
export function pushHistory(entries: CodebaseHistoryEntry[]): void {
  if (!isAuthenticated() || entries.length === 0) return;
  void Ape.codeHistory.append({ body: { entries } }).catch(() => {
    // ignore — local history is the source of truth, server is a mirror
  });
}

/**
 * On login: fetch server history and merge it into localStorage (deduped,
 * capped). Never throws — a sync failure must not block login.
 */
export async function loadCodeHistoryFromServer(): Promise<void> {
  if (!isAuthenticated()) return;
  try {
    const res = await Ape.codeHistory.get();
    if (res.status !== 200) return;
    const server = res.body.data;
    if (server !== null && server !== undefined) {
      mergeServerHistory(server);
    }
  } catch (e) {
    console.error("Failed to load code history from server", e);
  }
}

/** Best (highest) accuracy recorded locally for a file, or 100 if none. */
function bestAccuracyFor(
  language: string,
  codebase: string,
  fileId: string,
): number {
  let best: number | undefined;
  for (const e of getHistory()) {
    if (
      e.language === language &&
      e.codebase === codebase &&
      e.fileId === fileId
    ) {
      best = best === undefined ? e.accuracy : Math.max(best, e.accuracy);
    }
  }
  return best ?? 100;
}

/**
 * Skip counts of the most recent COMPLETING run recorded locally for a file
 * (partial runs are ignored — reconcile only claims completed files), so the
 * server can charge the same flat skip penalty a live completion pays. Zero
 * for clean runs and for pre-skip history entries.
 */
function lastSkipCountsFor(
  language: string,
  codebase: string,
  fileId: string,
): { skippedTokens: number; skippedLines: number } {
  let last: { skippedTokens: number; skippedLines: number } | undefined;
  for (const e of getHistory()) {
    if (
      e.language === language &&
      e.codebase === codebase &&
      e.fileId === fileId &&
      e.status !== "skipped"
    ) {
      // history is timestamp-sorted; keep overwriting to end on the latest
      last = {
        skippedTokens: e.skippedTokens ?? 0,
        skippedLines: e.skippedLines ?? 0,
      };
    }
  }
  return last ?? { skippedTokens: 0, skippedLines: 0 };
}

/** Schema cap on bundle claims per reconcile request. */
const MAX_RECONCILE_BUNDLES = 100;

/**
 * Bundle claims for a reconcile batch: every completed-but-possibly-uncredited
 * bundle across the touched codebases, each with its non-test member fileIds
 * (what the server verifies against the progress doc / XP ledger). Bundle
 * definitions come from the served assets; best-effort — a codebase whose
 * manifest fails to load contributes no claims (getBundles itself never throws).
 */
async function buildBundleClaims(
  touched: CodebaseProgress[],
): Promise<CodeBundleClaim[]> {
  const claims: CodeBundleClaim[] = [];
  for (const p of touched) {
    try {
      const bundles = await getBundles(p.language, p.codebase);
      if (bundles.length === 0) continue;
      const isTestById = buildIsTestById(
        await getManifest(p.language, p.codebase),
      );
      for (const bundle of bundles) {
        if (!computeBundleProgress(bundle, p, isTestById).completed) continue;
        const memberFileIds = bundle.members
          .filter(
            (m) =>
              isTestById.has(m.fileId) &&
              (m.isTest ?? isTestById.get(m.fileId)) !== true,
          )
          .map((m) => m.fileId);
        if (
          memberFileIds.length === 0 ||
          memberFileIds.length > MAX_BUNDLE_MEMBER_FILES
        ) {
          continue;
        }
        claims.push({
          language: p.language,
          codebase: p.codebase,
          bundleId: bundle.id,
          memberFileIds,
        });
      }
    } catch {
      // skip codebases whose served assets can't load right now
    }
  }
  return claims.slice(0, MAX_RECONCILE_BUNDLES);
}

/**
 * On login: ask the server to award XP for files completed while signed out.
 * Sends every locally-completed file plus every completed bundle; the server
 * awards XP exactly once per file/bundle (skipping any already in its ledger)
 * and validates each against the persisted progress doc, so this must run AFTER
 * loadCodeProgressFromServer has pushed the merged progress. Returns the award
 * (for the caller to animate the XP bar), or null when not signed in / nothing
 * to do / on failure. Never throws.
 */
export async function reconcileXp(): Promise<CodeReconcileResponseData | null> {
  if (!isAuthenticated()) return null;
  const touched = getAllProgress();
  const items: CodeReconcileItem[] = [];
  for (const p of touched) {
    for (const [fileId, f] of Object.entries(p.files)) {
      if (!f.completed) continue;
      items.push({
        language: p.language,
        codebase: p.codebase,
        fileId,
        tokens: f.tokens,
        lines: f.lines,
        accuracy: bestAccuracyFor(p.language, p.codebase, fileId),
        ...lastSkipCountsFor(p.language, p.codebase, fileId),
      });
    }
  }
  if (items.length === 0) return null;
  try {
    // A completed bundle implies completed member files, so `items` is never
    // empty when a claim exists — the early return above can't drop claims.
    const bundles = await buildBundleClaims(touched);
    const res = await Ape.codeProgress.reconcile({ body: { items, bundles } });
    if (res.status !== 200) return null;
    return res.body.data;
  } catch (e) {
    console.error("Failed to reconcile code XP", e);
    return null;
  }
}

/**
 * On login: fetch the server document, monotonic-merge it into localStorage,
 * then push the merged snapshot back so both sides converge. Never throws —
 * a sync failure must not block login.
 */
export async function loadCodeProgressFromServer(): Promise<void> {
  if (!isAuthenticated()) return;
  try {
    const res = await Ape.codeProgress.get();
    if (res.status !== 200) return;
    const server = res.body.data;
    if (server !== null && server !== undefined) {
      mergeServerDoc(server);
    }
    if (isAuthenticated()) await pushDoc(buildLocalDoc());
  } catch (e) {
    console.error("Failed to load code progress from server", e);
  }
}
