import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { Integration } from '@prisma/client';
import { prisma } from '../../common/prisma';
import { env } from '../../config/env';
import { getSourceConnector } from './connectors';
import { assertSafeUrl, buildConnectorContext, connectorFetch } from './connectors/connector.utils';

const MAX_BYTES = 25 * 1024 * 1024; // 25 MB cap per stored attachment

interface StoredAttachment {
  name: string;
  url: string;
}

export interface CachedAttachmentResult {
  filePath: string;
  name: string;
  contentType: string;
  sizeBytes: number;
}

function baseDir(): string {
  return path.resolve(process.cwd(), env.STORAGE_LOCAL_PATH, 'intake');
}

function guessContentType(name: string): string {
  const ext = path.extname(name).toLowerCase();
  const map: Record<string, string> = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.svg': 'image/svg+xml',
    '.pdf': 'application/pdf',
    '.txt': 'text/plain; charset=utf-8',
    '.log': 'text/plain; charset=utf-8',
    '.json': 'application/json',
    '.csv': 'text/csv',
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
  };
  return map[ext] || 'application/octet-stream';
}

function cachePaths(orgId: string, itemId: string, att: StoredAttachment) {
  const dir = path.resolve(baseDir(), orgId, itemId);
  const hash = crypto.createHash('sha256').update(att.url).digest('hex').slice(0, 24);
  const ext = path.extname(att.name || '').replace(/[^a-zA-Z0-9.]/g, '').slice(0, 12);
  const filePath = path.resolve(dir, `${hash}${ext}`);
  const metaPath = `${filePath}.meta.json`;
  const root = baseDir();
  if (!filePath.startsWith(root)) throw new Error('Invalid attachment path');
  return { dir, filePath, metaPath };
}

async function readIfCached(orgId: string, itemId: string, att: StoredAttachment): Promise<CachedAttachmentResult | null> {
  const { filePath, metaPath } = cachePaths(orgId, itemId, att);
  if (!fs.existsSync(filePath)) return null;
  const stat = await fs.promises.stat(filePath);
  let meta: { name?: string; contentType?: string } = {};
  try {
    meta = JSON.parse(await fs.promises.readFile(metaPath, 'utf8'));
  } catch {
    // fallback to guessed type
  }
  return {
    filePath,
    name: meta.name || att.name || 'attachment',
    contentType: meta.contentType || guessContentType(att.name || ''),
    sizeBytes: stat.size,
  };
}

async function downloadAndStore(
  integration: Integration,
  orgId: string,
  itemId: string,
  att: StoredAttachment
): Promise<CachedAttachmentResult> {
  const existing = await readIfCached(orgId, itemId, att);
  if (existing) return existing;

  const parsed = await assertSafeUrl(att.url);
  const connector = getSourceConnector(integration.provider);
  const ctx = buildConnectorContext(integration);
  let headers: Record<string, string> = {};
  try {
    headers = connector?.attachmentHeaders ? connector.attachmentHeaders(ctx, parsed.toString()) : {};
  } catch {
    headers = {};
  }

  // Jira Cloud and GitHub redirect to a file server; safeFetch checks each hop and drops the credentials
  const res = await connectorFetch(parsed.toString(), { headers }, 30_000);
  if (!res.ok) throw new Error(`Failed to fetch attachment from source (HTTP ${res.status})`);

  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_BYTES) {
    throw new Error(`Attachment exceeds the ${Math.round(MAX_BYTES / (1024 * 1024))} MB limit.`);
  }

  const { dir, filePath, metaPath } = cachePaths(orgId, itemId, att);
  await fs.promises.mkdir(dir, { recursive: true });
  await fs.promises.writeFile(filePath, buf);

  const rawCt = res.headers.get('content-type')?.split(';')[0]?.trim();
  const contentType = rawCt && rawCt !== 'application/octet-stream' ? rawCt : guessContentType(att.name || '');
  const name = att.name || 'attachment';
  await fs.promises.writeFile(metaPath, JSON.stringify({ name, contentType, sizeBytes: buf.length }));

  return { filePath, name, contentType, sizeBytes: buf.length };
}

export class IntakeAttachmentsService {
  /** Best-effort background caching during sync so attachments are stored locally in Nxt Work Suite. */
  public static async cacheItemAttachments(
    integration: Integration,
    itemId: string,
    attachments: StoredAttachment[]
  ): Promise<void> {
    if (!attachments.length) return;
    for (const att of attachments.slice(0, 20)) {
      if (!att?.url) continue;
      await downloadAndStore(integration, integration.orgId, itemId, att).catch(() => undefined);
    }
  }

  /** Returns a locally stored attachment for an intake item, downloading and caching it on first access if needed. */
  public static async getOrFetchAttachment(
    orgId: string,
    itemId: string,
    index: number
  ): Promise<CachedAttachmentResult> {
    if (!Number.isInteger(index) || index < 0) throw new Error('Invalid attachment index');
    const item = await prisma.intakeItem.findFirst({
      where: { id: itemId, orgId },
      include: { integration: true },
    });
    if (!item) throw new Error('Intake item not found');

    const attachments = ((item.attachments as unknown as StoredAttachment[] | null) || []) as StoredAttachment[];
    const att = attachments[index];
    if (!att?.url) throw new Error('Attachment not found');

    return downloadAndStore(item.integration, orgId, item.id, att);
  }
}
