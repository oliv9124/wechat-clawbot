FROM node:22-bookworm-slim AS base

RUN groupmod -n clawbot node \
    && usermod -l clawbot -d /home/clawbot -m node \
    && apt-get update \
    && apt-get install -y --no-install-recommends \
      ca-certificates \
      ffmpeg \
      git \
      python3 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

RUN mkdir -p \
      /app/bots/starter-bot \
      /home/clawbot/.local/bin \
      /var/lib/clawbot/auth \
      /var/lib/clawbot/home \
    && chown -R clawbot:clawbot /app /home/clawbot /var/lib/clawbot

COPY --chown=clawbot:clawbot core/package*.json /app/core/
RUN cd /app/core \
    && if [ -f package-lock.json ]; then \
         npm ci --omit=dev --no-audit --no-fund; \
       else \
         npm install --omit=dev --no-audit --no-fund --no-package-lock; \
       fi \
    && npm cache clean --force \
    && chown -R clawbot:clawbot /app/core /home/clawbot

COPY --chown=clawbot:clawbot package.json AGENTS.md LICENSE /app/
COPY --chown=clawbot:clawbot bin/ /app/bin/
COPY --chown=clawbot:clawbot core/ /app/core/
COPY --chown=clawbot:clawbot scripts/ /app/scripts/
COPY --chown=clawbot:clawbot deploy/ /app/deploy/
COPY --chown=clawbot:clawbot skills-store/ /app/skills-store/
COPY --chown=clawbot:clawbot bots/README.md /app/bots/README.md
COPY --chown=clawbot:clawbot \
  bots/starter-bot/*.example.* \
  bots/starter-bot/ecosystem.config.cjs \
  bots/starter-bot/start.sh \
  /app/bots/starter-bot/

RUN chmod 0755 /app/bin/clawbot.js /app/scripts/docker-entrypoint.sh /app/bots/starter-bot/start.sh \
    && ln -sf /app/bin/clawbot.js /usr/local/bin/clawbot

FROM base AS test
COPY --chown=clawbot:clawbot Dockerfile docker-compose.yml .dockerignore /app/
COPY --chown=clawbot:clawbot test/ /app/test/
COPY --chown=clawbot:clawbot .github/ /app/.github/
USER clawbot
ENV HOME=/home/clawbot \
    PATH=/app/bin:/home/clawbot/.local/bin:/usr/local/bin:/usr/bin:/bin
RUN npm run check && npm test

FROM base AS production
ENV NODE_ENV=production \
    CLAWBOT_CONTAINER=1 \
    BOT_NAME=starter-bot \
    HOME=/home/clawbot \
    CLAWBOT_ROOT_HOME=/home/clawbot \
    PATH=/app/bin:/home/clawbot/.local/bin:/usr/local/bin:/usr/bin:/bin
USER clawbot
WORKDIR /app
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "const fs=require('fs');const cfg=JSON.parse(fs.readFileSync('/app/bots/'+(process.env.BOT_NAME||'starter-bot')+'/config.json','utf8'));fetch('http://127.0.0.1:'+(cfg.port||18888)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/app/scripts/docker-entrypoint.sh"]
