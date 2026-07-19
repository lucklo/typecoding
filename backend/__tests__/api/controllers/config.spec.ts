// SPDX-License-Identifier: AGPL-3.0-only
import { describe, it, expect, afterEach, vi } from "vitest";
import { setup } from "../../__testData__/controller-test";
import * as ConfigDal from "../../../src/dal/config";
import { ObjectId } from "mongodb";

const { mockApp, uid } = setup();

describe("ConfigController", () => {
  describe("get config", () => {
    const getConfigMock = vi.spyOn(ConfigDal, "getConfig");

    afterEach(() => {
      getConfigMock.mockClear();
    });

    it("should get the users config", async () => {
      //GIVEN a stored config still carrying a PURGED key ("language"): the
      //GET path returns raw DB data unvalidated — stale keys must pass
      //through untouched (the frontend strips them on ingest).
      getConfigMock.mockResolvedValue({
        _id: new ObjectId(),
        uid: uid,
        config: { language: "english" },
      } as unknown as ConfigDal.DBConfig);

      //WHEN
      const { body } = await mockApp
        .get("/configs")
        .set("Authorization", `Bearer ${uid}`)
        .expect(200);

      //THEN
      expect(body).toStrictEqual({
        message: "Configuration retrieved",
        data: { language: "english" },
      });

      expect(getConfigMock).toHaveBeenCalledWith(uid);
    });
  });
  describe("update config", () => {
    const saveConfigMock = vi.spyOn(ConfigDal, "saveConfig");

    afterEach(() => {
      saveConfigMock.mockClear();
    });

    it("should update the users config", async () => {
      //GIVEN
      saveConfigMock.mockResolvedValue({} as any);

      //WHEN
      const { body } = await mockApp
        .patch("/configs")
        .set("Authorization", `Bearer ${uid}`)
        .accept("application/json")
        .send({ smoothCaret: "slow" })
        .expect(200);

      //THEN
      expect(body).toStrictEqual({
        message: "Config updated",
        data: null,
      });

      expect(saveConfigMock).toHaveBeenCalledWith(uid, {
        smoothCaret: "slow",
      });
    });
    it("should strip unknown config keys (stale clients send purged keys)", async () => {
      //GIVEN
      saveConfigMock.mockResolvedValue({} as any);

      //WHEN the body schema is strip(), not strict(): unknown/purged keys are
      //silently dropped so cached pre-purge bundles keep saving successfully
      const { body } = await mockApp
        .patch("/configs")
        .set("Authorization", `Bearer ${uid}`)
        .accept("application/json")
        .send({ smoothCaret: "slow", blindMode: true, unknownValue: "unknown" })
        .expect(200);

      //THEN
      expect(body).toStrictEqual({
        message: "Config updated",
        data: null,
      });

      expect(saveConfigMock).toHaveBeenCalledWith(uid, {
        smoothCaret: "slow",
      });
    });
    it("should accept a body of ONLY purged keys (strips to {})", async () => {
      //GIVEN the commonest stale-client save: a delta containing nothing but
      //a purged key — strips to an empty object, which must still 200 (and
      //the dal still runs its legacy-key $unset cleanup on that save)
      saveConfigMock.mockResolvedValue({} as any);

      //WHEN
      const { body } = await mockApp
        .patch("/configs")
        .set("Authorization", `Bearer ${uid}`)
        .accept("application/json")
        .send({ tapeMode: "letter" })
        .expect(200);

      //THEN
      expect(body).toStrictEqual({
        message: "Config updated",
        data: null,
      });

      expect(saveConfigMock).toHaveBeenCalledWith(uid, {});
    });
    it("should fail with invalid configs", async () => {
      //WHEN
      const { body } = await mockApp
        .patch("/configs")
        .set("Authorization", `Bearer ${uid}`)
        .accept("application/json")
        .send({ autoSwitchTheme: "yes", smoothCaret: "pretty" })
        .expect(422);

      //THEN
      expect(body).toStrictEqual({
        message: "Invalid request data schema",
        validationErrors: [
          `"smoothCaret" Invalid enum value. Expected 'off' | 'slow' | 'medium' | 'fast', received 'pretty'`,
          `"autoSwitchTheme" Expected boolean, received string`,
        ],
      });

      expect(saveConfigMock).not.toHaveBeenCalled();
    });
  });
  describe("delete config", () => {
    const deleteConfigMock = vi.spyOn(ConfigDal, "deleteConfig");

    afterEach(() => {
      deleteConfigMock.mockClear();
    });

    it("should delete the users config", async () => {
      //GIVEN
      deleteConfigMock.mockResolvedValue();

      //WHEN

      const { body } = await mockApp
        .delete("/configs")
        .set("Authorization", `Bearer ${uid}`)
        .expect(200);

      //THEN
      expect(body).toStrictEqual({
        message: "Config deleted",
        data: null,
      });

      expect(deleteConfigMock).toHaveBeenCalledWith(uid);
    });
  });
});
