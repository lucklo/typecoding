// SPDX-License-Identifier: AGPL-3.0-only
import { aggregateCodeProfileStats } from "@monkeytype/schemas/codebases";
import { UserProfile as UserProfileType } from "@monkeytype/schemas/users";
import { JSXElement, Show, createResource } from "solid-js";

import Ape from "../../../ape";
import { getActivePage, isAuthenticated } from "../../../states/core";
import { getSnapshot } from "../../../states/snapshot";
import { getLocalCodeStats } from "../../../test/code/progress";
import { UserProfile } from "../profile/UserProfile";

export function MyProfile(): JSXElement {
  // Code stats source: once signed in, the SERVER is authoritative — it's what
  // the public profile shows and what reconciles across devices, so the account
  // must match it exactly. localStorage is the source of truth ONLY before
  // login/reconciliation (signed out), so we fall back to it only then (and
  // briefly while the server fetch is in flight).
  const [serverCodeStats] = createResource(
    () => getActivePage() === "account" && isAuthenticated(),
    async () => {
      try {
        const res = await Ape.codeProgress.get();
        if (res.status === 200) {
          return aggregateCodeProfileStats(res.body.data ?? { codebases: {} });
        }
      } catch {
        // best-effort — fall back to local below
      }
      return getLocalCodeStats();
    },
  );

  const profile = (): UserProfileType | undefined => {
    if (getActivePage() !== "account") return undefined;
    const snap = getSnapshot();
    if (snap === undefined) return undefined;
    return {
      ...(snap as unknown as UserProfileType),
      codeStats: serverCodeStats() ?? getLocalCodeStats(),
    };
  };
  return (
    <Show when={profile()} fallback="no user found">
      {(p) => <UserProfile profile={p()} isAccountPage />}
    </Show>
  );
}
