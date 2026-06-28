// SPDX-License-Identifier: AGPL-3.0-only
import {
  AppRouter,
  initClient,
  tsRestFetchApi,
  type ApiFetcherArgs,
} from "@ts-rest/core";
import { envConfig } from "virtual:env-config";
import { getIdToken, handleSessionExpired } from "../../auth-client";
import {
  COMPATIBILITY_CHECK,
  COMPATIBILITY_CHECK_HEADER,
} from "@monkeytype/contracts";
import { addBanner } from "../../states/banners";

let bannerShownThisSession = false;

export let lastSeenServerCompatibility: number | undefined;

function timeoutSignal(ms: number): AbortSignal {
  const ctrl = new AbortController();
  setTimeout(() => ctrl.abort(new Error("request timed out")), ms);
  return ctrl.signal;
}

function buildApi(timeout: number): (args: ApiFetcherArgs) => Promise<{
  status: number;
  body: unknown;
  headers: Headers;
}> {
  return async (request: ApiFetcherArgs) => {
    try {
      const token = await getIdToken();
      if (token !== null) {
        request.headers["Authorization"] = `Bearer ${token}`;
      }

      const usePolyfill = AbortSignal?.timeout === undefined;

      request.fetchOptions = {
        ...request.fetchOptions,
        signal: usePolyfill
          ? timeoutSignal(timeout)
          : AbortSignal.timeout(timeout),
      };
      const response = await tsRestFetchApi(request);

      // We attached a bearer token but the backend rejected the session as dead
      // ("Token expired/revoked - please login again"). Self-heal: purge the
      // token and flip the app to logged-out so the user need not reload. Gated
      // on `token` (we actually sent one) and the specific "please login again"
      // message so freshness-gated and ape-key 401s don't trip it. Idempotent in
      // the handler, so the burst of concurrent 401s a page-load fires is fine.
      if (
        response.status === 401 &&
        token !== null &&
        typeof (response.body as { message?: unknown } | null)?.message ===
          "string" &&
        (response.body as { message: string }).message.includes(
          "please login again",
        )
      ) {
        void handleSessionExpired();
      }

      if (response.status >= 400) {
        console.error(`${request.method} ${request.path} failed`, {
          status: response.status,
          ...(response.body as object),
        });
      }

      const compatibilityCheckHeader = response.headers.get(
        COMPATIBILITY_CHECK_HEADER,
      );

      if (compatibilityCheckHeader !== null) {
        lastSeenServerCompatibility = parseInt(compatibilityCheckHeader);
      }

      if (compatibilityCheckHeader !== null && !bannerShownThisSession) {
        const backendCheck = parseInt(compatibilityCheckHeader);
        if (backendCheck !== COMPATIBILITY_CHECK) {
          const message =
            backendCheck > COMPATIBILITY_CHECK
              ? `Looks like the client and server versions are mismatched (backend is newer). Please refresh the page.`
              : `Looks like the server wasn't deployed correctly. If this message persists, contact support.`;
          addBanner({
            level: "error",
            text: message,
          });
          bannerShownThisSession = true;
        }
      }

      return response;
    } catch (e: Error | unknown) {
      let message = "Unknown error";

      if (e instanceof Error) {
        if (e.message.includes("timed out")) {
          message = "request took too long to complete";
        } else {
          message = e.message;
        }
      }

      return {
        status: 500,
        body: { message },
        headers: new Headers(),
      };
    }
  };
}

// oxlint-disable-next-line explicit-function-return-type
export function buildClient<T extends AppRouter>(
  contract: T,
  baseUrl: string,
  timeout: number = 10_000,
) {
  return initClient(contract, {
    baseUrl: baseUrl,
    jsonQuery: true,
    api: buildApi(timeout),
    baseHeaders: {
      Accept: "application/json",
      "X-Client-Version": envConfig.clientVersion,
    },
  });
}
