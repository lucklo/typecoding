// SPDX-License-Identifier: AGPL-3.0-only
import { createAuthClient } from "better-auth/client";
import { inferAdditionalFields } from "better-auth/client/plugins";
import { envConfig } from "virtual:env-config";

// The backend issues a session token via the `set-auth-token` response header
// (better-auth bearer plugin). We persist it and attach it as a Bearer token on
// every request — both the auth client's own calls and the main API (Ape).
const TOKEN_KEY = "betterAuthToken";

export function getStoredToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}

export function setStoredToken(token: string | null): void {
  if (token === null || token === "") {
    localStorage.removeItem(TOKEN_KEY);
  } else {
    localStorage.setItem(TOKEN_KEY, token);
  }
}

export const authClient = createAuthClient({
  baseURL: `${envConfig.backendUrl}/api/auth`,
  // Mirror the backend's `user.additionalFields` so the typed client accepts the
  // marketing-consent flag on signUp.email.
  plugins: [
    inferAdditionalFields({
      user: {
        marketingConsent: { type: "boolean", input: true, required: false },
        isGithubUser: { type: "boolean", input: false, required: false },
        githubUsername: { type: "string", input: false, required: false },
        githubUrl: { type: "string", input: false, required: false },
        isGoogleUser: { type: "boolean", input: false, required: false },
      },
    }),
  ],
  fetchOptions: {
    auth: {
      type: "Bearer",
      token: () => getStoredToken() ?? "",
    },
    onSuccess: (ctx) => {
      const token = ctx.response.headers.get("set-auth-token");
      if (token !== null && token !== "") {
        setStoredToken(token);
      }
    },
  },
});
