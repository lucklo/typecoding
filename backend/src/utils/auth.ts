// SPDX-License-Identifier: AGPL-3.0-only
import { LRUCache } from "lru-cache";
import {
  recordTokenCacheAccess,
  setTokenCacheLength,
  setTokenCacheSize,
} from "./prometheus";
import { getFrontendUrl } from "./misc";
import { getAuth } from "../init/better-auth";
import MonkeyError from "./error";
import { getPartialUser } from "../dal/user";

/**
 * The subset of an authenticated identity the app needs downstream. Replaces
 * Firebase's `DecodedIdToken` now that auth is self-hosted (better-auth).
 */
export type VerifiedToken = {
  uid: string;
  email: string;
  emailVerified: boolean;
  iat: number; // seconds since epoch — when the session was created
  exp: number; // seconds since epoch — when the session expires
};

const tokenCache = new LRUCache<string, VerifiedToken>({
  max: 20000,
  maxSize: 50000000, // 50MB
  // SECURITY: cap how long a positive cache entry can outlive a server-side
  // session change. Without a TTL a cached identity survived until the
  // session's natural (multi-day) expiry, so sign-out / ban / password-reset
  // did not take effect on cached endpoints — and the cache is per-process, so
  // a revoke on one PM2 fork never reached the others. A short TTL forces every
  // cached token to be re-validated against better-auth at least once a minute,
  // bounding the stale-auth window (incl. cross-fork) to <= 60s.
  ttl: 60 * 1000, // 1 minute
  sizeCalculation: (token, key): number =>
    JSON.stringify(token).length + key.length, //sizeInBytes
});

const TOKEN_CACHE_BUFFER = 1000 * 60 * 5; // 5 minutes

/**
 * Verify a better-auth bearer (session) token and return the identity.
 * Named `verifyIdToken` to preserve the existing call site in the auth
 * middleware. Throws `MonkeyError(401)` when the token is missing/expired.
 */
export async function verifyIdToken(
  idToken: string,
  noCache = false,
): Promise<VerifiedToken> {
  if (!noCache) {
    setTokenCacheLength(tokenCache.size);
    setTokenCacheSize(tokenCache.calculatedSize ?? 0);

    const cached = tokenCache.get(idToken);
    if (cached) {
      const expirationDate = cached.exp * 1000 - TOKEN_CACHE_BUFFER;
      if (expirationDate < Date.now()) {
        recordTokenCacheAccess("hit_expired");
        tokenCache.delete(idToken);
      } else {
        recordTokenCacheAccess("hit");
        return cached;
      }
    } else {
      recordTokenCacheAccess("miss");
    }
  }

  const session = await getAuth().api.getSession({
    headers: new Headers({ authorization: `Bearer ${idToken}` }),
  });

  if (session === null) {
    throw new MonkeyError(
      401,
      "Token expired - please login again",
      "verifyIdToken",
    );
  }

  // SECURITY: reject banned users at the auth seam. This runs only on a cache
  // miss (<= once per minute per token) and also covers re-login, because a
  // fresh sign-in is itself a cache miss that reaches here — so a banned user
  // cannot regain access by signing in again. better-auth has no knowledge of
  // the app-level `banned` flag (it lives in the `users` collection), so we
  // check it explicitly. Fail open if the app user doc is missing (e.g. a brand
  // new account mid-signup) — only an explicit `banned === true` blocks.
  try {
    const appUser = await getPartialUser(
      session.user.id,
      "verifyIdToken ban check",
      ["banned"],
    );
    if (appUser.banned === true) {
      throw new MonkeyError(403, "Account banned", "verifyIdToken");
    }
  } catch (error) {
    if (error instanceof MonkeyError && error.status === 403) throw error;
    // user-not-found / lookup error: do not block.
  }

  const verified: VerifiedToken = {
    uid: session.user.id,
    email: session.user.email,
    emailVerified: session.user.emailVerified,
    iat: Math.floor(new Date(session.session.createdAt).getTime() / 1000),
    exp: Math.floor(new Date(session.session.expiresAt).getTime() / 1000),
  };

  if (!noCache) {
    tokenCache.set(idToken, verified);
  }
  return verified;
}

export async function isAuthEmailVerified(uid: string): Promise<boolean> {
  const ctx = await getAuth().$context;
  const user = await ctx.internalAdapter.findUserById(uid);
  return user?.emailVerified ?? false;
}

/**
 * Whether the user has an email/password credential they can sign in with.
 * Social-only accounts (GitHub/Google) have no `credential` account until they
 * set a password in settings.
 */
export async function userHasPassword(uid: string): Promise<boolean> {
  const ctx = await getAuth().$context;
  const accounts = await ctx.internalAdapter.findAccounts(uid);
  return accounts.some((account) => account.providerId === "credential");
}

/**
 * Set or change the account password. For a social-only account with no
 * `credential` account yet, this CREATES one (so the user can then also sign in
 * with email/password); otherwise it overwrites the existing password. Mirrors
 * better-auth's own reset-password logic. All sessions are revoked afterwards.
 */
export async function updateUserPassword(
  uid: string,
  password: string,
): Promise<void> {
  const ctx = await getAuth().$context;
  const hashedPassword = await ctx.password.hash(password);
  const accounts = await ctx.internalAdapter.findAccounts(uid);
  const hasCredential = accounts.some(
    (account) => account.providerId === "credential",
  );

  if (hasCredential) {
    await ctx.internalAdapter.updatePassword(uid, hashedPassword);
  } else {
    await ctx.internalAdapter.createAccount({
      userId: uid,
      providerId: "credential",
      accountId: uid,
      password: hashedPassword,
    });
  }
  await revokeTokensByUid(uid);
}

export async function deleteUser(uid: string): Promise<void> {
  await revokeTokensByUid(uid);
  const ctx = await getAuth().$context;
  await ctx.internalAdapter.deleteUser(uid);
}

export async function revokeTokensByUid(uid: string): Promise<void> {
  const ctx = await getAuth().$context;
  await ctx.internalAdapter.deleteUserSessions(uid);
  flushTokenCacheForUid(uid);
}

/**
 * Drop every cached token for `uid` from the local LRU cache WITHOUT touching
 * better-auth sessions. Used by flows where better-auth already deletes the DB
 * sessions itself (e.g. the `onPasswordReset` hook) but the app cache still
 * needs flushing. Note: only flushes this process's cache — cross-fork staleness
 * is additionally bounded by the cache TTL above.
 */
export function flushTokenCacheForUid(uid: string): void {
  for (const entry of tokenCache.entries()) {
    if (entry[1].uid === uid) {
      tokenCache.delete(entry[0]);
    }
  }
}

export async function sendVerificationEmail(
  email: string,
  callbackURL: string,
): Promise<void> {
  // Triggers better-auth's `emailVerification.sendVerificationEmail`
  // (logs the link in dev until a mailer is configured).
  await getAuth().api.sendVerificationEmail({
    body: { email, callbackURL },
  });
}

export async function sendForgotPasswordEmail(email: string): Promise<void> {
  // Triggers better-auth's `sendResetPassword` (logs the link in dev).
  // No-op if the email is unknown — better-auth does not reveal that.
  await getAuth().api.requestPasswordReset({
    body: { email, redirectTo: `${getFrontendUrl()}/reset-password` },
  });
}
