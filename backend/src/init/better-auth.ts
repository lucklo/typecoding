// SPDX-License-Identifier: AGPL-3.0-only
import { betterAuth } from "better-auth";
import { mongodbAdapter } from "better-auth/adapters/mongodb";
import { bearer } from "better-auth/plugins/bearer";
import { APIError } from "better-auth/api";
import { getDb } from "./db";
import { getFrontendUrl, isDevEnvironment } from "../utils/misc";
import Logger from "../utils/logger";
import EmailQueue from "../queues/email-queue";
import * as UserDAL from "../dal/user";
import * as BlocklistDal from "../dal/blocklist";
import { addImportantLog } from "../dal/logs";
import { getCachedConfiguration } from "./configuration";
import { UserNameSchema } from "@monkeytype/schemas/users";
import { resolveAuthSecret } from "./auth-secret";
import { flushTokenCacheForUid } from "../utils/auth";

// Point the verification link's post-confirm redirect at the frontend `/verify`
// landing. better-auth builds the link with `callbackURL` defaulting to "/",
// which resolves against the API origin and dumps the user on the JSON API root
// after confirming. The signup / unverified-sign-in sends are triggered
// internally (no callbackURL), so we rewrite the query param here. `/verify` must
// be on a trusted origin (getFrontendUrl() == trustedOrigins) or better-auth
// rejects it. The token is a separate query param, so overriding callbackURL is
// safe. (The authenticated resend path already sets this explicitly.)
function withFrontendVerifyCallback(url: string): string {
  try {
    const u = new URL(url);
    u.searchParams.set("callbackURL", `${getFrontendUrl()}/verify`);
    return u.toString();
  } catch {
    return url;
  }
}

// A social (GitHub/Google) sign-in gives us an email and a provider display
// name, but the app needs a unique typing username: a 1-16 char slug
// (`[0-9a-zA-Z_.-]`, no leading dot), profanity-checked, and unique. We derive
// one automatically so the first login "just works" (the user can rename later
// in settings). Only when we cannot make anything meaningful from their
// identity do we flag `needsToChangeName` to nudge them to pick a real one.

/** Reduce an arbitrary string to the allowed username slug shape (may be ""). */
function slugifyUsername(raw: string): string {
  return raw
    .normalize("NFKD")
    .replace(/[^0-9a-zA-Z_.-]/g, "")
    .replace(/^\.+/, "") // a slug cannot start with a dot
    .slice(0, 16);
}

/** Whether a username is free (not taken by a live user, not on the blocklist). */
async function isUsernameTakeable(name: string): Promise<boolean> {
  return (
    (await UserDAL.isNameAvailable(name, "")) &&
    !(await BlocklistDal.contains({ name }))
  );
}

/**
 * Return `base` if takeable, else `base` with a short random numeric suffix that
 * is takeable (kept within the 16-char limit). `null` if none was found.
 */
async function uniquifyUsername(base: string): Promise<string | null> {
  if (base.length > 0 && (await isUsernameTakeable(base))) return base;
  const stem = base.length > 0 ? base : "user";
  for (let attempt = 0; attempt < 40; attempt++) {
    const suffix = String(Math.floor(Math.random() * 1_000_000));
    const candidate = stem.slice(0, Math.max(1, 16 - suffix.length)) + suffix;
    if (await isUsernameTakeable(candidate)) return candidate;
  }
  return null;
}

/**
 * Derive a valid, unique username from the best available identity hints (in
 * priority order). Each hint must slug-validate, pass the profanity/blocklist
 * checks, and be unique. Falls back to a generic name + `needsToChangeName` when
 * none of the hints yield a usable slug. The returned name is ALWAYS verified
 * available (never emitted unchecked).
 */
