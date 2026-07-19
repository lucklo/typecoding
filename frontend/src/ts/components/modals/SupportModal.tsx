// SPDX-License-Identifier: AGPL-3.0-only
import { JSXElement } from "solid-js";

import { AnimatedModal } from "../common/AnimatedModal";
import { Fa } from "../common/Fa";

export function SupportModal(): JSXElement {
  return (
    <AnimatedModal
      id="Support"
      title="Support typecode.sh"
      modalClass="max-w-4xl"
    >
      <div>
        Thank you so much for thinking about supporting this project. It would
        not be possible without you and your continued support.{" "}
        <Fa icon="fa-heart" />
      </div>
    </AnimatedModal>
  );
}
