// Pure create-screen field handling for Jira (no imports so it can be unit tested).
// Normalizes Cloud / Data Center createmeta responses and builds typed field values.

export type JiraFlavor = 'CLOUD' | 'DATA_CENTER';

export type FieldKind =
  | 'text'
  | 'textarea'
  | 'number'
  | 'date'
  | 'datetime'
  | 'option'
  | 'multioption'
  | 'cascade'
  | 'user'
  | 'multiuser'
  | 'component'
  | 'version'
  | 'priority'
  | 'parent'
  | 'epicLink'
  | 'labels'
  | 'unsupported';

export interface FieldOption {
  id: string;
  name: string;
  children?: FieldOption[];
}

export interface FieldDescriptor {
  id: string;
  name: string;
  required: boolean;
  kind: FieldKind;
  multiple: boolean;
  supported: boolean;
  hasDefault: boolean;
  options: FieldOption[];
  hint?: string;
}

/** Fields the wizard already controls through its own steps or the item itself. */
export const MANAGED_FIELDS = new Set(['summary', 'description', 'project', 'issuetype', 'labels', 'attachment', 'issuelinks', 'subtasks']);

const SPRINT_CUSTOM = 'com.pyxis.greenhopper.jira:gh-sprint';
const EPIC_LINK_CUSTOM = 'com.pyxis.greenhopper.jira:gh-epic-link';

function optionOf(v: any): FieldOption | null {
  if (!v) return null;
  const id = v.id ?? v.key ?? v.value ?? v.name;
  const name = v.name ?? v.value ?? v.key ?? v.id;
  if (id === undefined || name === undefined) return null;
  const children = Array.isArray(v.children) ? v.children.map(optionOf).filter(Boolean) : undefined;
  return { id: String(id), name: String(name), ...(children?.length ? { children: children as FieldOption[] } : {}) };
}

/** Accepts every createmeta shape: values[] / fields[] (new endpoints) or fields{} (legacy expand=). */
export function extractMetaFields(raw: any): any[] {
  if (!raw) return [];
  const list = Array.isArray(raw.values) ? raw.values : Array.isArray(raw.fields) ? raw.fields : null;
  if (list) return list.map((f: any) => ({ ...f, fieldId: f.fieldId ?? f.key }));
  const legacy =
    raw.fields && typeof raw.fields === 'object'
      ? raw.fields
      : raw.projects?.[0]?.issuetypes?.[0]?.fields && typeof raw.projects[0].issuetypes[0].fields === 'object'
        ? raw.projects[0].issuetypes[0].fields
        : null;
  if (!legacy) return [];
  return Object.entries(legacy).map(([key, f]: [string, any]) => ({ ...f, fieldId: f.fieldId ?? f.key ?? key }));
}

function classify(fieldId: string, schema: any, hasOptions: boolean): { kind: FieldKind; multiple: boolean } {
  const type = schema?.type as string | undefined;
  const items = schema?.items as string | undefined;
  const custom = (schema?.custom as string | undefined) || '';
  const system = schema?.system as string | undefined;

  if (fieldId === 'priority' || type === 'priority') return { kind: 'priority', multiple: false };
  if (fieldId === 'parent') return { kind: 'parent', multiple: false };
  if (custom === EPIC_LINK_CUSTOM) return { kind: 'epicLink', multiple: false };
  if (type === 'array' && items === 'component') return { kind: 'component', multiple: true };
  if (type === 'array' && items === 'version') return { kind: 'version', multiple: true };
  if (type === 'version') return { kind: 'version', multiple: false };
  if (type === 'user') return { kind: 'user', multiple: false };
  if (type === 'array' && items === 'user') return { kind: 'multiuser', multiple: true };
  if (type === 'option-with-child') return { kind: 'cascade', multiple: false };
  if (type === 'option' || type === 'resolution' || system === 'security' || type === 'securitylevel') {
    return { kind: 'option', multiple: false };
  }
  if (type === 'array' && items === 'option') return { kind: 'multioption', multiple: true };
  if (type === 'array' && items === 'string') return { kind: 'labels', multiple: true };
  if (type === 'number') return { kind: 'number', multiple: false };
  if (type === 'date') return { kind: 'date', multiple: false };
  if (type === 'datetime') return { kind: 'datetime', multiple: false };
  if (type === 'string') {
    const multiline = custom.endsWith(':textarea') || fieldId === 'environment';
    return { kind: multiline ? 'textarea' : 'text', multiple: false };
  }
  // Selects without schema info but with allowed values behave like options
  if (hasOptions && !type) return { kind: 'option', multiple: false };
  return { kind: 'unsupported', multiple: false };
}