async function deriveSocialUsername(
  candidates: (string | undefined)[],
): Promise<{ name: string; needsToChangeName: boolean }> {
  for (const raw of candidates) {
    if (raw === undefined || raw === "") continue;
    const slug = slugifyUsername(raw);
    if (slug.length === 0) continue;
    // Reject profane / otherwise-invalid / blocklisted slugs.
    if (!UserNameSchema.safeParse(slug).success) continue;
    if (await BlocklistDal.contains({ name: slug })) continue;
    const unique = await uniquifyUsername(slug);
    if (unique !== null) return { name: unique, needsToChangeName: false };
  }
  // None of the identity hints worked — generate a generic, verified name and
  // flag it so the UI nudges the user to pick a real one.
  const fallback = await uniquifyUsername("user");
  if (fallback !== null) return { name: fallback, needsToChangeName: true };
  // Astronomically unlikely (the whole `user*` space is saturated); keep
  // generating high-entropy names until one is verified free.
  for (let attempt = 0; attempt < 50; attempt++) {
    const candidate = `u${Math.floor(Math.random() * 1e15).toString(36)}`.slice(
      0,
      16,
    );
    if (await isUsernameTakeable(candidate)) {
      return { name: candidate, needsToChangeName: true };
    }
  }
  // Give up gracefully with a high-entropy name (collision practically
  // impossible at this point); the user is flagged to rename regardless.
  return {
    name: `u${Date.now().toString(36)}`.slice(0, 16),
    needsToChangeName: true,
  };
}

/** Build the env-guarded `socialProviders` config (empty when unconfigured). */
function isProviderConfigured(idKey: string, secretKey: string): boolean {
  const id = process.env[idKey];
  const secret = process.env[secretKey];
  return id !== undefined && id !== "" && secret !== undefined && secret !== "";
}

/** Which social providers are configured (consumed by the public endpoint). */
export function getEnabledSocialProviders(): {
  github: boolean;
  google: boolean;
} {
  return {
    github: isProviderConfigured("GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET"),
    google: isProviderConfigured("GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"),
  };
}

