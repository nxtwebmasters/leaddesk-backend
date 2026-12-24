// ai_generated_code: reads finished deployments out of CI/CD webhook events
type DeploymentEnvironment = 'PRODUCTION' | 'STAGING' | 'CANARY';

export interface ParsedDeployment {
  externalId: string | null;
  serviceName: string;
  version: string;
  environment: DeploymentEnvironment;
  status: 'SUCCESS' | 'FAILED';
  commitSha: string | null;
  commitMessage: string | null;
  repository: string | null;
  prNumber: number | null;
  deployedBy: string;
}

const DEPLOY_NAME = /deploy|release|publish|rollout/i;

function finalStatus(value: unknown): 'SUCCESS' | 'FAILED' | null {
  const status = String(value || '').toLowerCase();
  if (['success', 'successful', 'succeeded'].includes(status)) return 'SUCCESS';
  if (['failure', 'failed', 'error', 'stopped', 'timed_out'].includes(status)) return 'FAILED';
  return null;
}

function environmentOf(name: unknown): DeploymentEnvironment {
  const value = String(name || '');
  if (/canary/i.test(value)) return 'CANARY';
  if (/(pre|non)[-_ ]?prod/i.test(value)) return 'STAGING';
  return /prod|live/i.test(value) ? 'PRODUCTION' : 'STAGING';
}

// A workflow name that mentions no environment means production
function environmentFromWorkflow(name: string): DeploymentEnvironment {
  return /stag|test|dev|qa|uat|preview|sandbox|canary|(pre|non)[-_ ]?prod/i.test(name) ? environmentOf(name) : 'PRODUCTION';
}

function pullRequestFromMessage(message: unknown): number | null {
  const match = String(message || '').match(/Merge pull request #(\d+)|\(#(\d+)\)|pull request #(\d+)|See merge request \S*!(\d+)/i);
  const number = match && match.slice(1).find(Boolean);
  return number ? Number(number) : null;
}

export function parseDeployment(provider: string, payload: any): ParsedDeployment | null {
  const p = String(provider || '').toUpperCase();

  if (p === 'GITHUB' && (payload.workflow_run || payload.deployment || payload.repository?.full_name)) {
    const common = {
      repository: payload.repository?.full_name || null,
      deployedBy: payload.sender?.login || 'GitHub',
    };
    const run = payload.workflow_run;
    if (run) {
      const status = run.status === 'completed' ? finalStatus(run.conclusion) : null;
      if (!status || !DEPLOY_NAME.test(`${run.name || ''} ${run.path || ''}`)) return null;
      const message = run.head_commit?.message || run.display_title || null;
      return {
        ...common,
        externalId: `github:run:${run.id}:${run.run_attempt || 1}`,
        serviceName: payload.repository?.name || 'github-actions',
        version: run.head_sha || 'unknown',
        environment: environmentFromWorkflow(String(run.name || '')),
        status,
        commitSha: run.head_sha || null,
        commitMessage: message,
        prNumber: run.pull_requests?.[0]?.number || pullRequestFromMessage(message),
      };
    }
    const deployment = payload.deployment;
    const status = finalStatus(payload.deployment_status?.state);
    if (!deployment || !status) return null;
    return {
      ...common,
      externalId: `github:deployment:${deployment.id}:${status}`,
      serviceName: payload.repository?.name || 'github-actions',
      version: deployment.sha || 'unknown',
      environment: environmentOf(deployment.environment),
      status,
      commitSha: deployment.sha || null,
      commitMessage: deployment.description || null,
      prNumber: pullRequestFromMessage(deployment.description),
    };
  }

  if (p === 'GITLAB' && payload.object_kind) {
    const kind = String(payload.object_kind);
    const attrs = payload.object_attributes || {};
    const deployJob = (payload.builds || []).find((b: any) => b.environment?.name && b.environment?.action !== 'stop');
    const environment =
      kind === 'deployment' ? payload.environment : kind === 'build' ? payload.environment?.name : deployJob?.environment?.name;
    const status = finalStatus(kind === 'deployment' ? payload.status : kind === 'build' ? payload.build_status : attrs.status);
    if (!environment || !status) return null;
    const sha = payload.commit?.id || payload.sha || attrs.sha || payload.short_sha || null;
    const message = payload.commit?.message || payload.commit_title || null;
    return {
      externalId: `gitlab:${kind}:${payload.deployment_id || payload.build_id || attrs.id}:${status}`,
      serviceName: payload.project?.name || 'gitlab-ci',
      version: sha || 'unknown',
      environment: environmentOf(environment),
      status,
      commitSha: sha,
      commitMessage: message,
      repository: payload.project?.path_with_namespace || null,
      prNumber: payload.merge_request?.iid || pullRequestFromMessage(message),
      deployedBy: payload.user?.username || payload.user?.name || 'GitLab',
    };
  }

  if (p === 'BITBUCKET' && payload.commit_status) {
    const build = payload.commit_status;
    const name = `${build.name || ''} ${build.key || ''}`;
    const status = finalStatus(build.state);
    if (!status || !DEPLOY_NAME.test(name)) return null;
    return {
      externalId: `bitbucket:${build.uuid || build.key}:${build.commit?.hash}:${status}`,
      serviceName: payload.repository?.name || 'bitbucket-pipelines',
      version: build.commit?.hash || 'unknown',
      environment: environmentFromWorkflow(name),
      status,
      commitSha: build.commit?.hash || null,
      commitMessage: build.commit?.message || null,
      repository: payload.repository?.full_name || null,
      prNumber: pullRequestFromMessage(build.commit?.message),
      deployedBy: payload.actor?.display_name || 'Bitbucket',
    };
  }

  // Custom pipelines send { serviceName, environment, status, commitSha, ... }
  const status = finalStatus(payload.status || payload.state);
  if (!payload.serviceName || !payload.environment || !status) return null;
  return {
    externalId: payload.id ? `custom:${payload.id}:${status}` : null,
    serviceName: String(payload.serviceName),
    version: String(payload.version || payload.commitSha || 'unknown'),
    environment: environmentOf(payload.environment),
    status,
    commitSha: payload.commitSha || null,
    commitMessage: payload.commitMessage || null,
    repository: typeof payload.repository === 'string' ? payload.repository : null,
    prNumber: Number(payload.prNumber) || pullRequestFromMessage(payload.commitMessage),
    deployedBy: payload.deployedBy || provider,
  };
}
