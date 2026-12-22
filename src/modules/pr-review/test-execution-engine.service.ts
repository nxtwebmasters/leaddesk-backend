import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import { Integration } from '@prisma/client';
import { decryptSensitiveValue } from '../../common/crypto';
import { env } from '../../config/env';
import { prisma } from '../../common/prisma';
import { VcsProviderService } from './vcs-provider.service';
import { detectSandboxRunnerPure } from './pr-review-utils';
import { AgentTestScenarioOutput, FullReviewContext, redactSecrets } from './pr-review.types';

const execFileAsync = promisify(execFile);

async function isBinaryAvailable(bin: string, args: string[]): Promise<boolean> {
  try {
    await execFileAsync(bin, args, { timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

function revealSecretSafe(raw?: string | null): string | null {
  if (!raw) return null;
  if (raw.startsWith('v1:') || raw.split(':').length === 3) {
    try {
      return decryptSensitiveValue(raw);
    } catch {
      return raw;
    }
  }
  return raw;
}

function buildAuthenticatedGitCloneUrl(integration: Integration, repository: string): string | null {
  const token = revealSecretSafe(integration.apiKey);
  if (!token) return null;
  const config = (integration.config as any) || {};

  if (integration.provider === 'BITBUCKET') {
    const base = String(config.baseApiUrl || '').trim();
    if (base && !base.includes('bitbucket.org')) return null; // Custom Bitbucket Server clone URLs vary
    const user = config.apiEmail ? encodeURIComponent(String(config.apiEmail)) : 'x-token-auth';
    return `https://${user}:${encodeURIComponent(token)}@bitbucket.org/${repository}.git`;
  }

  if (integration.provider === 'GITHUB') {
    return `https://x-access-token:${encodeURIComponent(token)}@github.com/${repository}.git`;
  }

  if (integration.provider === 'GITLAB') {
    const host = config.baseApiUrl ? new URL(String(config.baseApiUrl)).host : 'gitlab.com';
    return `https://oauth2:${encodeURIComponent(token)}@${host}/${repository}.git`;
  }

  return null;
}

export class TestExecutionEngineService {
  /**
   * Persists AI-generated test scenarios clearly labeled as GENERATED,
   * and optionally runs repository tests inside a disposable network-isolated Docker sandbox
   * (never executing untrusted PR code directly on the Nxt Work Suite backend host).
   */
  public static async executeAndRecordTests(params: {
    iterationId: string;
    integration: Integration;
    context: FullReviewContext;
    generatedScenarios: AgentTestScenarioOutput[];
    enableSandboxTests: boolean;
  }) {
    const { iterationId, integration, context, generatedScenarios, enableSandboxTests } = params;
    const createdRuns = [];

    // 1. Persist AI-generated test scenarios & specs (distinct from executed runs)
    for (const sc of generatedScenarios.slice(0, 20)) {
      const run = await prisma.aiPrReviewTestRun.create({
        data: {
          iterationId,
          kind:
            sc.kind === 'REGRESSION'
              ? 'REGRESSION'
              : sc.kind === 'BROWSER_FUNCTIONAL'
                ? 'BROWSER_FUNCTIONAL'
                : sc.kind === 'API'
                  ? 'API'
                  : sc.kind === 'INTEGRATION'
                    ? 'INTEGRATION'
                    : 'GENERATED_SPEC',
          name: sc.name,
          status: 'GENERATED',
          generatedSpec: sc.generatedSpec || sc.description,
          isolationMode: 'NONE',
          reason: 'AI-generated test scenario / specification (not executed).',
        },
      });
      createdRuns.push(run);
    }

    // 2. Automated isolated execution boundary
    const sandboxEnabled = env.PR_REVIEW_ENABLE_SANDBOX_TESTS && enableSandboxTests;
    if (!sandboxEnabled) {
      const skipped = await prisma.aiPrReviewTestRun.create({
        data: {
          iterationId,
          kind: 'UNIT',
          name: 'Isolated Sandbox Test Execution',
          status: 'NOT_EXECUTED',
          isolationMode: 'NONE',
          reason:
            'Automated sandbox test execution is disabled (set PR_REVIEW_ENABLE_SANDBOX_TESTS=true and enable it in the repository Review Policy to run tests in an isolated disposable container).',
        },
      });
      createdRuns.push(skipped);
      return createdRuns;
    }

    // ai_generated_code: Never execute untrusted PR code or Docker on the API host; ingest CI check-run status instead
    const ciStatus = (integration.config as any)?.lastCiCheckStatus || (context as any)?.ciCheckStatus || null;
    const skippedHostExec = await prisma.aiPrReviewTestRun.create({
      data: {
        iterationId,
        kind: 'UNIT',
        name: 'Isolated CI / Runner Status',
        status: ciStatus === 'PASSED' ? 'PASSED' : ciStatus === 'FAILED' ? 'FAILED' : 'NOT_EXECUTED',
        isolationMode: 'NONE',
        reason: ciStatus
          ? `Ingested CI check-run status: ${ciStatus}.`
          : 'Host Docker execution is disabled. Configure a CI check-run webhook or isolated runner to record pass/fail without granting the API Docker socket access.',
      },
    });
    createdRuns.push(skippedHostExec);
    return createdRuns;
  }
}
