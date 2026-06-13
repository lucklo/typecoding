// SPDX-License-Identifier: AGPL-3.0-only
import { createEvent } from "../hooks/createEvent";

export const restartTestEvent = createEvent<
  { isQuickRestart?: boolean } | undefined
>();
