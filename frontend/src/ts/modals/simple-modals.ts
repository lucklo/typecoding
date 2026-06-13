// SPDX-License-Identifier: AGPL-3.0-only
import Ape from "../ape";
import * as AccountController from "../auth";
import * as DB from "../db";
import { resetConfig } from "../config/lifecycle";
import { setConfig } from "../config/setters";
import { showNoticeNotification } from "../states/notifications";
import {
  getAuthenticatedUser,
  isAuthAvailable,
  refreshSession,
  AuthUser,
} from "../auth-client";
import { authClient } from "../better-auth-client";
import { isAuthenticated } from "../states/core";
import { reloadAfter } from "../utils/misc";
import { isDevEnvironment } from "../utils/env";
import * as ThemeController from "../controllers/theme-controller";
import * as CustomThemes from "../collections/custom-themes";

import { GenerateDataRequest } from "@monkeytype/contracts/dev";
import {
  CustomThemeNameSchema,
  PasswordSchema,
  UserNameSchema,
} from "@monkeytype/schemas/users";
import FileStorage from "../utils/file-storage";
import { z } from "zod";
import { remoteValidation } from "../utils/remote-validation";
import { list, PopupKey, showPopup } from "./simple-modals-base";
import { getTheme } from "../states/theme";
import { normalizeName } from "../utils/strings";
import { IsValidResponse } from "../types/validation";
import {
  ExecReturn,
  SimpleModal,
  PasswordInput,
  TextInput,
} from "../elements/simple-modal";

export { list, showPopup };
export type { PopupKey };

type ReauthSuccess = {
  status: "success";
  message: string;
  user: AuthUser;
};

type ReauthFailed = {
  status: "error" | "notice";
  message: string;
};

type ReauthenticateOptions = {
  password?: string;
};

// Whether the signed-in account has an email/password credential. Social-only
// (GitHub/Google) accounts are passwordless until they set one in settings.
function isUsingPasswordAuthentication(): boolean {
  return DB.getSnapshot()?.hasPassword === true;
}

// Confirm the user's identity before a sensitive action. Password accounts
// re-enter their password (which also mints a fresh session for the
// freshness-gated endpoints). Passwordless social accounts have no password to
// re-confirm with, so their authenticated session is the proof — we refresh it
// to obtain a fresh token.
async function reauthenticate(
  options: ReauthenticateOptions,
): Promise<ReauthSuccess | ReauthFailed> {
  if (!isAuthAvailable()) {
    return {
      status: "error",
      message: "Authentication is not initialized",
    };
  }

  const user = getAuthenticatedUser();
  if (user === null) {
    return {
      status: "error",
      message: "User is not signed in",
    };
  }

  if (!isUsingPasswordAuthentication()) {
    const refreshed = await refreshSession();
    return refreshed
      ? { status: "success", message: "Reauthenticated", user }
      : { status: "error", message: "Could not reauthenticate" };
  }

  if (options.password === undefined || options.password === "") {
    return {
      status: "error",
      message: "Failed to reauthenticate using password: password missing.",
    };
  }

  const { error } = await authClient.signIn.email({
    email: user.email,
    password: options.password,
  });
  if (error) {
    return {
      status: "notice",
      message: "Incorrect password",
    };
  }

  return {
    status: "success",
    message: "Reauthenticated",
    user,
  };
}

