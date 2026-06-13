// SPDX-License-Identifier: AGPL-3.0-only
import { JSXElement, Show } from "solid-js";

import Ape from "../../../../ape";
import { getAuthenticatedUser } from "../../../../auth-client";
import * as DB from "../../../../db";
import { showPopup } from "../../../../modals/simple-modals-base";
import {
  showErrorNotification,
  showSuccessNotification,
} from "../../../../states/notifications";
import { getSnapshot as getReactiveSnapshot } from "../../../../states/snapshot";
import { download } from "../../../../utils/misc";
import { Button } from "../../../common/Button";
import { H2 } from "../../../common/Headers";
import { Setting } from "../Setting";
import { ConsentsSection } from "./ConsentsSection";

/**
 * The "account" tab of the settings page. Hosts the live account-management
 * actions previously on /account-settings (now merged here). Each button drives
 * an existing legacy SimpleModal via showPopup(...).
 */
export function AccountTab(): JSXElement {
  const currentName = (): string =>
    DB.getSnapshot()?.name ?? getAuthenticatedUser()?.displayName ?? "unknown";
  const currentEmail = (): string =>
    getAuthenticatedUser()?.email ?? DB.getSnapshot()?.email ?? "unknown";

  const exportData = async (): Promise<void> => {
    const response = await Ape.users.getDataExport();
    if (response.status !== 200) {
      showErrorNotification("Failed to export account data", { response });
      return;
    }
    const blob = new Blob([JSON.stringify(response.body.data, null, 2)], {
      type: "application/json",
    });
    download({
      filename: `typecode-account-${currentName()}.json`,
      data: blob,
    });
    showSuccessNotification("Account data downloaded");
  };

  return (
    <div class="grid gap-8">
      <Setting
        key="updateName"
        title="update account name"
        fa={{ icon: "fa-user" }}
        description={
          <span>
            Change the name of your account. Currently:{" "}
            <span class="text-main">{currentName()}</span>.{" "}
            <span class="text-error">
              You can only do this once every 30 days.
            </span>
          </span>
        }
        inputs={
          <Button
            class="w-full"
            text="update name"
            onClick={() => {
              showPopup("updateName");
            }}
          />
        }
      />

      <Show
        when={getReactiveSnapshot()?.hasPassword === false}
        fallback={
          <Setting
            key="accountAuthentication"
            title="account authentication"
            fa={{ icon: "fa-lock" }}
            description={
              <span>
                Update the password you sign in with. Signed in as:{" "}
                <span class="text-main">{currentEmail()}</span>.
              </span>
            }
            inputs={
              <Button
                class="w-full"
                text="update password"
                onClick={() => {
                  showPopup("updatePassword");
                }}
              />
            }
          />
        }
      >
        <Setting
          key="setPassword"
          title="account authentication"
          fa={{ icon: "fa-lock" }}
          description={
            <span>
              You signed in with{" "}
              <span class="text-main">
                {getReactiveSnapshot()?.isGithubUser === true
                  ? "GitHub"
                  : "Google"}
              </span>{" "}
              as <span class="text-main">{currentEmail()}</span>. Set a password
              to also log in with your email.
            </span>
          }
          inputs={
            <Button
              class="w-full"
              text="set password"
              onClick={() => {
                showPopup("setPassword");
              }}
            />
          }
        />
      </Show>

      <Setting
        key="exportData"
        title="export account data"
        fa={{ icon: "fa-download" }}
        description="Download a JSON file with your account information, registration details, and everything you've typed (code progress and history). Your password is never included."
        inputs={
          <Button
            class="w-full"
            text="download data"
            fa={{ icon: "fa-download" }}
            onClick={() => {
              void exportData();
            }}
          />
        }
      />

      <Setting
        key="revokeAllTokens"
        title="revoke all sessions"
        fa={{ icon: "fa-user-slash" }}
        description={
          <span>
            Revokes all tokens connected to your account. Do this if you think
            someone else has access to your account.{" "}
            <span class="text-error">
              This will log you out of all devices.
            </span>
          </span>
        }
        inputs={
          <Button
            class="w-full"
            danger
            text="revoke all tokens"
            onClick={() => {
              showPopup("revokeAllTokens");
            }}
          />
        }
      />

      <ConsentsSection />

      <H2
        text="danger zone"
        fa={{ icon: "fa-exclamation-triangle" }}
        class="mt-8"
      />

      <Setting
        key="resetAccount"
        title="reset account"
        fa={{ icon: "fa-redo-alt" }}
        description={
          <span>
            Completely resets your account to a blank state.{" "}
            <span class="text-error">You can&apos;t undo this action!</span>
          </span>
        }
        inputs={
          <Button
            class="w-full"
            danger
            text="reset account"
            onClick={() => {
              showPopup("resetAccount");
            }}
          />
        }
      />

      <Setting
        key="deleteAccount"
        title="delete account"
        fa={{ icon: "fa-trash" }}
        description={
          <span>
            Deletes your account and all data connected to it.{" "}
            <span class="text-error">You can&apos;t undo this action!</span>
          </span>
        }
        inputs={
          <Button
            class="w-full"
            danger
            text="delete account"
            onClick={() => {
              showPopup("deleteAccount");
            }}
          />
        }
      />
    </div>
  );
}
