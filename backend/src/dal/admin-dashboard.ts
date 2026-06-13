// SPDX-License-Identifier: AGPL-3.0-only
import { Collection } from "mongodb";
import * as db from "../init/db";
import { DBUser } from "./user";
import { DBCodeProgress } from "./code-progress";
import { DBCodeHistory } from "./code-history";

/**
 * Read-only aggregations powering the admin dashboard. All figures are
 * platform-wide. Two honest data sources:
 *  - `code-progress` (monotonic per-file credit, NO per-file timestamp) → exact
 *    all-time "files started / typed" totals.
 *  - `code-history` (timestamped completion runs, capped at 500/user) → the
 *    time-windowed activity, retype count and language popularity. Because of
 *    the per-user cap, history-derived all-time figures are approximate for the
 *    deepest long-tail; progress-derived totals are exact.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const GROWTH_WINDOW_DAYS = 14;
const TOKENS_WINDOW_DAYS = 30;
const TOP_LANGUAGES = 15;

const usersCollection = (): Collection<DBUser> =>
  db.collection<DBUser>("users");
const progressCollection = (): Collection<DBCodeProgress> =>
  db.collection<DBCodeProgress>("code-progress");
const historyCollection = (): Collection<DBCodeHistory> =>
  db.collection<DBCodeHistory>("code-history");

export type DashboardUserRow = {
  uid: string;
  name: string;
  email: string;
  addedAt: number;
  filesTyped: number;
  tokensTyped: number;
  tokensTyped30d: number;
};

/** The user-identity columns (everything but the derived activity figures). */
type DashboardUserBase = Omit<
  DashboardUserRow,
  "filesTyped" | "tokensTyped" | "tokensTyped30d"
>;

export type DashboardStats = {
  totalUsers: number;
  newUsersLast14d: number;
  dailySignups: { day: string; count: number }[];
  activity: {
    filesStarted: number;
    filesTyped: number;
    filesTypedLast14d: number;
    filesRetypedLast14d: number;
  };
  languages: { language: string; count: number; tokens: number }[];
  newestUsers: DashboardUserBase[];
};

/** UTC `YYYY-MM-DD` for an epoch-ms timestamp. */
function dayKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * Total users, count signed up in the last 14 days, and a gap-filled daily
 * signup series (oldest→newest, exactly GROWTH_WINDOW_DAYS entries).
 */
async function getUserGrowth(now: number): Promise<{
  totalUsers: number;
  newUsersLast14d: number;
  dailySignups: { day: string; count: number }[];
}> {
  const cutoff = now - GROWTH_WINDOW_DAYS * DAY_MS;

  const [totalUsers, grouped] = await Promise.all([
    usersCollection().countDocuments({}),
    usersCollection()
      .aggregate<{ _id: string; count: number }>([
        { $match: { addedAt: { $gte: cutoff } } },
        {
          $group: {
            _id: {
              $dateToString: {
                format: "%Y-%m-%d",
                date: { $toDate: "$addedAt" },
              },
            },
            count: { $sum: 1 },
          },
        },
      ])
      .toArray(),
  ]);

  const counts = new Map(grouped.map((g) => [g._id, g.count]));
  const dailySignups: { day: string; count: number }[] = [];
  for (let i = GROWTH_WINDOW_DAYS - 1; i >= 0; i--) {
    const day = dayKey(now - i * DAY_MS);
    dailySignups.push({ day, count: counts.get(day) ?? 0 });
  }
  const newUsersLast14d = dailySignups.reduce((sum, d) => sum + d.count, 0);

  return { totalUsers, newUsersLast14d, dailySignups };
}

/** Newest users by signup time, projected to the dashboard row shape. */
async function getNewestUsers(limit: number): Promise<DashboardUserBase[]> {
  const docs = await usersCollection()
    .find({}, { projection: { _id: 0, uid: 1, name: 1, email: 1, addedAt: 1 } })
    .sort({ addedAt: -1 })
    .limit(limit)
    .toArray();
  return docs.map((d) => ({
    uid: d.uid,
    name: d.name,
    email: d.email,
    addedAt: d.addedAt,
  }));
}

/**
 * All-time files-started / files-typed across every code-progress doc. A file
 * is "started" if it has any credited progress, "typed" if marked completed.
 */
async function getAllTimeFileTotals(): Promise<{
  filesStarted: number;
  filesTyped: number;
}> {
  const [row] = await progressCollection()
    .aggregate<{ filesStarted: number; filesTyped: number }>([
      { $project: { codebases: { $objectToArray: "$doc.codebases" } } },
      { $unwind: "$codebases" },
      { $project: { files: { $objectToArray: "$codebases.v.files" } } },
      { $unwind: "$files" },
      {
        $group: {
          _id: null,
          filesStarted: {
            $sum: {
              $cond: [
                {
                  $or: [
                    { $gt: ["$files.v.chunksCompleted", 0] },
                    { $gt: ["$files.v.tokens", 0] },
                  ],
                },
                1,
                0,
              ],
            },
          },
          filesTyped: { $sum: { $cond: ["$files.v.completed", 1, 0] } },
        },
      },
    ])
    .toArray();

  return {
    filesStarted: row?.filesStarted ?? 0,
    filesTyped: row?.filesTyped ?? 0,
  };
}

/**
 * Last-14d completion runs and re-completions from history. A run is a "retype"
 * when the same (user, language, codebase, file) was completed more than once
 * within the window — `retyped` sums the extra completions beyond the first.
 */
