# typecode.sh Self Hosting

<!-- TOC ignore:true -->

## Table of contents

<!-- TOC -->

- [typecode.sh Self Hosting](#typecodesh-self-hosting)
  - [Table of contents](#table-of-contents)
  - [Prerequisites](#prerequisites)
  - [Quickstart](#quickstart)
    - [Hosting over the network (HTTPS)](#hosting-over-the-network-https)
  - [Account System (better-auth)](#account-system-better-auth)
    - [Enable sign-up](#enable-sign-up)
    - [Setup Recaptcha (optional)](#setup-recaptcha-optional)
    - [Setup email (optional)](#setup-email-optional)
    - [Setup social sign-in (optional)](#setup-social-sign-in-optional)
  - [Enable daily leaderboards](#enable-daily-leaderboards)
  - [Admin user & dashboard](#admin-user--dashboard)
  - [Configuration files](#configuration-files)
    - [env file](#env-file)
    - [backend-configuration.json](#backend-configurationjson)

<!-- /TOC -->

## Prerequisites

- [Node.js 24.x](https://nodejs.org), [pnpm 10.28.1](https://pnpm.io)
  (`npm i -g pnpm@10.28.1`), and `docker` with the `docker-compose-plugin`
  installed. Follow the [docker documentation](https://docs.docker.com/compose/install/)
  if you need to install Docker.

## Quickstart

typecode.sh self-hosts **from source** — no pre-built images are published, so
the Docker images are built locally from this repository. The frontend image
bakes in the code corpus, so you build the corpus first.

1. Clone and install:

   ```bash
   git clone https://github.com/radiant-sh/typecode.sh
   cd typecode.sh
   pnpm i
   ```

2. Build the code corpus so the trainer has source to serve (see
   [docs/CODEBASES.md](./CODEBASES.md) for real codebases):

   ```bash
   pnpm build-pkg
   pnpm --filter @monkeytype/frontend dev-data   # offline samples; works out of the box
   ```

3. Configure the deployment — copy [`docker/example.env`](../docker/example.env)
   to `docker/.env` and edit it (set `MONKEYTYPE_FRONTENDURL` /
   `MONKEYTYPE_BACKENDURL`; for accounts also set `BETTER_AUTH_SECRET` /
   `BETTER_AUTH_URL`, see [Account System](#account-system-better-auth)).

4. Build and start the stack:

   ```bash
   cd docker
   docker compose up -d --build
   ```

5. After the containers report healthy you can access
   [http://localhost:8080](http://localhost:8080) (or your configured
   `HTTP_PORT`).

### Hosting over the network (HTTPS)

If you plan to access your self-hosted typecode.sh instance over a local network or the internet (not using `localhost`), **you must serve it over HTTPS**. Modern browsers restrict key web features, such as `crypto.randomUUID`, to secure contexts. Accessing the site via HTTP over a network will cause the frontend to crash with errors like `Uncaught TypeError: crypto.randomUUID is not a function`.

To solve this, you need to place a reverse proxy (like Nginx, Caddy, or Traefik) in front of your containers to handle HTTPS/TLS termination.

#### Troubleshooting Frontend Connection Issues

If your reverse proxy is up but you see errors like `Looks like the server is experiencing unexpected down time` or network errors when fetching resources, your frontend is likely trying to communicate with the backend over unsecure HTTP, causing a **Mixed Content** block in the browser.

Ensure you configure the frontend to talk to your secure backend URL by following these rules in your `.env` file:

1. **Update the frontend and backend URL:** Set `MONKEYTYPE_FRONTENDURL` and `MONKEYTYPE_BACKENDURL` to your full HTTPS backend domain.
2. **Do not include a trailing slash:** Ensure the URL does not end with a `/` (e.g., use `https://api.yourdomain.com`, **not** `https://api.yourdomain.com/`). A trailing slash will cause `404 Not Found` errors due to double slashes in the API calls (like `//configuration`).
3. **Force container recreation:** typecode.sh is a Single Page Application (SPA), meaning environment variables are baked into the static JavaScript files during startup. If you change your `.env`, you must completely recreate the container for the changes to apply:

```bash
docker compose up -d --force-recreate
```

> [!TIP]
>     After updating your configuration and recreating the containers, clear your browser cache or perform a hard reload (Ctrl + F5) to make sure your browser isn't running an old cached version of the frontend.


## Account System (better-auth)

typecode.sh uses self-hosted **better-auth** for accounts (email/password, plus
optional GitHub/Google social sign-in). There is **no Firebase** and no external
auth service — everything runs in your backend against your own MongoDB. Users
can train anonymously; an account is only needed to save progress.

Two env vars on the backend control it (set them in `docker/.env`):

```
# a strong random secret (>= 32 chars); required when MODE != dev
BETTER_AUTH_SECRET=change-me-to-a-long-random-string
# the backend's public origin (used for OAuth callbacks)
BETTER_AUTH_URL=https://api.yourdomain
```

> In local dev (`MODE=dev`) a secret is auto-generated into
> `backend/.dev-auth-secret` if you don't set one. For any real deployment set
> `BETTER_AUTH_SECRET` explicitly — generate one with `openssl rand -hex 32`.

### Enable sign-up

By default sign-up is disabled (`users.signUp = false` in
[`backend/src/constants/base-configuration.ts`](../backend/src/constants/base-configuration.ts)).
To allow registration, set the flag in `backend-configuration.json` (mounted
into the backend container) and restart:

```json
{
  "users": {
    "signUp": true,
    "profiles": {
      "enabled": true
    }
  }
}
```

### Setup Recaptcha (optional)

- [create](https://www.google.com/recaptcha/admin/create) a new recaptcha token
  - label: `typecode`
  - type: v2
  - domain: the domain of the frontend
- update the `.env` file with the site key from the previous step
  ```
  RECAPTCHA_SITE_KEY="your site key"
  RECAPTCHA_SECRET="your secret key"
  ```

If you host privately you can use these defaults:

```
RECAPTCHA_SITE_KEY=6LeIxAcTAAAAAJcZVRqyHh71UMIEGNQ_MXjiZKhI
RECAPTCHA_SECRET=6LeIxAcTAAAAAGG-vFI1TnRWxMZNFuojJ4WifJWe
```

### Setup email (optional)

The app sends account-confirmation, welcome, and password-reset emails. Email
verification is required before sign-in. You can send via **Cloudflare Email
Service** (preferred) or any **SMTP** provider — see
[docs/EMAIL.md](./EMAIL.md) for the full guide. The SMTP fallback config:

```
# email server config
# uncomment below if you want to send emails for e.g. password reset
EMAIL_HOST=mail.myserver   # your mailserver domain
EMAIL_USER=mailuser        # username to authenticate with your mailserver
EMAIL_PASS=mailpass        # password for the user
EMAIL_PORT=465             # port, likely 465 or 587
EMAIL_FROM="Support <noreply@myserver>"
```

With no transport configured, confirmation/reset links are logged to the
backend console (handy for local dev).

### Setup social sign-in (optional)

Users can sign in with **GitHub** and/or **Google** in addition to
email/password. Each provider is enabled only when both of its environment
variables are set, so you can offer either, both, or neither — unconfigured
providers are hidden on the login page. A social sign-in identifies the user by
their (verified) email: if it matches an existing account, it links into that
account; otherwise a new passwordless account is created with an auto-generated
username (the user can rename it, and set a password, in settings).

Register an OAuth app with each provider and set its **Authorization callback
URL** to `${BETTER_AUTH_URL}/api/auth/callback/<provider>` (the callback is
served automatically — you don't host it yourself):

- **GitHub** — <https://github.com/settings/developers> → New OAuth App.
  Callback: `https://api.yourdomain/api/auth/callback/github`
- **Google** — <https://console.cloud.google.com/apis/credentials> → Create
  OAuth client ID (type: Web application). Authorized redirect URI:
  `https://api.yourdomain/api/auth/callback/google`

Then add the credentials to your `.env`:

```
GITHUB_CLIENT_ID=...
GITHUB_CLIENT_SECRET=...
GOOGLE_CLIENT_ID=...
GOOGLE_CLIENT_SECRET=...
```

Make sure `BETTER_AUTH_URL` is your backend's public origin so the callback URL
above matches what the provider redirects to.

## Enable daily leaderboards

To enable daily leaderboards update the `backend-configuration.json` file and add/modify

```json
{
  "dailyLeaderboards": {
    "enabled": true,
    "maxResults": 250,
    "leaderboardExpirationTimeInDays": 1,
    "validModeRules": [
      {
        "language": "english",
        "mode": "time",
        "mode2": "15"
      },
      {
        "language": "english",
        "mode": "time",
        "mode2": "60"
      }
    ]
  }
}
```

- language is one of the supported language
- mode can be `time` or `words`
- mode2 can be `15`,`30`,`60` or `120` if you picked `mode=time` or `10`,`25`,`50` or `100` if you picked `mode=words`.

## Admin user & dashboard

Admin privileges are granted by adding a user's `uid` to the `admin-uids`
collection. To promote an already-signed-up user by email, run from `backend/`:

```bash
pnpm --filter @monkeytype/backend grant-admin you@example.com
```

Admin API endpoints (including the dashboard) are additionally gated behind a
config flag. Enable it in `backend-configuration.json`:

```json
{
  "admin": {
    "endpointsEnabled": true
  }
}
```

With both in place, the admin sees a **Dashboard** link in the nav and can open
`/dashboard` (platform stats, growth, code-typing activity, language popularity
and a paged user list).

## Configuration files

### env file

All settings are described in the [example.env](../docker/example.env) file.

### backend-configuration.json

Configuration of the backend. Check the [default configuration](../backend/src/constants/base-configuration.ts) for possible values.

> [!NOTE]
> Configuration changes are applied only on container startup. You must restart the container for your updates to take effect.
