// Pure mapping helpers for OpsTool Tickets API (no imports so they can be unit tested).

export type MappedPriority = 'LOW' | 'MEDIUM' | 'HIGH' | 'URGENT';

export interface MappedOpsToolItem {
  externalId: string;
  externalKey: string | null;
  externalUrl: string | null;
  title: string;
  description: string | null;
  itemType: string;
  priority: MappedPriority;
  rawStatus: string | null;
  reporterName: string | null;
  reporterEmail: string | null;
  labels: string[];
  attachments: Array<{ name: string; url: string }>;
  sourceCreatedAt: Date | null;
  sourceUpdatedAt: Date | null;
  raw: unknown;
}

/** OpsTool type -> Nxt Work Suite itemType (aligns with Jira Bug / Story / Task). */
export function mapOpsToolType(type?: string | null): string {
  const v = String(type || '').trim().toLowerCase();
  if (v === 'bug') return 'BUG';
  if (v === 'change' || v === 'feature') return 'STORY';
  if (v === 'question') return 'TASK';
  return 'TASK';
}

/** OpsTool priority (P1-P4), falling back to severity when priority is absent. */
export function mapOpsToolPriority(priority?: string | null, severity?: string | null): MappedPriority {
  const p = String(priority || '').trim().toUpperCase();
  if (p === 'P1' || p === 'URGENT' || p === 'HIGHEST') return 'URGENT';
  if (p === 'P2' || p === 'HIGH') return 'HIGH';
  if (p === 'P3' || p === 'MEDIUM') return 'MEDIUM';
  if (p === 'P4' || p === 'LOW') return 'LOW';

  const s = String(severity || '').trim().toLowerCase();
  if (s === 'blocker' || s === 'critical') return 'URGENT';
  if (s === 'major' || s === 'high') return 'HIGH';
  if (s === 'minor' || s === 'medium') return 'MEDIUM';
  if (s === 'cosmetic' || s === 'trivial' || s === 'low') return 'LOW';
  return 'MEDIUM';
}

function cleanLabel(value: unknown): string {
  return String(value || '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[^A-Za-z0-9._-]/g, '');
}

/** Labels from client code, product name, ticket type and ref (Jira-safe, no spaces). */
export function buildOpsToolLabels(ticket: any): string[] {
  const raw = [
    ticket?.client?.code ?? (typeof ticket?.client === 'string' ? ticket.client : null),
    ticket?.product?.name ?? (typeof ticket?.product === 'string' ? ticket.product : null),
    ticket?.type,
    ticket?.ref,
  ];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const r of raw) {
    const label = cleanLabel(r);
    if (!label) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(label);
  }
  return out;
}

function nonEmpty(v: unknown): string {
  return typeof v === 'string' ? v.trim() : v != null ? String(v).trim() : '';
}

function formatRequirements(reqs: unknown): string {
  if (!reqs) return '';
  if (typeof reqs === 'string') return reqs.trim();
  if (!Array.isArray(reqs)) return '';
  const lines: string[] = [];
  for (const r of reqs) {
    if (typeof r === 'string') {
      const t = r.trim();
      if (t) lines.push(`- ${t}`);
    } else if (r && typeof r === 'object') {
      const level = nonEmpty((r as any).priority || (r as any).level || (r as any).moscow);
      const text = nonEmpty((r as any).text || (r as any).description || (r as any).title || (r as any).requirement);
      if (text) lines.push(level ? `- [${level}] ${text}` : `- ${text}`);
    }
  }
  return lines.join('\n');
}

function formatEnvironment(env: unknown): string {
  if (!env) return '';
  if (typeof env === 'string') return env.trim();
  if (typeof env === 'object') {
    const parts = Object.entries(env as Record<string, unknown>)
      .map(([k, v]) => {
        const val = nonEmpty(v);
        return val ? `- ${k}: ${val}` : '';
      })
      .filter(Boolean);
    return parts.join('\n');
  }
  return '';
}

function formatLinks(links: unknown): string {
  if (!Array.isArray(links) || !links.length) return '';
  const lines: string[] = [];
  for (const l of links) {
    if (!l || typeof l !== 'object') continue;
    const rel = nonEmpty((l as any).relation || (l as any).type || (l as any).kind || 'Related');
    const ref = nonEmpty((l as any).ref || (l as any).target_ref || (l as any).id);
    const title = nonEmpty((l as any).title);
    const url = nonEmpty((l as any).link || (l as any).url);
    const label = [ref, title].filter(Boolean).join(' — ');
    if (label || url) lines.push(`- ${rel}: ${label || url}${label && url ? ` (${url})` : ''}`);
  }
  return lines.join('\n');
}

