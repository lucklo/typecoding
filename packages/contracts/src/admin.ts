// SPDX-License-Identifier: AGPL-3.0-only
import { initContract } from "@ts-rest/core";
import { z } from "zod";
import { IdSchema, PageNumberSchema } from "@monkeytype/schemas/util";
import {
  CommonResponses,
  meta,
  MonkeyResponseSchema,
  responseWithData,
} from "./util/api";

export const ToggleBanRequestSchema = z
  .object({
    uid: IdSchema,
  })
  .strict();
export type ToggleBanRequest = z.infer<typeof ToggleBanRequestSchema>;

export const ClearStreakHourOffsetRequestSchema = z
  .object({
    uid: IdSchema,
  })
  .strict();
export type ClearStreakHourOffsetRequest = z.infer<
  typeof ClearStreakHourOffsetRequestSchema
>;

export const ToggleBanResponseSchema = responseWithData(
  z.object({
    banned: z.boolean(),
  }),
).strict();
export type ToggleBanResponse = z.infer<typeof ToggleBanResponseSchema>;

export const AcceptReportsRequestSchema = z
  .object({
    reports: z.array(z.object({ reportId: z.string() }).strict()).nonempty(),
  })
  .strict();
export type AcceptReportsRequest = z.infer<typeof AcceptReportsRequestSchema>;

export const RejectReportsRequestSchema = z
  .object({
    reports: z
      .array(
        z
          .object({ reportId: z.string(), reason: z.string().optional() })
          .strict(),
      )
      .nonempty(),
  })
  .strict();
export type RejectReportsRequest = z.infer<typeof RejectReportsRequestSchema>;

export const SendForgotPasswordEmailRequestSchema = z
  .object({
    email: z.string().email(),
  })
  .strict();
export type SendForgotPasswordEmailRequest = z.infer<
  typeof SendForgotPasswordEmailRequestSchema
>;

export const DashboardSignupPointSchema = z
  .object({
    /** UTC day, `YYYY-MM-DD` */
    day: z.string(),
    count: z.number().int().nonnegative(),
  })
  .strict();

export const DashboardLanguageStatSchema = z
  .object({
    language: z.string(),
    /** number of completed-file runs in this language */
    count: z.number().int().nonnegative(),
    tokens: z.number().int().nonnegative(),
  })
  .strict();

export const DashboardNewUserSchema = z
  .object({
    uid: z.string(),
    name: z.string(),
    email: z.string(),
    addedAt: z.number().int().nonnegative(),
  })
  .strict();

export const DashboardStatsSchema = z
  .object({
    totalUsers: z.number().int().nonnegative(),
    newUsersLast14d: z.number().int().nonnegative(),
    /** gap-filled daily signup series, oldest→newest (14 entries) */
    dailySignups: z.array(DashboardSignupPointSchema),
    activity: z
      .object({
        /** all-time, from monotonic progress */
        filesStarted: z.number().int().nonnegative(),
        filesTyped: z.number().int().nonnegative(),
        /** last 14 days, from timestamped history */
        filesTypedLast14d: z.number().int().nonnegative(),
        filesRetypedLast14d: z.number().int().nonnegative(),
      })
      .strict(),
    languages: z.array(DashboardLanguageStatSchema),
    newestUsers: z.array(DashboardNewUserSchema),
  })
  .strict();
export type DashboardStats = z.infer<typeof DashboardStatsSchema>;

export const GetDashboardResponseSchema =
  responseWithData(DashboardStatsSchema).strict();
export type GetDashboardResponse = z.infer<typeof GetDashboardResponseSchema>;

export const GetUsersQuerySchema = z
  .object({
    page: PageNumberSchema,
    pageSize: z.number().int().positive().min(1).max(100).default(20),
  })
  .strict();
export type GetUsersQuery = z.infer<typeof GetUsersQuerySchema>;

export const DashboardUserRowSchema = DashboardNewUserSchema.extend({
  /** distinct files ever completed (server XP ledger ∪ client completed flags) */
  filesTyped: z.number().int().nonnegative(),
  /** all-time language tokens credited across every codebase */
  tokensTyped: z.number().int().nonnegative(),
  /** tokens from completion runs in the last 30 days */
  tokensTyped30d: z.number().int().nonnegative(),
}).strict();

export const PaginatedUsersSchema = z
  .object({
    total: z.number().int().nonnegative(),
    page: z.number().int().nonnegative(),
    pageSize: z.number().int().positive(),
    users: z.array(DashboardUserRowSchema),
  })
  .strict();

export const GetUsersResponseSchema =
  responseWithData(PaginatedUsersSchema).strict();
export type GetUsersResponse = z.infer<typeof GetUsersResponseSchema>;

const c = initContract();
export const adminContract = c.router(
  {
    test: {
      summary: "test permission",
      description: "Check for admin permission for the current user",
      method: "GET",
      path: "",
      responses: {
        200: MonkeyResponseSchema,
      },
    },
    toggleBan: {
      summary: "toggle user ban",
      description: "Ban an unbanned user or unban a banned user.",
      method: "POST",
      path: "/toggleBan",
      body: ToggleBanRequestSchema,
      responses: {
        200: ToggleBanResponseSchema,
      },
    },
    clearStreakHourOffset: {
      summary: "clear streak hour offset",
      description: "Clear the streak hour offset for a user",
      method: "POST",
      path: "/clearStreakHourOffset",
      body: ClearStreakHourOffsetRequestSchema,
      responses: {
        200: MonkeyResponseSchema,
      },
    },
    acceptReports: {
      summary: "accept reports",
      description: "Accept one or many reports",
      method: "POST",
      path: "/report/accept",
      body: AcceptReportsRequestSchema,
      responses: {
        200: MonkeyResponseSchema,
      },
    },
    rejectReports: {
      summary: "reject reports",
      description: "Reject one or many reports",
      method: "POST",
      path: "/report/reject",
      body: RejectReportsRequestSchema,
      responses: {
        200: MonkeyResponseSchema,
      },
    },
    sendForgotPasswordEmail: {
      summary: "send forgot password email",
      description: "Send a forgot password email to the given user email",
      method: "POST",
      path: "/sendForgotPasswordEmail",
      body: SendForgotPasswordEmailRequestSchema,
      responses: {
        200: MonkeyResponseSchema,
      },
    },
    getDashboard: {
      summary: "get admin dashboard stats",
      description:
        "Platform-wide stats: user totals + 14-day growth, code-typing activity, language popularity and newest users.",
      method: "GET",
      path: "/dashboard",
      responses: {
        200: GetDashboardResponseSchema,
      },
    },
    getUsers: {
      summary: "list users",
      description:
        "Paginated list of all users (newest first) for the admin dashboard.",
      method: "GET",
      path: "/dashboard/users",
      query: GetUsersQuerySchema,
      responses: {
        200: GetUsersResponseSchema,
      },
    },
  },
  {
    pathPrefix: "/admin",
    strictStatusCodes: true,
    metadata: meta({
      openApiTags: "admin",
      authenticationOptions: { noCache: true },
      rateLimit: "adminLimit",
      requirePermission: "admin",
      requireConfiguration: {
        path: "admin.endpointsEnabled",
        invalidMessage: "Admin endpoints are currently disabled.",
      },
    }),

    commonResponses: CommonResponses,
  },
);
