// SPDX-License-Identifier: AGPL-3.0-only
import { Config } from "./config/store";
import { configEvent } from "./events/config";
import { getGlobalOffsetTop } from "./states/core";
import { isDevEnvironment } from "./utils/env";
import { FontName } from "@monkeytype/schemas/fonts";
import { qs, qsr } from "./utils/dom";
import { createEffect } from "solid-js";
import fileStorage from "./utils/file-storage";
import { convertRemToPixels } from "./utils/numbers";

let isPreviewingFont = false;
export function previewFontFamily(font: FontName): void {
  document.documentElement.style.setProperty(
    "--font",
    `"${font.replaceAll(/_/g, " ")}", "Roboto Mono", "Vazirharf", "monospace"`,
  );
  isPreviewingFont = true;
}

export async function applyFontFamily(): Promise<void> {
  let font = Config.fontFamily.replace(/_/g, " ");

  const localFont = await fileStorage.getFile("LocalFontFamilyFile");
  if (localFont === undefined) {
    //use config font
    qs(".customFont")?.empty();
  } else {
    font = "LOCALCUSTOM";

    qs(".customFont")?.setHtml(`
      @font-face{ 
        font-family: LOCALCUSTOM;
        src: url(${localFont});
        font-weight: 400;
        font-style: normal;
        font-display: block;
      }`);
  }

  document.documentElement.style.setProperty(
    "--font",
    `"${font}", "Roboto Mono", "Vazirharf", monospace`,
  );
}

export function clearFontPreview(): void {
  if (!isPreviewingFont) return;
  previewFontFamily(Config.fontFamily);
  isPreviewingFont = false;
}

export function setMediaQueryDebugLevel(level: number): void {
  const body = document.querySelector("body") as HTMLElement;

  body.classList.remove("mediaQueryDebugLevel1");
  body.classList.remove("mediaQueryDebugLevel2");
  body.classList.remove("mediaQueryDebugLevel3");

  if (level > 0 && level < 4) {
    body.classList.add(`mediaQueryDebugLevel${level}`);
  }
}

if (isDevEnvironment()) {
  qs("head title")?.setText(
    `${qs("head title")?.native.textContent ?? ""} (localhost)`,
  );
  qs("body")?.appendHtml(
    `<div class="devIndicator tl">local</div><div class="devIndicator br">local</div>`,
  );
}

createEffect(() => {
  qsr("#app").setStyle({
    paddingTop: `${getGlobalOffsetTop() + convertRemToPixels(2)}px`,
  });
});

configEvent.subscribe(async ({ key }) => {
  if (key === "fontFamily") {
    await applyFontFamily();
  }
});
