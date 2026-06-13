FROM node:24.11.0-alpine3.22 AS builder

WORKDIR /app

#copy
COPY ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "turbo.json", "./"]
COPY packages packages
COPY backend backend

#gimme pnpm + build
RUN npm i -g pnpm@10.28.1 && \
    pnpm i --frozen-lockfile && \
    npm run build

#deploy (install all non-dev dependencies in a single node_module folder)
RUN pnpm deploy --legacy --filter backend --prod /prod/backend

#---------------------------------

## target image
FROM node:24.11.0-alpine3.22

## get server_version from build-arg, default to UNKNOWN
ARG server_version=UNKNOWN

# COPY to target
COPY --from=builder /prod/backend/node_modules /app/backend/node_modules
COPY --from=builder /prod/backend/dist /app/backend/dist
COPY --from=builder /prod/backend/email-templates /app/backend/email-templates
COPY --from=builder /prod/backend/redis-scripts /app/backend/redis-scripts
COPY --from=builder /prod/backend/private /app/backend/private

## to build directory
WORKDIR /app/backend/dist

## logs 
RUN mkdir -p /app/backend/dist/logs

COPY ["docker/backend/entry-point.sh", "./"]

RUN echo "${server_version}" > /app/backend/dist/server.version

# Run in production mode.
#
# NOTE on BYPASS_ANTICHEAT: this fork does NOT ship a real anti-cheat module —
# backend/src/anticheat/index.ts is a stub whose validators always pass, and
# `implemented()` simply returns whether BYPASS_ANTICHEAT==="true". When the flag
# is unset, result.ts throws "No anticheat module found" at module load and the
# process exits(1) in non-dev mode. So this flag is REQUIRED for the prod server
# to boot; it does not weaken a real control (there is none yet). Results are
# therefore NOT meaningfully validated until a real anti-cheat module is added —
# remove this env var (and wire a real validator) when that lands.
#
# BYPASS_EMAILCLIENT lets the server boot without a configured mailer
# (password-reset/verification emails are then NOT sent) — configure a real
# mailer for production and remove this.
ENV MODE=prod
ENV BYPASS_ANTICHEAT=true
ENV BYPASS_EMAILCLIENT=true

EXPOSE 5005
USER node

CMD [ "/bin/sh", "./entry-point.sh" ]
