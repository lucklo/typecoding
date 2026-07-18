// SPDX-License-Identifier: AGPL-3.0-only
import { tryCatch } from "@monkeytype/util/trycatch";

import Ape from "./ape";
import {
  AuthUser,
  SocialProvider,
  isAuthAvailable,
  signOut as authSignOut,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  resetPassword as authResetPassword,
  signInWithSocialProvider,
  captureOAuthSession,
} from "./auth-client";
import { waitForPresetsReady } from "./collections/presets";
import { waitForTagsReady } from "./collections/tags";
import { updateFromServer as updateConfigFromServer } from "./config/remote";
import * as DB from "./db";
import { authEvent } from "./events/auth";
import { isAuthenticated, setUserId } from "./states/core";
import { showLoaderBar, hideLoaderBar } from "./states/loader-bar";
import {
  showNoticeNotification,
  showErrorNotification,
  showSuccessNotification,
} from "./states/notifications";
import {
  loadCodeHistoryFromServer,
  loadCodeProgressFromServer,
  reconcileXp,
} from "./test/code/sync";
import { createErrorMessage } from "./utils/error";
import { SnapshotInitError } from "./utils/snapshot-init-error";

export type AuthResult =
  | {
      success: true;
    }
  | {
      success: false;
      message: string;
    };

export async function sendVerificationEmail(): Promise<void> {
  if (!isAuthAvailable()) {
    showErrorNotification("Authentication uninitialized", { durationMs: 3000 });
    return;
  }

  showLoaderBar();
  const response = await Ape.users.verificationEmail();
  if (response.status !== 200) {
    hideLoaderBar();
    showErrorNotification("Failed to request verification email", { response });
  } else {
    hideLoaderBar();
    showSuccessNotification("Verification email sent");
  }
}

async function getDataAndInit(): Promise<boolean> {
  try {
    console.log("getting account data");
    const snapshot = await DB.initSnapshot();
    //TODO: preload collections for now, remove when __nonReactive is removed from collections
    await waitForPresetsReady();
    await waitForTagsReady();

    if (snapshot === false) {
      throw new Error(
        "Snapshot didn't initialize due to lacking authentication even though user is authenticated",
      );
    }

    await updateConfigFromServer();
    await loadCodeProgressFromServer();
    await loadCodeHistoryFromServer();
    // Credit XP for files completed while signed out (must run after the merged
    // progress has been pushed — the server validates claims against it).
    const reward = await reconcileXp();
    if (reward !== null && reward.xpGained > 0) {
      DB.applyCodeCompletionReward(reward.xpGained, reward.dailyStreak);
      const files = `${reward.creditedCount} file${
        reward.creditedCount === 1 ? "" : "s"
      }`;
      const bundles =
        reward.bundlesCredited > 0
          ? ` and ${reward.bundlesCredited} bundle${
              reward.bundlesCredited === 1 ? "" : "s"
            }`
          : "";
      showSuccessNotification(
        `Earned ${reward.xpGained} XP for ${files}${bundles} you completed before signing in`,
      );
    }
    return true;
  } catch (error) {
    console.error(error);
    if (error instanceof SnapshotInitError) {
      if (error.responseCode === 429) {
        showNoticeNotification(
          "Doing so will save you bandwidth, make the next test be ready faster and will not sign you out (which could mean your new personal best would not save to your account).",
          {
            durationMs: 0,
          },
        );
        showNoticeNotification(
          "You will run into this error if you refresh the website to restart the test. It is NOT recommended to do that. Instead, use tab + enter or just tab (with quick tab mode enabled) to restart the test.",
          {
            durationMs: 0,
          },
        );
      }

      showErrorNotification(`Failed to get user data: ${error.message}`);
    } else {
      showErrorNotification("Failed to get user data", { error });
    }
    return false;
  }
}

export async function loadUser(_user: AuthUser): Promise<void> {
  if (!(await getDataAndInit())) {
    signOut();
    return;
  }
  authEvent.dispatch({ type: "snapshotUpdated", data: { isInitial: true } });
}

