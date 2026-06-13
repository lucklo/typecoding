// SPDX-License-Identifier: AGPL-3.0-only
import { z } from "zod";
import { createSignal } from "solid-js";
import { LocalStorageWithSchema } from "./utils/local-storage-with-schema";

const AcceptedCookiesSchema = z
  .object({
    security: z.boolean(),
    analytics: z.boolean(),
  })
  .strict()
  .nullable();

export type AcceptedCookies = z.infer<typeof AcceptedCookiesSchema>;

const cookies = new LocalStorageWithSchema({
  key: "acceptedCookies",
  schema: AcceptedCookiesSchema,
  fallback: null,
  // no migration here: if the cookie categories change we need to ask the user
  // again (a returning user with an older shape re-sees the consent modal).
});

const [acceptedCookies, _setAcceptedCookies] = createSignal(cookies.get());

export function getAcceptedCookies(): AcceptedCookies | null {
  return acceptedCookies();
}

export function setAcceptedCookies(accepted: AcceptedCookies): void {
  cookies.set(accepted);
  _setAcceptedCookies(accepted);
  activateWhatsAccepted();
}

export function activateWhatsAccepted(): void {
  const accepted = acceptedCookies();
  const analytics = window.__typecodeAnalytics;
  if (analytics === undefined) return;

  // Honour the analytics choice both ways: enable() loads GA4 (consent granted),
  // disable() withdraws consent and clears GA cookies.
  if (accepted?.analytics === true) {
    analytics.enable();
  } else {
    analytics.disable();
  }
}
