// SPDX-License-Identifier: AGPL-3.0-only
import { queryOptions } from "@tanstack/solid-query";
import { baseKey } from "./utils/keys";
import Ape from "../ape";

const queryKeys = {
  stats: () => baseKey("dashboardStats"),
  users: (page: number, pageSize: number) => [
    ...baseKey("dashboardUsers"),
    page,
    pageSize,
  ],
};

// oxlint-disable-next-line typescript/explicit-function-return-type
export const getDashboardStatsQueryOptions = () =>
  queryOptions({
    queryKey: queryKeys.stats(),
    queryFn: async () => {
      const response = await Ape.admin.getDashboard();
      if (response.status !== 200) {
        throw new Error(
          `Could not fetch dashboard stats: ${response.body.message}`,
        );
      }
      return response.body.data;
    },
    staleTime: 60_000,
  });

// oxlint-disable-next-line typescript/explicit-function-return-type
export const getDashboardUsersQueryOptions = (page: number, pageSize: number) =>
  queryOptions({
    queryKey: queryKeys.users(page, pageSize),
    queryFn: async () => {
      const response = await Ape.admin.getUsers({ query: { page, pageSize } });
      if (response.status !== 200) {
        throw new Error(`Could not fetch users: ${response.body.message}`);
      }
      return response.body.data;
    },
    staleTime: 60_000,
  });
