# syntax=docker/dockerfile:1
# TrueBill web: the built app + the envelope store + a REST proxy in one small Node process (see web/server.mjs).

FROM node:22-slim AS build
ARG PNPM_VERSION=12.11.2
RUN npm install -g pnpm@${PNPM_VERSION}
WORKDIR /repo
COPY . .
RUN pnpm install --frozen-lockfile --filter "truebill-app..." --filter truebill-store

# Public, non-secret deployment settings. They are compiled into the app, so they are build arguments.
ARG VITE_BUSINESS_REGISTRY
ARG VITE_INVOICE_ANCHOR
ARG VITE_PAY_TOKEN
ARG VITE_ANCHOR_FROM_BLOCK
ARG VITE_STORE_URL
ARG VITE_PUBLIC_URL
ARG VITE_STORE_ORIGINS
ARG VITE_AGENT_URL=http://127.0.0.1:8788
ENV VITE_BUSINESS_REGISTRY=$VITE_BUSINESS_REGISTRY VITE_INVOICE_ANCHOR=$VITE_INVOICE_ANCHOR VITE_PAY_TOKEN=$VITE_PAY_TOKEN \
    VITE_ANCHOR_FROM_BLOCK=$VITE_ANCHOR_FROM_BLOCK VITE_STORE_URL=$VITE_STORE_URL VITE_PUBLIC_URL=$VITE_PUBLIC_URL \
    VITE_STORE_ORIGINS=$VITE_STORE_ORIGINS VITE_AGENT_URL=$VITE_AGENT_URL
RUN pnpm --filter "truebill-app..." build && pnpm --filter truebill-store build

FROM node:22-slim
ENV NODE_ENV=production PORT=8080 STORE_DIR=/data/envelopes WEB_DIR=/srv/dist
WORKDIR /srv
RUN echo '{"type":"module"}' > package.json
COPY --from=build /repo/app/dist ./dist
COPY --from=build /repo/packages/truebill-store/dist ./store
COPY web/server.mjs ./server.mjs
# Runs as root on purpose: a Fly volume mounts root-owned, and the machine is an isolated VM.
EXPOSE 8080
CMD ["node", "server.mjs"]
