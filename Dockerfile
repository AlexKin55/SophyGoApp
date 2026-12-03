# syntax=docker/dockerfile:1.7

# SophyGo - single-container deployment (backend + frontend static).
# Build context: repository root.
#
#   docker build -t sophygo:latest .
#   docker run --rm -p 8080:8080 --env-file /opt/sophygo/.env sophygo:latest

# ---------- backend ----------
FROM --platform=linux/amd64 golang:1.24-bookworm AS backend

WORKDIR /src/backend

ENV CGO_ENABLED=0 \
    GOOS=linux \
    GOARCH=amd64

COPY backend/go.mod backend/go.sum ./
RUN go mod download

COPY backend/ ./

ARG API_KIND=telegram
RUN go build \
        -trimpath \
        -ldflags="-s -w -X main.apiKind=${API_KIND}" \
        -o /out/sophygo-api \
        ./cmd/server

# ---------- frontend ----------
FROM --platform=linux/amd64 node:22-bookworm-slim AS frontend

WORKDIR /src/frontend

COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci

COPY frontend/ ./

# Frontend uses same-origin /api by default; VITE_* vars can be passed as build args if needed.
ARG VITE_API_BASE_URL=
ARG VITE_DEV_AUTH=false
ENV VITE_API_BASE_URL=${VITE_API_BASE_URL} \
    VITE_DEV_AUTH=${VITE_DEV_AUTH}

RUN npm run build

# ---------- runtime ----------
FROM --platform=linux/amd64 debian:bookworm-slim AS runtime

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*

RUN groupadd --system --gid 10001 sophygo \
    && useradd --system --uid 10001 --gid 10001 --home /app --no-create-home sophygo

WORKDIR /app

COPY --from=backend /out/sophygo-api /app/sophygo-api
COPY --from=frontend /src/frontend/dist /app/static

# Writable runtime data (events/logs). Mount a volume here in production.
RUN mkdir -p /app/data && chown -R 10001:10001 /app/data

ENV HTTP_ADDR=0.0.0.0:8080 \
    STATIC_DIR=/app/static \
    EVENTS_FILE=/app/data/events.jsonl \
    CLIENT_LOG_FILE=/app/data/frontend-client.log \
    LOG_FILE="" \
    LOGGING_ENABLED=true \
    LOG_FORMAT=json \
    DEV_AUTH_USER_ID=0

EXPOSE 8080

USER 10001:10001

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD curl -fsS http://127.0.0.1:8080/healthz || exit 1

ENTRYPOINT ["/app/sophygo-api"]
