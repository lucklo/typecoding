// SPDX-License-Identifier: AGPL-3.0-only
import { JSXElement } from "solid-js";

import { setCommandlineSubgroup } from "../../states/core";
import { showModal } from "../../states/modals";
import { AnimatedModal } from "../common/AnimatedModal";
import { Button } from "../common/Button";
import { Fa } from "../common/Fa";

export function SupportModal(): JSXElement {
  const buttonClass =
    "p-4 flex flex-col text-md h-full justify-center items-center";
  const iconScale = 2;

  return (
    <AnimatedModal id="Support" title="Support typecode.sh" modalClass="max-w-4xl">
      <div>
        Thank you so much for thinking about supporting this project. It would
        not be possible without you and your continued support.{" "}
        <Fa icon="fa-heart" />
      </div>
      <div class="grid grid-cols-1 gap-4">
        <Button
          variant="button"
          onClick={() => {
            setCommandlineSubgroup("ads");
            showModal("Commandline");
          }}
          fa={{
            icon: "fa-ad",
            fixedWidth: true,
            size: iconScale,
          }}
          text="Enable Ads"
          class={buttonClass}
        />
      </div>
    </AnimatedModal>
  );
}
