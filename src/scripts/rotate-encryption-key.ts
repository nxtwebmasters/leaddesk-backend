// ai_generated_code: Re-encrypt stored secrets from legacy ciphertext onto ENCRYPTION_MASTER_KEY v1 envelopes
import { prisma } from '../common/prisma';
import { decryptSensitiveValue, encryptSensitiveValue, reencryptIfLegacy } from '../common/crypto';

async function rotateField(label: string, value: string | null | undefined): Promise<string | null> {
  if (!value) return null;
  const rotated = reencryptIfLegacy(value);
  if (rotated.updated) {
    console.log(`Rotated ${label}`);
    return rotated.value;
  }
  try {
    decryptSensitiveValue(value);
    return value.startsWith('v1:') ? value : encryptSensitiveValue(decryptSensitiveValue(value));
  } catch {
    return value;
  }
}

async function main() {
  const users = await prisma.user.findMany({
    select: { id: true, mfaSecretEncrypted: true, mfaPendingSecretEncrypted: true },
  });
  for (const user of users) {
    await prisma.user.update({
      where: { id: user.id },
      data: {
        mfaSecretEncrypted: await rotateField(`user.mfa:${user.id}`, user.mfaSecretEncrypted),
        mfaPendingSecretEncrypted: await rotateField(`user.mfaPending:${user.id}`, user.mfaPendingSecretEncrypted),
      },
    });
  }

  const integrations = await prisma.integration.findMany({
    select: { id: true, apiKey: true, webhookSecret: true },
  });
  for (const row of integrations) {
    await prisma.integration.update({
      where: { id: row.id },
      data: {
        apiKey: await rotateField(`integration.apiKey:${row.id}`, row.apiKey),
        webhookSecret: row.webhookSecret,
      },
    });
  }

  const connections = await prisma.calendarConnection.findMany();
  for (const row of connections) {
    await prisma.calendarConnection.update({
      where: { id: row.id },
      data: {
        accessTokenEncrypted: (await rotateField(`calendar.access:${row.id}`, row.accessTokenEncrypted)) || row.accessTokenEncrypted,
        refreshTokenEncrypted: await rotateField(`calendar.refresh:${row.id}`, row.refreshTokenEncrypted),
      },
    });
  }

  console.log('Encryption key rotation completed.');
}

main()
  .catch((err) => {
    console.error(err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
