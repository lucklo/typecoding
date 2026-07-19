// SPDX-License-Identifier: AGPL-3.0-only
import { z } from "zod";
import { IdSchema, nameWithSeparators, TagSchema } from "./util";
import {
  ConfigGroupName,
  ConfigGroupNameSchema,
  PartialConfigSchema,
} from "./configs";

export const PresetNameSchema = nameWithSeparators().max(16).min(1);
export type PresetName = z.infer<typeof PresetNameSchema>;

export const PresetTypeSchema = z.enum(["full", "partial"]);
export type PresetType = z.infer<typeof PresetTypeSchema>;

const PresetSettingsGroupsSchema = z.preprocess(
  // Drop group names that no longer exist (e.g. "test"/"ads" from clients
  // cached before the word-test config purge, or stored pre-purge presets)
  // instead of failing the whole request on the shrunken enum. An array left
  // empty by the filter still fails min(1) below — a preset of only-dead
  // groups has nothing to save.
  (value) =>
    Array.isArray(value)
      ? value.filter((it) =>
          (ConfigGroupNameSchema.options as string[]).includes(it as string),
        )
      : value,
  z
    .array(ConfigGroupNameSchema)
    .min(1)
    .superRefine((settingList, ctx) => {
      ConfigGroupNameSchema.options.forEach(
        (presetSettingGroup: ConfigGroupName) => {
          const duplicateElemExits: boolean =
            settingList.filter(
              (settingGroup: ConfigGroupName) =>
                settingGroup === presetSettingGroup,
            ).length > 1;
          if (duplicateElemExits) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `No duplicates allowed.`,
            });
          }
        },
      );
    }),
);

export const PresetSchema = z.object({
  _id: IdSchema,
  name: PresetNameSchema,
  settingGroups: PresetSettingsGroupsSchema.nullable().optional(),
  // strip(), matching the /configs PATCH body: stale cached bundles send
  // config keys purged from the schema — drop them server-side instead of
  // 422ing every preset save until the client refreshes.
  config: PartialConfigSchema.strip().extend({
    tags: z.array(TagSchema).optional(),
  }),
});
export type Preset = z.infer<typeof PresetSchema>;

export const EditPresetRequestSchema = PresetSchema.partial({
  config: true,
  settingGroups: true,
});

export type EditPresetRequest = z.infer<typeof EditPresetRequestSchema>;