/** Normalizes raw createmeta (or transition) fields into descriptors the wizard can render. */
export function normalizeCreateMeta(raw: any): FieldDescriptor[] {
  const out: FieldDescriptor[] = [];
  for (const f of extractMetaFields(raw)) {
    const id = String(f.fieldId || '');
    if (!id || MANAGED_FIELDS.has(id)) continue;
    const custom = (f.schema?.custom as string | undefined) || '';
    if (custom === SPRINT_CUSTOM) continue; // handled by the Sprint step
    if (Array.isArray(f.operations) && f.operations.length && !f.operations.includes('set')) continue;

    const options = (Array.isArray(f.allowedValues) ? f.allowedValues : []).map(optionOf).filter(Boolean) as FieldOption[];
    const { kind, multiple } = classify(id, f.schema, options.length > 0);
    const supported = kind !== 'unsupported';
    out.push({
      id,
      name: String(f.name || id),
      required: !!f.required,
      kind,
      multiple,
      supported,
      hasDefault: !!f.hasDefaultValue,
      options,
      ...(supported ? {} : { hint: 'This field type cannot be set from Nxt Work Suite. Complete it in Jira.' }),
    });
  }
  // Required fields first, then alphabetical
  return out.sort((a, b) => Number(b.required) - Number(a.required) || a.name.localeCompare(b.name));
}

function isEmpty(v: unknown): boolean {
  return v === undefined || v === null || (typeof v === 'string' && v.trim() === '') || (Array.isArray(v) && v.length === 0);
}

function byIdOrName(desc: FieldDescriptor, raw: unknown): { id?: string; name?: string } {
  const text = String(raw);
  const hit = desc.options.find((o) => o.id === text) || desc.options.find((o) => o.name.toLowerCase() === text.toLowerCase());
  return hit ? { id: hit.id } : { name: text };
}

function toDateOnly(v: unknown): string | null {
  const s = String(v).trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
}

/**
 * Builds the value Jira expects for a field, or undefined when the input is empty / unusable
 * (the caller then leaves the field out). `toRichText` and `toDateTime` are injected so this
 * module stays dependency free.
 */
export function buildFieldValue(
  desc: FieldDescriptor,
  input: unknown,
  ctx: { flavor: JiraFlavor; toRichText: (text: string) => unknown; toDateTime: (iso: string) => string | null }
): unknown {
  if (!desc.supported || isEmpty(input)) return undefined;
  const list = () => (Array.isArray(input) ? input : [input]).filter((v) => !isEmpty(v));

  switch (desc.kind) {
    case 'text':
      return String(input).trim();
    case 'textarea':
      return ctx.toRichText(String(input));
    case 'number': {
      const n = Number(input);
      return Number.isFinite(n) ? n : undefined;
    }
    case 'date':
      return toDateOnly(input) ?? undefined;
    case 'datetime':
      return ctx.toDateTime(String(input)) ?? undefined;
    case 'option':
      return byIdOrName(desc, Array.isArray(input) ? input[0] : input);
    case 'multioption':
    case 'component':
    case 'version': {
      const values = list().map((v) => byIdOrName(desc, v));
      // A single version picker takes one value, not a list
      if (desc.kind === 'version' && !desc.multiple) return values[0];
      return values.length ? values : undefined;
    }
    case 'priority':
      return byIdOrName(desc, input);
    case 'cascade': {
      const v = input as { parent?: string; child?: string } | string;
      const parentId = typeof v === 'string' ? v : v?.parent;
      if (!parentId) return undefined;
      const parentOpt = desc.options.find((o) => o.id === String(parentId) || o.name === String(parentId));
      const base: Record<string, unknown> = { id: parentOpt?.id ?? String(parentId) };
      const childId = typeof v === 'object' ? v?.child : undefined;
      if (childId) {
        const child = parentOpt?.children?.find((c) => c.id === String(childId) || c.name === String(childId));
        base.child = { id: child?.id ?? String(childId) };
      }
      return base;
    }
    case 'user':
      return ctx.flavor === 'CLOUD' ? { accountId: String(input) } : { name: String(input) };
    case 'multiuser': {
      const users = list().map((u) => (ctx.flavor === 'CLOUD' ? { accountId: String(u) } : { name: String(u) }));
      return users.length ? users : undefined;
    }
    case 'parent':
      return { key: String(input).trim().toUpperCase() };
    case 'epicLink':
      return String(input).trim().toUpperCase();
    case 'labels': {
      const labels = list().map((l) => String(l).trim().replace(/\s+/g, '-')).filter(Boolean);
      return labels.length ? labels : undefined;
    }
    default:
      return undefined;
  }
}

/** Required, supported fields (without a Jira default) that the lead has not filled. */
export function missingRequiredFields(descs: FieldDescriptor[], values: Record<string, unknown>): FieldDescriptor[] {
  return descs.filter((d) => d.required && d.supported && !d.hasDefault && isEmpty(values[d.id]));
}

/** Required fields Nxt Work Suite cannot set at all; Jira may reject the create until they are completed there. */
export function unsupportedRequiredFields(descs: FieldDescriptor[]): FieldDescriptor[] {
  return descs.filter((d) => d.required && !d.supported && !d.hasDefault);
}
