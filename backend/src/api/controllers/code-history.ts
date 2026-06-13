// SPDX-License-Identifier: AGPL-3.0-only
import * as CodeHistoryDAL from "../../dal/code-history";
import { MonkeyResponse } from "../../utils/monkey-response";
import {
  AppendCodeHistoryRequest,
  GetCodeHistoryResponse,
} from "@monkeytype/contracts/code-history";
import { MonkeyRequest } from "../types";

export async function getCodeHistory(
  req: MonkeyRequest,
): Promise<GetCodeHistoryResponse> {
  const { uid } = req.ctx.decodedToken;
  const data = await CodeHistoryDAL.getCodeHistory(uid);

  return new MonkeyResponse("Code history retrieved", data);
}

export async function appendCodeHistory(
  req: MonkeyRequest<undefined, AppendCodeHistoryRequest>,
): Promise<MonkeyResponse> {
  const { uid } = req.ctx.decodedToken;

  await CodeHistoryDAL.appendCodeHistory(uid, req.body.entries);

  return new MonkeyResponse("Code history appended", null);
}
