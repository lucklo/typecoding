// SPDX-License-Identifier: AGPL-3.0-only
import { z } from "zod";
import { customEnumErrorHandler } from "./util";

const KnownFontNameSchema = z.enum(
  [
    "Roboto_Mono",
    "Source_Code_Pro",
    "Inconsolata",
    "Fira_Code",
    "JetBrains_Mono",
    "Courier",
    "Ubuntu_Mono",
    "Cascadia_Mono",
    "IBM_Plex_Mono",
    "Overpass_Mono",
    "Hack",
    "CommitMono",
    "Mononoki",
    "Geist_Mono",
    "Iosevka",
    "Proto",
    "Adwaita_Mono",
  ],
  {
    errorMap: customEnumErrorHandler("Must be a known font family"),
  },
);
export type KnownFontName = z.infer<typeof KnownFontNameSchema>;

export const FontNameSchema = KnownFontNameSchema.or(
  z
    .string()
    .max(50)
    .regex(/^[a-zA-Z0-9_\-+.]+$/),
);
export type FontName = z.infer<typeof FontNameSchema>;
