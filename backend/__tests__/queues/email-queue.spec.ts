// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, describe, expect, it, vi } from "vitest";
import EmailQueue from "../../src/queues/email-queue";

describe("EmailQueue", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("enqueues a welcome task with the right shape", async () => {
    const addSpy = vi.spyOn(EmailQueue, "add").mockResolvedValue(undefined);

    await EmailQueue.sendWelcomeEmail("user@example.com", "Ada");

    expect(addSpy).toHaveBeenCalledWith("welcome", {
      type: "welcome",
      email: "user@example.com",
      ctx: { name: "Ada" },
    });
  });

  it("enqueues a verification task with the link in context", async () => {
    const addSpy = vi.spyOn(EmailQueue, "add").mockResolvedValue(undefined);

    await EmailQueue.sendVerificationEmail(
      "user@example.com",
      "Ada",
      "https://typecode.sh/verify?token=1",
    );

    expect(addSpy).toHaveBeenCalledWith("verify", {
      type: "verify",
      email: "user@example.com",
      ctx: {
        name: "Ada",
        verificationLink: "https://typecode.sh/verify?token=1",
      },
    });
  });
});
