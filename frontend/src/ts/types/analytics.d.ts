export {};

declare global {
  // oxlint-disable-next-line consistent-type-definitions -- Window augmentation requires `interface` for declaration merging
  interface Window {
    dataLayer?: unknown[];
    gtag?: (...args: unknown[]) => void;
    /**
     * GA4 consent-gated analytics controller, defined by the inline snippet in
     * `html/analytics.html`. Present on every page; methods are no-ops until the
     * snippet has run (always the case by the time the SPA boots).
     */
    __typecodeAnalytics?: {
      id: string;
      /** Grant analytics consent and lazily load GA4. Idempotent. */
      enable: () => void;
      /** Withdraw analytics consent and clear GA cookies. */
      disable: () => void;
    };
  }
}
