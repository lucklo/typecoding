# Transactional email

The backend sends three transactional emails:

| Email | When | better-auth hook |
| --- | --- | --- |
| **Confirm your account** (verification) | On signup, and on each sign-in attempt while unverified | `emailVerification.sendVerificationEmail` |
| **Welcome** | Once, right after the user confirms their address | `emailVerification.afterEmailVerification` |
| **Reset your password** | On a password-reset request | `emailAndPassword.sendResetPassword` |

Email verification is **required**: a freshly registered user cannot sign in until
they click the confirmation link.

Delivery is asynchronous — hooks enqueue a BullMQ job (`email-tasks`) and the
email worker renders the MJML template (`backend/email-templates/*.html`) and
sends it. Templates take a single `{{name}}` (verification/reset also take a
link).

## Transports

The send step (`backend/src/init/email-client.ts`) picks a transport at boot;
the first one configured wins:

1. **Cloudflare Email Service** (preferred, production) — REST API over HTTPS.
2. **SMTP** (fallback / local dev) — nodemailer; any SMTP provider.

If neither is configured, dev logs the confirmation/reset links to the backend
console (so you can complete flows without a mailer). In production, set
`BYPASS_EMAILCLIENT=true` to intentionally run without email, otherwise the
server fails fast at boot.

### Cloudflare Email Service setup

1. In the Cloudflare dashboard, onboard your sending domain (e.g.
   `typecode.sh`) under **Email → Email Sending**. Cloudflare adds the required
   **SPF / DKIM / DMARC** DNS records automatically.
2. Verify the sender address you want to send from (e.g.
   `noreply@typecode.sh`).
3. Create an **API token** scoped to the **Email Sending** permission.
4. Copy your **Account ID**.
5. Set the environment variables (server `.env` only — see Security):

   ```bash
   CF_ACCOUNT_ID=<your account id>
   CF_EMAIL_API_TOKEN=<your scoped token>
   EMAIL_FROM=typecode.sh <noreply@typecode.sh>
   ```

> Sending to arbitrary recipient addresses (i.e. real user signups) requires a
> paid Cloudflare Workers plan.

### SMTP setup (dev / alternative)

```bash
EMAIL_HOST=smtp.example.com
EMAIL_USER=...
EMAIL_PASS=...
EMAIL_PORT=587            # 465 = implicit TLS
EMAIL_FROM=typecode.sh <noreply@typecode.sh>
```

For throwaway local testing, create an inbox at <https://ethereal.email/create>.

## Security

- **Never commit credentials.** `CF_EMAIL_API_TOKEN` / `EMAIL_PASS` live only in
  the gitignored `.env` (or your host's secret store). `.env*` is gitignored.
- If a token is ever exposed (pasted into chat/an issue, committed by mistake,
  etc.), **rotate it immediately** in the Cloudflare dashboard.
- On the production host, keep `.env` readable only by the app user
  (`chmod 600`). `deploy/deploy.sh` already does this and never rsyncs `.env`.
