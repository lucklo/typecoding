// SPDX-License-Identifier: AGPL-3.0-only
import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import * as Config from "../../src/ts/config/setters";
import * as Lifecycle from "../../src/ts/config/lifecycle";
import * as ConfigUtils from "../../src/ts/config/utils";
import { __testing } from "../../src/ts/config/testing";
import * as Misc from "../../src/ts/utils/misc";
import { ConfigKey, CaretStyleSchema } from "@monkeytype/schemas/configs";
import * as ConfigValidation from "../../src/ts/config/validation";
import { configEvent } from "../../src/ts/events/config";
import * as ApeConfig from "../../src/ts/ape/config";
import * as Notifications from "../../src/ts/states/notifications";
const { replaceConfig, getConfig } = __testing;

describe("Config", () => {
  beforeEach(() => {
    replaceConfig({});
  });

  describe("test with mocks", () => {
    const isConfigValueValidMock = vi.spyOn(
      ConfigValidation,
      "isConfigValueValid",
    );
    const dispatchConfigEventMock = vi.spyOn(configEvent, "dispatch");
    const dbSaveConfigMock = vi.spyOn(ApeConfig, "saveConfig");
    const notificationAddMock = vi.spyOn(
      Notifications,
      "showNoticeNotification",
    );
    const miscTriggerResizeMock = vi.spyOn(Misc, "triggerResize");

    const mocks = [
      isConfigValueValidMock,
      dispatchConfigEventMock,
      dbSaveConfigMock,
      notificationAddMock,
      miscTriggerResizeMock,
    ];

    beforeEach(async () => {
      vi.useFakeTimers();
      mocks.forEach((it) => it.mockClear());

      isConfigValueValidMock.mockReturnValue(true);
      dbSaveConfigMock.mockResolvedValue();

      replaceConfig({});
    });

    afterAll(() => {
      mocks.forEach((it) => it.mockRestore());
      vi.useRealTimers();
    });

    it("should throw if config key in not found in metadata", () => {
      expect(() => {
        Config.setConfig("nonExistentKey" as ConfigKey, true);
      }).toThrow(`Config metadata for key "nonExistentKey" is not defined.`);
    });

    it("should fail if config is blocked", () => {
      //GIVEN randomTheme "custom" requires authentication
      replaceConfig({});

      //WHEN / THEN
      expect(Config.setConfig("randomTheme", "custom")).toBe(false);
    });

    it("should use overrideValue", () => {
      //WHEN
      Config.setConfig("customBackground", " https://example.com/test.jpg ");

      //THEN
      expect(getConfig().customBackground).toEqual(
        "https://example.com/test.jpg",
      );
    });

    it("fails if config is invalid", () => {
      //GIVEN
      isConfigValueValidMock.mockReturnValue(false);

      //WHEN / THEN
      expect(Config.setConfig("caretStyle", "banana" as any)).toBe(false);
      expect(isConfigValueValidMock).toHaveBeenCalledWith(
        "caret style",
        "banana",
        CaretStyleSchema,
      );
    });

    it("sets overrideConfigs", () => {
      //GIVEN
      replaceConfig({
        customTheme: true, //should get disabled by picking a preset theme
      });

      //WHEN
      Config.setConfig("theme", "8008");

      //THEN
      expect(dispatchConfigEventMock).toHaveBeenCalledWith({
        key: "customTheme",
        newValue: false,
        nosave: false,
        previousValue: true,
      });

      expect(dispatchConfigEventMock).toHaveBeenCalledWith({
        key: "theme",
        newValue: "8008",
        nosave: false,
        previousValue: "serika_dark",
      });
    });

    it("persists override-written sibling keys to the debounced DB save", async () => {
      //GIVEN
      replaceConfig({ customTheme: true });

      //WHEN picking a preset theme flips customTheme off via overrideConfig
      Config.setConfig("theme", "8008");

      //THEN both the set key and the overridden sibling land in the payload
      await vi.advanceTimersByTimeAsync(2500);
      expect(dbSaveConfigMock).toHaveBeenCalledWith({
        theme: "8008",
        customTheme: false,
      });
    });

    it("saves to localstorage if nosave=false", async () => {
      //GIVEN
      replaceConfig({ codeIncludeTestFiles: false });

      //WHEN
      Config.setConfig("codeIncludeTestFiles", true);

      //THEN
      //wait for debounce
      await vi.advanceTimersByTimeAsync(2500);

      //save
      expect(dbSaveConfigMock).toHaveBeenCalledWith({
        codeIncludeTestFiles: true,
      });
    });

    it("does not save to localstorage if nosave=true", async () => {
      //GIVEN

      replaceConfig({ codeIncludeTestFiles: false });

      //WHEN
      Config.setConfig("codeIncludeTestFiles", true, {
        nosave: true,
      });

      //THEN
      //wait for debounce
      await vi.advanceTimersByTimeAsync(2500);

      expect(dbSaveConfigMock).not.toHaveBeenCalled();
    });

    it("dispatches event on set", () => {
      //GIVEN
      replaceConfig({ codeIncludeTestFiles: false });

      //WHEN
      Config.setConfig("codeIncludeTestFiles", true, {
        nosave: true,
      });

      //THEN

      expect(dispatchConfigEventMock).toHaveBeenCalledWith({
        key: "codeIncludeTestFiles",
        newValue: true,
        nosave: true,
        previousValue: false,
      });
    });

    it("does not trigger resize (no surviving key uses triggerResize)", () => {
      ///WHEN
      Config.setConfig("startGraphsAtZero", true);

      expect(miscTriggerResizeMock).not.toHaveBeenCalled();
    });
  });

  describe("apply", () => {
    it("should fill missing values with defaults", async () => {
      //GIVEN
      replaceConfig({
        typingSpeedUnit: "cpm",
      });
      await Lifecycle.applyConfig({
        codeIncludeTestFiles: true,
        showKeyTips: false,
      });
      const config = getConfig();
      expect(config.typingSpeedUnit).toBe("wpm");
      expect(config.codeIncludeTestFiles).toBe(true);
      expect(config.showKeyTips).toBe(false);
    });

    describe("should sanitize and migrate", () => {
      const testCases: {
        display: string;
        value: Record<string, unknown>;
        expected: Record<string, unknown>;
      }[] = [
        {
          display: "sanitizes config, remove extra keys",
          value: {
            smoothCaret: "slow",
            unknownKey: true,
            unknownArray: [1, 2],
          },
          expected: { smoothCaret: "slow" },
        },
        {
          display: "removes purged word-test keys",
          value: { smoothCaret: "slow", mode: "time", funbox: ["58008"] },
          expected: { smoothCaret: "slow" },
        },
        {
          display: "applies config migration",
          value: { smoothCaret: "fast", swapEscAndTab: true },
          expected: { smoothCaret: "fast", quickRestart: "esc" },
        },
        {
          display: "migrates legacy boolean smoothCaret",
          value: { smoothCaret: true },
          expected: { smoothCaret: "medium" },
        },
      ];

      it.each(testCases)("$display", async ({ value, expected }) => {
        await Lifecycle.applyConfig(value as any);

        const config = getConfig() as unknown as Record<string, unknown>;
        //purged/unknown keys never make it into the applied config
        for (const key of Object.keys(value)) {
          if (!(key in expected)) {
            expect(config[key]).toBeUndefined();
          }
        }
        const applied = Object.fromEntries(
          Object.entries(config).filter(([key]) =>
            Object.keys(expected).includes(key),
          ),
        );
        expect(applied).toEqual(expected);
      });
    });

    it("should apply a partial config but keep the rest unchanged", async () => {
      replaceConfig({
        codeIncludeTestFiles: true,
      });
      await Lifecycle.applyConfig({
        ...ConfigUtils.getConfigChanges(),
        showKeyTips: false,
      });
      const config = getConfig();
      expect(config.codeIncludeTestFiles).toBe(true);
    });
  });
});
