import { OrgRole } from './organizations.types';

export type PermissionCategory =
  | 'Core Workspace'
  | 'Leadership & Delivery'
  | 'Intelligence & EngOps'
  | 'Enterprise & Governance';

export interface PermissionDefinition {
  key: PermissionKey;
  label: string;
  description: string;
  category: PermissionCategory;
  route: string;
  serviceEndpoint: string;
}

export const PERMISSIONS_CATALOG = [
  {
    key: 'dashboard:view',
    label: 'Dashboard / My Day',
    description: 'View executive daily scorecard, priorities, and overview metrics.',
    category: 'Core Workspace',
    route: '/dashboard',
    serviceEndpoint: '/api/v1/dashboard',
  },
  {
    key: 'inbox:access',
    label: 'Quick Inbox & Capture',
    description: 'Capture, triage, and convert quick notes and inbox items.',
    category: 'Core Workspace',
    route: '/inbox',
    serviceEndpoint: '/api/v1/inbox',
  },
  {
    key: 'tasks:access',
    label: 'Tasks & Delegation',
    description: 'Create, assign, prioritize, and complete tasks across teams.',
    category: 'Core Workspace',
    route: '/tasks',
    serviceEndpoint: '/api/v1/tasks',
  },
  {
    key: 'followups:access',
    label: 'Follow-up Tracker',
    description: 'Track delegated items, waiting-on commitments, and reminders.',
    category: 'Core Workspace',
    route: '/followups',
    serviceEndpoint: '/api/v1/followups',
  },
  {
    key: 'calendar:access',
    label: 'Calendar Hub',
    description: 'View and reschedule calendar events and leadership blocks.',
    category: 'Core Workspace',
    route: '/calendar',
    serviceEndpoint: '/api/v1/calendar',
  },
  {
    key: 'notes:access',
    label: 'Notes & Knowledge',
    description: 'Create, edit, and attach files to knowledge base notes.',
    category: 'Core Workspace',
    route: '/notes',
    serviceEndpoint: '/api/v1/notes, /api/v1/attachments',
  },
  {
    key: 'team:access',
    label: 'Team & Contacts Directory',
    description: 'View and manage team contacts, profiles, and stakeholders.',
    category: 'Leadership & Delivery',
    route: '/team',
    serviceEndpoint: '/api/v1/contacts',
  },
  {
    key: 'hierarchy:view',
    label: 'Org Hierarchy Tree',
    description: 'Inspect organization workspaces, squads, and reporting lines.',
    category: 'Leadership & Delivery',
    route: '/team/hierarchy',
    serviceEndpoint: '/api/v1/orgs/:id/hierarchy',
  },
  {
    key: 'meetings:access',
    label: 'Meetings & Decisions',
    description: 'Run 1-on-1/team meetings and record architectural or team decisions.',
    category: 'Leadership & Delivery',
    route: '/meetings',
    serviceEndpoint: '/api/v1/meetings, /api/v1/decisions',
  },
  {
    key: 'reports:view',
    label: 'Weekly Digest & Reports',
    description: 'Generate and review weekly leadership digests and delivery summaries.',
    category: 'Leadership & Delivery',
    route: '/reports/weekly',
    serviceEndpoint: '/api/v1/reports',
  },
  {
    key: 'integrations:manage',
    label: 'Integrations & PR Watchdog',
    description: 'Connect GitHub/Jira/Slack webhooks and monitor pull requests.',
    category: 'Intelligence & EngOps',
    route: '/integrations',
    serviceEndpoint: '/api/v1/integrations',
  },
  {
    key: 'engops:access',
    label: 'EngOps, DORA & OKRs',
    description: 'View/record deployments, incidents, DevEx pulses, and team OKRs.',
    category: 'Intelligence & EngOps',
    route: '/engops',
    serviceEndpoint: '/api/v1/engops',
  },
  {
    key: 'ai:access',
    label: 'AI Decisions & RAG',
    description: 'Use AI RAG assistant, vector indexing, 1-on-1 copilot, and QBR generator.',
    category: 'Intelligence & EngOps',
    route: '/ai-decision',
    serviceEndpoint: '/api/v1/ai',
  },
  {
    key: 'compliance:access',
    label: 'Audit & Compliance Center',
    description: 'Access Merkle audit trails, data retention policies, and GDPR tools.',
    category: 'Enterprise & Governance',
    route: '/compliance',
    serviceEndpoint: '/api/v1/compliance',
  },
  {
    key: 'org:settings',
    label: 'Org & Workspace Settings',
    description: 'Manage organization profile, workspaces, engineering squads, and invitations.',
    category: 'Enterprise & Governance',
    route: '/settings/organization',
    serviceEndpoint: '/api/v1/orgs/:id',
  },
  {
    key: 'rbac:manage',
    label: 'RBAC Roles & Member Access',
    description: 'Define role permissions, assign member roles, and set component overrides.',
    category: 'Enterprise & Governance',
    route: '/settings/organization',
    serviceEndpoint: '/api/v1/orgs/:id/rbac',
  },
  {
    key: 'sso:manage',
    label: 'Enterprise SSO, MFA & SCIM',
    description: 'Configure SAML 2.0 SSO, organization MFA policy, and SCIM API tokens.',
    category: 'Enterprise & Governance',
    route: '/settings/organization',
    serviceEndpoint: '/api/v1/orgs/:id/sso',
  },
  {
    key: 'search:use',
    label: 'Global Omni-Search',
    description: 'Search across tasks, notes, meetings, decisions, and contacts.',
    category: 'Core Workspace',
    route: 'Header (Ctrl+P)',
    serviceEndpoint: '/api/v1/search',
  },
  {
    key: 'notifications:use',
    label: 'Notifications & Push Alerts',
    description: 'Receive in-app notifications and manage Web Push alert subscriptions.',
    category: 'Core Workspace',
    route: 'Header / Settings',
    serviceEndpoint: '/api/v1/notifications',
  },
  {
    key: 'settings:personal',
    label: 'Personal Settings & MFA',
    description: 'Manage personal profile, authenticator MFA, trusted devices, and User Guide.',
    category: 'Core Workspace',
    route: '/settings, /guide',
    serviceEndpoint: '/api/v1/auth/mfa',
  },
] as const;

