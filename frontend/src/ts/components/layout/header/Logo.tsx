// SPDX-License-Identifier: AGPL-3.0-only
import { JSXElement } from "solid-js";

import { isDevEnvironment } from "../../../utils/env";
import { Fa } from "../../common/Fa";

export function Logo(): JSXElement {
  // The logo stays fully visible while typing: it is intentionally excluded from
  // focus/typing mode (which dims the rest of the surrounding chrome).
  return (
    <a
      href={`${location.origin}/`}
      class="-m-2 flex h-6 w-max items-center gap-2 rounded-[0.8rem] p-2"
      aria-label="typecode.sh home"
      router-link
      style={{
        "box-sizing": "content-box",
        "font-family": "Lexend Deca ,sans-serif",
      }}
      data-ui-element="logo"
    >
      <Fa icon="fa-code" size={1.5} class="text-main" />
      <div class="hidden h-6 place-content-center text-[2rem] leading-0 sm:grid">
        {isDevEnvironment() && (
          <div
            class="-mt-[1.65em] hidden pl-[0.5em] text-[0.315em] leading-0 text-sub lg:block"
            data-ui-element="logoSubtext"
          >
            localhost
          </div>
        )}
        <h1 class="-mt-[0.11em] text-text" data-ui-element="logoText">
          typecode<span class="text-sub">.sh</span>
        </h1>
      </div>
    </a>
  );
}
