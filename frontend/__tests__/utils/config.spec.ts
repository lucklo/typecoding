// SPDX-License-Identifier: AGPL-3.0-only
import { describe, it, expect } from "vitest";
import { getDefaultConfig } from "../../src/ts/constants/default-config";
import { migrateConfig } from "../../src/ts/config/utils";
import { PartialConfig } from "@monkeytype/schemas/configs";

const defaultConfig = getDefaultConfig();

describe("config.ts", () => {
  describe("migrateConfig", () => {
    it("should carry over properties from the default config", () => {
      const partialConfig = {} as PartialConfig;

      const result = migrateConfig(partialConfig);
      expect(result).toEqual(expect.objectContaining(getDefaultConfig()));
      for (const [key, value] of Object.entries(getDefaultConfig())) {
        expect(result).toHaveProperty(key, value);
      }
    });
    it("should not merge properties which are not in the default config (legacy properties)", () => {
      const partialConfig = {
        legacy: true,
      } as PartialConfig;

      const result = migrateConfig(partialConfig);
      expect(result).toEqual(expect.objectContaining(getDefaultConfig()));
      expect(result).not.toHaveProperty("legacy");
    });
    it("should strip word-test keys purged from the schema", () => {
      const partialConfig = {
        mode: "quote",
        hideExtraLetters: true,
        time: 120,
        funbox: ["58008"],
      } as unknown as PartialConfig;

      const result = migrateConfig(partialConfig);
      expect(result).toEqual(expect.objectContaining(getDefaultConfig()));
      expect(result).not.toHaveProperty("mode");
      expect(result).not.toHaveProperty("hideExtraLetters");
      expect(result).not.toHaveProperty("time");
      expect(result).not.toHaveProperty("funbox");
    });
    it("should correctly merge properties of various types", () => {
      const partialConfig = {
        smoothCaret: "slow",
        codeIncludeTestFiles: true,
        soundVolume: 0.7,
        accountChart: ["off", "off", "off", "off"],
      } as PartialConfig;

      const result = migrateConfig(partialConfig);
      expect(result.smoothCaret).toEqual("slow");
      expect(result.codeIncludeTestFiles).toEqual(true);
      expect(result.soundVolume).toEqual(0.7);
      expect(result.accountChart).toEqual(["off", "off", "off", "off"]);
    });
    describe("should replace value with default config if invalid", () => {
      it.for([
        {
          given: { theme: "invalid" },
          expected: { theme: defaultConfig.theme },
        },
        {
          given: { customThemeColors: ["#ffffff"] },
          expected: { customThemeColors: defaultConfig.customThemeColors },
        },
        {
          given: { accountChart: [true, false, false, true] },
          expected: { accountChart: defaultConfig.accountChart },
        },
        {
          given: {
            favThemes: ["nord", "invalid", "serika_dark", "invalid2", "8008"],
          },
          expected: { favThemes: ["nord", "serika_dark", "8008"] },
        },
      ])(`$given`, ({ given, expected }) => {
        const description = `given: ${JSON.stringify(
          given,
        )}, expected: ${JSON.stringify(expected)} `;
        const result = migrateConfig(given);
        expect(result, description).toEqual(expect.objectContaining(expected));
      });
    });
    describe("should not convert legacy values if current values are already present", () => {
      it.for([
        {
          given: { quickTab: true, quickRestart: "enter" },
          expected: { quickRestart: "enter" },
        },
        {
          given: { swapEscAndTab: true, quickRestart: "enter" },
          expected: { quickRestart: "enter" },
        },
        {
          given: { alwaysShowCPM: true, typingSpeedUnit: "wpm" },
          expected: { typingSpeedUnit: "wpm" },
        },
      ])(`$given`, ({ given, expected }) => {
        //WHEN

        const description = `given: ${JSON.stringify(
          given,
        )}, expected: ${JSON.stringify(expected)} `;

        const result = migrateConfig(given);
        expect(result, description).toEqual(expect.objectContaining(expected));
      });
    });
    describe("should convert legacy values", () => {
      it.for([
        { given: { quickTab: true }, expected: { quickRestart: "tab" } },
        { given: { smoothCaret: true }, expected: { smoothCaret: "medium" } },
        { given: { smoothCaret: false }, expected: { smoothCaret: "off" } },
        { given: { swapEscAndTab: true }, expected: { quickRestart: "esc" } },
        {
          given: { alwaysShowCPM: true },
          expected: { typingSpeedUnit: "cpm" },
        },
        {
          given: { playSoundOnError: true },
          expected: { playSoundOnError: "1" },
        },
        {
          given: { playSoundOnError: false },
          expected: { playSoundOnError: "off" },
        },
        { given: { soundVolume: "0.5" }, expected: { soundVolume: 0.5 } },
        {
          given: {
            favThemes: ["purpurite", "80s_after_dark", "luna", "pulse"],
          },
          expected: {
            favThemes: ["80s_after_dark", "luna", "pulse"],
          },
        },
      ])(`$given`, ({ given, expected }) => {
        const description = `given: ${JSON.stringify(
          given,
        )}, expected: ${JSON.stringify(expected)} `;

        const result = migrateConfig(given);
        expect(result, description).toEqual(expect.objectContaining(expected));
      });
    });
  });
});