export async function onAuthStateChanged(
  authInitialisedAndConnected: boolean,
  user: AuthUser | null,
): Promise<void> {
  console.debug(`account controller ready`);

  let userPromise: Promise<void> = Promise.resolve();

  if (authInitialisedAndConnected) {
    console.debug(`auth state changed, user ${user ? "true" : "false"}`);
    if (user) {
      setUserId(user.uid);
      userPromise = loadUser(user);
    } else {
      setUserId(null);
      DB.setSnapshot(undefined);
    }
  }

  authEvent.dispatch({
    type: "authStateChanged",
    data: { isUserSignedIn: user !== null, loadPromise: userPromise },
  });
}

export async function signIn(
  email: string,
  password: string,
  rememberMe: boolean,
): Promise<AuthResult> {
  if (!isAuthAvailable()) {
    return { success: false, message: "Authentication uninitialized" };
  }

  const { data: user, error } = await tryCatch(
    signInWithEmailAndPassword(email, password, rememberMe),
  );

  if (error !== null) {
    // Sign-in is blocked until the email is confirmed; the backend re-sends the
    // confirmation link on each unverified attempt.
    if (error.message.toLowerCase().includes("verif")) {
      return {
        success: false,
        message:
          "Please confirm your email first. We've sent you a new confirmation link.",
      };
    }
    return { success: false, message: error.message };
  }

  await onAuthStateChanged(true, user);
  return { success: true };
}

/**
 * Begin a social (GitHub/Google) sign-in. Redirects to the provider; the
 * returned promise rarely resolves because the browser navigates away. The flow
 * completes back on the `/oauth` route via {@link completeSocialSignIn}.
 */
export async function socialSignIn(
  provider: SocialProvider,
): Promise<AuthResult> {
  if (!isAuthAvailable()) {
    return { success: false, message: "Authentication uninitialized" };
  }

  const { error } = await tryCatch(signInWithSocialProvider(provider));
  if (error !== null) {
    return {
      success: false,
      message: createErrorMessage(error, "Failed to start sign-in"),
    };
  }
  return { success: true };
}

/**
 * Complete a social sign-in on the `/oauth` landing route: exchange the cookie
 * session for a bearer token, then load the user like a normal sign-in.
 */
export async function completeSocialSignIn(): Promise<AuthResult> {
  if (!isAuthAvailable()) {
    return { success: false, message: "Authentication uninitialized" };
  }

  const { data: user, error } = await tryCatch(captureOAuthSession());
  if (error !== null) {
    return { success: false, message: error.message };
  }
  if (user === null) {
    return { success: false, message: "Could not complete sign-in" };
  }

  await onAuthStateChanged(true, user);
  return { success: true };
}

export async function resetPassword(
  newPassword: string,
  token: string,
): Promise<AuthResult> {
  if (!isAuthAvailable()) {
    return { success: false, message: "Authentication uninitialized" };
  }

  const { error } = await tryCatch(authResetPassword(newPassword, token));
  if (error !== null) {
    return { success: false, message: error.message };
  }
  return { success: true };
}

export function signOut(): void {
  if (!isAuthAvailable()) {
    showErrorNotification("Authentication uninitialized", { durationMs: 3000 });
    return;
  }
  if (!isAuthenticated()) return;
  void authSignOut().then(() => {
    void onAuthStateChanged(true, null);
  });
}

export async function signUp(
  name: string,
  email: string,
  password: string,
  marketingConsent: boolean,
): Promise<AuthResult> {
  if (!isAuthAvailable()) {
    return { success: false, message: "Authentication uninitialized" };
  }

  try {
    await createUserWithEmailAndPassword(
      name,
      email,
      password,
      marketingConsent,
    );

    // Email verification is required, so signup does NOT start a session: the
    // user must confirm their address and then log in. The confirmation email
    // is sent automatically by the backend (sendOnSignUp), and the account's
    // data document is created server-side by the better-auth create hook —
    // no authenticated follow-up call from the client.
    signOut();

    showSuccessNotification(
      "Account created. Check your email to confirm your address, then log in.",
    );
    return { success: true };
  } catch (e) {
    let message = createErrorMessage(e, "Failed to create account");

    if (
      e instanceof Error &&
      e.message.toLowerCase().includes("already exists")
    ) {
      message = createErrorMessage(
        { message: "Email already in use" },
        "Failed to create account",
      );
    }

    showErrorNotification(message);
    return { success: false, message };
  }
}
