// SPDX-License-Identifier: AGPL-3.0-only
import {
  CustomBackgroundFilter,
  CustomBackgroundFilterSchema,
  CustomBackgroundSize,
  CustomBackgroundSizeSchema,
  CustomThemeColors,
  CustomThemeColorsSchema,
} from "@monkeytype/schemas/configs";
import { parseWithSchema as parseJsonWithSchema } from "@monkeytype/util/json";
import { tryCatchSync } from "@monkeytype/util/trycatch";
import { z } from "zod";

import { setConfig } from "../config/setters";
import { Config } from "../config/store";
import { authEvent } from "../events/auth";
import {
  showNoticeNotification,
  showSuccessNotification,
} from "../states/notifications";
import * as Misc from "../utils/misc";

const customThemeUrlDataSchema = z.object({
  c: CustomThemeColorsSchema,
  i: z.string().optional(),
  s: CustomBackgroundSizeSchema.optional(),
  f: CustomBackgroundFilterSchema.optional(),
});

export function loadCustomThemeFromUrl(getOverride?: string): void {
  const getValue = Misc.findGetParameter("customTheme", getOverride);
  if (getValue === null) return;

  const { data: decoded, error } = tryCatchSync(() =>
    parseJsonWithSchema(atob(getValue), customThemeUrlDataSchema),
  );
  if (error) {
    console.log("Custom theme URL decoding failed", error);
    showNoticeNotification(`Failed to load theme from URL: ${error.message}`);
    return;
  }

  let colorArray: CustomThemeColors | undefined;
  let image: string | undefined;
  let size: CustomBackgroundSize | undefined;
  let filter: CustomBackgroundFilter | undefined;
  if (Array.isArray(decoded.c) && decoded.c.length === 10) {
    colorArray = decoded.c;
    image = decoded.i;
    size = decoded.s;
    filter = decoded.f;
  } else if (Array.isArray(decoded) && decoded.length === 10) {
    // This is for backward compatibility with old format
    colorArray = decoded as unknown as CustomThemeColors;
  }

  if (colorArray === undefined || colorArray.length !== 10) {
    showNoticeNotification("Failed to load theme from URL: no colors found");
    return;
  }

  const oldCustomTheme = Config.customTheme;
  const oldCustomThemeColors = Config.customThemeColors;
  try {
    setConfig("customThemeColors", colorArray);
    showSuccessNotification("Custom theme applied");

    if (image !== undefined && size !== undefined && filter !== undefined) {
      setConfig("customBackground", image);
      setConfig("customBackgroundSize", size);
      setConfig("customBackgroundFilter", filter);
    }

    if (!Config.customTheme) setConfig("customTheme", true);
  } catch (e) {
    showNoticeNotification(
      "Something went wrong. Reverting to previous state.",
    );
    console.error(e);
    setConfig("customTheme", oldCustomTheme);
    setConfig("customThemeColors", oldCustomThemeColors);
  }
}

authEvent.subscribe(async (event) => {
  if (event.type === "authStateChanged") {
    const search = window.location.search;

    await event.data.loadPromise;

    loadCustomThemeFromUrl(search);
  }
});
