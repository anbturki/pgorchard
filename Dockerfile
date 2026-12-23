FROM --platform=$BUILDPLATFORM oven/bun:1.4.2-alpine@sha256:d888c0ae6c86d7866ff10c5aafdd9077b36aee6455b33dd270fb93c0dd5cef6f AS dependencies
WORKDIR /app
COPY package.json bun.lock ./
COPY client/package.json client/
COPY server/package.json server/
RUN bun install --frozen-lockfile --production

FROM oven/bun:1.4.2-alpine@sha256:d888c0ae6c86d7866ff10c5aafdd9077b36aee6455b33dd270fb93c0dd5cef6f AS bun

# Alpine 3.23 is the first with the PostgreSQL 18 client, which reads servers up to version 18.
FROM alpine:3.23@sha256:469c9ea410b9215eaee7976ba6c0639039b444be8e5d638f7abbada189971eb2
RUN apk add --no-cache ca-certificates libgcc libstdc++ postgresql18-client \
  && adduser -D -u 1000 bun \
  && install -d -o bun -g bun -m 700 /backups
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
WORKDIR /app
ENV NODE_ENV=production
COPY --from=dependencies /app ./
COPY LICENSE NOTICE ./
COPY licenses licenses
COPY client/src client/src
COPY server/migrations server/migrations
COPY server/src server/src
USER bun
VOLUME /backups
EXPOSE 3920
HEALTHCHECK --interval=5s --timeout=3s --start-period=10s --retries=12 \
  CMD ["bun", "-e", "const {ok} = await fetch(`http://127.0.0.1:${process.env.DATABASES_PORT || 3920}/readyz`); process.exit(ok ? 0 : 1)"]
CMD ["bun", "server/src/main.ts"]