list.updateName = new SimpleModal({
  id: "updateName",
  title: "Update name",
  inputs: [
    {
      placeholder: "password",
      type: "password",
      initVal: "",
    },
    {
      placeholder: "new name",
      type: "text",
      initVal: "",
      validation: {
        schema: UserNameSchema,
        isValid: remoteValidation(
          async (name) => Ape.users.getNameAvailability({ params: { name } }),
          { check: (data) => data.available || "Name not available" },
        ),
        debounceDelay: 1000,
      },
    },
  ],
  buttonText: "update",
  execFn: async (_thisPopup, password, newName): Promise<ExecReturn> => {
    const reauth = await reauthenticate({ password });
    if (reauth.status !== "success") {
      return {
        status: reauth.status,
        message: reauth.message,
      };
    }

    const response = await Ape.users.updateName({
      body: { name: newName },
    });
    if (response.status !== 200) {
      return {
        status: "error",
        message: "Failed to update name",
        notificationOptions: { response },
      };
    }

    const snapshot = DB.getSnapshot();
    if (snapshot) {
      snapshot.name = newName;
      DB.setSnapshot(snapshot);
      if (snapshot.needsToChangeName) {
        reloadAfter(2);
      }
    }

    return {
      status: "success",
      message: "Name updated",
    };
  },
  beforeInitFn: (thisPopup): void => {
    if (!isAuthenticated()) return;
    const snapshot = DB.getSnapshot();
    if (!snapshot) return;
    if (!isUsingPasswordAuthentication()) {
      (thisPopup.inputs[0] as PasswordInput).hidden = true;
      thisPopup.buttonText = "reauthenticate to update";
    }
    if (snapshot.needsToChangeName === true) {
      thisPopup.text =
        "You need to change your account name. This might be because you have a duplicate name, no account name or your name is not allowed (contains whitespace or invalid characters). Sorry for the inconvenience.";
    }
  },
});

list.updatePassword = new SimpleModal({
  id: "updatePassword",
  title: "Update password",
  inputs: [
    {
      placeholder: "current password",
      type: "password",
      initVal: "",
    },
    {
      placeholder: "new password",
      type: "password",
      initVal: "",
      validation: {
        schema: isDevEnvironment() ? z.string().min(6) : PasswordSchema,
      },
    },
    {
      placeholder: "confirm new password",
      type: "password",
      initVal: "",
    },
  ],
  buttonText: "update",
  execFn: async (
    _thisPopup,
    previousPass,
    newPassword,
    newPassConfirm,
  ): Promise<ExecReturn> => {
    if (newPassword !== newPassConfirm) {
      return {
        status: "notice",
        message: "New passwords don't match",
      };
    }

    if (newPassword === previousPass) {
      return {
        status: "notice",
        message: "New password must be different from previous password",
      };
    }

    const reauth = await reauthenticate({ password: previousPass });
    if (reauth.status !== "success") {
      return {
        status: reauth.status,
        message: reauth.message,
      };
    }

    const response = await Ape.users.updatePassword({
      body: { newPassword },
    });

    if (response.status !== 200) {
      return {
        status: "error",
        message: "Failed to update password",
        notificationOptions: { response },
      };
    }

    AccountController.signOut();

    return {
      status: "success",
      message: "Password updated",
    };
  },
  beforeInitFn: (thisPopup): void => {
    if (!isAuthenticated()) return;
    if (!isUsingPasswordAuthentication()) {
      thisPopup.inputs = [];
      thisPopup.buttonText = "";
      thisPopup.text = "Password authentication is not enabled";
    }
  },
});

// Set a FIRST password on a passwordless social (GitHub/Google) account, so the
// user can also sign in with email/password. There is no current password to
// re-enter; `reauthenticate` therefore refreshes the social session to obtain
// the fresh token the password endpoint requires. The backend creates the
// credential account and revokes sessions, so we sign the user out afterwards
// (matching the update flow).
list.setPassword = new SimpleModal({
  id: "setPassword",
  title: "Set password",
  text:
    "You signed in with GitHub or Google and don't have a password yet. Set " +
    "one to also log in with your email. You'll be signed out and can then log " +
    "back in with either method.",
  inputs: [
    {
      placeholder: "new password",
      type: "password",
      initVal: "",
      validation: {
        schema: isDevEnvironment() ? z.string().min(6) : PasswordSchema,
      },
    },
    {
      placeholder: "confirm new password",
      type: "password",
      initVal: "",
    },
  ],
  buttonText: "set password",
  execFn: async (
    _thisPopup,
    newPassword,
    newPassConfirm,
  ): Promise<ExecReturn> => {
    if (newPassword !== newPassConfirm) {
      return {
        status: "notice",
        message: "Passwords don't match",
      };
    }

    // Refresh the (passwordless) social session so the freshness-gated password
    // endpoint accepts the request.
    const reauth = await reauthenticate({});
    if (reauth.status !== "success") {
      return {
        status: reauth.status,
        message: reauth.message,
      };
    }

    const response = await Ape.users.updatePassword({
      body: { newPassword },
    });

    if (response.status !== 200) {
      return {
        status: "error",
        message: "Failed to set password",
        notificationOptions: { response },
      };
    }

    AccountController.signOut();

    return {
      status: "success",
      message: "Password set",
    };
  },
});

