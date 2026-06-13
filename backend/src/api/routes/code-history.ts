// SPDX-License-Identifier: AGPL-3.0-only
import { codeHistoryContract } from "@monkeytype/contracts/code-history";
import { initServer } from "@ts-rest/express";
import * as CodeHistoryController from "../controllers/code-history";
import { callController } from "../ts-rest-adapter";

const s = initServer();

export default s.router(codeHistoryContract, {
  get: {
    handler: async (r) => callController(CodeHistoryController.getCodeHistory)(r),
  },
  append: {
    handler: async (r) =>
      callController(CodeHistoryController.appendCodeHistory)(r),
  },
});
