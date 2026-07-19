// SPDX-License-Identifier: AGPL-3.0-only
import { initContract } from "@ts-rest/core";
import { z } from "zod";
import { PartialConfigSchema } from "@monkeytype/schemas/configs";
import {
  CommonResponses,
  meta,
  MonkeyResponseSchema,
  responseWithNullableData,
} from "./util/api";

export const GetConfigResponseSchema =
  responseWithNullableData(PartialConfigSchema);

export type GetConfigResponse = z.infer<typeof GetConfigResponseSchema>;

const c = initContract();

export const configsContract = c.router(
  {
    get: {
      summary: "get config",
      description: "Get config of the current user.",
      method: "GET",
      path: "",
      responses: {
        200: GetConfigResponseSchema,
      },
      metadata: meta({
        rateLimit: "configGet",
      }),
    },
    save: {
      summary: "update config",
      description:
        "Update the config of the current user. Only provided values will be updated while the missing values will be unchanged.",
      method: "PATCH",
      path: "",
      // strip(), not strict(): stale cached bundles (service-worker) keep
      // sending config keys that were purged from the schema when the product
      // became code-only. Dropping unknown keys server-side keeps those
      // clients' saves working instead of 422ing until they refresh.
      body: PartialConfigSchema.strip(),
      responses: {
        200: MonkeyResponseSchema,
      },
      metadata: meta({
        rateLimit: "configUpdate",
      }),
    },
    delete: {
      summary: "delete config",
      description: "Delete/reset the config for the current user.",
      method: "DELETE",
      path: "",
      body: c.noBody(),
      responses: {
        200: MonkeyResponseSchema,
      },
      metadata: meta({
        rateLimit: "configDelete",
      }),
    },
  },
  {
    pathPrefix: "/configs",
    strictStatusCodes: true,
    metadata: meta({
      openApiTags: "configs",
    }),

    commonResponses: CommonResponses,
  },
);
