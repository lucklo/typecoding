# Contributing - Advanced

## **Table of Contents**

- [Contributing - Advanced](#contributing---advanced)
  - [**Table of Contents**](#table-of-contents)
  - [Prerequisites](#prerequisites)
    - [Git](#git)
    - [NodeJS and PNPM](#nodejs-and-pnpm)
    - [Docker (Recommended but Optional)](#docker-recommended-but-optional)
    - [Network access (optional)](#network-access-optional)
    - [Databases (optional if running frontend only)](#databases-optional-if-running-frontend-only)
  - [Building and Running typecode.sh](#building-and-running-typecodesh)
    - [Dependencies (if running manually)](#dependencies-if-running-manually)
    - [Code corpus](#code-corpus)
    - [Both Frontend and Backend](#both-frontend-and-backend)
    - [Backend only](#backend-only)
    - [Frontend only](#frontend-only)
  - [Standards and Guidelines](#standards-and-guidelines)
  - [Questions](#questions)

## Prerequisites

This contribution guide is for cases in which you need to test the functionality of your changes, or if you need to take screenshots of your changes. You will need a computer with a stable internet connection, a text editor, Git, and NodeJS with version 24.11.0. There are some additional requirements depending on what you're looking to contribute, such as Mongo and Docker for the backend. Authentication is handled by self-hosted **better-auth** and needs no extra setup for local dev (a dev secret is auto-generated). Read the below sections to understand how to set up each of these tools.

### Git

> [!WARNING]
> **If you are on Windows, run `git config --global core.autocrlf false` before cloning this repo to prevent CRLF errors.**

Git is optional but we recommend you utilize it. typecode.sh uses the Git source control management (SCM) system for its version control. Assuming you don't have experience typing commands in the command line, we suggest installing [Sourcetree](https://www.sourcetreeapp.com/). You will be able to utilize the power of Git without needing to remember any cryptic commands. Using a Git client such as Sourcetree won't give you access to the full functionality of Git, but provides an easy-to-understand graphical user interface (GUI). Once you have downloaded Sourcetree, run the installer. While installing Sourcetree, keep your eyes peeled for the option to also install Git with Sourcetree. This is the option you will need to look for in order to install Git. **Make sure to click yes in the installer to install Git with Sourcetree.**

### NodeJS and PNPM

Currently, the project is using version `24.11.0 LTS`.

If you use `nvm` (if you use Windows, use [nvm-windows](https://github.com/coreybutler/nvm-windows)) then you can run `nvm install` and `nvm use` (you might need to specify the exact version eg: `nvm install 24.11.0` then `nvm use 24.11.0`) to use the version of Node.js in the `.nvmrc` file.

Alternatively, you can navigate to the NodeJS [website](https://nodejs.org/en/) to download it from there.

For package management, we use `pnpm` instead of `npm` or `yarn`. You can install it by running `npm i -g pnpm@10.28.1`. This will install `pnpm` globally on your machine.

### Docker (Recommended but Optional)

You can use docker to run the frontend and backend. This will take care of OS-specific problems but might be a bit more resource-intensive. You can download it from the [Docker website](https://www.docker.com/get-started/#h_installation).

### Network access (optional)

Authentication runs on self-hosted **better-auth** (email/password, plus optional
GitHub/Google) — there is no Firebase and nothing to set up for local dev. In
`MODE=dev` the backend auto-generates a secret into `backend/.dev-auth-secret`.
New-user registration is gated by the `users.signUp` config flag (see
[Databases](#databases-optional-if-running-frontend-only) below) — you can train
anonymously without it.

If you want to access the frontend from other machines on your network, create a
file `frontend/.env` with this content:

```
BACKEND_URL="http://<Your IP>:5005"
```

### Databases (optional if running frontend only)

Follow these steps if you want to work on anything involving the database/account system. Otherwise, you can skip this section.

1. Inside the backend folder, copy `example.env` to `.env` in the same directory.

   - The backend Docker scripts read port bindings from this file. If `27017`, `6379`, or `5005` are already in use on your machine, update `DOCKER_DB_PORT`, `DOCKER_REDIS_PORT`, and `DOCKER_SERVER_PORT` before starting Docker.

2. Setup the database server

| Manual                                                                                                                                                                                                                                                         | Docker (recommended)                                                                                                                                                        |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| <ol><li>Install [MongoDB Community Edition](https://docs.mongodb.com/manual/administration/install-community/)</li><li>Install [Redis](https://redis.io/docs/latest/operate/oss_and_stack/install/install-stack/)</li><li>Make sure both are running</li></ol> | <ol><li>Install [Docker](http://www.docker.io/gettingstarted/#h_installation) on your machine</li><li>Run `npm run docker-db-only` from the `./backend` directory</li></ol> |

3. (Optional) Install [MongoDB-compass](https://www.mongodb.com/try/download/compass?tck=docs_compass). This tool can be used to see and manipulate your database visually.
   - To connect, type `mongodb://localhost:27017` in the connection string box and press connect. The typecode database will be created and shown after the server is started.

4. (Optional) Enable user registration. Sign-up is disabled by default
   (`users.signUp = false`). To allow creating accounts locally, flip the flag in
   the live config (with Mongo running):

   ```bash
   mongosh "mongodb://localhost:27017/monkeytype" \
     --eval 'db.configuration.updateOne({}, {$set:{"users.signUp":true}}, {upsert:true})'
   ```

   You can train anonymously without this — an account is only needed to save progress.

## Building and Running typecode.sh

It's time to run typecode.sh. Just like with the databases, you can run the frontend and backend manually or with Docker.

### Dependencies (if running manually)

Run `pnpm i` in the project root to install all dependencies.

### Code corpus

The trainer types real source code that is **built locally and not committed**
(`frontend/static/code_sequential/` is gitignored). After installing
dependencies, generate the corpus once so the trainer has something to serve:

```bash
pnpm build-pkg                                # build the shared schemas first
pnpm --filter @monkeytype/frontend dev-data   # offline samples for every codebase
```

For full, real codebases (not just samples) see [CODEBASES.md](./CODEBASES.md).

### Both Frontend and Backend

Manual:

```
npm run dev
```

### Backend only

| Manual           | Docker                         |
| ---------------- | ------------------------------ |
| `npm run dev-be` | `cd backend && npm run docker` |

### Frontend only

| Manual           | Docker                          |
| ---------------- | ------------------------------- |
| `npm run dev-fe` | `cd frontend && npm run docker` |

By default, these commands will start a local development website on [port 3000](http://localhost:3000) and a local development server on [port 5005](http://localhost:5005). They will automatically rebuild the website/server when you make changes in the `src/` directory. Use <kbd>Ctrl+C</kbd> to stop them.

> [!NOTE]
> Rebuilding doesn't happen instantaneously and depends on your machine, so be patient for changes to appear.

If you are on a UNIX system and you get a spawn error, run npm with `sudo`.

## Standards and Guidelines

Code formatting and linting is enforced by [Oxc (Oxfmt and Oxlint)](https://github.com/oxc-project/oxc), which automatically runs every time you make a commit.

For guidelines on commit messages, adding themes, languages, or quotes, please refer to [CONTRIBUTING.md](./CONTRIBUTING.md). Following these guidelines will increase the chances of getting your change accepted.

## Questions

If you have any questions, comments, concerns, or problems, reach out on our [Discord](https://discord.gg/qgEqMRdsm) or open a [GitHub issue](https://github.com/radiant-sh/typecode.sh/issues) and a contributor will be happy to assist you.
