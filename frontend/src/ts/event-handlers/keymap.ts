// SPDX-License-Identifier: AGPL-3.0-only
import * as Commandline from "../commandline/commandline";
import { qs } from "../utils/dom";

qs("#keymap")?.onChild("click", ".r5 .layoutIndicator", async () => {
  Commandline.show({
    subgroupOverride: "keymapLayout",
  });
});
