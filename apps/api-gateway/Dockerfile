ARG NODE_IMAGE=node:24.24.0-alpine3.25
ARG RUNTIME_IMAGE=docker.io/library/node@sha256:0b019592717d952c939500c73f855a8441f7b6d0b9ad4b4cdcaf086c7de477c4
ARG NATIVE_RUNTIME_IMAGE=docker.io/library/node@sha256:0b019592717d952c939500c73f855a8441f7b6d0b9ad4b4cdcaf086c7de477c4
FROM ${NODE_IMAGE} AS builder
ENV CI=true COREPACK_ENABLE_DOWNLOAD_PROMPT=0
WORKDIR /app
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml .npmrc tsconfig.base.json ./
COPY packages ./packages
COPY services ./services
COPY apps ./apps
RUN corepack enable && corepack prepare --activate && pnpm install --frozen-lockfile
RUN pnpm --filter "./packages/*" --sequential run build && pnpm --filter @carwash/api-gateway run build
RUN pnpm --filter @carwash/api-gateway --prod deploy --legacy /deploy
# Both donor roles use immutable official Node/Alpine artifacts. An isolated
# donor stage keeps dependency installation away from verified package and Node bytes.
FROM ${RUNTIME_IMAGE} AS runtime_node
FROM ${NATIVE_RUNTIME_IMAGE} AS native_rootfs
COPY --from=runtime_node /usr/local/bin/node /usr/local/bin/node
COPY scripts/ci/native-rootfs.mjs scripts/ci/native-runtime.lock.json /assembly/
RUN ["node", "/assembly/native-rootfs.mjs", "--source-root", "/", "--output-root", "/runtime-rootfs", "--profile", "runtime"]

FROM scratch AS runner
ENV PATH=/usr/local/bin:/usr/bin:/bin LANG=C.UTF-8 \
    SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt SSL_CERT_DIR=/etc/ssl/certs
ENV NODE_ENV=production HOST=0.0.0.0 PORT=4000
WORKDIR /app
COPY --from=native_rootfs /runtime-rootfs /
COPY --from=builder --chown=1000:1000 /deploy /app
USER 1000:1000
ENTRYPOINT []
EXPOSE 4000
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 CMD ["node", "-e", "fetch('http://127.0.0.1:4000/health/live').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "dist/main.js"]