async function getRecentRuns(now: number): Promise<{
  filesTypedLast14d: number;
  filesRetypedLast14d: number;
}> {
  const cutoff = now - GROWTH_WINDOW_DAYS * DAY_MS;
  const [row] = await historyCollection()
    .aggregate<{ runs: number; retyped: number }>([
      { $unwind: "$entries" },
      { $match: { "entries.timestamp": { $gte: cutoff } } },
      {
        $group: {
          _id: {
            uid: "$uid",
            language: "$entries.language",
            codebase: "$entries.codebase",
            fileId: "$entries.fileId",
          },
          n: { $sum: 1 },
        },
      },
      {
        $group: {
          _id: null,
          runs: { $sum: "$n" },
          retyped: { $sum: { $subtract: ["$n", 1] } },
        },
      },
    ])
    .toArray();

  return {
    filesTypedLast14d: row?.runs ?? 0,
    filesRetypedLast14d: row?.retyped ?? 0,
  };
}

/** Most-typed languages across all history (run count + tokens), top N. */
async function getLanguagePopularity(): Promise<
  { language: string; count: number; tokens: number }[]
> {
  const rows = await historyCollection()
    .aggregate<{ _id: string; count: number; tokens: number }>([
      { $unwind: "$entries" },
      {
        $group: {
          _id: "$entries.language",
          count: { $sum: 1 },
          tokens: { $sum: "$entries.tokens" },
        },
      },
      { $sort: { count: -1 } },
      { $limit: TOP_LANGUAGES },
    ])
    .toArray();

  return rows.map((r) => ({
    language: r._id,
    count: r.count,
    tokens: r.tokens,
  }));
}

export async function getDashboardStats(now: number): Promise<DashboardStats> {
  const [growth, allTime, recent, languages, newestUsers] = await Promise.all([
    getUserGrowth(now),
    getAllTimeFileTotals(),
    getRecentRuns(now),
    getLanguagePopularity(),
    getNewestUsers(10),
  ]);

  return {
    totalUsers: growth.totalUsers,
    newUsersLast14d: growth.newUsersLast14d,
    dailySignups: growth.dailySignups,
    activity: {
      filesStarted: allTime.filesStarted,
      filesTyped: allTime.filesTyped,
      filesTypedLast14d: recent.filesTypedLast14d,
      filesRetypedLast14d: recent.filesRetypedLast14d,
    },
    languages,
    newestUsers,
  };
}

/**
 * One page of users (newest first) with their per-user activity figures. Only
 * the page's uids are looked up in code-progress / code-history, so the joins
 * are bounded by `pageSize` rather than the whole collection.
 *
 * `filesTyped` is the count of DISTINCT files ever completed. The durable source
 * is the server-authoritative XP ledger (`awarded`, one key per credited file,
 * stored OUTSIDE `doc` so a client progress-sync — which only dot-patches `doc`
 * — can never clobber or reset it). We union it with the client-reported
 * `completed` flags so docs written before the ledger existed still count. This
 * is why a user who completed files but later synced a reset/partial progress
 * doc no longer reads 0.
 */
export async function listUsers(
  page: number,
  pageSize: number,
  now: number,
): Promise<{
  total: number;
  page: number;
  pageSize: number;
  users: DashboardUserRow[];
}> {
  const [total, docs] = await Promise.all([
    usersCollection().countDocuments({}),
    usersCollection()
      .find(
        {},
        { projection: { _id: 0, uid: 1, name: 1, email: 1, addedAt: 1 } },
      )
      .sort({ addedAt: -1 })
      .skip(page * pageSize)
      .limit(pageSize)
      .toArray(),
  ]);

  const uids = docs.map((d) => d.uid);
  const filesTypedByUid = new Map<string, number>();
  const tokensTypedByUid = new Map<string, number>();
  const tokens30dByUid = new Map<string, number>();

  if (uids.length > 0) {
    const cutoff = now - TOKENS_WINDOW_DAYS * DAY_MS;
    const [progress, recentTokens] = await Promise.all([
      progressCollection()
        .find(
          { uid: { $in: uids } },
          { projection: { uid: 1, awarded: 1, "doc.codebases": 1 } },
        )
        .toArray(),
      historyCollection()
        .aggregate<{ _id: string; tokens: number }>([
          { $match: { uid: { $in: uids } } },
          { $unwind: "$entries" },
          { $match: { "entries.timestamp": { $gte: cutoff } } },
          { $group: { _id: "$uid", tokens: { $sum: "$entries.tokens" } } },
        ])
        .toArray(),
    ]);

    for (const p of progress) {
      const completed = new Set(p.awarded ?? []);
      let typedTokens = 0;
      for (const [cbKey, cb] of Object.entries(p.doc?.codebases ?? {})) {
        typedTokens += cb.typedTokens ?? 0;
        for (const [fileId, f] of Object.entries(cb.files ?? {})) {
          if (f.completed) completed.add(`${cbKey}/${fileId}`);
        }
      }
      filesTypedByUid.set(p.uid, completed.size);
      tokensTypedByUid.set(p.uid, typedTokens);
    }
    for (const r of recentTokens) {
      tokens30dByUid.set(r._id, r.tokens);
    }
  }

  return {
    total,
    page,
    pageSize,
    users: docs.map((d) => ({
      uid: d.uid,
      name: d.name,
      email: d.email,
      addedAt: d.addedAt,
      filesTyped: filesTypedByUid.get(d.uid) ?? 0,
      tokensTyped: tokensTypedByUid.get(d.uid) ?? 0,
      tokensTyped30d: tokens30dByUid.get(d.uid) ?? 0,
    })),
  };
}
