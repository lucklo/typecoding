// SPDX-License-Identifier: AGPL-3.0-only
// App-facing authentication API. Wraps the self-hosted better-auth client
// (`better-auth-client.ts`) into the session-oriented surface the rest of the app
// consumes — current user, sign in / up / out, social sign-in, email verification
// and password reset — and owns the in-memory `currentUser` and `authPromise`.
// Backed by the backend `/api/auth/*` routes.
import { envConfig } from "virtual:env-config";
import { promiseWithResolvers } from "./utils/misc";
import { setUserId, setUserVerified } from "./states/core";
import { showNoticeNotification } from "./states/notifications";
import {
  authClient,
  getStoredToken,
  setStoredToken,
} from "./better-auth-client";

export type AuthUser = {
  uid: string;
  email: string;
  displayName: string | null;
  emailVerified: boolean;
};

export type SocialProvider = "github" | "google";
export type EnabledSocialProviders = Record<SocialProvider, boolean>;

type BetterAuthUser = {
  id: string;
  email: string;
  name?: string | null;
  emailVerified: boolean;
};

type ReadyCallback = (success: boolean, user: AuthUser | null) => Promise<void>;

let currentUser: AuthUser | null = null;
let readyCallback: ReadyCallback | undefined;

const { promise: authPromise, resolve: resolveAuthPromise } =
  promiseWithResolvers();

function toAuthUser(user: BetterAuthUser): AuthUser {
  return {
    uid: user.id,
    email: user.email,
    displayName: user.name ?? null,
    emailVerified: user.emailVerified,
  };
}

function applyUser(user: AuthUser | null): void {
  currentUser = user;
  // A successful (re)login re-arms the mid-session expiry handler so a later
  // expiry can self-heal again.
  if (user !== null) sessionExpiryHandled = false;
  setUserState(
    user === null ? null : { uid: user.uid, emailVerified: user.emailVerified },
  );
}

// Guards {@link handleSessionExpired} so the burst of concurrent 401s a single
// page-load can produce only signs the user out (and notifies) once.
let sessionExpiryHandled = false;

/**
 * React to the backend rejecting our stored bearer token mid-session — a 401
 * "...please login again" (expired/revoked). The token is dead, so purge it and
 * flip the whole app to a clean logged-out state via the same callback a normal
 * sign-out uses, so the user does NOT have to reload. Idempotent: re-armed on
 * the next successful login by {@link applyUser}.
 */
export async function handleSessionExpired(): Promise<void> {
  if (sessionExpiryHandled) return;
  // Nothing to recover from if we never had a session in the first place.
  if (getStoredToken() === null && currentUser === null) return;
  sessionExpiryHandled = true;

  setStoredToken(null);
  applyUser(null);
  showNoticeNotification("Your session expired — please sign in again.", {
    durationMs: 5000,
  });
  // Drive the rest of the app (DB snapshot, header, account UI) to logged-out.
  await readyCallback?.(true, null);
}

export async function init(callback: ReadyCallback): Promise<void> {
  readyCallback = callback;
  try {
    const { data } = await authClient.getSession();
    const user = data?.user ? toAuthUser(data.user as BetterAuthUser) : null;
    // The server authoritatively returned no session: any token still sitting
    // in localStorage is expired/revoked. Purge it now — otherwise the Ape API
    // client keeps attaching it as a Bearer header to *every* request (including
    // public endpoints like /configuration and /psas), which the backend then
    // rejects with 401 "Token expired", flooding the console on every page load
    // and leaving the app stuck until a manual sign-out.
    if (user === null && getStoredToken() !== null) {
      setStoredToken(null);
    }
    applyUser(user);
    await callback(true, currentUser);
  } catch (e) {
    console.error("Auth failed to initialize", e);
    applyUser(null);
    await callback(false, null);
  } finally {
    resolveAuthPromise();
  }
}

export function getAuthenticatedUser(): AuthUser | null {
  return currentUser;
}

export function isAuthAvailable(): boolean {
  // Self-hosted auth is always available (it lives on our own backend).
  return true;
}

export async function getIdToken(): Promise<string | null> {
  return getStoredToken();
}

export async function signInWithEmailAndPassword(
  email: string,
  password: string,
  rememberMe: boolean,
): Promise<AuthUser> {
  const { data, error } = await authClient.signIn.email({
    email,
    password,
    rememberMe,
  });
  if (error !== null || data === null) {
    throw new Error(error?.message ?? "Failed to sign in");
  }
  const user = toAuthUser(data.user as BetterAuthUser);
  applyUser(user);
  return user;
}

