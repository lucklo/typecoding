// SPDX-License-Identifier: AGPL-3.0-only
import { createEvent } from "../hooks/createEvent";

export type AuthEvent =
  | {
      type: "authStateChanged";
      data: { isUserSignedIn: boolean; loadPromise: Promise<void> };
    }
  | { type: "snapshotUpdated"; data: { isInitial: boolean } }
  | { type: "authConfigUpdated"; data?: undefined };

export const authEvent = createEvent<AuthEvent>();
