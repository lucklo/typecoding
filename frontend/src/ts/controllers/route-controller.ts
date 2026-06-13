// SPDX-License-Identifier: AGPL-3.0-only
import * as PageController from "./page-controller";
import * as PageTransition from "../legacy-states/page-transition";
import { isAuthAvailable } from "../auth-client";
import { completeSocialSignIn } from "../auth";
import { isAuthenticated } from "../states/core";
import { getSnapshot } from "../db";
import { navigationEvent, type NavigateOptions } from "../events/navigation";
import { authEvent } from "../events/auth";
import { setSettingsTab, settingsTabFromParam } from "../states/settings-tab";
import {
  showErrorNotification,
  showSuccessNotification,
} from "../states/notifications";

//source: https://www.youtube.com/watch?v=OstALBk-jTc
// https://www.youtube.com/watch?v=OstALBk-jTc

function pathToRegex(path: string): RegExp {
  return new RegExp(`^${path.replace(/\//g, "\\/").replace(/:\w+/g, "(.+)")}$`);
}

function getParams(match: {
  route: Route;
  result: RegExpMatchArray;
}): Record<string, string> {
  const values = match.result.slice(1);
  const keys = Array.from(match.route.path.matchAll(/:(\w+)/g)).map(
    (result) => result[1],
  );

  const a = keys.map((key, index) => [key, values[index]]);
  return Object.fromEntries(a) as Record<string, string>;
}

type Route = {
  path: string;
  load: (
    params: Record<string, string>,
    navigateOptions: NavigateOptions,
  ) => Promise<void>;
};

const route404: Route = {
  path: "404",
  load: async (_params, options) => {
    await PageController.change("404", options);
  },
};

// NOTE: new routes need no server config — both dev (vite) and prod
// (nginx `try_files ... /index.html`) fall back to the SPA shell for unknown paths.
const routes: Route[] = [
  {
    path: "/",
    load: async (_params, options) => {
      await PageController.change("code", options);
    },
  },
  {
    path: "/verify",
    load: async (_params, options) => {
      // Landing page after the user clicks the email-confirmation link. With
      // bearer-token transport the SPA has no session here, so confirm success
      // and send them to log in.
      showSuccessNotification("Email confirmed! Please log in to continue.");
      await navigate("/login", options);
    },
  },
  {
    path: "/oauth",
    load: async (_params, options) => {
      // Landing after a social (GitHub/Google) OAuth redirect. The session is a
      // cookie on the API origin; exchange it for a bearer token and load the
      // user. The guard short-circuits the re-entry caused by the post-login
      // navigation (authStateChanged -> navigate to the current path), which
      // then bounces us to home.
      if (isAuthenticated()) {
        await navigate("/", options);
        return;
      }
      const result = await completeSocialSignIn();
      if (!result.success) {
        showErrorNotification(`Failed to sign in: ${result.message}`);
        await navigate("/login", options);
      }
    },
  },
  {
    path: "/reset-password",
    load: async (_params, options) => {
      // Landing page for the emailed password-reset link. better-auth has
      // already verified the token server-side and redirected here with it in
      // the query string (or `?error=...`); the page reads it and lets the user
      // set a new password.
      await PageController.change("resetPassword", options);
    },
  },
  {
    path: "/code",
    load: async (_params, options) => {
      await PageController.change("code", options);
    },
  },
  {
    path: "/settings",
    load: async (_params, options) => {
      // runs on every navigation to /settings (incl. same-path ?tab= changes)
      setSettingsTab(
        settingsTabFromParam(
          new URLSearchParams(window.location.search).get("tab"),
        ),
      );
      await PageController.change("settings", options);
    },
  },
  {
    path: "/login",
    load: async (_params, options) => {
      if (!isAuthAvailable()) {
        await navigate("/", options);
        return;
      }
      if (isAuthenticated()) {
        await navigate("/account", options);
        return;
      }
      // A failed/cancelled social sign-in redirects here with ?error=<reason>
      // (errorCallbackURL). Surface it, then strip it so a refresh doesn't
      // re-show the message.
      const error = new URLSearchParams(window.location.search).get("error");
      if (error !== null && error !== "") {
        showErrorNotification(
          error === "access_denied"
            ? "Sign-in was cancelled."
            : `Could not sign in: ${error.replace(/_/g, " ")}`,
        );
        history.replaceState(null, "", window.location.pathname);
      }
      await PageController.change("login", options);
    },
  },
  {
    path: "/account",
    load: async (_params, options) => {
      if (!isAuthAvailable()) {
        await navigate("/", options);
        return;
      }
      if (!isAuthenticated()) {
        await navigate("/login", options);
        return;
      }
      await PageController.change("account", options);
    },
  },
  {
    // merged into /settings as the "account" tab; redirect old links there
    path: "/account-settings",
    load: async (_params, options) => {
      await navigate("/settings?tab=account", options);
    },
  },
  {
    path: "/profile",
    load: async (_params, options) => {
      await PageController.change("profileSearch", options);
    },
  },
  {
    path: "/profile/:uidOrName",
    load: async (params, options) => {
      await PageController.change("profile", {
        ...options,
        force: true,
        params: {
          uidOrName: params["uidOrName"] as string,
        },
        data: options.data,
      });
    },
  },
  {
    path: "/friends",
    load: async (_params, options) => {
      if (!isAuthAvailable()) {
        await navigate("/", options);
        return;
      }
      if (!isAuthenticated()) {
        await navigate("/login", options);
        return;
      }

      await PageController.change("friends", options);
    },
  },
  {
    path: "/dashboard",
    load: async (_params, options) => {
      if (!isAuthAvailable()) {
        await navigate("/", options);
        return;
      }
      if (!isAuthenticated()) {
        await navigate("/login", options);
        return;
      }
      if (getSnapshot()?.isAdmin !== true) {
        await navigate("/", options);
        return;
      }
      await PageController.change("dashboard", options);
    },
  },
];

