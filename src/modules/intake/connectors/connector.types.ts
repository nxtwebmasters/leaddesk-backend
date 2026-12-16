import { Integration, Priority } from '@prisma/client';

/**
 * Normalized work item. Every source tool maps into this shape and every target tool
 * consumes it, so adding a new tool only means adding one adapter.
 */
export interface NormalizedIntakeItem {
  externalId: string;
  externalKey?: string | null;
  externalUrl?: string | null;
  title: string;
  description?: string | null;
  itemType?: string; // BUG | FEEDBACK | TASK | STORY | OTHER
  priority?: Priority;
  rawStatus?: string | null;
  reporterName?: string | null;
  reporterEmail?: string | null;
  labels?: string[];
  attachments?: Array<{ name: string; url: string }>;
  sourceCreatedAt?: Date | null;
  sourceUpdatedAt?: Date | null;
  raw?: unknown;
}

export interface ConnectorContext {
  integration: Integration;
  apiKey: string | null;
  config: Record<string, any>;
}

export interface SourceConnector {
  /** Pull items changed since the given time (null = first sync). */
  pull(ctx: ConnectorContext, since: Date | null): Promise<NormalizedIntakeItem[]>;
  /** Convert an inbound webhook payload into normalized items (empty if the event is not relevant). */
  parseWebhook(ctx: ConnectorContext, payload: any): NormalizedIntakeItem[] | Promise<NormalizedIntakeItem[]>;
  /**
   * Auth headers to send when downloading an attachment from this source. Must return headers only
   * when the URL belongs to the source tool itself, so credentials are never sent to other hosts.
   */
  attachmentHeaders?(ctx: ConnectorContext, url: string): Record<string, string>;
}

export type SprintMode = 'NONE' | 'ACTIVE' | 'NEXT' | 'PICK';

export interface ConversionSettings {
  projectKey?: string;
  issueType?: string;
  issueTypeMap?: Record<string, string>; // intake itemType -> target issue type name
  sprintMode?: SprintMode;
  boardId?: string;
  sprintId?: string;
  labels?: string[];
  components?: string[];
  assigneeAccountId?: string;
  priorityMap?: Record<string, string>; // Nxt Work Suite priority -> target priority name
  /** Extra create-screen field values keyed by target field id (Jira: from the project's create screen). */
  fields?: Record<string, unknown>;
}

export interface ConvertRequest {
  item: NormalizedIntakeItem & { sourceName: string };
  settings: ConversionSettings;
  /** Link to the source item, embedded in the created ticket. */
  sourceLink: string | null;
}

export interface ConvertResult {
  key: string;
  url: string | null;
  status?: string | null;
  projectKey?: string | null;
  sprintId?: string | null;
  sprintName?: string | null;
  /** Non-fatal problems (e.g. sprint could not be assigned). */
  warnings: string[];
}

export type TargetOptionKind = 'projects' | 'issueTypes' | 'boards' | 'sprints';

export interface TargetOption {
  id: string;
  name: string;
  extra?: Record<string, unknown>;
}

/** A create-screen (or transition-screen) field the wizard can render. Mirrors jira-fields.ts. */
export interface TargetField {
  id: string;
  name: string;
  required: boolean;
  kind: string;
  multiple: boolean;
  supported: boolean;
  hasDefault: boolean;
  options: Array<{ id: string; name: string; children?: Array<{ id: string; name: string }> }>;
  hint?: string;
}

export interface TargetDuplicate {
  key: string;
  summary: string;
  status: string | null;
  assignee: string | null;
  url: string | null;
  score: number;
  strong: boolean;
}

export interface TargetComment {
  id: string;
  author: string;
  body: string;
  createdAt: string | null;
}

export interface TargetTransition {
  id: string;
  name: string;
  toStatus: string | null;
  fields: TargetField[];
}

export interface TargetLinkType {
  id: string;
  name: string;
  inward: string;
  outward: string;
}

export interface AttachmentFile {
  name: string;
  url: string;
  /** Source auth headers for the download (only set when the URL belongs to the source tool). */
  headers?: Record<string, string>;
}

export interface AttachmentResult {
  name: string;
  ok: boolean;
  message?: string;
}

/** Which guided-conversion steps a target supports; derived from which optional methods it implements. */
export interface TargetCapabilities {
  createFields: boolean;
  users: boolean;
  duplicates: boolean;
  attachments: boolean;
  comments: boolean;
  transitions: boolean;
  issueLinks: boolean;
}

export interface TargetConnector {
  listOptions(
    ctx: ConnectorContext,
    kind: TargetOptionKind,
    params: { projectKey?: string; boardId?: string }
  ): Promise<TargetOption[]>;
  createItem(ctx: ConnectorContext, req: ConvertRequest): Promise<ConvertResult>;
  getItemStatus(ctx: ConnectorContext, key: string): Promise<string | null>;

  // Optional capabilities (implemented by Jira). The wizard only shows steps a target supports.
  getCreateFields?(ctx: ConnectorContext, params: { projectKey: string; issueType?: string }): Promise<TargetField[]>;
  searchUsers?(ctx: ConnectorContext, params: { projectKey?: string; query: string }): Promise<TargetOption[]>;
  findDuplicates?(
    ctx: ConnectorContext,
    params: { projectKey: string; title: string; sourceKey?: string | null }
  ): Promise<TargetDuplicate[]>;
  addAttachments?(ctx: ConnectorContext, key: string, files: AttachmentFile[]): Promise<AttachmentResult[]>;
  addComment?(ctx: ConnectorContext, key: string, text: string): Promise<{ id: string }>;
  listComments?(ctx: ConnectorContext, key: string): Promise<TargetComment[]>;
  listTransitions?(ctx: ConnectorContext, key: string): Promise<TargetTransition[]>;
  transition?(
    ctx: ConnectorContext,
    key: string,
    params: { transitionId: string; fields?: Record<string, unknown>; comment?: string }
  ): Promise<{ status: string | null }>;
  listLinkTypes?(ctx: ConnectorContext): Promise<TargetLinkType[]>;
  /** Links a new ticket to an existing one: "<newKey> <outward phrase> <existingKey>". */
  linkIssue?(ctx: ConnectorContext, params: { newKey: string; existingKey: string; linkType: string }): Promise<void>;
  addRemoteLink?(ctx: ConnectorContext, key: string, link: { url: string; title: string }): Promise<void>;
}

export function targetCapabilities(connector: TargetConnector): TargetCapabilities {
  return {
    createFields: !!connector.getCreateFields,
    users: !!connector.searchUsers,
    duplicates: !!connector.findDuplicates,
    attachments: !!connector.addAttachments,
    comments: !!(connector.addComment && connector.listComments),
    transitions: !!(connector.listTransitions && connector.transition),
    issueLinks: !!(connector.linkIssue && connector.listLinkTypes),
  };
}