export async function createUserWithEmailAndPassword(
  name: string,
  email: string,
  password: string,
  marketingConsent: boolean,
): Promise<AuthUser> {
  const { data, error } = await authClient.signUp.email({
    name,
    email,
    password,
    marketingConsent,
    // Where Cloudflare/better-auth sends the user after they click the
    // confirmation link.
    callbackURL: `${window.location.origin}/verify`,
  });
  if (error !== null || data === null) {
    throw new Error(error?.message ?? "Failed to create account");
  }
  const user = toAuthUser(data.user as BetterAuthUser);
  applyUser(user);
  return user;
}

export async function resetPassword(
  newPassword: string,
  token: string,
): Promise<void> {
  // Completes the better-auth password-reset flow: the token comes from the
  // emailed reset link's redirect (`/reset-password?token=...`).
  const { error } = await authClient.resetPassword({ newPassword, token });
  if (error !== null) {
    throw new Error(error?.message ?? "Failed to reset password");
  }
}

export async function signOut(): Promise<void> {
  await authClient.signOut().catch(() => undefined);
  setStoredToken(null);
  applyUser(null);
}

/**
 * Start a social (GitHub/Google) sign-in. This hands off to the provider via a
 * full-page redirect; on success the provider returns to the backend callback,
 * which then redirects the browser to `/oauth` where {@link captureOAuthSession}
 * finishes the login. The promise typically does not resolve (navigation away).
 */
export async function signInWithSocialProvider(
  provider: SocialProvider,
): Promise<void> {
  const { error } = await authClient.signIn.social({
    provider,
    callbackURL: `${window.location.origin}/oauth`,
    errorCallbackURL: `${window.location.origin}/login`,
  });
  if (error) {
    throw new Error(error.message ?? `Failed to start ${provider} sign-in`);
  }
}

/**
 * Finish a social sign-in after the OAuth redirect lands on `/oauth`. The
 * session lives in a cookie on the API origin but bearer transport needs the
 * token in localStorage — and the redirect never exposed the `set-auth-token`
 * header. So exchange the cookie session for the bearer token via the backend
 * bridge, persist it, then load the session normally.
 */
export async function captureOAuthSession(): Promise<AuthUser | null> {
  const response = await fetch(`${envConfig.backendUrl}/api/oauth-token`, {
    credentials: "include",
  });
  if (!response.ok) return null;
  const body = (await response.json()) as { token: string | null };
  if (body.token === null || body.token === "") return null;

  setStoredToken(body.token);
  const { data } = await authClient.getSession();
  const user = data?.user ? toAuthUser(data.user as BetterAuthUser) : null;
  applyUser(user);
  return user;
}

/** Which social providers the backend has configured (for button visibility). */
export async function getEnabledSocialProviders(): Promise<EnabledSocialProviders> {
  const none: EnabledSocialProviders = { github: false, google: false };
  try {
    const response = await fetch(
      `${envConfig.backendUrl}/api/social-providers`,
    );
    if (!response.ok) return none;
    return (await response.json()) as EnabledSocialProviders;
  } catch {
    return none;
  }
}

/**
 * Mint a fresh session token for a passwordless (social-only) user from their
 * current one, via the backend bridge. Used to satisfy freshness-gated actions
 * (requireFreshToken) when there is no password to re-confirm with. Stores the
 * new token and returns true on success; the backend rejects accounts that DO
 * have a password (they must re-enter it instead).
 */
export async function refreshSession(): Promise<boolean> {
  const response = await fetch(`${envConfig.backendUrl}/api/auth-refresh`, {
    method: "POST",
    headers: { authorization: `Bearer ${getStoredToken() ?? ""}` },
  });
  if (!response.ok) return false;
  const body = (await response.json()) as { token: string | null };
  if (body.token === null || body.token === "") return false;
  setStoredToken(body.token);
  return true;
}

export function setUserState(
  options: {
    uid: string;
    emailVerified: boolean;
  } | null,
): void {
  if (options === null) {
    setUserId(null);
    setUserVerified(false);
  } else {
    setUserId(options.uid);
    setUserVerified(options.emailVerified);
  }
}

export { authPromise, readyCallback };
