// SPDX-License-Identifier: AGPL-3.0-only
import type {
  DashboardStats,
  DashboardUserRowSchema,
} from "@monkeytype/contracts/admin";
import type { z } from "zod";

import { useQuery } from "@tanstack/solid-query";
import { createSignal, For, JSXElement, Show } from "solid-js";

import type { FaSolidIcon } from "../../../types/font-awesome";

import {
  getDashboardStatsQueryOptions,
  getDashboardUsersQueryOptions,
} from "../../../queries/dashboard";
import { getActivePage } from "../../../states/core";
import { getTheme } from "../../../states/theme";
import { cn } from "../../../utils/cn";
import AsyncContent from "../../common/AsyncContent";
import { Button } from "../../common/Button";
import { ChartJs } from "../../common/ChartJs";
import { Fa } from "../../common/Fa";
import { Page } from "../../common/Page";
import { DataTable, DataTableColumnDef } from "../../ui/table/DataTable";

type DashboardUserRow = z.infer<typeof DashboardUserRowSchema>;

const PAGE_SIZE = 20;

function formatDate(ms: number): string {
  return new Date(ms).toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

function StatCard(props: {
  icon: FaSolidIcon;
  label: string;
  value: number;
  sub?: string;
}): JSXElement {
  return (
    <div class="flex flex-col gap-1 rounded-lg bg-sub-alt p-4">
      <div class="flex items-center gap-2 text-sub">
        <Fa icon={props.icon} fixedWidth />
        <span class="text-sm">{props.label}</span>
      </div>
      <div class="text-2xl font-bold text-text">
        {props.value.toLocaleString()}
      </div>
      <Show when={props.sub !== undefined}>
        <div class="text-xs text-sub">{props.sub}</div>
      </Show>
    </div>
  );
}

function SignupsChart(props: {
  data: DashboardStats["dailySignups"];
}): JSXElement {
  return (
    <div class="rounded-lg bg-sub-alt p-4">
      <div class="mb-2 text-sm text-sub">New users (last 14 days)</div>
      <div style={{ height: "200px" }}>
        <ChartJs
          name="Signups"
          type="line"
          data={{
            labels: props.data.map((d) => d.day.slice(5)),
            datasets: [
              {
                label: "Signups",
                data: props.data.map((d) => d.count),
                backgroundColor: getTheme().main,
                borderColor: getTheme().main,
              },
            ],
          }}
          options={{
            responsive: true,
            maintainAspectRatio: false,
            scales: {
              x: { axis: "x", display: true },
              y: {
                axis: "y",
                beginAtZero: true,
                display: true,
                ticks: { stepSize: 1, precision: 0 },
              },
            },
            plugins: {
              legend: { display: false },
              annotation: { annotations: [] },
            },
          }}
        />
      </div>
    </div>
  );
}

function LanguagesChart(props: {
  data: DashboardStats["languages"];
}): JSXElement {
  return (
    <div class="rounded-lg bg-sub-alt p-4">
      <div class="mb-2 text-sm text-sub">Most-typed languages</div>
      <Show
        when={props.data.length > 0}
        fallback={<div class="text-sub">No code-typing activity yet.</div>}
      >
        <div style={{ height: "200px" }}>
          <ChartJs
            name="Languages"
            type="bar"
            data={{
              labels: props.data.map((l) => l.language),
              datasets: [
                {
                  label: "Files typed",
                  data: props.data.map((l) => l.count),
                  backgroundColor: getTheme().main,
                  borderColor: getTheme().main,
                },
              ],
            }}
            options={{
              responsive: true,
              maintainAspectRatio: false,
              scales: {
                x: { axis: "x", display: true },
                y: {
                  axis: "y",
                  beginAtZero: true,
                  display: true,
                  ticks: { stepSize: 1, precision: 0 },
                },
              },
              plugins: {
                legend: { display: false },
                annotation: { annotations: [] },
              },
            }}
          />
        </div>
      </Show>
    </div>
  );
}

const userColumns: DataTableColumnDef<DashboardUserRow>[] = [
  {
    accessorKey: "name",
    header: "User",
    cell: (info) => (
      <Button
        variant="text"
        href={`/profile/${encodeURIComponent(info.getValue<string>())}`}
        text={info.getValue<string>()}
        router-link
        class="px-0 hover:text-main"
      />
    ),
  },
  { accessorKey: "email", header: "Email" },
  {
    accessorKey: "addedAt",
    header: "Created",
    cell: (info) => formatDate(info.getValue<number>()),
  },
  { accessorKey: "filesTyped", header: "Files typed" },
  {
    accessorKey: "tokensTyped",
    header: "Tokens typed",
    cell: (info) => info.getValue<number>().toLocaleString(),
  },
  {
    accessorKey: "tokensTyped30d",
    header: "Tokens (30d)",
    cell: (info) => info.getValue<number>().toLocaleString(),
  },
];

function UsersTable(): JSXElement {
  const [page, setPage] = createSignal(0);
  const usersQuery = useQuery(() =>
    getDashboardUsersQueryOptions(page(), PAGE_SIZE),
  );

  const totalPages = (): number => {
    const total = usersQuery.data?.total ?? 0;
    return Math.max(1, Math.ceil(total / PAGE_SIZE));
  };

  return (
    <div class="flex flex-col gap-2 rounded-lg bg-sub-alt p-4">
      <div class="flex items-center justify-between">
        <div class="text-sm text-sub">
          All users{" "}
          <Show when={usersQuery.data !== undefined}>
            ({usersQuery.data?.total.toLocaleString()})
          </Show>
        </div>
        <div class="flex items-center gap-3 text-sub">
          <button
            type="button"
            class={cn("disabled:opacity-50", {
              "cursor-pointer": page() > 0,
            })}
            disabled={page() === 0}
            onClick={() => setPage((p) => Math.max(0, p - 1))}
          >
            <Fa icon="fa-chevron-left" />
          </button>
          <span class="text-sm">
            {page() + 1} / {totalPages()}
          </span>
          <button
            type="button"
            class={cn("disabled:opacity-50", {
              "cursor-pointer": page() + 1 < totalPages(),
            })}
            disabled={page() + 1 >= totalPages()}
            onClick={() => setPage((p) => p + 1)}
          >
            <Fa icon="fa-chevron-right" />
          </button>
        </div>
      </div>
      <DataTable
        id="dashboardUsers"
        columns={userColumns}
        data={usersQuery.data?.users ?? []}
        noDataRow={{ content: "No users found" }}
      />
    </div>
  );
}

export function DashboardPage(): JSXElement {
  const isOpen = (): boolean => getActivePage() === "dashboard";
  const statsQuery = useQuery(() => ({
    ...getDashboardStatsQueryOptions(),
    enabled: isOpen(),
  }));

  return (
    <Page id="dashboard" needsAuthentication>
      <div class="mx-auto flex w-full max-w-5xl flex-col gap-4 py-8">
        <h1 class="text-2xl font-bold text-text">Dashboard</h1>
        <AsyncContent queries={{ statsQuery }}>
          {({ statsQueryData: stats }) => (
            <>
              <div class="grid grid-cols-2 gap-4 md:grid-cols-3 lg:grid-cols-6">
                <StatCard
                  icon="fa-users"
                  label="Total users"
                  value={stats().totalUsers}
                />
                <StatCard
                  icon="fa-user-plus"
                  label="New (14d)"
                  value={stats().newUsersLast14d}
                />
                <StatCard
                  icon="fa-file-code"
                  label="Files started"
                  value={stats().activity.filesStarted}
                  sub="all-time"
                />
                <StatCard
                  icon="fa-check"
                  label="Files typed"
                  value={stats().activity.filesTyped}
                  sub="all-time"
                />
                <StatCard
                  icon="fa-keyboard"
                  label="Files typed"
                  value={stats().activity.filesTypedLast14d}
                  sub="last 14d"
                />
                <StatCard
                  icon="fa-redo"
                  label="Files retyped"
                  value={stats().activity.filesRetypedLast14d}
                  sub="last 14d"
                />
              </div>
              <div class="grid grid-cols-1 gap-4 lg:grid-cols-2">
                <SignupsChart data={stats().dailySignups} />
                <LanguagesChart data={stats().languages} />
              </div>
              <div class="rounded-lg bg-sub-alt p-4">
                <div class="mb-2 text-sm text-sub">Newest users</div>
                <div class="flex flex-col divide-y divide-bg">
                  <Show
                    when={stats().newestUsers.length > 0}
                    fallback={<div class="text-sub">No users yet.</div>}
                  >
                    <For each={stats().newestUsers}>
                      {(u) => (
                        <div class="flex items-center justify-between py-1.5">
                          <span class="text-text">{u.name}</span>
                          <span class="text-sm text-sub">{u.email}</span>
                          <span class="text-sm text-sub">
                            {formatDate(u.addedAt)}
                          </span>
                        </div>
                      )}
                    </For>
                  </Show>
                </div>
              </div>
              <UsersTable />
            </>
          )}
        </AsyncContent>
      </div>
    </Page>
  );
}