// Return type intentionally inferred: betterAuth() returns an instance
// specialised to this exact config, which is what downstream callers rely on.
// oxlint-disable-next-line typescript/explicit-function-return-type
function createAuth() {
  const db = getDb();
  if (db === undefined) {
    throw new Error(
      "Cannot initialise better-auth before the database is connected.",
    );
  }

  // Fail closed in production if no (sufficiently long) secret is set; in dev a
  // stable, gitignored local secret is generated — never a public constant.
  const secret = resolveAuthSecret();

  return betterAuth({
    database: mongodbAdapter(db),
    secret,
    baseURL: process.env["BETTER_AUTH_URL"] ?? "http://localhost:5005",
    basePath: "/api/auth",
    // In dev, Vite serves the app at BOTH http://localhost:3000 and
    // http://127.0.0.1:3000 (it prints both). better-auth's CSRF/origin check
    // rejects a credentialed auth POST (sign-in/sign-out, which carry the
    // session cookie) from any origin not in this list with a 403 — so a user
    // who opened the 127.0.0.1 URL couldn't log in. Trust both dev origins;
    // prod stays locked to the single canonical frontend origin. getFrontendUrl()
    // (== http://localhost:3000 in dev) remains the canonical one used for the
    // verification/reset callback URLs.
    trustedOrigins: isDevEnvironment()
      ? [getFrontendUrl(), "http://127.0.0.1:3000"]
      : [getFrontendUrl()],
    user: {
      additionalFields: {
        // Combined newsletter/marketing opt-in, captured on the signup form and
        // mirrored (with a timestamp + consent version) into the app `users`
        // document by the create.after hook below.
        marketingConsent: {
          type: "boolean",
          required: false,
          input: true,
          defaultValue: false,
        },
        // Social-sign-in provenance. `input: false` so a client cannot inject
        // them on email/password signup — they are only ever set server-side by
        // a provider's `mapProfileToUser` (below). Forwarded into the app
        // `users` document by the create.after hook.
        isGithubUser: {
          type: "boolean",
          required: false,
          input: false,
          defaultValue: false,
        },
        githubUsername: { type: "string", required: false, input: false },
        githubUrl: { type: "string", required: false, input: false },
        isGoogleUser: {
          type: "boolean",
          required: false,
          input: false,
          defaultValue: false,
        },
        // Carries the auto-derived-username "please rename" flag from the
        // create.before hook to the create.after hook (which writes the app
        // `users` doc). `input: false` so a client cannot set it.
        needsToChangeName: {
          type: "boolean",
          required: false,
          input: false,
          defaultValue: false,
        },
      },
    },
    // A social sign-in whose verified email matches an existing account links
    // into that account instead of creating a duplicate (so "log in with
    // GitHub/Google" identifies the user by email). We rely on the provider's
    // own verified-email assertion (GitHub /user/emails, Google
    // `email_verified`) and deliberately DO NOT list providers in
    // `trustedProviders`: that would bypass the verified check and allow an
    // account takeover via a pre-registered, unverified email. Local accounts
    // are already verified (requireEmailVerification below).
    account: {
      accountLinking: {
        enabled: true,
      },
    },
    // GitHub / Google OAuth. Each provider is only registered when both of its
    // env vars are set, so a self-hoster can enable either, both, or neither.
    // The OAuth callback is served automatically by the `/api/auth/*` handler
    // at `${BETTER_AUTH_URL}/api/auth/callback/<provider>` — register that exact
    // URL in the provider's OAuth app. `mapProfileToUser` captures the fields we
    // surface; it runs only on first create (not on later sign-ins).
    socialProviders: {
      ...(isProviderConfigured("GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET")
        ? {
            github: {
              clientId: process.env["GITHUB_CLIENT_ID"] as string,
              clientSecret: process.env["GITHUB_CLIENT_SECRET"] as string,
              mapProfileToUser: (profile: {
                login: string;
                html_url: string;
              }) => ({
                isGithubUser: true,
                githubUsername: profile.login,
                githubUrl: profile.html_url,
              }),
            },
          }
        : {}),
      ...(isProviderConfigured("GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET")
        ? {
            google: {
              clientId: process.env["GOOGLE_CLIENT_ID"] as string,
              clientSecret: process.env["GOOGLE_CLIENT_SECRET"] as string,
              mapProfileToUser: () => ({ isGoogleUser: true }),
            },
          }
        : {}),
    },
    emailAndPassword: {
      enabled: true,
      // Users must confirm their email before they can sign in.
      requireEmailVerification: true,
      // SECURITY: after a recovery-flow password reset, kill every existing
      // session (a stolen/replayed token must not survive account recovery).
      // The authenticated in-app change path already revokes; this covers the
      // forgot-password flow which is the one that matters post-compromise.
      revokeSessionsOnPasswordReset: true,
      // better-auth deletes the DB sessions; also flush our app-level LRU token
      // cache so a cached positive can't keep authenticating after the reset.
      onPasswordReset: async ({ user }) => {
        flushTokenCacheForUid(user.id);
      },
      sendResetPassword: async ({ user, url }) => {
        if (isDevEnvironment()) {
          Logger.info(`Password reset link for ${user.email}: ${url}`);
        }
        await EmailQueue.sendForgotPasswordEmail(user.email, user.name, url);
      },
    },
    emailVerification: {
      // Send the confirmation ("registration confirmation") email on signup and
      // again on each unverified sign-in attempt. better-auth only re-sends on
      // sign-in when `sendOnSignIn` is set — without it, an unverified login
      // throws EMAIL_NOT_VERIFIED and sends nothing (so the resend silently
      // fails while the UI still claims a new link was sent).
      sendOnSignUp: true,
      sendOnSignIn: true,
      // Do NOT auto-sign-in after verification. The verify link is opened as a
      // browser navigation, so the issued session's `set-auth-token` header is
      // never seen by the bearer auth-client (it only captures the token from
      // its own fetch responses) — the token never reaches localStorage. But the
      // created session ALSO sets a cookie on the API origin, which the SPA's
      // get-session then picks up: it thinks the user is signed in and loads
      // their data with an empty Bearer -> 401 on every endpoint (phantom login).
      // With bearer transport the clean flow is: verify -> /verify landing ->
      // log in (the sign-in fetch captures the token). So keep this false.
      autoSignInAfterVerification: false,
      sendVerificationEmail: async ({ user, url }) => {
        const link = withFrontendVerifyCallback(url);
        if (isDevEnvironment()) {
          Logger.info(`Email verification link for ${user.email}: ${link}`);
        }
        await EmailQueue.sendVerificationEmail(user.email, user.name, link);
      },
      // Welcome email — sent only once the user has confirmed their address.
      afterEmailVerification: async (user) => {
        await EmailQueue.sendWelcomeEmail(user.email, user.name);
      },
    },
    databaseHooks: {
      user: {
        create: {
          // Server-side signup gate. This replaces the old authenticated
          // `POST /users/signup` controller: with required verification there
          // is no session right after signup, so the app `users` document is
          // created here instead of from the client.
          before: async (user) => {
            const email = user.email;
            const social = user as typeof user & {
              isGithubUser?: boolean;
              isGoogleUser?: boolean;
              githubUsername?: string;
            };
            const isSocial =
              social.isGithubUser === true || social.isGoogleUser === true;

            const config = await getCachedConfiguration();
            if (!config.users.signUp) {
              throw APIError.from("SERVICE_UNAVAILABLE", {
                message: "Sign up is temporarily disabled",
                code: "SIGNUP_DISABLED",
              });
            }
            if (email.endsWith("@tidal.lol") || email.endsWith("@selfbot.cc")) {
              throw APIError.from("BAD_REQUEST", {
                message: "Invalid domain",
                code: "INVALID_DOMAIN",
              });
            }

            if (isSocial) {
              // The provider's display name is not a valid typing username, so
              // derive a unique one from the best identity hints (the derived
              // name is blocklist-checked inside deriveSocialUsername). The
              // email is checked against the blocklist here.
              if (await BlocklistDal.contains({ email })) {
                throw APIError.from("CONFLICT", {
                  message: "Username or email blocked",
                  code: "USER_BLOCKED",
                });
              }
              const emailLocalPart = email.split("@")[0];
              const { name: derivedName, needsToChangeName } =
                await deriveSocialUsername(
                  social.isGithubUser === true
                    ? [social.githubUsername, user.name, emailLocalPart]
                    : [user.name, emailLocalPart],
                );
              // Carry both the derived name and the rename flag forward on the
              // user record (needsToChangeName is an input:false additional
              // field) so the after hook can persist them with no out-of-band
              // state.
              return {
                data: { ...user, name: derivedName, needsToChangeName },
              };
            }

            // Email/password signup: the username was chosen by the user and
            // already format/profanity-validated at the API boundary.
            const name = user.name;
            if (!(await UserDAL.isNameAvailable(name, ""))) {
              throw APIError.from("CONFLICT", {
                message: "Username unavailable",
                code: "USERNAME_UNAVAILABLE",
              });
            }
            if (await BlocklistDal.contains({ name, email })) {
              throw APIError.from("CONFLICT", {
                message: "Username or email blocked",
                code: "USER_BLOCKED",
              });
            }
            return undefined;
          },
          after: async (user) => {
            const extra = user as typeof user & {
              marketingConsent?: boolean;
              isGithubUser?: boolean;
              isGoogleUser?: boolean;
              githubUsername?: string;
              githubUrl?: string;
              needsToChangeName?: boolean;
            };

            await UserDAL.addUser(user.name, user.email, user.id, {
              marketingConsent: extra.marketingConsent,
              isGithubUser: extra.isGithubUser === true ? true : undefined,
              isGoogleUser: extra.isGoogleUser === true ? true : undefined,
              githubUsername: extra.githubUsername,
              githubUrl: extra.githubUrl,
              needsToChangeName:
                extra.needsToChangeName === true ? true : undefined,
            });
            void addImportantLog(
              "user_created",
              `${user.name} ${user.email}`,
              user.id,
            );
          },
        },
      },
    },
    // better-auth rate-limits auth routes in production by default. The old
    // `POST /users/signup` endpoint (now removed) had its own `userSignup`
    // limit; re-apply tighter limits here for the sensitive flows. These rules
    // only take effect when rate limiting is enabled (production), so local dev
    // is unaffected.
    rateLimit: {
      // Persist counters in the database (Mongo adapter) instead of per-process
      // memory, so limits are shared across PM2 cluster forks and survive
      // restarts (in-memory storage multiplied every limit by the fork count).
      storage: "database",
      customRules: {
        "/sign-up/email": { window: 60, max: 5 },
        "/send-verification-email": { window: 60, max: 5 },
        "/request-password-reset": { window: 60, max: 5 },
        "/sign-in/email": { window: 60, max: 10 },
      },
    },
    plugins: [bearer()],
  });
}

export type Auth = ReturnType<typeof createAuth>;

let auth: Auth | undefined;

/**
 * Initialise the self-hosted authentication layer (better-auth).
 * Must be called AFTER the MongoDB connection is established — better-auth
 * stores its `user`/`account`/`session`/`verification` collections in the same
 * database via the official mongodb driver.
 */
export function init(): void {
  auth = createAuth();
  Logger.success("better-auth initialized");
}

/** The initialised better-auth instance. Throws if used before {@link init}. */
export function getAuth(): Auth {
  if (auth === undefined) {
    throw new Error("better-auth is not initialized");
  }
  return auth;
}
