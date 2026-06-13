// SPDX-License-Identifier: AGPL-3.0-only
import { afterAll, describe, expect, it, vi } from "vitest";
import * as client from "../../src/init/email-client";

// recordEmail touches the real prometheus registry; mock it out.
vi.mock("../../src/utils/prometheus", () => ({
  recordEmail: vi.fn(),
}));

const CF_URL =
  "https://api.cloudflare.com/client/v4/accounts/acc123/email/sending/send";

function cfResponse(body: unknown, ok = true, status = 200): Response {
  return {
    ok,
    status,
    json: async () => body,
  } as unknown as Response;
}

// These cases share one module instance on purpose: the transport is chosen
// once at init() and cannot be switched, so the "not configured" case runs
// first (while no transport is set), then the Cloudflare cases.
describe("email-client", () => {
  afterAll(() => {
    delete process.env["CF_ACCOUNT_ID"];
    delete process.env["CF_EMAIL_API_TOKEN"];
    delete process.env["EMAIL_FROM"];
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("is not initialized when no transport is configured", async () => {
    // MODE=dev (set by the test setup) means init() warns instead of throwing.
    await client.init();
    expect(client.isInitialized()).toBe(false);

    const result = await client.sendEmail("welcome", "u@example.com", {
      name: "x",
    });
    expect(result.success).toBe(false);
    expect(result.message).toContain("not initialized");
  });

  it("sends via the Cloudflare REST API when CF_* env is set", async () => {
    process.env["CF_ACCOUNT_ID"] = "acc123";
    process.env["CF_EMAIL_API_TOKEN"] = "tok_abc";
    process.env["EMAIL_FROM"] = "typecode.sh <noreply@typecode.sh>";

    const fetchMock = vi.fn().mockResolvedValue(
      cfResponse({
        success: true,
        errors: [],
        result: { delivered: [], queued: ["msg"], permanent_bounces: [] },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await client.init();
    expect(client.isInitialized()).toBe(true);

    const result = await client.sendEmail("welcome", "user@example.com", {
      name: "Ada",
    });

    expect(result.success).toBe(true);
    expect(fetchMock).toHaveBeenCalledOnce();

    const [url, opts] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(CF_URL);
    expect(opts.method).toBe("POST");
    expect((opts.headers as Record<string, string>)["Authorization"]).toBe(
      "Bearer tok_abc",
    );

    const body = JSON.parse(opts.body as string) as {
      to: string;
      subject: string;
      from: string | { address: string; name: string };
      html: string;
      text: string;
    };
    expect(body.to).toBe("user@example.com");
    expect(body.subject).toBe("Welcome to typecode.sh");
    // EMAIL_FROM has a display name -> `from` is the { address, name } object
    // (the documented Cloudflare form for carrying a friendly name).
    expect(body.from).toEqual({
      address: "noreply@typecode.sh",
      name: "typecode.sh",
    });
    expect(body.html).toContain("Ada");
    // plain-text alternative is included
    expect(body.text).toContain("Ada");
    expect(body.text).toContain("typecode.sh/code");
  });

  it("reports failure when Cloudflare returns success:false", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      cfResponse(
        {
          success: false,
          errors: [{ code: 10001, message: "invalid schema" }],
          result: null,
        },
        false,
        422,
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    // Already initialized as Cloudflare by the previous case.
    const result = await client.sendEmail("verify", "u@example.com", {
      name: "x",
      verificationLink: "https://typecode.sh/verify?token=1",
    });

    expect(result.success).toBe(false);
    expect(result.message).toContain("invalid schema");
  });
});

describe("cloudflareFrom", () => {
  it("returns a { address, name } object when EMAIL_FROM has a display name", () => {
    expect(
      client.cloudflareFrom("typecode.sh Team <contact@typecode.sh>"),
    ).toEqual({ address: "contact@typecode.sh", name: "typecode.sh Team" });
  });

  it("strips surrounding quotes from the display name", () => {
    expect(
      client.cloudflareFrom('"typecode.sh Team" <contact@typecode.sh>'),
    ).toEqual({ address: "contact@typecode.sh", name: "typecode.sh Team" });
  });

  it("returns a plain string (never an address-only object) when there is no name", () => {
    expect(client.cloudflareFrom("contact@typecode.sh")).toBe(
      "contact@typecode.sh",
    );
    expect(client.cloudflareFrom("<contact@typecode.sh>")).toBe(
      "contact@typecode.sh",
    );
  });
});
