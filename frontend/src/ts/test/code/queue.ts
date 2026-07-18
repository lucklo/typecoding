// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Per-(language×codebase) file queue persistence (localStorage). The queue is
 * an ordered list of fileIds the user wants to type next. Because each store is
 * scoped to one codebase, the queue can never mix languages (a fileId only
 * resolves within its codebase) — satisfying the "language-specific queue"
 * constraint structurally. When the queue empties, the next not-completed file
 * from the codebase is auto-enqueued one at a time (see ensureQueueHasNext).
 */
import {
  CodeQueue,
  CodeQueueSchema,
  CodebaseManifest,
  CodebaseManifestFile,
  CodebaseProgress,
  isFileFinished,
} from "@monkeytype/schemas/codebases";
import { LocalStorageWithSchema } from "../../utils/local-storage-with-schema";
import { getNextFile } from "../../controllers/codebase-controller";

function storeKey(language: string, codebase: string): string {
  return `codeQueue_${language}_${codebase}`;
}

const stores = new Map<string, LocalStorageWithSchema<CodeQueue>>();

function emptyQueue(language: string, codebase: string): CodeQueue {
  return { language, codebase, fileIds: [] };
}

function getStore(
  language: string,
  codebase: string,
): LocalStorageWithSchema<CodeQueue> {
  const key = storeKey(language, codebase);
  let store = stores.get(key);
  if (store === undefined) {
    store = new LocalStorageWithSchema({
      key,
      schema: CodeQueueSchema,
      fallback: emptyQueue(language, codebase),
    });
    stores.set(key, store);
  }
  return store;
}

/** Loads the queue for a codebase (creating an empty one if absent). */
export function getQueue(language: string, codebase: string): CodeQueue {
  const store = getStore(language, codebase);
  const queue = store.get();
  queue.language = language;
  queue.codebase = codebase;
  return queue;
}

/**
 * Appends a fileId to the end of the queue. No-op if it is already queued or
 * already completed (when progress is supplied). Returns the updated queue.
 */
export function enqueue(
  language: string,
  codebase: string,
  fileId: string,
  progress?: CodebaseProgress,
): CodeQueue {
  const store = getStore(language, codebase);
  const queue = store.get();
  const completed = progress?.files[fileId]?.completed === true;
  if (!queue.fileIds.includes(fileId) && !completed) {
    queue.fileIds.push(fileId);
    store.set(queue);
  }
  return queue;
}

/** Removes and returns the head of the queue. */
export function dequeue(
  language: string,
  codebase: string,
): { fileId?: string; queue: CodeQueue } {
  const store = getStore(language, codebase);
  const queue = store.get();
  const fileId = queue.fileIds.shift();
  store.set(queue);
  return { fileId, queue };
}

/** Removes a specific fileId from the queue. Returns the updated queue. */
export function removeFromQueue(
  language: string,
  codebase: string,
  fileId: string,
): CodeQueue {
  const store = getStore(language, codebase);
  const queue = store.get();
  queue.fileIds = queue.fileIds.filter((id) => id !== fileId);
  store.set(queue);
  return queue;
}

/** The fileId at the head of the queue, or undefined if empty. */
export function peekHead(
  language: string,
  codebase: string,
): string | undefined {
  return getStore(language, codebase).get().fileIds[0];
}

/** Persists a queue object as-is (used by backend-sync reconciliation). */
export function writeQueue(queue: CodeQueue): void {
  getStore(queue.language, queue.codebase).set(queue);
}

/**
 * If the queue is empty, auto-enqueue the next not-completed openable file from
 * the codebase (one at a time). A caller-supplied `preferred` file (e.g. the
 * active bundle's next member) wins over plain manifest order unless it is
 * already completed. Returns the (possibly updated) queue.
 */
export function ensureQueueHasNext(
  language: string,
  codebase: string,
  manifest: CodebaseManifest,
  progress?: CodebaseProgress,
  includeTests = false,
  preferred?: CodebaseManifestFile,
): CodeQueue {
  const store = getStore(language, codebase);
  const queue = store.get();
  // Drop any queued fileIds that are no longer in the manifest. A corpus
  // re-ingest re-orders files and so changes their fileIds (order-prefixed);
  // a returning user's persisted queue then points at fileIds that no longer
  // exist, which would otherwise dead-end the loader ("no typeable files").
  const present = new Set(manifest.files.map((f) => f.fileId));
  const pruned = queue.fileIds.filter((id) => present.has(id));
  if (pruned.length !== queue.fileIds.length) {
    queue.fileIds = pruned;
    store.set(queue);
  }
  if (queue.fileIds.length === 0) {
    // Finished (completed OR skip-finished) files are never auto-enqueued —
    // a skipped file would otherwise be re-served immediately. Manual enqueue
    // (the `enqueue` helper) still allows skipped files: that IS the upgrade
    // retype path.
    const preferredOpen =
      preferred !== undefined &&
      !isFileFinished(progress?.files[preferred.fileId])
        ? preferred
        : undefined;
    const next = preferredOpen ?? getNextFile(manifest, progress, includeTests);
    if (next !== undefined) {
      queue.fileIds.push(next.fileId);
      store.set(queue);
    }
  }
  return queue;
}
