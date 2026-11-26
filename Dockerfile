FROM node:24-alpine
RUN apk add --no-cache ffmpeg \
 && case "$(uname -m)" in \
      x86_64)  YT=yt-dlp_musllinux ;; \
      aarch64) YT=yt-dlp_musllinux_aarch64 ;; \
      *) echo "Unsupported architecture: $(uname -m)" >&2; exit 1 ;; \
    esac \
 && wget -qO /usr/local/bin/yt-dlp "https://github.com/yt-dlp/yt-dlp/releases/latest/download/$YT" \
 && chmod +x /usr/local/bin/yt-dlp \
 && yt-dlp --version
WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev --no-audit --no-fund && npm cache clean --force
COPY src ./src
COPY public ./public
ENV NODE_ENV=production DB_PATH=/data/app.db
RUN mkdir /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 3039
CMD ["node", "src/server.ts"]
