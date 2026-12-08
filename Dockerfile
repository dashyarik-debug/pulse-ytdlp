FROM node:22-slim

RUN apt-get update && apt-get install -y \
    python3 \
    python3-pip \
    ffmpeg \
    curl \
    git \
    && pip3 install --no-cache-dir --break-system-packages -U yt-dlp bgutil-ytdlp-pot-provider \
    && apt-get clean && rm -rf /var/lib/apt/lists/*

WORKDIR /app
RUN git clone --depth 1 https://github.com/Brainicism/bgutil-ytdlp-pot-provider.git /app/pot \
    && cd /app/pot/server && npm ci && npx tsc

COPY server.js .

EXPOSE 10000
CMD ["sh", "-c", "node /app/pot/server/build/main.js & sleep 2 && node server.js"]
