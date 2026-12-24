#!/bin/sh
# ai_generated_code: one-time step for databases created by `prisma db push` before release 1.0.0.
# It records the baseline migration as already applied. It does not change any table or row.
set -e

PRISMA=./node_modules/.bin/prisma
BASELINE=20261220_baseline

echo "Comparing the live schema with the 1.0.0 baseline..."
set +e
$PRISMA migrate diff --from-url "$DATABASE_URL" --to-schema-datamodel prisma/baseline/schema.prisma --exit-code
DIFF_STATUS=$?
set -e

if [ "$DIFF_STATUS" -eq 2 ]; then
  if [ "${BASELINE_ACCEPT_DRIFT:-false}" != "true" ]; then
    echo "ERROR: the live schema differs from the baseline (see above). Nothing was changed." >&2
    echo "Review the differences, then re-run with BASELINE_ACCEPT_DRIFT=true if they are expected." >&2
    exit 1
  fi
  echo "Continuing with the differences above because BASELINE_ACCEPT_DRIFT=true."
elif [ "$DIFF_STATUS" -ne 0 ]; then
  echo "ERROR: the schema comparison could not run. Nothing was changed." >&2
  exit 1
fi

$PRISMA migrate resolve --applied "$BASELINE"
echo "Baseline recorded. Start the backend normally to apply the remaining migrations."