list.deleteAccount = new SimpleModal({
  id: "deleteAccount",
  title: "Delete account",
  inputs: [
    {
      placeholder: "password",
      type: "password",
      initVal: "",
    },
  ],
  text: "This is the last time you can change your mind. After pressing the button everything is gone.",
  buttonText: "delete",
  execFn: async (_thisPopup, password): Promise<ExecReturn> => {
    const reauth = await reauthenticate({ password });
    if (reauth.status !== "success") {
      return {
        status: reauth.status,
        message: reauth.message,
      };
    }

    showNoticeNotification("Deleting all data...");
    const response = await Ape.users.delete();

    if (response.status !== 200) {
      return {
        status: "error",
        message: "Failed to delete user data",
        notificationOptions: { response },
      };
    }

    reloadAfter(3);

    return {
      status: "success",
      message: "Account deleted, goodbye",
    };
  },
  beforeInitFn: (thisPopup): void => {
    if (!isAuthenticated()) return;
    if (!isUsingPasswordAuthentication()) {
      thisPopup.inputs = [];
      thisPopup.buttonText = "reauthenticate to delete";
    }
  },
});

list.resetAccount = new SimpleModal({
  id: "resetAccount",
  title: "Reset account",
  inputs: [
    {
      placeholder: "password",
      type: "password",
      initVal: "",
    },
  ],
  text: "This is the last time you can change your mind. After pressing the button everything is gone.",
  buttonText: "reset",
  execFn: async (_thisPopup, password): Promise<ExecReturn> => {
    const reauth = await reauthenticate({ password });
    if (reauth.status !== "success") {
      return {
        status: reauth.status,
        message: reauth.message,
      };
    }

    showNoticeNotification("Resetting settings...");
    await resetConfig();
    await FileStorage.deleteFile("LocalBackgroundFile");

    showNoticeNotification("Resetting account...");
    const response = await Ape.users.reset();
    if (response.status !== 200) {
      return {
        status: "error",
        message: "Failed to reset account",
        notificationOptions: { response },
      };
    }

    reloadAfter(3);

    return {
      status: "success",
      message: "Account reset",
    };
  },
  beforeInitFn: (thisPopup): void => {
    if (!isAuthenticated()) return;
    if (!isUsingPasswordAuthentication()) {
      thisPopup.inputs = [];
      thisPopup.buttonText = "reauthenticate to reset";
    }
  },
});

list.optOutOfLeaderboards = new SimpleModal({
  id: "optOutOfLeaderboards",
  title: "Opt out of leaderboards",
  inputs: [
    {
      placeholder: "password",
      type: "password",
      initVal: "",
    },
  ],
  text: "Are you sure you want to opt out of leaderboards?",
  buttonText: "opt out",
  execFn: async (_thisPopup, password): Promise<ExecReturn> => {
    const reauth = await reauthenticate({ password });
    if (reauth.status !== "success") {
      return {
        status: reauth.status,
        message: reauth.message,
      };
    }

    const response = await Ape.users.optOutOfLeaderboards();
    if (response.status !== 200) {
      return {
        status: "error",
        message: "Failed to opt out",
        notificationOptions: { response },
      };
    }

    reloadAfter(3);

    return {
      status: "success",
      message: "Leaderboards opt out successful",
    };
  },
  beforeInitFn: (thisPopup): void => {
    if (!isAuthenticated()) return;
    if (!isUsingPasswordAuthentication()) {
      thisPopup.inputs = [];
      thisPopup.buttonText = "reauthenticate to opt out";
    }
  },
});

