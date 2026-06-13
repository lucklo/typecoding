// SPDX-License-Identifier: AGPL-3.0-only
import { envConfig } from "virtual:env-config";

export function isDevEnvironment(): boolean {
  return envConfig.isDevelopment;
}
