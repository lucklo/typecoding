// SPDX-License-Identifier: AGPL-3.0-only
import { CronJob } from "cron";
import * as LeaderboardsDAL from "../dal/leaderboards";
import { getCachedConfiguration } from "../init/configuration";

const CRON_SCHEDULE = "30 14/15 * * * *";

async function updateLeaderboardAndNotifyChanges(
  leaderboardTime: string,
): Promise<void> {
  await LeaderboardsDAL.update("time", leaderboardTime, "english");
}

async function updateLeaderboards(): Promise<void> {
  const { maintenance } = await getCachedConfiguration();
  if (maintenance) {
    return;
  }

  await updateLeaderboardAndNotifyChanges("60");
  await updateLeaderboardAndNotifyChanges("15");
}

export default new CronJob(CRON_SCHEDULE, updateLeaderboards);
