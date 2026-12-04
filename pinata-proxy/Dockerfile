# Build stage: all dependencies, compile with the local Nest CLI (devDependency).
FROM node:22-alpine AS build
WORKDIR /app
COPY ["package.json", "package-lock.json", "./"]
RUN npm ci
COPY ["tsconfig.json", "tsconfig.build.json", "nest-cli.json", "./"]
COPY ./src ./src/
RUN npm run build

# Runtime stage: production dependencies only, unprivileged user.
FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY ["package.json", "package-lock.json", "./"]
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
USER node

# TRUST_PROXY_HOPS and TURNSTILE_SECRET must be provided at run time (see .env.example); the
# service refuses to start in production without them (ALLOW_UPLOADS_WITHOUT_TURNSTILE=true is the
# explicit opt-out for Turnstile).
CMD [ "node", "dist/main.js" ]
