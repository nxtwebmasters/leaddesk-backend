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
  priorityMap?: Record<string, string>; // LeadDesk priority -> target priority name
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

export interface TargetConnector {
  listOptions(
    ctx: ConnectorContext,
    kind: TargetOptionKind,
    params: { projectKey?: string; boardId?: string }
  ): Promise<TargetOption[]>;
  createItem(ctx: ConnectorContext, req: ConvertRequest): Promise<ConvertResult>;
  getItemStatus(ctx: ConnectorContext, key: string): Promise<string | null>;
}
