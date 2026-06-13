// SPDX-License-Identifier: AGPL-3.0-only
import { JSXElement } from "solid-js";

import { Page } from "../../common/Page";
import { RecentRuns } from "../profile/RecentRuns";
import { MyProfile } from "./MyProfile";
import { VerifyNotice } from "./VerifyNotice";

export function AccountPage(): JSXElement {
  return (
    <Page id="account" needsAuthentication>
      <div class="flex flex-col gap-8">
        <VerifyNotice />
        <MyProfile />
        <RecentRuns />
      </div>
    </Page>
  );
}
