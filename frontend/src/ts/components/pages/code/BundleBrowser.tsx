// SPDX-License-Identifier: AGPL-3.0-only
import {
  CodeBundle,
  CodebaseManifest,
  CodebaseProgress,
} from "@monkeytype/schemas/codebases";
import { JSXElement, onCleanup, onMount } from "solid-js";

import { Anime } from "../../common/anime";
import { BundleDetails } from "./BundleDetails";

/**
 * Full-screen bundle information pane, opened from the sidebar selector's info
 * affordance. Deliberately the same SURFACE as the file-completion screen (same
 * fixed overlay, centering and card chrome) so "reading about a bundle" always
 * happens in one consistent place. It stays max-w-2xl: the completion screen
 * widens to two columns on large screens because it has far more to show, while
 * a bundle's prose reads better in one narrow column — the same reason the
 * completion screen narrows back to max-w-2xl on its own details face, which
 * renders this very BundleDetails. Keyboard (capture-phase, like the completion
 * screen): Enter = type this bundle, Esc = close.
 */
export function BundleBrowser(props: {
  bundle: CodeBundle;
  manifest?: CodebaseManifest;
  progress?: CodebaseProgress;
  includeTests: boolean;
  onType: (id: string) => void;
  onClose: () => void;
}): JSXElement {
  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.key === "Escape") {
      props.onClose();
    } else if (e.key === "Enter") {
      props.onType(props.bundle.id);
    }
    // Swallow EVERY key while the pane is up (not just the handled ones):
    // the typing engine's window listener is still live underneath, and a
    // stray letter/Backspace/Tab would feed the file hidden behind the pane.
    e.preventDefault();
    e.stopPropagation();
  };
  onMount(() => {
    window.addEventListener("keydown", onKeyDown, { capture: true });
    onCleanup(() => {
      window.removeEventListener("keydown", onKeyDown, { capture: true });
    });
  });

  return (
    // z-200: above the nav (z-100) so the takeover covers ALL chrome uniformly
    // (logo included), below the modal tier (z-1000+).
    <div
      data-bundle-browser
      class="fixed inset-0 z-[200] flex items-center justify-center bg-bg/95 p-6 backdrop-blur-sm"
      onClick={(e) => {
        // click-away on the backdrop (not the card) closes
        if (e.target === e.currentTarget) props.onClose();
      }}
    >
      <Anime
        class="w-full max-w-2xl"
        initial={{ opacity: 0, scale: 0.97, translateY: 12 }}
        animate={{ opacity: 1, scale: 1, translateY: 0, duration: 280 }}
      >
        {/* The card caps itself and scrolls — NOT the centring backdrop, which
            would push the top of a too-tall card out of reach. See the longer
            note on the same construct in CodeCompletionScreen. */}
        <div class="flex max-h-[calc(100dvh-3rem)] flex-col gap-6 overflow-y-auto overscroll-contain rounded-2xl bg-sub-alt p-6 shadow-2xl">
          <BundleDetails
            bundle={props.bundle}
            manifest={props.manifest}
            progress={props.progress}
            includeTests={props.includeTests}
            onBack={() => props.onClose()}
            onType={() => props.onType(props.bundle.id)}
          />
        </div>
      </Anime>
    </div>
  );
}

export default BundleBrowser;
