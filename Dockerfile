FROM postgrest/postgrest:v16.2 AS postgrest
FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build && npm prune --omit=dev
FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
COPY --from=postgrest /bin/postgrest /bin/postgrest
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY server ./server
COPY package.json ./
EXPOSE 8080
CMD ["node", "server/index.mjs"]
