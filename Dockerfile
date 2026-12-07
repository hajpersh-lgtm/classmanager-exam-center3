# syntax=docker/dockerfile:1

# Production image for Xdars 3.0.0.
#
# One container serves the complete application on port 3000:
#   nginx  -> static frontend + reverse proxy for /api/ (same origin, first-party cookies)
#   node   -> the NestJS API on the internal port 4000
#
# The backend is compiled in the build stage; no committed build output is used.

FROM node:22-bookworm-slim AS build
WORKDIR /app/backend
COPY backend/package.json backend/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY backend/tsconfig.json ./
COPY backend/src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production \
    PORT=4000 \
    CMEC_REPO_ROOT=/app

RUN apt-get update \
    && apt-get install -y --no-install-recommends nginx \
    && rm -rf /var/lib/apt/lists/* \
    && rm -f /etc/nginx/sites-enabled/default

WORKDIR /app

# Backend runtime: compiled output and production dependencies only.
COPY --from=build /app/backend/package.json ./backend/package.json
COPY --from=build /app/backend/node_modules ./backend/node_modules
COPY --from=build /app/backend/dist ./backend/dist

# Frontend and the shared grading engine (backend/src/shared/engine.ts loads
# src/core/{util,schema,grading}.js at runtime through CMEC_REPO_ROOT).
COPY index.html ./index.html
COPY src ./src

COPY deploy/nginx.conf /etc/nginx/conf.d/default.conf
COPY deploy/start.sh /usr/local/bin/cmec-start
RUN chmod +x /usr/local/bin/cmec-start

EXPOSE 3000

# The entrypoint starts the API and nginx only. Database migrations are never
# applied at container start, restart or recreation; they are a separate,
# explicit one-shot operation documented in docs/DEPLOYMENT.md.

# Readiness through the public origin: nginx -> API -> PostgreSQL.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/api/v1/health/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

CMD ["/usr/local/bin/cmec-start"]
