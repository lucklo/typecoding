// SPDX-License-Identifier: AGPL-3.0-only
// import joi from "joi";

import * as AdminController from "../controllers/admin";
import { adminContract } from "@monkeytype/contracts/admin";
import { initServer } from "@ts-rest/express";
import { callController } from "../ts-rest-adapter";

const s = initServer();
export default s.router(adminContract, {
  test: {
    handler: async (r) => callController(AdminController.test)(r),
  },
  toggleBan: {
    handler: async (r) => callController(AdminController.toggleBan)(r),
  },
  clearStreakHourOffset: {
    handler: async (r) =>
      callController(AdminController.clearStreakHourOffset)(r),
  },
  acceptReports: {
    handler: async (r) => callController(AdminController.acceptReports)(r),
  },
  rejectReports: {
    handler: async (r) => callController(AdminController.rejectReports)(r),
  },
  sendForgotPasswordEmail: {
    handler: async (r) =>
      callController(AdminController.sendForgotPasswordEmail)(r),
  },
  getDashboard: {
    handler: async (r) => callController(AdminController.getDashboard)(r),
  },
  getUsers: {
    handler: async (r) => callController(AdminController.getUsers)(r),
  },
});