list.resetPersonalBests = new SimpleModal({
  id: "resetPersonalBests",
  title: "Reset personal bests",
  inputs: [
    {
      placeholder: "password",
      type: "password",
      initVal: "",
    },
  ],
  buttonText: "reset",
  execFn: async (_thisPopup, password): Promise<ExecReturn> => {
    const reauth = await reauthenticate({ password });
    if (reauth.status !== "success") {
      return {
        status: reauth.status,
        message: reauth.message,
      };
    }

    const response = await Ape.users.deletePersonalBests();
    if (response.status !== 200) {
      return {
        status: "error",
        message: "Failed to reset personal bests",
        notificationOptions: { response },
      };
    }

    const snapshot = DB.getSnapshot();
    if (!snapshot) {
      return {
        status: "error",
        message: "Failed to reset personal bests: no snapshot",
      };
    }

    snapshot.personalBests = {
      time: {},
      words: {},
      quote: {},
      zen: {},
      custom: {},
    };

    return {
      status: "success",
      message: "Personal bests reset",
    };
  },
  beforeInitFn: (thisPopup): void => {
    if (!isAuthenticated()) return;
    if (!isUsingPasswordAuthentication()) {
      thisPopup.inputs = [];
      thisPopup.buttonText = "reauthenticate to reset";
    }
  },
});

list.revokeAllTokens = new SimpleModal({
  id: "revokeAllTokens",
  title: "Revoke all tokens",
  inputs: [
    {
      placeholder: "password",
      type: "password",
      initVal: "",
    },
  ],
  text: "Are you sure you want to do this? This will log you out of all devices.",
  buttonText: "revoke all",
  execFn: async (_thisPopup, password): Promise<ExecReturn> => {
    const reauth = await reauthenticate({ password });
    if (reauth.status !== "success") {
      return {
        status: reauth.status,
        message: reauth.message,
      };
    }

    const response = await Ape.users.revokeAllTokens();
    if (response.status !== 200) {
      return {
        status: "error",
        message: "Failed to revoke tokens",
        notificationOptions: { response },
      };
    }

    reloadAfter(3);

    return {
      status: "success",
      message: "Tokens revoked",
    };
  },
  beforeInitFn: (thisPopup): void => {
    if (!isAuthenticated()) return;
    const snapshot = DB.getSnapshot();
    if (!snapshot) return;
    if (!isUsingPasswordAuthentication()) {
      (thisPopup.inputs[0] as PasswordInput).hidden = true;
      thisPopup.buttonText = "reauthenticate to revoke all tokens";
    }
  },
});

const customThemeValidation = async (
  name: string,
): Promise<IsValidResponse> => {
  const validationResult = CustomThemeNameSchema.safeParse(normalizeName(name));
  if (validationResult.success) return true;
  return validationResult.error.errors.map((err) => err.message).join(", ");
};

