# Two stages: the first builds the web UI, the second holds only what the
# server needs to run.

FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json vite.config.ts ./
COPY shared ./shared
COPY web ./web
RUN npx vite build

FROM node:24-slim
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY tsconfig.json ./
COPY shared ./shared
COPY server ./server
COPY --from=build /app/web/dist ./web/dist

# Inside a container the server has to listen on every interface for a
# published port to reach it. The API still answers only to local names;
# add others with ALLOWED_HOSTS (see the README).
ENV HOST=0.0.0.0 \
    PORT=3000 \
    DATA_DIR=/data \
    ALLOWED_HOSTS=localhost
RUN mkdir /data && chown node:node /data
VOLUME /data
USER node
EXPOSE 3000

HEALTHCHECK --interval=10s --timeout=3s --start-period=10s \
  CMD node -e "fetch('http://localhost:' + process.env.PORT + '/api/pipelines').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"

# One process, started directly, so that it receives the stop signal itself.
CMD ["node", "--import", "tsx", "server/index.ts"]
