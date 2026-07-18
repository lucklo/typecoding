// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Pure helpers deriving curated-bundle progress from the served bundle
 * definitions × stored per-file progress. Bundle completion is defined over the
 * NON-TEST members only (tests are optional practice); members whose fileId no
 * longer exists in the manifest (a corpus refresh re-numbers fileIds) are
 * skipped so an orphaned member can never block completion forever. Kept
 * Solid-free so it is unit-testable in isolation (mirrors file-tree.ts).
 */
import {
  CodeBundle,
  CodebaseManifest,
  CodebaseManifestFile,
  CodebaseProgress,
  isFileFinished,
} from "@monkeytype/schemas/codebases";

export type BundleProgress = {
  bundleId: string;
  codeFilesCompleted: number;
  codeFilesTotal: number;
  testFilesCompleted: number;
  testFilesTotal: number;
  /** Σ credited tokens across present members, clamped per member */
  tokensTyped: number;
  /** Σ member tokens across present members (code + tests) */
  tokensTotal: number;
  /** integer 0..100 over CODE files (tests never gate completion) */
  pct: number;
  /** every present non-test member is completed (false when none are present) */
  completed: boolean;
};

/**
 * fileId → isTest for the manifest's TOKENIZED files. Presence in this map is
 * what the helpers below treat as "this member still exists and is typeable";
 * the value backs the member test-ness fallback for bundle docs written before
 * the per-member `isTest` flag.
 */
export function buildIsTestById(
  manifest: CodebaseManifest,
): Map<string, boolean> {
  const m = new Map<string, boolean>();
  for (const f of manifest.files) {
    if (f.tokenized) m.set(f.fileId, f.isTest === true);
  }
  return m;
}

/** A member's test-ness: the baked flag wins; else the manifest-derived value. */
function memberIsTest(
  member: CodeBundle["members"][number],
  isTestById: Map<string, boolean>,
): boolean {
  return member.isTest ?? isTestById.get(member.fileId) ?? false;
}

/**
 * Progress of one bundle against the stored codebase progress. Members absent
 * from `isTestById` (orphaned/not-tokenized fileIds) are skipped entirely —
 * they count toward neither the totals nor completion.
 */
export function computeBundleProgress(
  bundle: CodeBundle,
  progress: CodebaseProgress | undefined,
  isTestById: Map<string, boolean>,
): BundleProgress {
  let codeFilesCompleted = 0;
  let codeFilesTotal = 0;
  let testFilesCompleted = 0;
  let testFilesTotal = 0;
  let tokensTyped = 0;
  let tokensTotal = 0;
  for (const member of bundle.members) {
    if (!isTestById.has(member.fileId)) continue;
    const file = progress?.files[member.fileId];
    const completed = file?.completed === true;
    if (memberIsTest(member, isTestById)) {
      testFilesTotal++;
      if (completed) testFilesCompleted++;
    } else {
      codeFilesTotal++;
      if (completed) codeFilesCompleted++;
    }
    tokensTotal += member.tokens;
    // Clamp per member: stored credit can exceed the curated snapshot's count
    // after a corpus refresh; the bundle bar must never overshoot its total.
    tokensTyped += Math.min(file?.tokens ?? 0, member.tokens);
  }
  return {
    bundleId: bundle.id,
    codeFilesCompleted,
    codeFilesTotal,
    testFilesCompleted,
    testFilesTotal,
    tokensTyped,
    tokensTotal,
    pct:
      codeFilesTotal > 0
        ? Math.round((codeFilesCompleted / codeFilesTotal) * 100)
        : 0,
    completed: codeFilesTotal > 0 && codeFilesCompleted === codeFilesTotal,
  };
}

/**
 * The next member to type, in the bundle's pedagogical order: the first member
 * present in the manifest, tokenized, not yet finished (completed OR
 * skip-finished — a skipped member must not be auto-re-served; the bundle
 * stays incomplete until it is manually retyped to completion), and not a
 * test unless `includeTests` is set. Undefined when the bundle has nothing
 * left to auto-serve.
 */
export function getNextBundleFile(
  bundle: CodeBundle,
  manifest: CodebaseManifest,
  progress: CodebaseProgress | undefined,
  includeTests: boolean,
): CodebaseManifestFile | undefined {
  const isTestById = buildIsTestById(manifest);
  for (const member of bundle.members) {
    if (!isTestById.has(member.fileId)) continue;
    if (!includeTests && memberIsTest(member, isTestById)) continue;
    if (isFileFinished(progress?.files[member.fileId])) continue;
    return manifest.files.find((f) => f.fileId === member.fileId);
  }
  return undefined;
}

/**
 * The bundle's first openable member (present + tokenized, test-filtered) —
 * regardless of completion, for "type this bundle" on an already-done bundle.
 * `avoidFileId` (optional) skips that member when any OTHER member is
 * openable: re-selecting a bundle right after finishing a file must advance to
 * the next member, not loop back into the file just typed. Falls back to the
 * avoided member itself when it is the only option.
 */
export function firstBundleFile(
  bundle: CodeBundle,
  manifest: CodebaseManifest,
  includeTests: boolean,
  avoidFileId?: string,
): CodebaseManifestFile | undefined {
  const isTestById = buildIsTestById(manifest);
  let avoided: CodebaseManifestFile | undefined;
  for (const member of bundle.members) {
    if (!isTestById.has(member.fileId)) continue;
    if (!includeTests && memberIsTest(member, isTestById)) continue;
    const file = manifest.files.find((f) => f.fileId === member.fileId);
    if (file === undefined) continue;
    if (member.fileId === avoidFileId) {
      avoided ??= file;
      continue;
    }
    return file;
  }
  return avoided;
}

/**
 * The first not-completed bundle in relevancy (array) order — what "start the
 * next bundle" proposes. Bundles with NO present code members are skipped (they
 * are untypeable, so proposing them would dead-end), which is why this checks
 * `codeFilesTotal` rather than bare `!completed`.
 */
export function nextIncompleteBundle(
  bundles: CodeBundle[],
  progress: CodebaseProgress | undefined,
  isTestById: Map<string, boolean>,
): CodeBundle | undefined {
  return bundles.find((b) => {
    const bp = computeBundleProgress(b, progress, isTestById);
    return bp.codeFilesTotal > 0 && !bp.completed;
  });
}
