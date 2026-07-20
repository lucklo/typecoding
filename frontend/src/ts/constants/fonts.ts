// SPDX-License-Identifier: AGPL-3.0-only
import { KnownFontName } from "@monkeytype/schemas/fonts";

export type FontConfig = {
  display?: string;
  weight?: number;
} & (
  | {
      systemFont: true;
      fileName?: never;
    }
  | {
      systemFont?: never;
      fileName: string;
    }
);

export const Fonts: Record<KnownFontName, FontConfig> = {
  Roboto_Mono: {
    fileName: "RobotoMono-Regular.woff2",
  },
  Source_Code_Pro: {
    fileName: "SourceCodePro-Regular.woff2",
  },
  Inconsolata: {
    fileName: "Inconsolata-Regular.woff2",
  },
  Fira_Code: {
    fileName: "FiraCode-Regular.woff2",
  },
  JetBrains_Mono: {
    fileName: "JetBrainsMono-Regular.woff2",
  },
  Courier: {
    systemFont: true,
  },
  Ubuntu_Mono: {
    fileName: "UbuntuMono-Regular.woff2",
  },
  Cascadia_Mono: {
    fileName: "CascadiaMono-Regular.woff2",
  },
  IBM_Plex_Mono: {
    fileName: "IBMPlexMono-Regular.woff2",
  },
  Overpass_Mono: {
    fileName: "OverpassMono-Regular.woff2",
  },
  Hack: {
    fileName: "Hack-Regular.woff2",
  },
  CommitMono: {
    fileName: "CommitMono-Regular.woff2",
  },
  Mononoki: {
    fileName: "Mononoki-Regular.woff2",
  },
  Geist_Mono: {
    fileName: "GeistMono-Medium.woff2",
  },
  Iosevka: {
    fileName: "Iosevka-Regular.woff2",
  },
  Proto: {
    display: "0xProto",
    fileName: "0xProto-Regular.woff2",
  },
  Adwaita_Mono: {
    fileName: "AdwaitaMono-Regular.woff2",
  },
};