function formatConversation(conv: unknown, maxEntries = 20): string {
  if (!Array.isArray(conv) || !conv.length) return '';
  const entries = conv.slice(-maxEntries);
  const lines: string[] = [];
  for (const c of entries) {
    if (!c || typeof c !== 'object') continue;
    const body = nonEmpty((c as any).body || (c as any).message || (c as any).text || (c as any).content || (c as any).summary);
    if (!body) continue;
    const author =
      nonEmpty((c as any).author?.name) ||
      nonEmpty((c as any).author?.email) ||
      (typeof (c as any).author === 'string' ? nonEmpty((c as any).author) : '') ||
      nonEmpty((c as any).user?.name) ||
      'Unknown';
    const when = nonEmpty((c as any).created_at || (c as any).at || (c as any).timestamp);
    const isInternal = Boolean((c as any).is_internal || (c as any).internal || (c as any).kind === 'internal_note');
    const tag = isInternal ? ' [Internal note]' : '';
    const header = when ? `${author}${tag} (${when}):` : `${author}${tag}:`;
    lines.push(`${header}\n${body}`);
  }
  return lines.join('\n\n');
}

/** Builds a structured plain-text/markdown description from OpsTool fields, environment, links and conversation. */
export function buildOpsToolDescription(ticket: any): string | null {
  const fields = (ticket?.fields && typeof ticket.fields === 'object' ? ticket.fields : {}) as Record<string, unknown>;
  const sections: string[] = [];
  const push = (heading: string, value: string) => {
    if (value) sections.push(heading ? `${heading}\n${value}` : value);
  };

  push('', nonEmpty(fields.description ?? ticket?.description));
  push('Steps to reproduce:', nonEmpty(fields.steps_to_reproduce ?? fields.stepsToReproduce));
  push('Error message:', nonEmpty(fields.error_message ?? fields.errorMessage));
  push('How it works now:', nonEmpty(fields.how_it_works_now ?? fields.current_behavior));
  push('How it should work:', nonEmpty(fields.how_it_should_work ?? fields.expected_behavior));
  push('Business reason:', nonEmpty(fields.business_reason ?? fields.businessReason));
  push('Audience:', nonEmpty(fields.audience));
  push('User story:', nonEmpty(fields.user_story ?? fields.userStory));
  push('Requirements:', formatRequirements(fields.requirements));
  push('Done when:', nonEmpty(fields.done_when ?? fields.doneWhen));
  push('Similar products:', nonEmpty(fields.similar_products ?? fields.similarProducts));
  push('Environment:', formatEnvironment(ticket?.environment));
  push('Related OpsTool tickets:', formatLinks(ticket?.links));
  push('Conversation:', formatConversation(ticket?.conversation));

  return sections.length ? sections.join('\n\n') : null;
}

/** Extracts attachments with their authenticated download URLs. */
export function extractOpsToolAttachments(ticket: any): Array<{ name: string; url: string }> {
  if (!Array.isArray(ticket?.attachments)) return [];
  const out: Array<{ name: string; url: string }> = [];
  for (const a of ticket.attachments) {
    if (!a || typeof a !== 'object') continue;
    const url = nonEmpty(a.download_url || a.url);
    if (!url) continue;
    const name = nonEmpty(a.name || a.filename || a.file_name || a.id) || 'attachment';
    out.push({ name, url });
  }
  return out;
}

function parseDate(v: unknown): Date | null {
  if (!v) return null;
  const d = new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Returns true when the ticket is assigned to at least one of the requested emails or names. */
export function matchesOpsToolAssignee(ticket: any, filter?: string | string[] | null): boolean {
  if (!filter) return true;
  const wanted = (Array.isArray(filter) ? filter : String(filter).split(','))
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (!wanted.length) return true;
  const assignees = Array.isArray(ticket?.assignees) ? ticket.assignees : [];
  if (!assignees.length) return false;
  return assignees.some((a: any) => {
    const email = nonEmpty(a?.email).toLowerCase();
    const name = nonEmpty(a?.name).toLowerCase();
    const raw = typeof a === 'string' ? a.trim().toLowerCase() : '';
    return wanted.some((w) => (email && (email === w || email.includes(w))) || (name && name.includes(w)) || (raw && raw.includes(w)));
  });
}

/** Maps a full OpsTool ticket payload to Nxt Work Suite's NormalizedIntakeItem shape. */
export function mapOpsToolTicket(ticket: any): MappedOpsToolItem | null {
  if (!ticket || typeof ticket !== 'object') return null;
  const externalId = nonEmpty(ticket.id ?? ticket.ref);
  const title = nonEmpty(ticket.title);
  if (!externalId || !title) return null;

  const reporter = ticket.reporter && typeof ticket.reporter === 'object' ? ticket.reporter : null;
  const reporterName = nonEmpty(reporter?.name) || (typeof ticket.reporter === 'string' ? nonEmpty(ticket.reporter) : '') || null;
  const reporterEmail = nonEmpty(reporter?.email) || null;

  return {
    externalId,
    externalKey: nonEmpty(ticket.ref) || null,
    externalUrl: nonEmpty(ticket.link) || null,
    title,
    description: buildOpsToolDescription(ticket),
    itemType: mapOpsToolType(ticket.type),
    priority: mapOpsToolPriority(ticket.priority, ticket.severity),
    rawStatus: nonEmpty(ticket.status_label || ticket.status) || null,
    reporterName,
    reporterEmail,
    labels: buildOpsToolLabels(ticket),
    attachments: extractOpsToolAttachments(ticket),
    sourceCreatedAt: parseDate(ticket.created_at),
    sourceUpdatedAt: parseDate(ticket.updated_at),
    raw: ticket,
  };
}
