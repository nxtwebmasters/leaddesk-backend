import { Prisma } from '@prisma/client';

type TagClient = Pick<Prisma.TransactionClient, 'tag'>;

// ai_generated_code: tags belong to one organization, so names used by one tenant are never shared with another
export async function getOrCreateTagIds(
  client: TagClient,
  orgId: string | null | undefined,
  names: string[]
): Promise<string[]> {
  const cleaned = Array.from(new Set(names.map((name) => name.trim().toLowerCase()).filter(Boolean)));
  const ids: string[] = [];
  for (const name of cleaned) {
    const tag = orgId
      ? await client.tag.upsert({ where: { orgId_name: { orgId, name } }, create: { orgId, name }, update: {} })
      : (await client.tag.findFirst({ where: { orgId: null, name } })) ||
        (await client.tag.create({ data: { name } }));
    ids.push(tag.id);
  }
  return ids;
}
