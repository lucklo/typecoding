// SPDX-License-Identifier: AGPL-3.0-only
import AnimatedModal from "../utils/animated-modal";
import Ape from "../ape/index";
import {
  showNoticeNotification,
  showErrorNotification,
  showSuccessNotification,
} from "../states/notifications";

import { showLoaderBar, hideLoaderBar } from "../states/loader-bar";
import { UserEmailSchema } from "@monkeytype/schemas/users";
import { ElementWithUtils } from "../utils/dom";

export function show(): void {
  void modal.show({
    mode: "dialog",
    focusFirstInput: true,
  });
}

let submitting = false;

async function submit(): Promise<void> {
  if (submitting) return;

  const input = modal.getModal().qs<HTMLInputElement>("input");
  const button = modal.getModal().qs("button");
  const email = input?.getValue()?.trim() ?? "";

  if (email === "") {
    showNoticeNotification("Please enter your email address");
    return;
  }

  const validation = UserEmailSchema.safeParse(email);
  if (!validation.success) {
    showNoticeNotification("Please enter a valid email address");
    return;
  }

  submitting = true;
  input?.disable();
  button?.disable();
  showLoaderBar();

  const result = await Ape.users.forgotPasswordEmail({ body: { email } });

  hideLoaderBar();
  submitting = false;
  input?.enable();
  button?.enable();

  if (result.status !== 200) {
    // Keep the modal open so the user can correct the address and retry.
    showErrorNotification(
      `Failed to send password reset email: ${result.body.message}`,
    );
    return;
  }

  // The backend always returns a generic success (it never reveals whether the
  // address has an account), so confirm and close.
  showSuccessNotification(result.body.message, { durationMs: 5000 });
  hide();
}

function hide(): void {
  void modal.hide();
}

async function setup(modalEl: ElementWithUtils): Promise<void> {
  modalEl.qs("button")?.on("click", () => {
    void submit();
  });
  // Pressing Enter in the email field submits, matching native form behaviour.
  modalEl.qs("input")?.on("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      void submit();
    }
  });
}

const modal = new AnimatedModal({
  dialogId: "forgotPasswordModal",
  setup,
  customEscapeHandler: async (): Promise<void> => {
    hide();
  },
  customWrapperClickHandler: async (): Promise<void> => {
    hide();
  },
});
