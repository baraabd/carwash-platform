# W01 minimal admin-web technical artifact, built from the repository root.
ARG NODE_IMAGE=node:24.24.0-alpine3.25
ARG RUNTIME_IMAGE=docker.io/library/node@sha256:0b019592717d952c939500c73f855a8441f7b6d0b9ad4b4cdcaf086c7de477c4
ARG NATIVE_RUNTIME_IMAGE=docker.io/library/node@sha256:0b019592717d952c939500c73f855a8441f7b6d0b9ad4b4cdcaf086c7de477c4

FROM ${NODE_IMAGE} AS builder
ARG APP=admin-web
ENV CI=true
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
WORKDIR /app
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml .npmrc tsconfig.base.json ./
COPY packages ./packages
COPY services ./services
COPY apps/operator-web ./apps/operator-web
COPY apps/admin-web ./apps/admin-web
COPY design/reference/approved/washgo-admin-prototype.html ./design/reference/approved/washgo-admin-prototype.html
RUN corepack enable && corepack prepare --activate
RUN pnpm install --frozen-lockfile
RUN pnpm --filter @carwash/contracts run build \
 && pnpm --filter @carwash/security-kit run build \
 && pnpm --filter @carwash/api-clients run build \
 && pnpm --filter "@carwash/${APP}" run build
RUN mkdir -p /deploy/dist /deploy/node_modules/@carwash/security-kit/dist /deploy/node_modules/@carwash/contracts \
 && cp -r apps/${APP}/dist/. /deploy/dist/ \
 && cp apps/${APP}/server.mjs /deploy/server.mjs \
 && cp packages/security-kit/server-proxy.mjs packages/security-kit/package.json /deploy/node_modules/@carwash/security-kit/ \
 && cp packages/security-kit/dist/service-origin.js /deploy/node_modules/@carwash/security-kit/dist/ \
 && cp packages/contracts/package.json /deploy/node_modules/@carwash/contracts/ \
 && cp -r packages/contracts/dist /deploy/node_modules/@carwash/contracts/ \
 && node -e "require('node:fs').writeFileSync('/deploy/web-gateway.mjs', 'export { createWebGateway, loadWebGatewayConfig } from \'@carwash/security-kit/server-proxy\';')"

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
ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3000
WORKDIR /app
COPY --from=native_rootfs /runtime-rootfs /
COPY --from=builder --chown=1000:1000 /deploy /app
USER 1000:1000
ENTRYPOINT []
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health/live').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "server.mjs"]
