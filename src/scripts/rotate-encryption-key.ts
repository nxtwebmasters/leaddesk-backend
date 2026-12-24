// ai_generated_code: Re-encrypt stored secrets with the current ENCRYPTION_MASTER_KEY.
// Set PREVIOUS_ENCRYPTION_MASTER_KEY to the old key, and PREVIOUS_JWT_ACCESS_SECRET when that secret changes too.
// Stop the backend and take a backup first.
// Run: node dist/scripts/rotate-encryption-key.js [--skip-unreadable]
import { prisma } from '../common/prisma';
import { rotateStoredSecrets } from '../common/secret-rotation';

async function main() {
  const previousKeys = [process.env.PREVIOUS_ENCRYPTION_MASTER_KEY, process.env.PREVIOUS_JWT_ACCESS_SECRET].filter(
    (key): key is string => Boolean(key)
  );
  const skipUnreadable = process.argv.includes('--skip-unreadable');
  const { rotated, unreadable } = await rotateStoredSecrets(previousKeys, skipUnreadable);

  for (const entry of unreadable) console.log(`Cannot decrypt ${entry}`);
  if (unreadable.length && !skipUnreadable) {
    console.error(
      'Nothing was changed. Check the previous keys, or add --skip-unreadable and enter these secrets again in the app.'
    );
    process.exitCode = 1;
    return;
  }
  for (const [field, count] of Object.entries(rotated)) console.log(`Re-encrypted ${count} x ${field}`);
  console.log('Encryption key rotation completed.');
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
