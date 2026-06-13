// SPDX-License-Identifier: AGPL-3.0-only
import { PasswordSchema } from "@monkeytype/schemas/users";
import { createForm } from "@tanstack/solid-form";
import { createSignal, JSXElement, Show } from "solid-js";
import { z } from "zod";

import { resetPassword } from "../../../auth";
import { navigate } from "../../../controllers/route-controller";
import {
  showErrorNotification,
  showNoticeNotification,
  showSuccessNotification,
} from "../../../states/notifications";
import { isDevEnvironment } from "../../../utils/env";
import { Button } from "../../common/Button";
import { H3 } from "../../common/Headers";
import { InputField } from "../../ui/form/InputField";
import { SubmitButton } from "../../ui/form/SubmitButton";
import { fromSchema } from "../../ui/form/utils";

// better-auth verifies the reset token server-side when the email link is
// opened, then redirects here with the token in the query string (or
// `?error=...` if it was already used, expired, or malformed).
function readResetToken(): string | null {
  const params = new URLSearchParams(window.location.search);
  if (params.get("error") !== null) return null;
  const token = params.get("token");
  return token !== null && token !== "" ? token : null;
}

export function ResetPassword(): JSXElement {
  // Read once when the page is shown (the component mounts via <Page>'s <Show>).
  const token = readResetToken();
  const [submitting, setSubmitting] = createSignal(false);

  const form = createForm(() => ({
    defaultValues: {
      password: "",
      passwordConfirm: "",
    },
    onSubmit: async ({ value }) => {
      if (token === null) return;
      setSubmitting(true);
      try {
        const result = await resetPassword(value.password, token);
        if (!result.success) {
          showErrorNotification(`Failed to reset password: ${result.message}`);
          return;
        }
        showSuccessNotification(
          "Password reset. Please log in with your new password.",
          { durationMs: 5000 },
        );
        await navigate("/login");
      } finally {
        setSubmitting(false);
      }
    },
    onSubmitInvalid: () => {
      showNoticeNotification("Please fix the highlighted fields");
    },
  }));

  return (
    <div class="grid w-full grid-cols-1 justify-center gap-4 sm:w-80">
      <H3 text="reset password" fa={{ icon: "fa-key" }} class="p-0" />
      <Show
        when={token !== null}
        fallback={
          <div class="grid gap-3">
            <p class="text-sub">
              This password reset link is invalid or has expired. Reset links
              expire after a short time and can only be used once — please
              request a new one from the login page.
            </p>
            <Button
              text="back to login"
              fa={{ icon: "fa-arrow-left" }}
              onClick={() => void navigate("/login")}
            />
          </div>
        }
      >
        <form
          class="grid w-full gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            e.stopPropagation();
            void form.handleSubmit();
          }}
        >
          <form.Field
            name="password"
            validators={{
              onChange: fromSchema(
                isDevEnvironment() ? z.string().min(6) : PasswordSchema,
              ),
            }}
            children={(field) => (
              <InputField
                field={field}
                placeholder="new password"
                type="password"
                autocomplete="new-password"
                disabled={submitting()}
              />
            )}
          />
          <form.Field
            name="passwordConfirm"
            validators={{
              onChangeListenTo: ["password"],
              onChange: (field) =>
                field.value === field.fieldApi.form.getFieldValue("password")
                  ? undefined
                  : "passwords do not match",
            }}
            children={(field) => (
              <InputField
                field={field}
                placeholder="confirm new password"
                type="password"
                autocomplete="new-password"
                disabled={submitting()}
              />
            )}
          />
          <SubmitButton
            form={form}
            fa={{ icon: "fa-key" }}
            text="reset password"
            skipUnchangedCheck
            disabled={submitting()}
          />
        </form>
      </Show>
    </div>
  );
}
