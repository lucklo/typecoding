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
  CodeCompleteRequest,
  CodeCompleteResponseData,
  CodeReconcileItem,
  CodeReconcileResponseData,
} from "@monkeytype/schemas/codebases";
import Ape from "../../ape";
import { isAuthenticated } from "../../states/core";
import { showErrorNotification } from "../../states/notifications";
import { CODE_PROJECTS } from "./projects";
import {
  readProgress,
  mergeServerProgress,
  mergeServerHistory,
  getAllProgress,
  getHistory,
} from "./progress";
import { getQueue, writeQueue } from "./queue";

function projectKey(language: string, codebase: string): string {
  return `${language}/${codebase}`;
}

/**
 * Whether a codebase has any real progress (vs a zeroed placeholder). Reading
 * an untouched codebase returns an all-zero `emptyProgress`; syncing those would
 * push a doc carrying an entry for EVERY catalogued codebase, bloating the
 * server doc and flooding the profile with empty 0/0 cards.
 */
function hasProgress(p: CodebaseProgress): boolean {
  return (
    p.typedTokens > 0 ||
    p.typedLines > 0 ||
    Object.values(p.files).some(
      (f) =>
        f.completed || f.tokens > 0 || f.lines > 0 || f.chunksCompleted > 0,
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
  return { codebases, queues, updatedAt: Date.now() };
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

function mergeServerDoc(server: PartialCodeProgressDoc): void {
  const serverCodebases = server.codebases ?? {};
  const serverQueues = server.queues ?? {};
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
 * On login: ask the server to award XP for files completed while signed out.
 * Sends every locally-completed file; the server awards XP exactly once per file
 * (skipping any already in its ledger) and validates each against the persisted
 * progress doc, so this must run AFTER loadCodeProgressFromServer has pushed the
 * merged progress. Returns the award (for the caller to animate the XP bar), or
 * null when not signed in / nothing to do / on failure. Never throws.
 */
export async function reconcileXp(): Promise<CodeReconcileResponseData | null> {
  if (!isAuthenticated()) return null;
  const items: CodeReconcileItem[] = [];
  for (const p of getAllProgress()) {
    for (const [fileId, f] of Object.entries(p.files)) {
      if (!f.completed) continue;
      items.push({
        language: p.language,
        codebase: p.codebase,
        fileId,
        tokens: f.tokens,
        lines: f.lines,
        accuracy: bestAccuracyFor(p.language, p.codebase, fileId),
      });
    }
  }
  if (items.length === 0) return null;
  try {
    const res = await Ape.codeProgress.reconcile({ body: { items } });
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
