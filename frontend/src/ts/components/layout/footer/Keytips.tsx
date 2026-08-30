// SPDX-License-Identifier: AGPL-3.0-only
import { JSXElement, Show } from "solid-js";

import { getConfig } from "../../../config/store";
import { isContextOpen } from "../../../states/code-context";
import { getActivePage } from "../../../states/core";
import { Kbd } from "../../common/Kbd";
import { CommandlineHotkey } from "../../hotkeys/CommandlineHotkey";
import { QuickRestartHotkey } from "../../hotkeys/QuickRestartHotkey";

export function Keytips(): JSXElement {
  return (
    <Show when={getConfig.showKeyTips}>
      {/* Stays visible in focus/typing mode — these are the "shortcuts at the
          bottom" that remain alongside the code and the top stats. */}
      <div class="mb-8 flex flex-col items-center gap-2">
        <div class="flex items-center gap-2">
          <QuickRestartHotkey />
          <span>- restart test</span>
        </div>

        <div class="flex items-center gap-2">
          <CommandlineHotkey />
          <span>- command line</span>
        </div>

        {/* Code trainer only: the context panel chords. `text=` (not `hotkey=`)
            so formatForDisplay doesn't rename alt→option; lowercase house style. */}
        <Show when={getActivePage() === "code"}>
          <div class="flex items-center gap-2">
            <Kbd text="alt + i" />
            <span>- context panel</span>
          </div>
          <Show when={isContextOpen()}>
            <div class="flex items-center gap-2">
              <Kbd text="alt + ←/→" />
              <span>- element</span>
              <Kbd text="alt + d" />
              <span>- doc / more</span>
            </div>
            <div class="flex items-center gap-2">
              <Kbd text="alt + ↑/↓" />
              <span>- select</span>
              <Kbd text="alt + enter" />
              <span>- open</span>
              <Kbd text="alt + ⌫" />
              <span>- back</span>
            </div>
          </Show>
        </Show>
      </div>
    </Show>
  );
}
