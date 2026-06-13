// SPDX-License-Identifier: AGPL-3.0-only
import { Configuration } from "@monkeytype/schemas/configuration";
import { promiseWithResolvers } from "../utils/misc";
import { queryClient } from "../queries";
import { getServerConfigurationQueryOptions } from "../queries/server-configuration";

const { promise: configurationPromise, resolve } =
  promiseWithResolvers<boolean>();

export { configurationPromise };

export function get(): Configuration | undefined {
  return queryClient.getQueryData(
    getServerConfigurationQueryOptions().queryKey,
  );
}

export async function sync(): Promise<void> {
  try {
    await queryClient.fetchQuery(getServerConfigurationQueryOptions());
    resolve(true);
  } catch (e) {
    // Backend unreachable (e.g. frontend-only dev without a running server):
    // fall back to defaults rather than leaving configurationPromise rejected,
    // which would surface as an unhandled promise rejection. Consumers read
    // ServerConfiguration.get() with their own fallbacks.
    console.warn(
      "Could not fetch server configuration; using defaults.",
      e instanceof Error ? e.message : e,
    );
    resolve(false);
  }
}
