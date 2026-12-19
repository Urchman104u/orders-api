# syntax=docker/dockerfile:1

# ---------------------------------------------------------------------------
# Stage 1: verify. Lint, the full test suite with its coverage gate, and the
# OpenAPI drift check all run inside the image build. The runtime stage copies
# a marker file from this stage, so BuildKit cannot skip it: no pipeline (the
# Azure Pipelines template builds with plain `docker build`) can produce an
# image from code whose tests fail.
# ---------------------------------------------------------------------------
FROM node:26-alpine AS verify
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY src ./src
COPY test ./test
COPY scripts ./scripts
COPY docs/openapi.json ./docs/openapi.json
RUN npm run lint \
    && npm run test:ci \
    && npm run openapi:check \
    && touch /app/.verified

# ---------------------------------------------------------------------------
# Stage 2: runtime. Distroless: the Node.js runtime and nothing else - no
# shell, no package manager, no npm. Zero runtime dependencies means there is
# no node_modules to copy either.
# ---------------------------------------------------------------------------
FROM gcr.io/distroless/nodejs26-debian13:nonroot
WORKDIR /app
ENV NODE_ENV=production \
    PORT=8080
COPY --from=verify /app/.verified ./.verified
COPY package.json ./
COPY src ./src
# Numeric UID/GID so Kubernetes can verify runAsNonRoot without an /etc/passwd lookup.
USER 65532:65532
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
    CMD ["/nodejs/bin/node", "src/healthcheck.js"]
# The distroless entrypoint is already `node`, so CMD is just the script.
CMD ["src/server.js"]
