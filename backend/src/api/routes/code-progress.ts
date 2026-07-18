// SPDX-License-Identifier: AGPL-3.0-only
import { codeProgressContract } from "@monkeytype/contracts/code-progress";
import { initServer } from "@ts-rest/express";
import * as CodeProgressController from "../controllers/code-progress";
import { callController } from "../ts-rest-adapter";

const s = initServer();

export default s.router(codeProgressContract, {
  get: {
    handler: async (r) =>
      callController(CodeProgressController.getCodeProgress)(r),
  },
  save: {
    handler: async (r) =>
      callController(CodeProgressController.saveCodeProgress)(r),
  },
  complete: {
    handler: async (r) =>
      callController(CodeProgressController.completeFile)(r),
  },
  completeBundle: {
    handler: async (r) =>
      callController(CodeProgressController.completeBundle)(r),
  },
  reconcile: {
    handler: async (r) =>
      callController(CodeProgressController.reconcileFiles)(r),
  },
});
