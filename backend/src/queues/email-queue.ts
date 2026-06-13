// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from "crypto";
import { MonkeyQueue } from "./monkey-queue";
import { getConnection } from "../init/redis";
import Logger from "../utils/logger";

const QUEUE_NAME = "email-tasks";

// SECURITY: cap transactional email regardless of requester IP. The public,
// unauthenticated sign-up / forgot-password / verification flows could otherwise
// be abused to mailbomb an arbitrary address or burn the provider's quota /
// sender reputation. These caps are keyed on the RECIPIENT (and a global budget)
// in shared Redis, so they hold even when an attacker rotates IPs/headers and
// across PM2 cluster forks.
const PER_RECIPIENT_MAX = 5;
const PER_RECIPIENT_WINDOW_S = 60 * 60; // 1 hour
const GLOBAL_MAX_PER_MIN = 200;

/**
 * Returns true if this email is allowed to be sent now. Increments the
 * per-recipient and global counters. Fails OPEN (allows the send) if Redis is
 * unavailable, so transactional email still works in environments without Redis
 * (e.g. local dev) rather than silently breaking.
 */
async function withinEmailThrottle(
  type: string,
  email: string,
): Promise<boolean> {
  const redis = getConnection();
  if (redis === null) return true;
  try {
    const emailHash = createHash("sha256")
      .update(email.trim().toLowerCase())
      .digest("hex");
    const recipientKey = `email-throttle:${type}:${emailHash}`;
    const recipientCount = await redis.incr(recipientKey);
    if (recipientCount === 1) {
      await redis.expire(recipientKey, PER_RECIPIENT_WINDOW_S);
    }
    if (recipientCount > PER_RECIPIENT_MAX) {
      Logger.warning(`Email throttle: per-recipient limit reached for "${type}"`);
      return false;
    }

    const globalKey = "email-throttle:global";
    const globalCount = await redis.incr(globalKey);
    if (globalCount === 1) {
      await redis.expire(globalKey, 60);
    }
    if (globalCount > GLOBAL_MAX_PER_MIN) {
      Logger.warning("Email throttle: global outbound budget reached");
      return false;
    }
    return true;
  } catch {
    return true;
  }
}

export type EmailType = "verify" | "resetPassword" | "welcome";

export type EmailTask<M extends EmailType> = {
  type: M;
  email: string;
  ctx: EmailTaskContexts[M];
};

export type EmailTaskContexts = {
  verify: {
    name: string;
    verificationLink: string;
  };
  resetPassword: {
    name: string;
    passwordResetLink: string;
  };
  welcome: {
    name: string;
  };
};

function buildTask(
  taskName: EmailType,
  email: string,
  taskContext: EmailTaskContexts[EmailType],
): EmailTask<EmailType> {
  return {
    type: taskName,
    email: email,
    ctx: taskContext,
  };
}

class EmailQueue extends MonkeyQueue<EmailTask<EmailType>> {
  async sendVerificationEmail(
    email: string,
    name: string,
    verificationLink: string,
  ): Promise<void> {
    const taskName = "verify";
    if (!(await withinEmailThrottle(taskName, email))) return;
    const task = buildTask(taskName, email, { name, verificationLink });
    await this.add(taskName, task);
  }

  async sendForgotPasswordEmail(
    email: string,
    name: string,
    passwordResetLink: string,
  ): Promise<void> {
    const taskName = "resetPassword";
    if (!(await withinEmailThrottle(taskName, email))) return;
    const task = buildTask(taskName, email, { name, passwordResetLink });
    await this.add(taskName, task);
  }

  async sendWelcomeEmail(email: string, name: string): Promise<void> {
    const taskName = "welcome";
    const task = buildTask(taskName, email, { name });
    await this.add(taskName, task);
  }
}

export default new EmailQueue(QUEUE_NAME, {
  defaultJobOptions: {
    removeOnComplete: true,
    removeOnFail: true,
    attempts: 1,
    backoff: {
      type: "exponential",
      delay: 2000,
    },
  },
});
