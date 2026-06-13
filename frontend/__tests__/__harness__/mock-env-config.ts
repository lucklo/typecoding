// SPDX-License-Identifier: AGPL-3.0-only
import { vi } from "vitest";
vi.mock("../src/ts/constants/env-config", () => ({
  envConfig: {
    backendUrl: "invalid",
    isDevelopment: true,
  },
}));
