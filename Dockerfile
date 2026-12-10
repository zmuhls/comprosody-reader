# syntax=docker/dockerfile:1
FROM node:22-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY server ./server
COPY public ./public
# The voice kit: just a README in the repository; a deploy from the owner's
# machine also carries the reference recording (see voice/README.md).
COPY voice ./voice
# Railway supplies PORT; mount a volume at /data to keep the library and audio cache.
ENV NODE_ENV=production DATA_DIR=/data PORT=3000
EXPOSE 3000
# Node runs the TypeScript sources directly (type stripping), so there is no build step.
CMD ["node", "--experimental-strip-types", "--no-warnings=ExperimentalWarning", "server/index.ts"]
