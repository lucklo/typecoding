// SPDX-License-Identifier: AGPL-3.0-only
import { showErrorNotification } from "../states/notifications";
import { ShowOptions } from "../utils/animated-modal";
import { SimpleModal } from "../elements/simple-modal";

export type PopupKey =
  | "updateName"
  | "updatePassword"
  | "setPassword"
  | "removeGoogleAuth"
  | "removeGithubAuth"
  | "removePasswordAuth"
  | "addPasswordAuth"
  | "deleteAccount"
  | "resetAccount"
  | "optOutOfLeaderboards"
  | "resetPersonalBests"
  | "revokeAllTokens"
  | "updateCustomTheme"
  | "deleteCustomTheme"
  | "devGenerateData";

export const list: Record<PopupKey, SimpleModal | undefined> = {
  updateName: undefined,
  updatePassword: undefined,
  setPassword: undefined,
  removeGoogleAuth: undefined,
  removeGithubAuth: undefined,
  removePasswordAuth: undefined,
  addPasswordAuth: undefined,
  deleteAccount: undefined,
  resetAccount: undefined,
  optOutOfLeaderboards: undefined,
  resetPersonalBests: undefined,
  revokeAllTokens: undefined,
  updateCustomTheme: undefined,
  deleteCustomTheme: undefined,
  devGenerateData: undefined,
};

export function showPopup(
  key: PopupKey,
  showParams = [] as string[],
  showOptions: ShowOptions = {},
): void {
  const popup = list[key];
  if (popup === undefined) {
    showErrorNotification("Failed to show popup - popup is not defined");
    return;
  }
  popup.show(showParams, showOptions);
}
