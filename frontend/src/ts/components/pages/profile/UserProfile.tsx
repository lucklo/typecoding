// SPDX-License-Identifier: AGPL-3.0-only
import { UserProfile as UserProfileType } from "@monkeytype/schemas/users";
import { JSXElement, Show } from "solid-js";

import { ActivityCalendar } from "./ActivityCalendar";
import { CodeProgress } from "./CodeProgress";
import { LanguageStats } from "./LanguageStats";
import { UserDetails } from "./UserDetails";

export function UserProfile(props: {
  profile: UserProfileType;
  isAccountPage?: true;
}): JSXElement {
  return (
    <div class="grid w-full gap-8">
      <UserDetails
        profile={props.profile}
        isAccountPage={props.isAccountPage}
      />

      <LanguageStats codeStats={props.profile.codeStats} />

      <CodeProgress codeStats={props.profile.codeStats} />

      <Show when={props.profile.lbOptOut}>
        <span class="text-center text-xs text-sub">
          Note: This account has opted out of the leaderboards, meaning their
          results aren&apos;t verified by the anticheat system and may not be
          legitimate.
        </span>
      </Show>

      <ActivityCalendar
        testActivity={props.profile.testActivity}
        isAccountPage={props.isAccountPage}
      />
    </div>
  );
}
