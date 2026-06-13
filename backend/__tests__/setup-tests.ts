// SPDX-License-Identifier: AGPL-3.0-only
import { afterAll, beforeAll, afterEach, vi } from "vitest";
import { BASE_CONFIGURATION } from "../src/constants/base-configuration";
import { setupCommonMocks } from "./setup-common-mocks";
import { __testing } from "../src/init/configuration";

process.env["MODE"] = "dev";
process.env.TZ = "UTC";
// Pin a fixed auth secret so secret-derived behavior (e.g. the blocklist HMAC
// key) is deterministic across runs/machines and no .dev-auth-secret file is
// written during tests.
process.env["BETTER_AUTH_SECRET"] =
  "test-better-auth-secret-0000000000000000";
beforeAll(async () => {
  //don't add any configuration here, add to global-setup.ts instead.

  vi.mock("../src/init/configuration", async (importOriginal) => {
    const orig = (await importOriginal()) as { __testing: typeof __testing };

    return {
      __testing: orig.__testing,
      getLiveConfiguration: () => BASE_CONFIGURATION,
      getCachedConfiguration: () => BASE_CONFIGURATION,
      patchConfiguration: vi.fn(),
    };
  });

  vi.mock("../src/init/db", () => ({
    __esModule: true,
    getDb: () => undefined,
    collection: () => undefined,
    close: () => {
      //
    },
  }));

  setupCommonMocks();
});

afterEach(async () => {
  //nothing
});

afterAll(async () => {
  vi.resetAllMocks();
});
