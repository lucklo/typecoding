# typecode.sh

_A [radiant.sh](https://radiant.sh) product._

**Type real code.** typecode.sh is an IDE-style code-typing trainer: pick a
programming language and an open-source codebase, then type real,
syntax-highlighted source to build real-world typing speed and accuracy. All
displayed code comes from permissively-licensed projects so it can be
redistributed.

typecode.sh is a fork of [Monkeytype](https://github.com/monkeytypegame/monkeytype),
adapted from a word/quote typing test into a code-typing trainer.
**Powered by Monkeytype.**

[![Express](https://img.shields.io/badge/-Express-373737?style=for-the-badge&logo=Express&logoColor=white)](https://expressjs.com/)
[![MongoDB](https://img.shields.io/badge/-MongoDB-47A248?style=for-the-badge&logo=mongodb&logoColor=white)](https://www.mongodb.com/)
[![OXLint](https://img.shields.io/badge/oxlint-2b3c5a?style=for-the-badge&logo=oxc&logoColor=white)](https://oxc.rs/docs/guide/usage/linter.html)
[![PNPM](https://img.shields.io/badge/pnpm-F69220?style=for-the-badge&logo=pnpm&logoColor=white)](https://pnpm.io/)
[![Redis](https://img.shields.io/badge/Redis-FF4438?style=for-the-badge&logo=redis&logoColor=white)](https://redis.io/)
[![Solid](https://img.shields.io/badge/solid-2C4F7C?style=for-the-badge&logo=solid&logoColor=white)](https://www.solidjs.com/)
[![Tailwind](https://img.shields.io/badge/tailwind-06B6D4?style=for-the-badge&logo=tailwindcss&logoColor=white)](https://tailwindcss.com/)
[![TypeScript](https://img.shields.io/badge/typescript-3178C6?style=for-the-badge&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Vite](https://img.shields.io/badge/Vite-9135FF?style=for-the-badge&logo=Vite&logoColor=white)](https://vitejs.dev/)

# Features

- Type real, syntax-highlighted source from permissively-licensed codebases
- Multiple languages (Go, Rust, TypeScript, Python, Java) and selectable codebases
- Progress tracked by tokens and lines of code as a percentage of the codebase
- Account system, themes, smooth caret, and more inherited from Monkeytype

# Quick start (local)

Run the whole app locally — frontend, backend, databases, and a sample code
corpus — in a few commands.

**Requirements:** [Node.js 24.x](https://nodejs.org) (see [`.nvmrc`](./.nvmrc)),
[pnpm 10.28.1](https://pnpm.io) (`npm i -g pnpm@10.28.1`), and
[Docker](https://docs.docker.com/get-started/) (for MongoDB + Redis).

```bash
# 1. Install dependencies
pnpm i

# 2. Start MongoDB + Redis (Docker)
cp backend/example.env backend/.env
docker compose --env-file backend/.env -f backend/docker/compose.db-only.yml up -d

# 3. Prepare the code corpus (REQUIRED — see below)
pnpm build-pkg
pnpm --filter @monkeytype/frontend dev-data

# 4. Run the app (frontend :3000, backend :5005)
pnpm dev
```

Open <http://localhost:3000> and start typing. Accounts are optional — you can
train without signing in. (To enable sign-up, see
[docs/SELF_HOSTING.md](./docs/SELF_HOSTING.md#account-system-better-auth).)

## Corpus data preparation

The trainer types real source code that is **built locally and not committed**
(`frontend/static/code_sequential/` is gitignored — far too large for the repo).
A fresh clone has nothing to type until you generate the corpus:

- **Quick sample (offline, no clones)** — builds a small inline sample for every
  catalogued codebase so the trainer works out of the box:

  ```bash
  pnpm build-pkg                                # build the shared schemas first
  pnpm --filter @monkeytype/frontend dev-data   # = build-codebases --all-samples
  ```

- **Real corpus (full files)** — clone a permissively-licensed repo and tokenize it
  (the `<lang>/<slug>` must already exist in [`curation/sources.json`](./curation/sources.json)):

  ```bash
  git clone --depth 1 <repo-url> codebase/<slug>
  pnpm --filter @monkeytype/frontend build-codebases <lang> <slug>
  ```

The data flows through three tiers — raw clone → editorial curation → served
assets:

`codebase/<slug>` (raw, gitignored) → `curation/<lang>/<slug>/` (checked-in
`order.json` / `chunks.json`) → `frontend/static/code_sequential/` (generated,
served at `/code_sequential/...`).

See **[docs/CODEBASES.md](./docs/CODEBASES.md)** for the full corpus guide — the
catalog, the permissive-license policy, and how to add a new codebase.

# Self-hosting & contributing

- **Run a production instance:** [docs/SELF_HOSTING.md](./docs/SELF_HOSTING.md)
- **Develop locally:** [docs/CONTRIBUTING.md](./docs/CONTRIBUTING.md) and
  [docs/CONTRIBUTING_ADVANCED.md](./docs/CONTRIBUTING_ADVANCED.md)

# Bug report or feature request

If you encounter a bug or have a feature request,
[create an issue](https://github.com/radiant-sh/typecode.sh/issues).

# License

typecode.sh is licensed under the **GNU Affero General Public License v3.0
(AGPL-3.0)** — see [LICENSE](./LICENSE).

This is a modified version of Monkeytype, which is licensed under GPL-3.0. The
combined work is distributed under AGPL-3.0 (GPLv3 §13 permits combining GPL-3.0
code into an AGPL-3.0 work). The corresponding source for this version is this
repository (https://github.com/radiant-sh/typecode.sh). See [NOTICE](./NOTICE)
for attribution details.

The code typed in the trainer is sourced from separate, permissively-licensed
projects (e.g. Apache-2.0 / MIT / BSD) and remains under those projects' own
licenses; their license and attribution notices are preserved with the data.

# Credits

typecode.sh is built on [Monkeytype](https://github.com/monkeytypegame/monkeytype)
by Jack and the Monkeytype contributors. Huge thanks to them and to everyone
who contributed to the original project.
