// SPDX-License-Identifier: AGPL-3.0-only
import { UpdateConsentsRequest } from "@monkeytype/contracts/users";
import { UserVisibility } from "@monkeytype/schemas/users";
import { createSignal, JSXElement } from "solid-js";

import Ape from "../../../../ape";
import * as DB from "../../../../db";
import {
  showErrorNotification,
  showSuccessNotification,
} from "../../../../states/notifications";
import { cn } from "../../../../utils/cn";
import { Fa } from "../../../common/Fa";
import { H2 } from "../../../common/Headers";
import SlimSelect from "../../../ui/SlimSelect";
import { Setting } from "../Setting";

/**
 * The "consents" section of the account settings. Two independent, persist-on-
 * change controls:
 *  - newsletter / product-updates opt-in (the same consent collected at sign-up,
 *    now editable; backed by the user's `marketingConsent` record).
 *  - public-profile visibility (public | private); "private" hides the user's
 *    `/users/:name/profile` from everyone but themselves.
 * Both call the shared `users.updateConsents` endpoint with only their own field.
 */
export function ConsentsSection(): JSXElement {
  const snap = DB.getSnapshot();
  const [newsletter, setNewsletter] = createSignal(
    snap?.marketingConsent?.accepted ?? false,
  );
  const [visibility, setVisibility] = createSignal<UserVisibility>(
    snap?.visibility ?? "public",
  );
  const [saving, setSaving] = createSignal(false);

  /** Persist a partial consents update, reverting the local control on failure. */
  const persist = async (
    body: UpdateConsentsRequest,
    revert: () => void,
  ): Promise<void> => {
    setSaving(true);
    const response = await Ape.users.updateConsents({ body });
    setSaving(false);

    if (response.status !== 200) {
      revert();
      showErrorNotification("Failed to update consents", { response });
      return;
    }

    // Mirror the server's authoritative consent state into the shared snapshot
    // so it survives navigation (the response echoes the server-stamped
    // marketingConsent timestamp/version, so we never guess them client-side).
    const current = DB.getSnapshot();
    if (current !== undefined) {
      const data = response.body.data;
      if (data.marketingConsent !== undefined) {
        current.marketingConsent = data.marketingConsent;
      }
      if (data.visibility !== undefined) {
        current.visibility = data.visibility;
      }
      DB.setSnapshot(current);
    }

    showSuccessNotification("Consents updated");
  };

  const toggleNewsletter = (next: boolean): void => {
    const prev = newsletter();
    setNewsletter(next);
    void persist({ newsletter: next }, () => setNewsletter(prev));
  };

  const changeVisibility = (next: string | undefined): void => {
    const value: UserVisibility = next === "private" ? "private" : "public";
    if (value === visibility()) return;
    const prev = visibility();
    setVisibility(value);
    void persist({ visibility: value }, () => setVisibility(prev));
  };

  return (
    <>
      <H2 text="consents" fa={{ icon: "fa-clipboard-check" }} class="mt-8" />

      <Setting
        key="newsletterConsent"
        title="newsletters &amp; updates"
        fa={{ icon: "fa-envelope" }}
        description="Receive occasional emails with product news & updates. You can change this at any time."
        inputs={
          // Mirrors the visual of ui/form/Checkbox.tsx (the sign-up checkbox),
          // but bound to a signal that persists immediately on toggle.
          <label
            class={cn(
              "group flex w-full cursor-pointer items-center gap-[0.5em] select-none",
              saving() && "pointer-events-none opacity-60",
            )}
          >
            <input
              type="checkbox"
              class="hidden"
              checked={newsletter()}
              disabled={saving()}
              onChange={(e) => toggleNewsletter(e.currentTarget.checked)}
            />
            <div class="duration-half relative grid h-[1.25em] w-[1.25em] shrink-0 place-items-center rounded-half bg-sub-alt transition-[background]">
              <Fa
                icon="fa-check"
                class={cn(
                  "text-em-xs transition-[color] duration-125",
                  newsletter()
                    ? "text-main group-hover:text-text"
                    : "text-transparent group-hover:text-bg",
                )}
              />
            </div>
            <div>Email me product news &amp; updates</div>
          </label>
        }
      />

      <Setting
        key="profileVisibility"
        title="profile visibility"
        fa={{ icon: "fa-eye" }}
        description={
          <span>
            Control who can see your public profile.{" "}
            <span class="text-main">public</span> is visible to everyone;{" "}
            <span class="text-main">private</span> hides it from everyone but
            you (you can always see your own stats here).
          </span>
        }
        inputs={
          <SlimSelect
            selected={visibility()}
            options={[
              { value: "public", text: "public" },
              { value: "private", text: "private" },
            ]}
            settings={{ showSearch: false }}
            disabled={saving()}
            onChange={(v) => changeVisibility(v)}
          />
        }
      />
    </>
  );
}
