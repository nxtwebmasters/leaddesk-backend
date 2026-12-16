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
  if (raw.split(':').length === 3) {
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

    const dockerReady = await isBinaryAvailable('docker', ['version', '--format', '{{.Server.Version}}']);
    if (!dockerReady) {
      const unavailable = await prisma.aiPrReviewTestRun.create({
        data: {
          iterationId,
          kind: 'UNIT',
          name: 'Isolated Sandbox Test Execution',
          status: 'NOT_EXECUTED',
          isolationMode: 'NONE',
          reason:
            'Docker daemon is not accessible from the Nxt Work Suite backend runtime. Untrusted PR code will never be executed directly on the application server.',
        },
      });
      createdRuns.push(unavailable);
      return createdRuns;
    }

    const runnerSpec = detectSandboxRunnerPure(context.repositoryFiles, context.bitbucket.changedFiles);
    if (runnerSpec.stack === 'NONE') {
      const noScript = await prisma.aiPrReviewTestRun.create({
        data: {
          iterationId,
          kind: 'UNIT',
          name: 'Repository Test Suite Discovery',
          status: 'NOT_EXECUTED',
          isolationMode: 'DOCKER_ISOLATED',
          reason: runnerSpec.reason || 'No runnable test suite detected.',
        },
      });
      createdRuns.push(noScript);
      return createdRuns;
    }

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaddesk-pr-sandbox-'));
    const started = Date.now();
    try {
      // Attempt shallow clone first (and immediately remove .git so credentials never enter the sandbox container)
      let cloned = false;
      const gitReady = await isBinaryAvailable('git', ['--version']);
      const cloneUrl = buildAuthenticatedGitCloneUrl(integration, context.bitbucket.repository);
      if (gitReady && cloneUrl && context.bitbucket.sourceBranch) {
        try {
          await execFileAsync(
            'git',
            ['clone', '--depth', '1', '--branch', context.bitbucket.sourceBranch, cloneUrl, tempDir],
            {
              timeout: 30000,
              env: { PATH: process.env.PATH || '', GIT_TERMINAL_PROMPT: '0' },
            }
          );
          fs.rmSync(path.join(tempDir, '.git'), { recursive: true, force: true });
          cloned = true;
        } catch {
          // Fall back to REST API file staging below
        }
      }

      if (!cloned) {
        const commitRef = context.bitbucket.headCommitSha || context.bitbucket.sourceBranch;
        const filesToStage = Array.from(
          new Set([
            ...context.repositoryFiles.map((f) => f.path),
            ...context.bitbucket.changedFiles.slice(0, 20),
          ])
        );

        for (const relPath of filesToStage) {
          const safeRel = path.normalize(relPath).replace(/^(\.\.(\/|\\|$))+/, '');
          if (!safeRel || path.isAbsolute(safeRel)) continue;
          const fetched = await VcsProviderService.getRepositoryFile(
            integration,
            context.bitbucket.repository,
            commitRef,
            safeRel,
            100000
          );
          if (!fetched) continue;
          const absTarget = path.join(tempDir, safeRel);
          fs.mkdirSync(path.dirname(absTarget), { recursive: true });
          fs.writeFileSync(absTarget, fetched.content, 'utf8');
        }
      }

      const timeoutMs = env.PR_REVIEW_SANDBOX_TIMEOUT_MS || 45000;
      const dockerArgs = [
        'run',
        '--rm',
        '--network=none',
        '--memory=512m',
        '--cpus=1',
        '--pids-limit=128',
        '-v',
        `${tempDir}:/workspace`,
        '-w',
        '/workspace',
        runnerSpec.dockerImage,
        'sh',
        '-lc',
        runnerSpec.command,
      ];

      try {
        const { stdout, stderr } = await execFileAsync('docker', dockerArgs, {
          timeout: timeoutMs,
          maxBuffer: 1024 * 512,
        });

        const passedRun = await prisma.aiPrReviewTestRun.create({
          data: {
            iterationId,
            kind: 'UNIT',
            name: `Isolated ${runnerSpec.stack} Container Test Run`,
            status: 'PASSED',
            command: `docker run --rm --network=none ${runnerSpec.dockerImage} sh -lc "${runnerSpec.command}"`,
            exitCode: 0,
            durationMs: Date.now() - started,
            stdout: redactSecrets(stdout).slice(0, 12000),
            stderr: redactSecrets(stderr).slice(0, 8000),
            isolationMode: 'DOCKER_ISOLATED',
            reason: `Executed in network-isolated container (${cloned ? 'shallow git clone' : 'REST staged files'}).`,
          },
        });
        createdRuns.push(passedRun);
      } catch (execErr: any) {
        const isTimeout = Boolean(execErr?.killed) || /timed out/i.test(execErr?.message || '');
        const failedRun = await prisma.aiPrReviewTestRun.create({
          data: {
            iterationId,
            kind: 'UNIT',
            name: `Isolated ${runnerSpec.stack} Container Test Run`,
            status: isTimeout ? 'TIMED_OUT' : 'FAILED',
            command: `docker run --rm --network=none ${runnerSpec.dockerImage} sh -lc "${runnerSpec.command}"`,
            exitCode: typeof execErr?.code === 'number' ? execErr.code : 1,
            durationMs: Date.now() - started,
            stdout: redactSecrets(String(execErr?.stdout || '')).slice(0, 12000),
            stderr: redactSecrets(String(execErr?.stderr || execErr?.message || '')).slice(0, 8000),
            isolationMode: 'DOCKER_ISOLATED',
            reason: isTimeout
              ? `Sandbox execution exceeded ${timeoutMs}ms timeout.`
              : 'Sandbox test execution exited with non-zero status.',
          },
        });
        createdRuns.push(failedRun);
      }
    } finally {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup
      }
    }

    return createdRuns;
  }
}
