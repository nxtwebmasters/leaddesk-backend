#!/bin/sh
set -e

# prisma/schema.prisma is the source of truth. The checked-in migrations are additive
# patches and cannot create a fresh database, so always sync the current schema.
echo "Syncing database schema with prisma db push..."
# Unique-constraint reshapes (calendar connections, inbox idempotency) require accepting Prisma data-loss warnings.
./node_modules/.bin/prisma db push --skip-generate --accept-data-loss

echo "Running database seed check..."
node dist-prisma/seed.js

exec "$@"
