// SPDX-License-Identifier: AGPL-3.0-only
import cors from "cors";
import helmet from "helmet";
import { toNodeHandler, fromNodeHeaders } from "better-auth/node";
import { addApiRoutes } from "./api/routes";
import express, { urlencoded, json } from "express";
import { getAuth, getEnabledSocialProviders } from "./init/better-auth";
import { userHasPassword } from "./utils/auth";
import contextMiddleware from "./middlewares/context";
import errorHandlingMiddleware from "./middlewares/error";
import {
  badAuthRateLimiterHandler,
  rootRateLimiter,
} from "./middlewares/rate-limit";
import { compatibilityCheckMiddleware } from "./middlewares/compatibilityCheck";
import { COMPATIBILITY_CHECK_HEADER } from "@monkeytype/contracts";
import { createETagGenerator } from "./utils/etag";
import { v4RequestBody } from "./middlewares/utility";
import { getFrontendUrl, isDevEnvironment } from "./utils/misc";

const etagFn = createETagGenerator({ weak: true });

// Origins allowed to make credentialed cross-origin requests. Matches
// better-auth's `trustedOrigins` (the frontend, plus the two dev origins Vite
// serves). Anything else is rejected instead of reflected.
function buildCorsAllowlist(): string[] {
  const list = [getFrontendUrl()];
  if (isDevEnvironment()) {
    list.push("http://127.0.0.1:3000", "http://localhost:3000");
  }
  return Array.from(new Set(list));
}

// Express `trust proxy` controls how `req.ip` / X-Forwarded-For are resolved,
// which is what the rate limiters key on. Default to 1 hop (previous behavior);
// operators behind Cloudflare+nginx should set TRUST_PROXY to the real hop
// count or a comma-separated list of trusted proxy CIDRs so `req.ip` is the
// genuine client IP and cannot be spoofed via forwarded headers.
function resolveTrustProxy(): boolean | number | string {
  const raw = process.env["TRUST_PROXY"];
  if (raw === undefined || raw === "") return 1;
  if (raw === "true") return true;
  if (raw === "false") return false;
  const asNumber = Number(raw);
  if (Number.isInteger(asNumber)) return asNumber;
  return raw; // comma-separated CIDR/IP list or a named preset
}

/**
 * Auth bridge endpoints that don't fit the ts-rest contract layer (they exchange
 * cookie sessions / mint tokens for the bearer-transport SPA).
 */
function addAuthBridgeRoutes(app: express.Application): void {
  // Bridge the cookie session established by an OAuth redirect into a bearer
  // token the SPA can store. A social sign-in finishes as a top-level browser
  // navigation, so the `set-auth-token` header better-auth issues on the
  // callback response is never seen by the auth-client fetch — but the session
  // cookie IS set on this origin. The SPA calls this once on the OAuth landing
  // (with credentials) to obtain its bearer token.
  app.get("/api/oauth-token", (req, res, next) => {
    void (async () => {
      const session = await getAuth().api.getSession({
        headers: fromNodeHeaders(req.headers),
      });
      if (session === null) {
        res.status(401).json({ token: null });
        return;
      }
      res.json({ token: session.session.token });
    })().catch(next);
  });

  // Mint a fresh session for a PASSWORDLESS (social-only) user from their
  // current valid one. Sensitive actions require a "fresh" token
  // (requireFreshToken); a password user obtains one by re-entering their
  // password (sign-in mints a fresh session). A social-only user has no password
  // to re-confirm with, so their authenticated session is the only identity
  // proof available — let them refresh it directly. Gated to passwordless
  // accounts: an account WITH a password must still re-enter it, preserving the
  // freshness protection against a leaked token for those users.
  app.post("/api/auth-refresh", (req, res, next) => {
    void (async () => {
      const auth = getAuth();
      const session = await auth.api.getSession({
        headers: fromNodeHeaders(req.headers),
      });
      if (session === null) {
        res.status(401).json({ token: null });
        return;
      }
      if (await userHasPassword(session.user.id)) {
        res.status(403).json({ token: null });
        return;
      }
      const ctx = await auth.$context;
      const fresh = await ctx.internalAdapter.createSession(
        session.user.id,
        false,
      );
      res.json({ token: fresh.token });
    })().catch(next);
  });

  // Which social providers are configured, so the login page only renders the
  // buttons that will actually work.
  app.get("/api/social-providers", (_req, res) => {
    res.json(getEnabledSocialProviders());
  });
}

function buildApp(): express.Application {
  const app = express();

  // Resolved early: req.ip (used by the rate limiters) depends on it.
  app.set("trust proxy", resolveTrustProxy());

  const corsAllowlist = buildCorsAllowlist();

  // CORS first so it also covers the /api/auth/* routes mounted below.
  // `set-auth-token` is exposed so the browser client can read the bearer token
  // better-auth issues on sign-in/sign-up. The origin is validated against an
  // explicit allowlist (not reflected) because credentials are allowed — a
  // reflect-any-origin policy with credentials is an over-broad trust boundary.
  app.use(
    cors({
      origin: (origin, callback) => {
        // No Origin header (same-origin, curl, server-to-server) is allowed.
        if (origin === undefined || corsAllowlist.includes(origin)) {
          callback(null, true);
          return;
        }
        callback(null, false);
      },
      credentials: true,
      exposedHeaders: [COMPATIBILITY_CHECK_HEADER, "set-auth-token"],
    }),
  );

  // Security headers BEFORE the auth handler so /api/auth/* responses are also
  // covered (better-auth emits none of its own). helmet does not consume the
  // request body, so it is safe to run ahead of the raw-body auth handler.
  app.use(helmet());

  // better-auth's handler must run BEFORE express.json() (it needs the raw
  // request body). getAuth() is resolved lazily per-request because the app is
  // built at import time, before the database connection / auth init.
  app.all("/api/auth/*splat", (req, res, next) => {
    void toNodeHandler(getAuth())(req, res).catch(next);
  });

  app.use(urlencoded({ extended: true }));
  app.use(json());

  app.use(compatibilityCheckMiddleware);
  app.use(contextMiddleware);

  app.use(badAuthRateLimiterHandler);
  app.use(rootRateLimiter);

  // Auth bridge endpoints. Mounted AFTER the rate limiters (so they're throttled
  // like the rest of the API) but they don't use the ts-rest contract layer.
  // None needs the raw body, so unlike the /api/auth/*splat handler they can sit
  // after express.json().
  addAuthBridgeRoutes(app);

  app.use(v4RequestBody);

  app.set("etag", etagFn);

  addApiRoutes(app);

  app.use(errorHandlingMiddleware);

  return app;
}

export default buildApp();
