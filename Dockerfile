# syntax=docker/dockerfile:1
# Node.js 24 in both stages: it is the project standard (CI's backend matrix and
# the cPanel build both run 24) and the runtime the image is tested against.
FROM node:24-bookworm-slim AS build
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
# build-frontend.mjs imports this module; the build stage copies only what it
# needs, so the import has to be named here as well.
COPY tools/production-bundle.mjs ./tools/production-bundle.mjs
COPY deploy/csp.js ./deploy/csp.js
# The build publishes deploy/robots.txt as public/robots.txt and refuses to
# produce a page without it, so the source file has to be in this stage too.
COPY deploy/robots.txt ./deploy/robots.txt
# Same rule for the static-asset cache policy the build copies into the
# published tree: a missing template fails the build, so it must be here.
COPY deploy/cpanel/public-assets.htaccess ./deploy/cpanel/public-assets.htaccess
RUN node tools/build-frontend.mjs

FROM node:24-bookworm-slim AS runtime
ENV NODE_ENV=production PORT=4000 CMEC_REPO_ROOT=/app
# Assert the runtime, not the tag: a base image that silently changes its major
# version must fail the build here instead of surfacing as a runtime surprise.
RUN node -e "const major=Number(process.versions.node.split('.')[0]); if(major!==24){console.error('this image requires Node.js 24, found '+process.versions.node); process.exit(1)}" \
 && node --version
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
# Unprivileged main config: pid and temp paths under /tmp (see the file header).
COPY deploy/nginx-main.conf /etc/nginx/nginx.conf
COPY deploy/csp.js /app/deploy/csp.js
COPY deploy/start.sh /usr/local/bin/cmec-start
RUN chmod +x /usr/local/bin/cmec-start
# Encrypted backup archives are kept outside the application tree, so replacing
# the container or updating the image never discards them. Mount a named volume
# (or a host directory) at exactly this path, e.g.
#   docker run -v xdars-backups:/var/lib/xdars-backups ...
# The image creates the directory owned by the unprivileged runtime user
# (uid 1000). A fresh named volume inherits that ownership; a bind mount must be
# chowned to uid 1000 once on the host before the container starts.
ENV BACKUP_DIR=/var/lib/xdars-backups
RUN mkdir -p /var/lib/xdars-backups \
      /tmp/nginx-client-body /tmp/nginx-proxy /tmp/nginx-fastcgi /tmp/nginx-uwsgi /tmp/nginx-scgi \
 && chown -R node:node /var/lib/xdars-backups /etc/nginx/conf.d \
      /tmp/nginx-client-body /tmp/nginx-proxy /tmp/nginx-fastcgi /tmp/nginx-uwsgi /tmp/nginx-scgi \
 && chmod 700 /var/lib/xdars-backups
# R10-L5: the API, nginx and the health check all run as `node`, never as uid 0.
# Nothing under /app is writable by the process: it reads the sources and the
# built page, and writes only to BACKUP_DIR and /tmp.
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 CMD ["node", "-e", "fetch('http://127.0.0.1:3000/api/v1/health/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["/usr/local/bin/cmec-start"]
