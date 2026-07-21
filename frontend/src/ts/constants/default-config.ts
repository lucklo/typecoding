// SPDX-License-Identifier: AGPL-3.0-only
import { Config, CustomThemeColors } from "@monkeytype/schemas/configs";

const obj: Config = {
  theme: "serika_dark",
  themeLight: "slambook",
  themeDark: "serika_dark",
  autoSwitchTheme: false,
  customTheme: false,
  customThemeColors: [
    "#323437",
    "#e2b714",
    "#e2b714",
    "#646669",
    "#2c2e31",
    "#d1d0c5",
    "#ca4754",
    "#7e2a33",
    "#ca4754",
    "#7e2a33",
  ] as CustomThemeColors,
  favThemes: [],
  showKeyTips: true,
  smoothCaret: "medium",
  codeIncludeTestFiles: false,
  quickRestart: "off",
  caretStyle: "default",
  randomTheme: "off",
  fontFamily: "Roboto_Mono",
  alwaysShowDecimalPlaces: false,
  singleListCommandLine: "on",
  playSoundOnError: "off",
  playSoundOnClick: "off",
  soundVolume: 0.5,
  startGraphsAtZero: true,
  accountChart: ["on", "on", "on", "on"],
  typingSpeedUnit: "wpm",
  customBackground: "",
  customBackgroundSize: "cover",
  customBackgroundFilter: [0, 1, 1, 1],
};

export function getDefaultConfig(): Config {
  return structuredClone(obj);
}
