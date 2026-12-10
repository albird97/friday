FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY catalog ./catalog
COPY tsconfig.json ./
ENV DATA_DIR=/data NODE_ENV=production
# Friday never needs root: the image's own unprivileged user owns only the data folder.
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
# Node itself, not npm, gets the stop signal, so running turns have their 80 seconds to finish (src/index.ts). The heap
# cap is the systemd unit's (scripts/linux-service.sh), well under the memory limit in docker-compose.yml.
CMD ["node", "--max-old-space-size=192", "--import", "tsx", "src/index.ts"]