export type PermissionKey = (typeof PERMISSIONS_CATALOG)[number]['key'];

export const ALL_PERMISSION_KEYS: PermissionKey[] = PERMISSIONS_CATALOG.map((p) => p.key);
export const VALID_PERMISSION_SET = new Set<string>(ALL_PERMISSION_KEYS);

export interface RoleDefinitionTemplate {
  role: OrgRole;
  displayName: string;
  description: string;
  isImmutable: boolean;
  defaultPermissions: PermissionKey[];
}

export const DEFAULT_ROLE_DEFINITIONS: Record<OrgRole, RoleDefinitionTemplate> = {
  OWNER: {
    role: 'OWNER',
    displayName: 'Organization Owner',
    description: 'Unrestricted access to all modules, services, security policies, and RBAC.',
    isImmutable: true,
    defaultPermissions: [...ALL_PERMISSION_KEYS],
  },
  ORG_ADMIN: {
    role: 'ORG_ADMIN',
    displayName: 'Organization Admin',
    description: 'Full operational administration across workspaces, RBAC, SSO/SCIM, and compliance.',
    isImmutable: false,
    defaultPermissions: [...ALL_PERMISSION_KEYS],
  },
  DIRECTOR: {
    role: 'DIRECTOR',
    displayName: 'Engineering Director',
    description: 'Cross-squad oversight across EngOps/DORA, AI insights, reports, and delivery modules.',
    isImmutable: false,
    defaultPermissions: [
      'dashboard:view',
      'inbox:access',
      'tasks:access',
      'followups:access',
      'calendar:access',
      'notes:access',
      'team:access',
      'hierarchy:view',
      'meetings:access',
      'reports:view',
      'integrations:manage',
      'engops:access',
      'ai:access',
      'search:use',
      'notifications:use',
      'settings:personal',
    ],
  },
  MANAGER: {
    role: 'MANAGER',
    displayName: 'Squad Manager',
    description: 'Team leadership for tasks, 1-on-1 meetings, EngOps metrics, and weekly reports.',
    isImmutable: false,
    defaultPermissions: [
      'dashboard:view',
      'inbox:access',
      'tasks:access',
      'followups:access',
      'calendar:access',
      'notes:access',
      'team:access',
      'hierarchy:view',
      'meetings:access',
      'reports:view',
      'engops:access',
      'ai:access',
      'search:use',
      'notifications:use',
      'settings:personal',
    ],
  },
  MEMBER: {
    role: 'MEMBER',
    displayName: 'Team Member',
    description: 'Standard contributor access to personal workspace, tasks, meetings, and notes.',
    isImmutable: false,
    defaultPermissions: [
      'dashboard:view',
      'inbox:access',
      'tasks:access',
      'followups:access',
      'calendar:access',
      'notes:access',
      'team:access',
      'meetings:access',
      'search:use',
      'notifications:use',
      'settings:personal',
    ],
  },
  GUEST_STAKEHOLDER: {
    role: 'GUEST_STAKEHOLDER',
    displayName: 'Guest Stakeholder',
    description: 'Limited collaboration access to dashboard, meetings, notes, and weekly digests.',
    isImmutable: false,
    defaultPermissions: [
      'dashboard:view',
      'meetings:access',
      'notes:access',
      'reports:view',
      'notifications:use',
      'settings:personal',
    ],
  },
  COMPLIANCE_AUDITOR: {
    role: 'COMPLIANCE_AUDITOR',
    displayName: 'Compliance Auditor',
    description: 'Specialized governance access to Audit & Compliance, reports, and org hierarchy.',
    isImmutable: false,
    defaultPermissions: [
      'dashboard:view',
      'compliance:access',
      'reports:view',
      'hierarchy:view',
      'search:use',
      'notifications:use',
      'settings:personal',
    ],
  },
};

export function sanitizePermissionList(list?: string[] | null): PermissionKey[] {
  if (!Array.isArray(list)) return [];
  const unique = new Set<PermissionKey>();
  for (const item of list) {
    if (VALID_PERMISSION_SET.has(item)) {
      unique.add(item as PermissionKey);
    }
  }
  return Array.from(unique);
}

export function resolveEffectivePermissions(
  role: OrgRole,
  policyPermissions?: string[] | null,
  grantedPermissions?: string[] | null,
  revokedPermissions?: string[] | null
): PermissionKey[] {
  if (role === 'OWNER') {
    return [...ALL_PERMISSION_KEYS];
  }

  const base =
    policyPermissions !== null && policyPermissions !== undefined
      ? sanitizePermissionList(policyPermissions)
      : [...DEFAULT_ROLE_DEFINITIONS[role].defaultPermissions];

  const effective = new Set<PermissionKey>(base);

  for (const perm of sanitizePermissionList(grantedPermissions)) {
    effective.add(perm);
  }
  for (const perm of sanitizePermissionList(revokedPermissions)) {
    effective.delete(perm);
  }

  return Array.from(effective);
}
