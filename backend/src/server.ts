// SPDX-License-Identifier: AGPL-3.0-only
import "dotenv/config";
import * as db from "./init/db";
import jobs from "./jobs";
import {
  getLiveConfiguration,
  updateFromConfigurationFile,
} from "./init/configuration";
import app from "./app";
import { Server } from "http";
import { version } from "./version";
import { recordServerVersion } from "./utils/prometheus";
import * as RedisClient from "./init/redis";
import queues from "./queues";
import workers from "./workers";
import Logger from "./utils/logger";
import * as EmailClient from "./init/email-client";
import { init as initBetterAuth } from "./init/better-auth";
import { createIndicies as leaderboardDbSetup } from "./dal/leaderboards";
import { createIndicies as blocklistDbSetup } from "./dal/blocklist";
import { createIndicies as connectionsDbSetup } from "./dal/connections";
import { createIndicies as codeProgressDbSetup } from "./dal/code-progress";
import { getErrorMessage } from "./utils/error";
import { isDevEnvironment } from "./utils/misc";

// In PM2 cluster mode every fork executes this file. Background work (BullMQ
// workers + cron jobs) must run on exactly one instance to avoid duplicate
// processing. PM2 sets NODE_APP_INSTANCE per fork ("0" for the first); when it
// is unset (dev / single process) we are the primary.
const isPrimaryInstance = (process.env["NODE_APP_INSTANCE"] ?? "0") === "0";

async function bootServer(port: number): Promise<Server> {
  try {
    Logger.info(`Starting server version ${version}`);
    Logger.info(`Starting server in ${process.env["MODE"]} mode`);
    Logger.info(`Connecting to database ${process.env["DB_NAME"]}...`);
    await db.connect();
    Logger.success("Connected to database");

    Logger.info("Initializing authentication (better-auth)...");
    initBetterAuth();

    Logger.info("Fetching live configuration...");
    await getLiveConfiguration();
    Logger.success("Live configuration fetched");
    await updateFromConfigurationFile();

    Logger.info("Initializing email client...");
    await EmailClient.init();

    Logger.info("Connecting to redis...");
    await RedisClient.connect();

    if (RedisClient.isConnected()) {
      Logger.success("Connected to redis");
      const connection = RedisClient.getConnection();

      Logger.info("Initializing queues...");
      queues.forEach((queue) => {
        queue.init(connection ?? undefined);
      });
      Logger.success(
        `Queues initialized: ${queues
          .map((queue) => queue.queueName)
          .join(", ")}`,
      );

      // BullMQ workers (consumers) only run on the primary instance; every
      // instance still inits the queues above so controllers can enqueue jobs.
      if (isPrimaryInstance) {
        Logger.info("Initializing workers...");
        workers.forEach(async (worker) => {
          await worker(connection ?? undefined).run();
        });
        Logger.success(
          `Workers initialized: ${workers
            .map((worker) => worker(connection ?? undefined).name)
            .join(", ")}`,
        );
      }
    }

    // Cron jobs only run on the primary instance to avoid duplicate execution
    // across PM2 cluster forks.
    if (isPrimaryInstance) {
      Logger.info("Starting cron jobs...");
      jobs.forEach((job) => job.start());
      Logger.success("Cron jobs started");
    }

    Logger.info("Setting up leaderboard indicies...");
    await leaderboardDbSetup();

    Logger.info("Setting up blocklist indicies...");
    await blocklistDbSetup();

    Logger.info("Setting up connections indicies...");
    await connectionsDbSetup();

    Logger.info("Setting up code-progress indicies...");
    await codeProgressDbSetup();

    recordServerVersion(version);
  } catch (error) {
    Logger.error("Failed to boot server");
    const message = getErrorMessage(error);
    Logger.error(message ?? "Unknown error");
    console.error(error);
    return process.exit(1);
  }

  // SECURITY: in dev, `MODE=dev` relaxes auth (the `Uid` scheme, public-on-dev
  // endpoints, dev tooling). Bind to loopback by default so a deployment that
  // accidentally keeps `MODE=dev` (e.g. copied example.env) is simply
  // unreachable from the network (the reverse proxy gets a 502) rather than
  // silently exposing those relaxations. A developer who genuinely needs the
  // dev server reachable from another device can opt in via DEV_BIND_HOST.
  // IMPORTANT: prod runs under PM2 **cluster mode**, where passing an explicit
  // host to `app.listen()` makes each worker's listen callback fire ("listening"
  // logged) while the cluster's shared socket never actually binds — the port
  // stays closed and the reverse proxy 502s (the backend looks "up" but serves
  // nothing). So in prod we OMIT the host (Node then binds all interfaces in a
  // cluster-safe way, as before) unless an operator deliberately sets BIND_HOST.
  // In dev (fork mode, single process) an explicit host is safe, so we keep the
  // loopback default that makes an accidental `MODE=dev` deploy unreachable.
  const host = isDevEnvironment()
    ? (process.env["DEV_BIND_HOST"] ?? "127.0.0.1")
    : process.env["BIND_HOST"];

  if (isDevEnvironment() && host !== "127.0.0.1" && host !== "localhost") {
    Logger.warning(
      `MODE=dev is bound to ${host} (non-loopback). Dev mode relaxes authentication — do NOT expose this to untrusted networks.`,
    );
  }

  const onListening = (): void => {
    Logger.success(`API server listening on ${host ?? "0.0.0.0"}:${port}`);
  };

  return host !== undefined && host !== ""
    ? app.listen(port, host, onListening)
    : app.listen(port, onListening);
}

const PORT = parseInt(process.env["PORT"] ?? "5005", 10);

void bootServer(PORT);
