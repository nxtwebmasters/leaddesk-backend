# Build stage
FROM node:22-alpine AS builder

# Install OpenSSL and libc compatibility for Prisma
RUN apk add --no-cache openssl libc6-compat

WORKDIR /app

COPY package*.json ./
COPY prisma ./prisma/

RUN npm ci

COPY . .

RUN npx prisma generate
RUN npm run build
RUN npx tsc prisma/seed.ts prisma/backfill-tenants.ts prisma/backfill-ai-provider-defaults.ts prisma/backfill-pr-followup-links.ts --ignoreConfig --outDir dist-prisma --module CommonJS --target ES2022 --moduleResolution bundler --esModuleInterop --skipLibCheck --strict

# Production stage
FROM node:22-alpine AS runner

# Install OpenSSL runtime for Prisma query engine in Alpine
RUN apk add --no-cache openssl libc6-compat

WORKDIR /app

ENV NODE_ENV=production

COPY package*.json ./
RUN npm ci --only=production && npm install --no-save prisma@5.22.0

COPY --from=builder /app/node_modules/.prisma ./node_modules/.prisma
COPY --from=builder /app/node_modules/@prisma ./node_modules/@prisma
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/dist-prisma ./dist-prisma
COPY --from=builder /app/prisma ./prisma
COPY docker-entrypoint.sh baseline-existing-db.sh ./

RUN sed -i 's/\r$//' ./docker-entrypoint.sh ./baseline-existing-db.sh && chmod +x ./docker-entrypoint.sh ./baseline-existing-db.sh

EXPOSE 4000

ENTRYPOINT ["./docker-entrypoint.sh"]
CMD ["node", "dist/server.js"]
