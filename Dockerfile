# syntax=docker/dockerfile:1
FROM node:22-bookworm-slim AS build
# Frontend build tooling (terser) is a root devDependency.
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
COPY deploy/nginx.conf /etc/nginx/conf.d/default.conf
COPY deploy/start.sh /usr/local/bin/cmec-start
RUN chmod +x /usr/local/bin/cmec-start
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 CMD ["node", "-e", "fetch('http://127.0.0.1:3000/api/v1/health/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["/usr/local/bin/cmec-start"]
