// SPDX-License-Identifier: AGPL-3.0-only
import * as nodemailer from "nodemailer";
import Logger from "../utils/logger";
import fs from "fs";
import { join } from "path";
import mjml2html from "mjml";
import mustache from "mustache";
import { recordEmail } from "../utils/prometheus";
import type { EmailTaskContexts, EmailType } from "../queues/email-queue";
import { isDevEnvironment } from "../utils/misc";
import { getErrorMessage } from "../utils/error";
import { tryCatch } from "@monkeytype/util/trycatch";

type EmailMetadata = {
  subject: string;
  templateName: string;
};

const templates: Record<EmailType, EmailMetadata> = {
  verify: {
    subject: "Confirm your typecode.sh account",
    templateName: "verification.html",
  },
  resetPassword: {
    subject: "Reset your typecode.sh password",
    templateName: "reset-password.html",
  },
  welcome: {
    subject: "Welcome to typecode.sh",
    templateName: "welcome.html",
  },
};

// Plain-text alternative for each email (mustache, same data as the HTML). A
// text part improves deliverability and renders in clients that strip HTML.
const textTemplates: Record<EmailType, string> = {
  verify:
    "Hi {{name}},\n\n" +
    "Confirm this email to activate your typecode.sh account:\n" +
    "{{{verificationLink}}}\n\n" +
    "This link is single-use. If you didn't sign up for typecode.sh, ignore " +
    "this email — nothing is activated without it.\n\n" +
    "— typecode.sh",
  resetPassword:
    "Hi {{name}},\n\n" +
    "We received a request to reset the password for your typecode.sh " +
    "account. Set a new one here:\n" +
    "{{{passwordResetLink}}}\n\n" +
    "This link expires soon and can only be used once. If you didn't request " +
    "it, ignore this email — your password won't change.\n\n" +
    "— typecode.sh",
  welcome:
    "Hi {{name}},\n\n" +
    "Your typecode.sh account is live. Train on real, permissively-licensed " +
    "source code — the brackets, operators, and identifiers you actually type " +
    "— instead of plain prose.\n\n" +
    "Pick a language and a codebase and start here:\n" +
    "https://typecode.sh/code\n\n" +
    "— typecode.sh",
};

// Outbound transport, chosen once at init():
//  - "cloudflare": Cloudflare Email Service REST API (production).
//  - "smtp": nodemailer/SMTP (local dev, self-hosters, ethereal).
// `null` means email is not configured — the auth hooks log links instead.
type Transport = "cloudflare" | "smtp";
let activeTransport: Transport | null = null;
let transporter: nodemailer.Transporter;
let emailFrom = "typecode.sh <contact@typecode.sh>";

type CloudflareAddress = { address: string; name: string };

// Build the Cloudflare `from` value. Per the REST docs it is either a plain
// address string OR an object { address, name } to carry a display name:
//   https://developers.cloudflare.com/email-service/api/send-emails/rest-api/
// Critically, send the OBJECT only when a display name is present — an
// address-only object ({ address } with no name) is rejected with
// `invalid_request_schema` (that was the earlier prod failure, when EMAIL_FROM
// was a bare address). So: name present -> { address, name }; bare -> string.
// (SMTP keeps the raw "Name <addr>" string — nodemailer composes it itself.)
export function cloudflareFrom(raw: string): string | CloudflareAddress {
  const match = /^\s*(.*?)\s*<([^>]+)>\s*$/.exec(raw);
  if (match === null) return raw.trim();
  const name = (match[1] ?? "").replace(/^"(.*)"$/, "$1").trim();
  const address = (match[2] ?? "").trim();
  return name === "" ? address : { address, name };
}

export function isInitialized(): boolean {
  return activeTransport !== null;
}

