// SPDX-License-Identifier: AGPL-3.0-only
import { createForm } from "@tanstack/solid-form";
import { createResource, For, JSXElement, Show } from "solid-js";

import { AuthResult, signIn, socialSignIn } from "../../../auth";
import {
  getEnabledSocialProviders,
  SocialProvider,
} from "../../../auth-client";
import * as ForgotPasswordModal from "../../../modals/forgot-password";
import {
  disableLoginPageInputs,
  enableLoginPageInputs,
  getLoginPageInputsEnabled,
} from "../../../states/login";
import {
  showErrorNotification,
  showNoticeNotification,
} from "../../../states/notifications";
import { FaBrandIcon } from "../../../types/font-awesome";
import { Button } from "../../common/Button";
import { H3 } from "../../common/Headers";
import { Checkbox } from "../../ui/form/Checkbox";
import { InputField } from "../../ui/form/InputField";
import { SubmitButton } from "../../ui/form/SubmitButton";
import { allFieldsMandatory } from "../../ui/form/utils";

const SOCIAL_BUTTONS: {
  provider: SocialProvider;
  label: string;
  icon: FaBrandIcon;
}[] = [
  { provider: "github", label: "GitHub", icon: "fa-github" },
  { provider: "google", label: "Google", icon: "fa-google" },
];

export function Login(): JSXElement {
  const [providers] = createResource(getEnabledSocialProviders);
  const enabledButtons = (): typeof SOCIAL_BUTTONS =>
    SOCIAL_BUTTONS.filter((b) => providers()?.[b.provider] === true);

  const trySignIn = async (
    auth: () => Promise<AuthResult>,
    label?: string,
  ): Promise<void> => {
    disableLoginPageInputs();
    try {
      const data = await auth();
      if (!data.success) {
        showErrorNotification(
          `Failed to sign in${label !== undefined ? ` with ${label}` : ""}: ${data.message}`,
        );
      }
    } finally {
      enableLoginPageInputs();
    }
  };

  const form = createForm(() => ({
    defaultValues: {
      email: "",
      password: "",
      rememberMe: true,
    },
    onSubmit: async ({ value }) =>
      await trySignIn(async () =>
        signIn(value.email, value.password, value.rememberMe),
      ),
    onSubmitInvalid: () => {
      showNoticeNotification("Please fill in all fields");
    },
    validators: {
      onChange: allFieldsMandatory(),
    },
  }));

  return (
    <div class="grid w-full grid-cols-1 justify-center gap-2 sm:w-80">
      <H3
        text="login"
        fa={{
          icon: "fa-sign-in-alt",
        }}
        class="p-0"
      />
      <form
        class="grid w-full gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          e.stopPropagation();
          void form.handleSubmit();
        }}
      >
        <form.Field
          name="email"
          children={(field) => (
            <InputField
              field={field}
              placeholder="email"
              autocomplete="current-email"
              disabled={!getLoginPageInputsEnabled()}
            />
          )}
        />
        <form.Field
          name="password"
          children={(field) => (
            <InputField
              field={field}
              placeholder="password"
              type="password"
              autocomplete="current-password"
              disabled={!getLoginPageInputsEnabled()}
            />
          )}
        />
        <form.Field
          name="rememberMe"
          children={(field) => (
            <Checkbox
              field={field}
              disabled={!getLoginPageInputsEnabled()}
              label="remember me"
            />
          )}
        />

        <SubmitButton
          form={form}
          fa={{ icon: "fa-sign-in-alt" }}
          text="sign in"
          disabled={!getLoginPageInputsEnabled()}
        />
      </form>

      <Button
        text="forgot password?"
        variant="text"
        class="text justify-end text-xs"
        onClick={() => ForgotPasswordModal.show()}
        disabled={!getLoginPageInputsEnabled()}
      />

      <Show when={enabledButtons().length > 0}>
        <div class="my-1 text-center text-xs text-sub">or</div>
        <For each={enabledButtons()}>
          {(b) => (
            <Button
              class="w-full"
              text={`sign in with ${b.label}`}
              fa={{ icon: b.icon, variant: "brand" }}
              onClick={() =>
                void trySignIn(async () => socialSignIn(b.provider), b.label)
              }
              disabled={!getLoginPageInputsEnabled()}
            />
          )}
        </For>
      </Show>
    </div>
  );
}
