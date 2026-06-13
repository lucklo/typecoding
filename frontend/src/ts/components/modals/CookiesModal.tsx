// SPDX-License-Identifier: AGPL-3.0-only
import { createSignal, JSXElement } from "solid-js";

import {
  type AcceptedCookies,
  getAcceptedCookies,
  setAcceptedCookies,
} from "../../cookies";
import { hideModal } from "../../states/modals";
import { AnimatedModal } from "../common/AnimatedModal";
import { Button } from "../common/Button";
import { H3 } from "../common/Headers";

export function CookiesModal(): JSXElement {
  const existing = getAcceptedCookies();
  // No pre-ticked non-essential boxes: analytics defaults to off (or to the
  // user's previously saved choice when re-opening to change preferences).
  const [analytics, setAnalytics] = createSignal(existing?.analytics ?? false);

  const save = (accepted: NonNullable<AcceptedCookies>): void => {
    setAcceptedCookies(accepted);
    hideModal("Cookies");
  };

  return (
    <AnimatedModal
      id="Cookies"
      modalClass="max-w-[540px]"
      wrapperClass="justify-end items-end"
      closeOnEscape={false}
      closeOnWrapperClick={false}
      // Consent is a corner banner, not a gate: it must not trap clicks to the
      // rest of the app (it sits over the code trainer). Only the card is
      // interactive; the page behind stays clickable until a choice is made.
      nonBlocking
    >
      <H3
        text="Cookie preferences"
        fa={{ icon: "fa-cookie-bite" }}
        class="mb-0 pb-0 text-2xl"
      />
      <div class="grid gap-4">
        <div>
          We use essential cookies to make the site work (keeping you signed in,
          remembering your settings). With your consent we also use Google
          Analytics 4 (GA4) — loaded via Google Tag Manager
          (googletagmanager.com) — to understand how the site is used. No
          advertising cookies are ever set. You can change this anytime under{" "}
          <span class="text-text">Settings → cookie preferences</span>. See our{" "}
          <a
            class="text-main hover:underline"
            href="/privacy-policy.html"
            target="_blank"
            rel="noopener"
          >
            privacy policy
          </a>
          .
        </div>

        <div class="grid gap-2">
          <label class="flex cursor-not-allowed items-center justify-between gap-4 rounded bg-sub-alt p-3">
            <span class="grid gap-1">
              <span class="text-text">Essential</span>
              <span class="text-sm text-sub">
                Required for the site to function. Always on.
              </span>
            </span>
            <input
              type="checkbox"
              checked
              disabled
              readOnly
              class="h-4 w-4 cursor-not-allowed accent-main"
              aria-label="Essential cookies (always on)"
            />
          </label>
          <label class="flex cursor-pointer items-center justify-between gap-4 rounded bg-sub-alt p-3">
            <span class="grid gap-1">
              <span class="text-text">Analytics</span>
              <span class="text-sm text-sub">
                Google Analytics 4 (GA4), delivered via Google Tag Manager. Sets
                analytics cookies (e.g. _ga) to help us improve the site. Off by
                default.
              </span>
            </span>
            <input
              type="checkbox"
              checked={analytics()}
              onChange={(e) => setAnalytics(e.currentTarget.checked)}
              class="h-4 w-4 cursor-pointer accent-main"
              aria-label="Analytics cookies"
            />
          </label>
        </div>

        <div class="grid gap-2 sm:grid-cols-3">
          <Button
            text="Reject non-essential"
            onClick={() => save({ security: true, analytics: false })}
          />
          <Button
            text="Save preferences"
            onClick={() => save({ security: true, analytics: analytics() })}
          />
          <Button
            text="Accept all"
            onClick={() => save({ security: true, analytics: true })}
          />
        </div>
      </div>
    </AnimatedModal>
  );
}
