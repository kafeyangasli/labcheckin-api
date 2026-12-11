FROM node:24-bookworm-slim AS build
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --include=dev --no-audit --no-fund

COPY tsconfig.json ./
COPY src ./src
RUN npm run build \
    && npm prune --omit=dev --no-audit --no-fund

FROM node:24-bookworm-slim AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    HOST=127.0.0.1 \
    PORT=3000

COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY public/payment-return.html ./public/payment-return.html
COPY public/api-docs.html ./public/api-docs.html
COPY public/postman.json ./public/postman.json
COPY public/labcheckin-logo.png ./public/labcheckin-logo.png

USER node
CMD ["node", "dist/index.js"]
