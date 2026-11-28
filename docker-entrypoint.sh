#!/bin/sh
set -e

if [ -d "./prisma/migrations" ] && [ "$(ls -A ./prisma/migrations 2>/dev/null)" ]; then
  echo "Running Prisma migrations..."
  ./node_modules/.bin/prisma migrate deploy
else
  echo "No prisma/migrations directory found; syncing schema with prisma db push..."
  ./node_modules/.bin/prisma db push --skip-generate
fi

echo "Running database seed check..."
node dist-prisma/seed.js

exec "$@"
