// SPDX-License-Identifier: AGPL-3.0-only
import { randomBytes } from "crypto";
import { existsSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { isDevEnvironment } from "../utils/misc";
import Logger from "../utils/logger";

const MIN_SECRET_LENGTH = 32;
// Persisted, gitignored dev-only secret so local sessions survive `tsx watch`
// restarts without baking a public constant into the source (the old
// "dev-insecure-better-auth-secret" was a known value that signed real tokens).
const DEV_SECRET_FILE = join(__dirname, "../../.dev-auth-secret");

let cachedSecret: string | undefined;

/**
 * Resolve the better-auth signing secret.
 * - Production (MODE!=dev): `BETTER_AUTH_SECRET` is REQUIRED and must be long
 *   enough; otherwise we fail closed (throw) rather than sign tokens weakly.
 * - Development: if the env var is unset we generate a random secret once and
 *   persist it to a gitignored file, so it is stable across restarts but never a
 *   shared/known constant. Never use this path on a publicly reachable host
 *   (dev binds to loopback — see server.ts).
 */
export function resolveAuthSecret(): string {
  if (cachedSecret !== undefined) return cachedSecret;

  const fromEnv = process.env["BETTER_AUTH_SECRET"];
  if (fromEnv !== undefined && fromEnv !== "") {
    if (fromEnv.length < MIN_SECRET_LENGTH && !isDevEnvironment()) {
      throw new Error(
        `BETTER_AUTH_SECRET is too short (min ${MIN_SECRET_LENGTH} chars).`,
      );
    }
    cachedSecret = fromEnv;
    return cachedSecret;
  }

  if (!isDevEnvironment()) {
    throw new Error(
      "BETTER_AUTH_SECRET is not set. Generate one with: node -e \"console.log(require('crypto').randomBytes(32).toString('hex'))\"",
    );
  }

  // Dev only: reuse or lazily create a persisted local secret.
  try {
    if (existsSync(DEV_SECRET_FILE)) {
      const existing = readFileSync(DEV_SECRET_FILE, "utf8").trim();
      if (existing.length >= MIN_SECRET_LENGTH) {
        cachedSecret = existing;
        return cachedSecret;
      }
    }
    const generated = randomBytes(32).toString("hex");
    writeFileSync(DEV_SECRET_FILE, generated, { mode: 0o600 });
    Logger.warning(
      "BETTER_AUTH_SECRET not set — generated a local dev secret (.dev-auth-secret). Set BETTER_AUTH_SECRET explicitly for production.",
    );
    cachedSecret = generated;
    return cachedSecret;
  } catch {
    // Filesystem unavailable (read-only container, etc.) — fall back to an
    // ephemeral per-process secret. Sessions reset on restart but no constant
    // is leaked.
    cachedSecret = randomBytes(32).toString("hex");
    Logger.warning(
      "BETTER_AUTH_SECRET not set and could not persist a dev secret — using an ephemeral per-process secret.",
    );
    return cachedSecret;
  }
}
