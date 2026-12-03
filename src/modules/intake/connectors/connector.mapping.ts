// Pure mapping helpers (no runtime imports) so they can be unit-tested in isolation.
import type { NormalizedIntakeItem } from './connector.types';

type PriorityValue = 'LOW' | 'MEDIUM' | 'HIGH' | 'URGENT';

/** Reads a value from an object using a dot path such as "reporter.email" or "labels[0].name". */
export function getPath(obj: any, path?: string | null): any {
  if (!path) return undefined;
  const parts = path.replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean);
  let cur: any = obj;
  for (const p of parts) {
    if (cur === null || cur === undefined) return undefined;
    cur = cur[p];
  }
  return cur;
}

function lowerKeys(map: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(map).map(([k, v]) => [k.toLowerCase(), v]));
}

export function coercePriority(value: unknown, valueMap?: Record<string, string>): PriorityValue {
  const text = String(value ?? '').trim().toLowerCase();
  const lowered = valueMap ? lowerKeys(valueMap) : {};
  const p = String(text in lowered ? lowered[text] : text).toLowerCase();
  if (['urgent', 'highest', 'critical', 'blocker', 'p0', 'p1', '1'].includes(p)) return 'URGENT';
  if (['high', 'major', 'p2', '2'].includes(p)) return 'HIGH';
  if (['low', 'lowest', 'minor', 'trivial', 'p4', 'p5', '4', '5'].includes(p)) return 'LOW';
  return 'MEDIUM';
}

export function coerceItemType(value: unknown, valueMap?: Record<string, string>, fallback = 'TASK'): string {
  const text = String(value ?? '').trim().toLowerCase();
  if (!text) return fallback;
  const lowered = valueMap ? lowerKeys(valueMap) : {};
  const mapped = text in lowered ? lowered[text] : text;
  const t = String(mapped).toLowerCase();
  if (['bug', 'defect', 'error', 'issue', 'incident'].some((k) => t.includes(k))) return 'BUG';
  if (['feedback', 'suggestion', 'feature request', 'improvement', 'idea'].some((k) => t.includes(k))) return 'FEEDBACK';
  if (t.includes('story')) return 'STORY';
  if (t.includes('task') || t.includes('todo')) return 'TASK';
  return ['BUG', 'FEEDBACK', 'STORY', 'TASK', 'OTHER'].includes(String(mapped).toUpperCase())
    ? String(mapped).toUpperCase()
    : fallback;
}

export function toDateOrNull(value: unknown): Date | null {
  if (!value) return null;
  const d = new Date(value as any);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Plain text from Atlassian Document Format or a string. */
export function extractPlainText(desc: any): string | null {
  if (!desc) return null;
  if (typeof desc === 'string') return desc;
  try {
    const texts: string[] = [];
    const walk = (node: any) => {
      if (!node || typeof node !== 'object') return;
      if (typeof node.text === 'string') texts.push(node.text);
      if (Array.isArray(node.content)) node.content.forEach(walk);
    };
    walk(desc);
    return texts.join(' ').trim() || null;
  } catch {
    return null;
  }
}

export interface FieldMapping {
  externalId?: string;
  externalKey?: string;
  externalUrl?: string;
  title?: string;
  description?: string;
  itemType?: string;
  priority?: string;
  status?: string;
  reporterName?: string;
  reporterEmail?: string;
  labels?: string;
  attachments?: string; // path to an array of urls or { name, url }
  createdAt?: string;
  updatedAt?: string;
  valueMaps?: { priority?: Record<string, string>; itemType?: Record<string, string> };
  defaultItemType?: string;
}

function optionalString(value: unknown): string | null {
  return value === undefined || value === null || value === '' ? null : String(value);
}

/**
 * Maps any JSON object into a NormalizedIntakeItem using dot-path field mapping.
 * Returns null when the object has no usable id or title (so malformed rows are skipped, not stored).
 */
export function applyFieldMapping(raw: any, mapping: FieldMapping): NormalizedIntakeItem | null {
  const idValue = getPath(raw, mapping.externalId || 'id');
  const title = getPath(raw, mapping.title || 'title');
  if (idValue === undefined || idValue === null || idValue === '' || !title) return null;

  const labelsRaw = getPath(raw, mapping.labels);
  const labels = Array.isArray(labelsRaw)
    ? labelsRaw.map((l: any) => (typeof l === 'string' ? l : l?.name)).filter(Boolean).map(String)
    : typeof labelsRaw === 'string' && labelsRaw
      ? labelsRaw.split(',').map((s) => s.trim()).filter(Boolean)
      : [];

  const attRaw = getPath(raw, mapping.attachments);
  const attachments = Array.isArray(attRaw)
    ? attRaw
        .map((a: any, i: number) =>
          typeof a === 'string'
            ? { name: `attachment-${i + 1}`, url: a }
            : { name: String(a?.name || `attachment-${i + 1}`), url: String(a?.url || '') }
        )
        .filter((a: { url: string }) => a.url)
    : [];

  const email = optionalString(getPath(raw, mapping.reporterEmail));

  return {
    externalId: String(idValue),
    externalKey: optionalString(getPath(raw, mapping.externalKey)),
    externalUrl: optionalString(getPath(raw, mapping.externalUrl)),
    title: String(title).slice(0, 500),
    description: extractPlainText(getPath(raw, mapping.description)),
    itemType: coerceItemType(getPath(raw, mapping.itemType), mapping.valueMaps?.itemType, mapping.defaultItemType || 'TASK'),
    priority: coercePriority(getPath(raw, mapping.priority), mapping.valueMaps?.priority),
    rawStatus: optionalString(getPath(raw, mapping.status)),
    reporterName: optionalString(getPath(raw, mapping.reporterName)),
    reporterEmail: email ? email.toLowerCase() : null,
    labels,
    attachments,
    sourceCreatedAt: toDateOrNull(getPath(raw, mapping.createdAt)),
    sourceUpdatedAt: toDateOrNull(getPath(raw, mapping.updatedAt)),
    raw,
  };
}
