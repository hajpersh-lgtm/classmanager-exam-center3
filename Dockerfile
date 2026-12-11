# syntax=docker/dockerfile:1
FROM node:22-bookworm-slim AS build
# Frontend build tooling (terser) is a root devDependency.
#
# A two-subdomain deployment builds the page for its API: the pair is validated
# by deploy/csp.js, which bakes `data-api-base` into the built page and refuses
# a base whose origin is not listed in CMEC_API_ORIGIN. Both stay empty for the
# single-origin image, whose page calls /api/v1 on its own origin.
ARG CMEC_API_ORIGIN=
ARG CMEC_API_BASE=
ENV CMEC_API_ORIGIN=$CMEC_API_ORIGIN CMEC_API_BASE=$CMEC_API_BASE
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
WORKDIR /app/backend
COPY backend/package.json backend/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY backend/tsconfig.json ./
COPY backend/src ./src
RUN npm run build && npm prune --omit=dev
WORKDIR /app
COPY index.html ./index.html
COPY src ./src
COPY tools/build-frontend.mjs ./tools/build-frontend.mjs
COPY deploy/csp.js ./deploy/csp.js
RUN node tools/build-frontend.mjs

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production PORT=4000 CMEC_REPO_ROOT=/app
RUN apt-get update && apt-get install -y --no-install-recommends nginx && rm -rf /var/lib/apt/lists/* && rm -f /etc/nginx/sites-enabled/default
WORKDIR /app
COPY --from=build /app/backend/package.json ./backend/package.json
COPY --from=build /app/backend/node_modules ./backend/node_modules
COPY --from=build /app/backend/dist ./backend/dist
# nginx serves only /app/public; shared engine sources remain outside web root.
COPY --from=build /app/public ./public
COPY --from=build /app/src ./src
# The nginx config is a template: deploy/start.sh renders the page CSP into
# /etc/nginx/conf.d/default.conf from CMEC_API_ORIGIN / CMEC_API_BASE, using the
# same resolver the frontend build and the preview server use.
COPY deploy/nginx.conf /etc/nginx/conf.d/default.conf.template
COPY deploy/csp.js /app/deploy/csp.js
COPY deploy/start.sh /usr/local/bin/cmec-start
RUN chmod +x /usr/local/bin/cmec-start
# Encrypted backup archives are kept outside the application tree, so replacing
# the container or updating the image never discards them. Mount a named volume
# (or a host directory) at exactly this path, e.g.
#   docker run -v xdars-backups:/var/lib/xdars-backups ...
# The image creates the directory as 0700 root-owned, which is what the process
# (uid 0 in this image) needs; when the API runs as another user, chown the
# volume once on the host before starting the container.
ENV BACKUP_DIR=/var/lib/xdars-backups
RUN mkdir -p /var/lib/xdars-backups && chmod 700 /var/lib/xdars-backups
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 CMD ["node", "-e", "fetch('http://127.0.0.1:3000/api/v1/health/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["/usr/local/bin/cmec-start"]
