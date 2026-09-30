FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json pnpm-lock.yaml ./
RUN npm install --global pnpm@11.19.0 --ignore-scripts \
    && pnpm install --prod --frozen-lockfile --ignore-scripts \
    && pnpm store prune \
    && npm cache clean --force
COPY src ./src
COPY config.json ./config.json
RUN mkdir -p /app/data && chown -R node:node /app
USER node
ENTRYPOINT ["node", "src/main.js"]