export async function init(): Promise<void> {
  if (isInitialized()) {
    return;
  }

  const {
    EMAIL_FROM,
    CF_ACCOUNT_ID,
    CF_EMAIL_API_TOKEN,
    EMAIL_HOST,
    EMAIL_USER,
    EMAIL_PASS,
    EMAIL_PORT,
  } = process.env;

  if (EMAIL_FROM !== undefined && EMAIL_FROM !== "") {
    emailFrom = EMAIL_FROM;
  }

  // Preferred transport: Cloudflare Email Service (REST API over HTTPS). There
  // is no persistent connection to verify here — the token/account are checked
  // by Cloudflare on the first send.
  if ((CF_ACCOUNT_ID ?? "") !== "" && (CF_EMAIL_API_TOKEN ?? "") !== "") {
    activeTransport = "cloudflare";
    Logger.success("Email client configured (Cloudflare Email Service)");
    return;
  }

  // Fallback transport: SMTP via nodemailer (dev / self-hosters without CF).
  if (
    (EMAIL_HOST ?? "") !== "" &&
    (EMAIL_USER ?? "") !== "" &&
    (EMAIL_PASS ?? "") !== ""
  ) {
    try {
      transporter = nodemailer.createTransport({
        host: EMAIL_HOST,
        secure: EMAIL_PORT === "465",
        port: parseInt(EMAIL_PORT ?? "587", 10),
        auth: {
          user: EMAIL_USER,
          pass: EMAIL_PASS,
        },
      });

      Logger.info("Verifying email client configuration...");
      const result = await transporter.verify();
      if (!result) {
        throw new Error(
          `Could not verify email client configuration: ${JSON.stringify(
            result,
          )}`,
        );
      }

      activeTransport = "smtp";
      Logger.success("Email client configured (SMTP)");
    } catch (error) {
      activeTransport = null;
      Logger.error(getErrorMessage(error) ?? "Unknown error");
      Logger.error("Failed to verify email client configuration.");
    }
    return;
  }

  // Nothing configured.
  if (isDevEnvironment()) {
    Logger.warning(
      "No email client configuration provided. Running without email.",
    );
  } else if (process.env["BYPASS_EMAILCLIENT"] === "true") {
    Logger.warning("BYPASS_EMAILCLIENT is enabled! Running without email.");
  } else {
    throw new Error("No email client configuration provided");
  }
}

type MailResult = {
  success: boolean;
  message: string;
};

export async function sendEmail(
  templateName: EmailType,
  to: string,
  data: EmailTaskContexts[EmailType],
): Promise<MailResult> {
  if (!isInitialized()) {
    return {
      success: false,
      message: "Email client transport not initialized",
    };
  }

  const html = await fillTemplate<typeof templateName>(templateName, data);
  const text = mustache.render(textTemplates[templateName], data);
  const subject = templates[templateName].subject;

  const result =
    activeTransport === "cloudflare"
      ? await sendViaCloudflare(to, subject, html, text)
      : await sendViaSmtp(to, subject, html, text);

  recordEmail(templateName, result.success ? "success" : "fail");
  return result;
}

async function sendViaSmtp(
  to: string,
  subject: string,
  html: string,
  text: string,
): Promise<MailResult> {
  type Result = { response: string; accepted: string[] };

  const { data: result, error } = await tryCatch(
    transporter.sendMail({
      from: emailFrom,
      to,
      subject,
      html,
      text,
    }) as Promise<Result>,
  );

  if (error) {
    return {
      success: false,
      message: getErrorMessage(error) ?? "Unknown error",
    };
  }

  return {
    success: result.accepted.length !== 0,
    message: result.response,
  };
}

type CloudflareSendResponse = {
  success: boolean;
  errors?: { code?: number; message: string }[];
  result?: {
    delivered?: unknown[];
    queued?: unknown[];
    permanent_bounces?: unknown[];
  } | null;
};

async function sendViaCloudflare(
  to: string,
  subject: string,
  html: string,
  text: string,
): Promise<MailResult> {
  const accountId = process.env["CF_ACCOUNT_ID"] ?? "";
  const token = process.env["CF_EMAIL_API_TOKEN"] ?? "";

  // `from` per Cloudflare REST docs: a plain address string, or { address, name }
  // to carry a display name (cloudflareFrom builds the object only when
  // EMAIL_FROM has a name — an address-only object errors). `to` stays a plain
  // string (no display name needed).
  const { data: response, error } = await tryCatch(
    fetch(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/email/sending/send`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: cloudflareFrom(emailFrom),
          to,
          subject,
          html,
          text,
        }),
      },
    ),
  );

  if (error) {
    return {
      success: false,
      message: getErrorMessage(error) ?? "Unknown error",
    };
  }

  const { data: body } = await tryCatch(
    response.json() as Promise<CloudflareSendResponse>,
  );

  if (!response.ok || body === null || !body.success) {
    const message =
      body?.errors?.[0]?.message ??
      `Cloudflare send failed (${response.status})`;
    return { success: false, message };
  }

  if ((body.result?.permanent_bounces?.length ?? 0) > 0) {
    return { success: false, message: "Recipient address permanently bounced" };
  }

  return { success: true, message: "accepted by Cloudflare" };
}

const EMAIL_TEMPLATES_DIRECTORY = join(__dirname, "../../email-templates");

const cachedTemplates: Record<string, string> = {};

async function getTemplate(name: string): Promise<string> {
  const cachedTemp = cachedTemplates[name];
  if (cachedTemp !== undefined) {
    return cachedTemp;
  }

  const template = await fs.promises.readFile(
    `${EMAIL_TEMPLATES_DIRECTORY}/${name}`,
    "utf-8",
  );

  const html = mjml2html(template).html;

  cachedTemplates[name] = html;
  return html;
}

async function fillTemplate<M extends EmailType>(
  type: M,
  data: EmailTaskContexts[M],
): Promise<string> {
  const template = await getTemplate(templates[type].templateName);
  return mustache.render(template, data);
}
