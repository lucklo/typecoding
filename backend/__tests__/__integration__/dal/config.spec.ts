// SPDX-License-Identifier: AGPL-3.0-only
import { ObjectId } from "mongodb";
import { describe, expect, it } from "vitest";
import * as ConfigDal from "../../../src/dal/config";

const getConfigCollection = ConfigDal.__testing.getConfigCollection;

describe("ConfigDal", () => {
  describe("saveConfig", () => {
    it("should save and update user configuration correctly", async () => {
      //GIVEN
      const uid = new ObjectId().toString();
      await getConfigCollection().insertOne({
        uid,
        config: {
          ads: "on", //purged config key
          time: 60, //purged config key
          quickTab: true, //legacy value
          smoothCaret: "medium",
        },
      } as any);

      //WHEN
      await ConfigDal.saveConfig(uid, {
        smoothCaret: "slow",
        codeIncludeTestFiles: true,
      });

      //WHEN
      await ConfigDal.saveConfig(uid, { smoothCaret: "off" });

      //THEN
      const savedConfig = (await ConfigDal.getConfig(
        uid,
      )) as ConfigDal.DBConfig;

      expect(savedConfig.config.smoothCaret).toBe("off");
      expect(savedConfig.config.codeIncludeTestFiles).toBe(true);

      //should remove legacy values
      expect((savedConfig.config as any)["quickTab"]).toBeUndefined();

      //should lazily remove keys purged from the config schema
      expect((savedConfig.config as any)["ads"]).toBeUndefined();
      expect((savedConfig.config as any)["time"]).toBeUndefined();
    });
  });
});
