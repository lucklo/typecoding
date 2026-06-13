// SPDX-License-Identifier: AGPL-3.0-only
import { JSXElement } from "solid-js";

import { Page } from "../../common/Page";
import { ResetPassword } from "./ResetPassword";

export function ResetPasswordPage(): JSXElement {
  return (
    <Page id="resetPassword">
      <div class="flex h-full flex-col items-center justify-center">
        <ResetPassword />
      </div>
    </Page>
  );
}