list.updateCustomTheme = new SimpleModal({
  id: "updateCustomTheme",
  title: "Update custom theme",
  inputs: [
    {
      type: "text",
      placeholder: "name",
      initVal: "",
      validation: { isValid: customThemeValidation, debounceDelay: 0 },
    },
    {
      type: "checkbox",
      initVal: false,
      label: "Update custom theme to current colors",
      optional: true,
    },
  ],
  buttonText: "update",
  execFn: async (_thisPopup, name, updateColors): Promise<ExecReturn> => {
    const themeId = _thisPopup.parameters[0] as string;
    const customTheme = CustomThemes.__nonReactive.getCustomTheme(themeId);
    if (customTheme === undefined) {
      return {
        status: "error",
        message: "Failed to update custom theme: theme not found",
      };
    }

    let newColors =
      updateColors === "true"
        ? ThemeController.convertThemeToCustomColors(getTheme())
        : customTheme.colors;

    await CustomThemes.editCustomTheme({
      themeId: customTheme._id,
      name: normalizeName(name),
      colors: newColors,
    });
    setConfig("customThemeColors", newColors);

    return {
      status: "success",
      message: "Custom theme updated",
    };
  },
  beforeInitFn: (_thisPopup): void => {
    const themeId = _thisPopup.parameters[0] as string;
    const customTheme = CustomThemes.__nonReactive.getCustomTheme(themeId);
    if (!customTheme) return;
    (_thisPopup.inputs[0] as TextInput).initVal = customTheme.name.replace(
      /_/g,
      " ",
    );
  },
});

list.deleteCustomTheme = new SimpleModal({
  id: "deleteCustomTheme",
  title: "Delete custom theme",
  text: "Are you sure?",
  buttonText: "delete",
  execFn: async (_thisPopup): Promise<ExecReturn> => {
    await CustomThemes.deleteCustomTheme({
      themeId: _thisPopup.parameters[0] as string,
    });

    return {
      status: "success",
      message: "Custom theme deleted",
    };
  },
});

list.devGenerateData = new SimpleModal({
  id: "devGenerateData",
  title: "Generate data",
  showLabels: true,
  inputs: [
    {
      type: "text",
      label: "username",
      placeholder: "username",
      oninput: (event): void => {
        const target = event.target as HTMLInputElement;
        const span = document.querySelector(
          "#devGenerateData_1 + span",
        ) as HTMLInputElement;
        span.innerText = `if checked, user will be created with ${target.value}@example.com and password: password`;
        return;
      },
      validation: {
        schema: UserNameSchema,
      },
    },
    {
      type: "checkbox",
      label: "create user",
      description:
        "if checked, user will be created with {username}@example.com and password: password",
      optional: true,
    },
    {
      type: "date",
      label: "first test",
      optional: true,
    },
    {
      type: "date",
      label: "last test",
      max: new Date(),
      optional: true,
    },
    {
      type: "range",
      label: "min tests per day",
      initVal: 0,
      min: 0,
      max: 200,
      step: 10,
    },
    {
      type: "range",
      label: "max tests per day",
      initVal: 50,
      min: 0,
      max: 200,
      step: 10,
    },
  ],
  buttonText: "generate (might take a while)",
  execFn: async (
    _thisPopup,
    username,
    createUser,
    firstTestTimestamp,
    lastTestTimestamp,
    minTestsPerDay,
    maxTestsPerDay,
  ): Promise<ExecReturn> => {
    const request: GenerateDataRequest = {
      username,
      createUser: createUser === "true",
    };
    if (firstTestTimestamp !== undefined && firstTestTimestamp.length > 0) {
      request.firstTestTimestamp = Date.parse(firstTestTimestamp);
    }
    if (lastTestTimestamp !== undefined && lastTestTimestamp.length > 0) {
      request.lastTestTimestamp = Date.parse(lastTestTimestamp);
    }
    if (minTestsPerDay !== undefined && minTestsPerDay.length > 0) {
      request.minTestsPerDay = Number.parseInt(minTestsPerDay);
    }
    if (maxTestsPerDay !== undefined && maxTestsPerDay.length > 0) {
      request.maxTestsPerDay = Number.parseInt(maxTestsPerDay);
    }

    const result = await Ape.dev.generateData({ body: request });

    return {
      status: result.status === 200 ? "success" : "error",
      message: result.body.message,
      hideOptions: {
        clearModalChain: true,
      },
    };
  },
});
