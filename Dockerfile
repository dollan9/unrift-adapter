FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

FROM node:22-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
RUN addgroup -S unrift && adduser -S unrift -G unrift
COPY --from=build /app/dist ./dist
COPY --from=build /app/package.json ./package.json
RUN mkdir -p /var/lib/unrift-adapter && chown -R unrift:unrift /var/lib/unrift-adapter
USER unrift
EXPOSE 8787
ENV PORT=8787 \
    BIND_ADDRESS=0.0.0.0 \
    STATE_DIR=/var/lib/unrift-adapter/state \
    BACKUP_DIR=/var/lib/unrift-adapter/backups \
    RESTORE_DIR=/var/lib/unrift-adapter/restore
VOLUME ["/var/lib/unrift-adapter"]
HEALTHCHECK --interval=30s --timeout=4s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8787) + '/healthz').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
CMD ["node", "dist/src/server.js"]