export async function navigate(
  url = window.location.pathname +
    window.location.search +
    window.location.hash,
  options = {} as NavigateOptions,
): Promise<void> {
  if (!options.force && PageTransition.get()) {
    console.debug(`navigate: ${url} ignored, page transition in progress`);
    return;
  }

  url = url.replace(/\/$/, "");
  if (url === "") url = "/";

  // only push to history if we're navigating to a different URL
  const currentUrl = new URL(window.location.href);
  const targetUrl = new URL(url, window.location.origin);

  if (
    currentUrl.pathname + currentUrl.search + currentUrl.hash !==
    targetUrl.pathname + targetUrl.search + targetUrl.hash
  ) {
    history.pushState(null, "", url);
  }

  await router(options);
}

async function router(options = {} as NavigateOptions): Promise<void> {
  const matches = routes.map((r) => {
    return {
      route: r,
      result: location.pathname.match(pathToRegex(r.path)),
    };
  });

  const match = matches.find((m) => m.result !== null) as {
    route: Route;
    result: RegExpMatchArray;
  };

  if (match === undefined) {
    await route404.load(
      {},
      {
        force: true,
      },
    );
    return;
  }

  await match.route.load(getParams(match), options);
}

window.addEventListener("popstate", () => {
  void router();
});

document.addEventListener("DOMContentLoaded", () => {
  document.body.addEventListener("click", (e) => {
    const target = e?.target as HTMLLinkElement;
    if (target.matches("[router-link]") && target?.href) {
      e.preventDefault();
      void navigate(target.href);
    }
  });
});

navigationEvent.subscribe(({ url, options }) => {
  void navigate(url, options);
});

authEvent.subscribe((event) => {
  if (event.type === "authStateChanged") {
    let keyframes = [
      {
        percentage: 90,
        durationMs: 1000,
        text: "Downloading user data...",
      },
    ];

    //undefined means navigate to whatever the current window.location.pathname is
    void navigate(undefined, {
      force: true,
      loadingOptions: {
        loadingMode: () => {
          if (event.data.isUserSignedIn) {
            return "sync";
          } else {
            return "none";
          }
        },
        loadingPromise: async () => {
          await event.data.loadPromise;
        },
        style: "bar",
        keyframes: keyframes,
      },
    }).finally(() => {
      document.body.classList.remove("loading");
    });
  }
});
