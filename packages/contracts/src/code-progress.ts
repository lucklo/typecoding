// SPDX-License-Identifier: AGPL-3.0-only
import { initContract } from "@ts-rest/core";
import { z } from "zod";
import {
  CodeCompleteRequestSchema,
  CodeCompleteResponseDataSchema,
  CodeReconcileRequestSchema,
  CodeReconcileResponseDataSchema,
  PartialCodeProgressDocSchema,
} from "@monkeytype/schemas/codebases";
import {
  CommonResponses,
  meta,
  MonkeyResponseSchema,
  responseWithData,
  responseWithNullableData,
} from "./util/api";

export const GetCodeProgressResponseSchema = responseWithNullableData(
  PartialCodeProgressDocSchema,
);
export type GetCodeProgressResponse = z.infer<
  typeof GetCodeProgressResponseSchema
>;

export const CodeCompleteResponseSchema = responseWithData(
  CodeCompleteResponseDataSchema,
);
export type CodeCompleteResponse = z.infer<typeof CodeCompleteResponseSchema>;

export const CodeReconcileResponseSchema = responseWithData(
  CodeReconcileResponseDataSchema,
);
export type CodeReconcileResponse = z.infer<typeof CodeReconcileResponseSchema>;

const c = initContract();

export const codeProgressContract = c.router(
  {
    get: {
      summary: "get code progress",
      description:
        "Get the code-typing progress + file queue document for the current user.",
      method: "GET",
      path: "",
      responses: {
        200: GetCodeProgressResponseSchema,
      },
      metadata: meta({
        rateLimit: "codeProgressGet",
      }),
    },
    save: {
      summary: "update code progress",
      description:
        "Update the code-typing progress + queue for the current user. Only provided top-level keys are updated; missing keys are left unchanged.",
      method: "PATCH",
      path: "",
      body: PartialCodeProgressDocSchema.strict(),
      responses: {
        200: MonkeyResponseSchema,
      },
      metadata: meta({
        rateLimit: "codeProgressUpdate",
      }),
    },
    complete: {
      summary: "award xp for a completed file",
      description:
        "Record completion of a file: validate the (client-reported) work, award profile XP (boosted by the session file-streak and the daily-activity streak), and advance the daily streak. Returns the XP gained, its breakdown, and the new daily-streak length.",
      method: "POST",
      path: "/complete",
      body: CodeCompleteRequestSchema.strict(),
      responses: {
        200: CodeCompleteResponseSchema,
      },
      metadata: meta({
        rateLimit: "codeProgressComplete",
      }),
    },
    reconcile: {
      summary: "reconcile xp for files completed while signed out",
      description:
        "On login, award profile XP exactly once for files completed anonymously: validate each claimed file is `completed` in the persisted progress doc and not already in the per-user XP ledger, award XP for the new ones (flat file-streak; daily streak advanced once), and add them to the ledger. Idempotent across logins/devices/storage resets. Returns the total XP gained, the count credited, an aggregate breakdown, and the new daily-streak length.",
      method: "POST",
      path: "/reconcile",
      body: CodeReconcileRequestSchema.strict(),
      responses: {
        200: CodeReconcileResponseSchema,
      },
      metadata: meta({
        rateLimit: "codeProgressReconcile",
      }),
    },
  },
  {
    pathPrefix: "/code-progress",
    strictStatusCodes: true,
    metadata: meta({
      openApiTags: "code-progress",
    }),
    commonResponses: CommonResponses,
  },
);
