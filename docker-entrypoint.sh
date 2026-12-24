#!/bin/sh
set -e

# ai_generated_code: versioned migrations only. This never drops columns or tables implicitly.
echo "Applying database migrations..."
if ! ./node_modules/.bin/prisma migrate deploy; then
  echo "ERROR: database migrations failed; the API was not started and no schema was force-synced." >&2
  echo "If this database was created by a release before 1.0.0 (error P3005), take a backup and run the" >&2
  echo "one-time baseline step: ./baseline-existing-db.sh (see the deployment README, 'Upgrading to 1.0.0')." >&2
  exit 1
fi

echo "Running database seed check..."
node dist-prisma/seed.js

exec "$@"
