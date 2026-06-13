// SPDX-License-Identifier: AGPL-3.0-only
import Ape from "../ape";

import { showLoaderBar, hideLoaderBar } from "../states/loader-bar";
import {
  showNoticeNotification,
  showErrorNotification,
  showSuccessNotification,
} from "../states/notifications";
import SlimSelect from "slim-select";
import AnimatedModal from "../utils/animated-modal";
import { isAuthenticated } from "../states/core";
import { CharacterCounter } from "../elements/character-counter";
import { ReportUserReason } from "@monkeytype/schemas/users";
import { qsr } from "../utils/dom";

type State = {
  userUid?: string;
  lbOptOut?: boolean;
};

const state: State = {
  userUid: undefined,
  lbOptOut: undefined,
};

type ShowOptions = {
  uid: string;
  name: string;
  lbOptOut: boolean;
};

let select: SlimSelect | undefined = undefined;

export async function show(options: ShowOptions): Promise<void> {
  if (!isAuthenticated()) {
    showNoticeNotification("You must be logged in to submit a report");
    return;
  }

  void modal.show({
    mode: "dialog",
    focusFirstInput: true,
    beforeAnimation: async (modalEl) => {
      const { name } = options;
      state.userUid = options.uid;
      state.lbOptOut = options.lbOptOut;

      modalEl.qs(".user")?.setText(name);
      modalEl.qs<HTMLSelectElement>(".reason")?.setValue("Inappropriate name");
      modalEl.qs<HTMLTextAreaElement>(".comment")?.setValue("");

      select = new SlimSelect({
        select: modalEl.qs(".reason")?.native as HTMLElement,
        settings: {
          showSearch: false,
          contentLocation: modalEl.native,
        },
      });
    },
  });

  new CharacterCounter(modal.getModal().qsr(".comment"), 250);
}

async function hide(): Promise<void> {
  void modal.hide();
}

async function submitReport(): Promise<void> {
  const reason = qsr<HTMLSelectElement>(
    "#userReportModal select.reason",
  ).getValue() as ReportUserReason;
  const comment = qsr<HTMLTextAreaElement>(
    "#userReportModal .comment",
  ).getValue() as string;

  if (!reason) {
    showNoticeNotification("Please select a valid report reason");
    return;
  }

  if (!comment) {
    showNoticeNotification("Please provide a comment");
    return;
  }

  if (reason === "Suspected cheating" && state.lbOptOut) {
    showNoticeNotification(
      "You cannot report this user for suspected cheating as they have opted out of the leaderboards.",
      {
        durationMs: 10000,
      },
    );
    return;
  }

  const characterDifference = comment.length - 250;
  if (characterDifference > 0) {
    showNoticeNotification(
      `Report comment is ${characterDifference} character(s) too long`,
    );
    return;
  }

  showLoaderBar();
  const response = await Ape.users.report({
    body: {
      uid: state.userUid as string,
      reason,
      comment,
    },
  });
  hideLoaderBar();

  if (response.status !== 200) {
    showErrorNotification("Failed to report user", { response });
    return;
  }

  showSuccessNotification("Report submitted. Thank you!");
  void hide();
}

const modal = new AnimatedModal({
  dialogId: "userReportModal",
  setup: async (modalEl): Promise<void> => {
    modalEl.qs("button")?.on("click", () => {
      void submitReport();
    });
  },
  cleanup: async (): Promise<void> => {
    select?.destroy();
    select = undefined;
  },
});
