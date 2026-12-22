import { IntegrationProvider } from '@prisma/client';
import { SourceConnector, TargetConnector } from './connector.types';
import { clickupSourceConnector, clickupTargetConnector } from './clickup.connector';
import { genericSourceConnector, genericTargetConnector } from './generic.connector';
import { jiraSourceConnector, jiraTargetConnector } from './jira.connector';
import { opstoolSourceConnector } from './opstool.connector';
import { githubIssuesSourceConnector, githubIssuesTargetConnector } from './github-issues.connector';
import { linearSourceConnector, linearTargetConnector } from './linear.connector';

const sources: Partial<Record<IntegrationProvider, SourceConnector>> = {
  JIRA: jiraSourceConnector,
  CLICKUP: clickupSourceConnector,
  GENERIC_REST: genericSourceConnector,
  OPSTOOL: opstoolSourceConnector,
  GITHUB: githubIssuesSourceConnector,
  LINEAR: linearSourceConnector,
};

const targets: Partial<Record<IntegrationProvider, TargetConnector>> = {
  JIRA: jiraTargetConnector,
  CLICKUP: clickupTargetConnector,
  GENERIC_REST: genericTargetConnector,
  GITHUB: githubIssuesTargetConnector,
  LINEAR: linearTargetConnector,
};

export function getSourceConnector(provider: IntegrationProvider): SourceConnector | null {
  return sources[provider] || null;
}

export function getTargetConnector(provider: IntegrationProvider): TargetConnector | null {
  return targets[provider] || null;
}

export function supportsIntake(provider: IntegrationProvider): boolean {
  return provider in sources || provider in targets;
}
