// SPDX-License-Identifier: AGPL-3.0-only
import { initContract } from "@ts-rest/core";
import { z } from "zod";
import { CodebaseHistoryEntrySchema } from "@monkeytype/schemas/codebases";
import {
  CommonResponses,
  meta,
  MonkeyResponseSchema,
  responseWithNullableData,
} from "./util/api";

export const GetCodeHistoryResponseSchema = responseWithNullableData(
  z.array(CodebaseHistoryEntrySchema),
);
export type GetCodeHistoryResponse = z.infer<
  typeof GetCodeHistoryResponseSchema
>;

export const AppendCodeHistoryRequestSchema = z
  .object({
    entries: z.array(CodebaseHistoryEntrySchema).min(1).max(200),
  })
  .strict();
export type AppendCodeHistoryRequest = z.infer<
  typeof AppendCodeHistoryRequestSchema
>;

const c = initContract();

export const codeHistoryContract = c.router(
  {
    get: {
      summary: "get code history",
      description:
        "Get the code-typing run history for the current user (most recent runs, capped).",
      method: "GET",
      path: "",
      responses: {
        200: GetCodeHistoryResponseSchema,
      },
      metadata: meta({
        rateLimit: "codeHistoryGet",
      }),
    },
    append: {
      summary: "append code history",
      description:
        "Append one or more completed-run history entries for the current user. The stored history is capped server-side.",
      method: "POST",
      path: "",
      body: AppendCodeHistoryRequestSchema,
      responses: {
        200: MonkeyResponseSchema,
      },
      metadata: meta({
        rateLimit: "codeHistoryAppend",
      }),
    },
  },
  {
    pathPrefix: "/code-history",
    strictStatusCodes: true,
    metadata: meta({
      openApiTags: "code-history",
    }),
    commonResponses: CommonResponses,
  },
);
