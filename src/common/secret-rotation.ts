import { Prisma } from '@prisma/client';
import { prisma } from './prisma';
import { encryptSensitiveValue, reencryptWithCurrentKey } from './crypto';

// ai_generated_code: stored secrets whose column name does not end in "Encrypted"
const OTHER_SECRET_FIELDS: Record<string, string[]> = { Integration: ['apiKey', 'webhookSecret'] };

export interface RotationResult {
  rotated: Record<string, number>;
  unreadable: string[];
}

// ai_generated_code: Move every stored secret to the current ENCRYPTION_MASTER_KEY. Nothing is saved when a secret cannot
// be read, unless skipUnreadable is set; those secrets stay as they are and must be entered again.
export async function rotateStoredSecrets(previousKeys: string[], skipUnreadable = false): Promise<RotationResult> {
  const result: RotationResult = { rotated: {}, unreadable: [] };
  const updates: Array<{ model: string; id: string; data: Record<string, string> }> = [];
  const delegate = (client: unknown, model: string) =>
    (client as Record<string, any>)[model.charAt(0).toLowerCase() + model.slice(1)];

  for (const model of Prisma.dmmf.datamodel.models) {
    const fields = model.fields
      .filter((f) => f.type === 'String' && !f.isList)
      .map((f) => f.name)
      .filter((name) => name.endsWith('Encrypted') || OTHER_SECRET_FIELDS[model.name]?.includes(name));
    if (!fields.length) continue;

    const rows = await delegate(prisma, model.name).findMany({
      select: { id: true, ...Object.fromEntries(fields.map((f) => [f, true])) },
    });
    for (const row of rows) {
      const data: Record<string, string> = {};
      for (const field of fields) {
        const value: string | null = row[field];
        if (!value) continue;
        // Integration secrets saved before encryption was added are plain text
        const isPlainText =
          OTHER_SECRET_FIELDS[model.name]?.includes(field) && !value.startsWith('v1:') && value.split(':').length !== 3;
        try {
          const next = isPlainText ? encryptSensitiveValue(value) : reencryptWithCurrentKey(value, previousKeys);
          if (next === null) continue;
          data[field] = next;
          const label = `${model.name}.${field}`;
          result.rotated[label] = (result.rotated[label] || 0) + 1;
        } catch {
          result.unreadable.push(`${model.name}.${field} ${row.id}`);
        }
      }
      if (Object.keys(data).length) updates.push({ model: model.name, id: row.id, data });
    }
  }

  if (result.unreadable.length && !skipUnreadable) return { rotated: {}, unreadable: result.unreadable };
  await prisma.$transaction(
    async (tx) => {
      for (const { model, id, data } of updates) await delegate(tx, model).update({ where: { id }, data });
    },
    { timeout: 10 * 60 * 1000 }
  );
  return result;
}
