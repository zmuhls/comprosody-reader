# syntax=docker/dockerfile:1
FROM node:22-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY server ./server
COPY public ./public
# Railway supplies PORT; mount a volume at /data to keep the library and audio cache.
ENV NODE_ENV=production DATA_DIR=/data PORT=3000
EXPOSE 3000
CMD ["node", "--no-warnings=ExperimentalWarning", "--import", "tsx", "server/index.ts"]
