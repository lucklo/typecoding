// SPDX-License-Identifier: AGPL-3.0-only
import { describe, it, expect, afterEach, vi } from "vitest";
import { setup } from "../../__testData__/controller-test";
import * as PresetDal from "../../../src/dal/preset";
import { ObjectId } from "mongodb";

const { mockApp, uid } = setup();

describe("PresetController", () => {
  describe("get presets", () => {
    const getPresetsMock = vi.spyOn(PresetDal, "getPresets");

    afterEach(() => {
      getPresetsMock.mockClear();
    });

    it("should get the users presets", async () => {
      //GIVEN
      const presetOne = {
        _id: new ObjectId(),
        uid: uid,
        name: "test1",
        config: { smoothCaret: "slow" },
      };
      const presetTwo = {
        _id: new ObjectId(),
        uid: uid,
        name: "test2",
        settingGroups: ["hideElements"],
        config: {
          showKeyTips: true,
          smoothCaret: "slow",
        },
      };
      //@ts-expect-error
      getPresetsMock.mockResolvedValue([presetOne, presetTwo]);

      //WHEN
      const { body } = await mockApp
        .get("/presets")
        .set("Authorization", `Bearer ${uid}`)
        .expect(200);

      //THEN
      expect(body).toStrictEqual({
        message: "Presets retrieved",
        data: [
          {
            _id: presetOne._id.toHexString(),
            name: "test1",
            config: { smoothCaret: "slow" },
          },
          {
            _id: presetTwo._id.toHexString(),
            name: "test2",
            settingGroups: ["hideElements"],
            config: {
              showKeyTips: true,
              smoothCaret: "slow",
            },
          },
        ],
      });

      expect(getPresetsMock).toHaveBeenCalledWith(uid);
    });
    it("should return empty array if user has no presets", async () => {
      //GIVEN
      getPresetsMock.mockResolvedValue([]);

      //WHEN
      const { body } = await mockApp
        .get("/presets")
        .set("Authorization", `Bearer ${uid}`)
        .expect(200);

      //THEN
      expect(body).toStrictEqual({
        message: "Presets retrieved",
        data: [],
      });

      expect(getPresetsMock).toHaveBeenCalledWith(uid);
    });
  });

  describe("add preset", () => {
    const addPresetMock = vi.spyOn(PresetDal, "addPreset");

    afterEach(() => {
      addPresetMock.mockClear();
    });

    it("should add the users full preset", async () => {
      //GIVEN
      addPresetMock.mockResolvedValue({ presetId: "1" });

      //WHEN
      const { body } = await mockApp
        .post("/presets")
        .set("Authorization", `Bearer ${uid}`)
        .accept("application/json")
        .send({
          name: "new",
          config: {
            smoothCaret: "slow",
            tags: ["one", "two"],
          },
        })
        .expect(200);

      //THEN
      expect(body).toStrictEqual({
        message: "Preset created",
        data: { presetId: "1" },
      });

      expect(addPresetMock).toHaveBeenCalledWith(uid, {
        name: "new",
        config: { smoothCaret: "slow", tags: ["one", "two"] },
      });
    });
    it("should add the users partial preset", async () => {
      //GIVEN
      addPresetMock.mockResolvedValue({ presetId: "1" });

      //WHEN
      const { body } = await mockApp
        .post("/presets")
        .set("Authorization", `Bearer ${uid}`)
        .accept("application/json")
        .send({
          name: "new",
          settingGroups: ["hideElements"],
          config: {
            showKeyTips: true,
            smoothCaret: "slow",
          },
        })
        .expect(200);

      //THEN
      expect(body).toStrictEqual({
        message: "Preset created",
        data: { presetId: "1" },
      });

      expect(addPresetMock).toHaveBeenCalledWith(uid, {
        name: "new",
        settingGroups: ["hideElements"],
        config: {
          showKeyTips: true,
          smoothCaret: "slow",
        },
      });
    });
    it("should strip purged config keys and filter dead setting groups (stale clients)", async () => {
      //GIVEN a client cached from before the config purge: its preset body
      //carries purged config keys and the removed "test"/"ads" groups
      addPresetMock.mockResolvedValue({ presetId: "1" });

      //WHEN
      const { body } = await mockApp
        .post("/presets")
        .set("Authorization", `Bearer ${uid}`)
        .accept("application/json")
        .send({
          name: "stale",
          settingGroups: ["behavior", "test", "ads"],
          config: {
            smoothCaret: "slow",
            blindMode: true,
            paceCaret: "pb",
            mode: "time",
          },
        })
        .expect(200);

      //THEN
      expect(body).toStrictEqual({
        message: "Preset created",
        data: { presetId: "1" },
      });

      expect(addPresetMock).toHaveBeenCalledWith(uid, {
        name: "stale",
        settingGroups: ["behavior"],
        config: { smoothCaret: "slow" },
      });
    });
    it("should fail for no setting groups in partial presets", async () => {
      //WHEN
      const { body } = await mockApp
        .post("/presets")
        .set("Authorization", `Bearer ${uid}`)
        .accept("application/json")
        .send({
          name: "update",
          settingGroups: [],
          config: {},
        })
        .expect(422);

      expect(body).toStrictEqual({
        message: "Invalid request data schema",
        validationErrors: [
          `"settingGroups" Array must contain at least 1 element(s)`,
        ],
      });
      expect(addPresetMock).not.toHaveBeenCalled();
    });
    it("should not fail with emtpy config", async () => {
      //GIVEN

      addPresetMock.mockResolvedValue({ presetId: "1" });

      //WHEN
      const { body } = await mockApp
        .post("/presets")
        .set("Authorization", `Bearer ${uid}`)
        .accept("application/json")
        .send({ name: "new", config: {} })
        .expect(200);

      //THEN
      expect(body).toStrictEqual({
        message: "Preset created",
        data: { presetId: "1" },
      });

      expect(addPresetMock).toHaveBeenCalledWith(uid, {
        name: "new",
        config: {},
      });
    });
    it("should fail with missing mandatory properties", async () => {
      //WHEN
      const { body } = await mockApp
        .post("/presets")
        .set("Authorization", `Bearer ${uid}`)
        .accept("application/json")
        .send({})
        .expect(422);

      expect(body).toStrictEqual({
        message: "Invalid request data schema",
        validationErrors: [`"name" Required`, `"config" Required`],
      });
      expect(addPresetMock).not.toHaveBeenCalled();
    });
    it("should fail with invalid preset", async () => {
      //WHEN
      const { body } = await mockApp
        .post("/presets")
        .set("Authorization", `Bearer ${uid}`)
        .accept("application/json")
        .send({
          _id: "1",
          name: "update",
          extra: "extra",
          config: {
            extra: "extra",
            autoSwitchTheme: "yes",
            smoothCaret: "pretty",
          },
        })
        .expect(422);

      //THEN
      expect(body).toStrictEqual({
        message: "Invalid request data schema",
        validationErrors: [
          `"config.smoothCaret" Invalid enum value. Expected 'off' | 'slow' | 'medium' | 'fast', received 'pretty'`,
          `"config.autoSwitchTheme" Expected boolean, received string`,
          `Unrecognized key(s) in object: '_id', 'extra'`,
        ],
      });

      expect(addPresetMock).not.toHaveBeenCalled();
    });
    it("should fail with duplicate group settings in partial preset", async () => {
      //WHEN
      const { body } = await mockApp
        .post("/presets")
        .set("Authorization", `Bearer ${uid}`)
        .accept("application/json")
        .send({
          name: "new",
          settingGroups: ["hideElements", "hideElements"],
          config: {
            showKeyTips: true,
            smoothCaret: "slow",
          },
        })
        .expect(422);

      //THEN
      expect(body).toStrictEqual({
        message: "Invalid request data schema",
        validationErrors: [`"settingGroups" No duplicates allowed.`],
      });

      expect(addPresetMock).not.toHaveBeenCalled();
    });
  });

  describe("update preset", () => {
    const editPresetMock = vi.spyOn(PresetDal, "editPreset");

    afterEach(() => {
      editPresetMock.mockClear();
    });

    it("should update the users preset", async () => {
      //GIVEN
      editPresetMock.mockResolvedValue({} as any);

      //WHEN
      const { body } = await mockApp
        .patch("/presets")
        .set("Authorization", `Bearer ${uid}`)
        .accept("application/json")
        .send({
          _id: "1",
          name: "new",
          config: {
            smoothCaret: "slow",
            tags: ["one", "two"],
          },
        })
        .expect(200);

      //THEN
      expect(body).toStrictEqual({
        message: "Preset updated",
        data: null,
      });

      expect(editPresetMock).toHaveBeenCalledWith(uid, {
        _id: "1",
        name: "new",
        config: { smoothCaret: "slow", tags: ["one", "two"] },
      });
    });
    it("should update the users partial preset", async () => {
      //GIVEN
      editPresetMock.mockResolvedValue({} as any);

      //WHEN
      const { body } = await mockApp
        .patch("/presets")
        .set("Authorization", `Bearer ${uid}`)
        .accept("application/json")
        .send({
          _id: "1",
          name: "new",
          settingGroups: ["hideElements"],
          config: {
            showKeyTips: true,
            smoothCaret: "slow",
          },
        })
        .expect(200);

      //THEN
      expect(body).toStrictEqual({
        message: "Preset updated",
        data: null,
      });

      expect(editPresetMock).toHaveBeenCalledWith(uid, {
        _id: "1",
        name: "new",
        settingGroups: ["hideElements"],
        config: {
          showKeyTips: true,
          smoothCaret: "slow",
        },
      });
    });
    it("should not fail with emtpy config", async () => {
      //GIVEN

      editPresetMock.mockResolvedValue({} as any);

      //WHEN
      const { body } = await mockApp
        .patch("/presets")
        .set("Authorization", `Bearer ${uid}`)
        .accept("application/json")
        .send({ _id: "1", name: "new", config: {} })
        .expect(200);

      //THEN
      expect(body).toStrictEqual({
        message: "Preset updated",
        data: null,
      });

      expect(editPresetMock).toHaveBeenCalledWith(uid, {
        _id: "1",
        name: "new",
        config: {},
      });
    });
    it("should fail with missing mandatory properties", async () => {
      //WHEN
      const { body } = await mockApp
        .patch("/presets")
        .set("Authorization", `Bearer ${uid}`)
        .accept("application/json")
        .send({})
        .expect(422);

      expect(body).toStrictEqual({
        message: "Invalid request data schema",
        validationErrors: [`"_id" Required`, `"name" Required`],
      });
      expect(editPresetMock).not.toHaveBeenCalled();
    });
    it("should fail with invalid preset", async () => {
      //WHEN
      const { body } = await mockApp
        .patch("/presets")
        .set("Authorization", `Bearer ${uid}`)
        .accept("application/json")
        .send({
          _id: "1",
          name: "update",
          extra: "extra",
          settingGroups: ["mappers"],
          config: {
            extra: "extra",
            autoSwitchTheme: "yes",
            smoothCaret: "pretty",
          },
        })
        .expect(422);

      //THEN
      expect(body).toStrictEqual({
        message: "Invalid request data schema",
        validationErrors: [
          `"settingGroups" Array must contain at least 1 element(s)`,
          `"config.smoothCaret" Invalid enum value. Expected 'off' | 'slow' | 'medium' | 'fast', received 'pretty'`,
          `"config.autoSwitchTheme" Expected boolean, received string`,
          `Unrecognized key(s) in object: 'extra'`,
        ],
      });

      expect(editPresetMock).not.toHaveBeenCalled();
    });
    it("should fail with duplicate group settings in partial preset", async () => {
      //WHEN
      const { body } = await mockApp
        .patch("/presets")
        .set("Authorization", `Bearer ${uid}`)
        .accept("application/json")
        .send({
          _id: "1",
          name: "new",
          settingGroups: ["hideElements", "hideElements"],
          config: {
            showKeyTips: true,
            smoothCaret: "slow",
          },
        })
        .expect(422);

      //THEN
      expect(body).toStrictEqual({
        message: "Invalid request data schema",
        validationErrors: [`"settingGroups" No duplicates allowed.`],
      });

      expect(editPresetMock).not.toHaveBeenCalled();
    });
  });
  describe("delete config", () => {
    const deletePresetMock = vi.spyOn(PresetDal, "removePreset");

    afterEach(() => {
      deletePresetMock.mockClear();
    });

    it("should delete the users preset", async () => {
      //GIVEN
      deletePresetMock.mockResolvedValue();

      //WHEN

      const { body } = await mockApp
        .delete("/presets/1")
        .set("Authorization", `Bearer ${uid}`)
        .expect(200);

      //THEN
      expect(body).toStrictEqual({
        message: "Preset deleted",
        data: null,
      });

      expect(deletePresetMock).toHaveBeenCalledWith(uid, "1");
    });
    it("should fail without preset _id", async () => {
      //GIVEN
      deletePresetMock.mockResolvedValue();

      //WHEN
      await mockApp
        .delete("/presets/")
        .set("Authorization", `Bearer ${uid}`)
        .expect(404);

      expect(deletePresetMock).not.toHaveBeenCalled();
    });
  });
});
