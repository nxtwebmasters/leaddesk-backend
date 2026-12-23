import path from 'path';
import { Integration, PullRequestWatch } from '@prisma/client';
import { prisma } from '../../common/prisma';
import { JiraContextService, extractJiraKeys } from './jira-context.service';
import { extractExportedSymbolsPure } from './pr-review-utils';
import { PrReviewFollowUpService } from './pr-review-followup.service';
import { SolutionKnowledgeService } from './solution-knowledge.service';
import { VcsProviderService } from './vcs-provider.service';
import {
  FullReviewContext,
  RepositoryContextFile,
  redactSecrets,
} from './pr-review.types';

interface CacheEntry {
  expiresAt: number;
  context: FullReviewContext;
}

const CONTEXT_CACHE = new Map<string, CacheEntry>();
const CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_CACHE_ENTRIES = 40;

const STANDARDS_CANDIDATES = [
  'README.md',
  'CONTRIBUTING.md',
  'package.json',
  'tsconfig.json',
  '.eslintrc.json',
  '.eslintrc.js',
  'prisma/schema.prisma',
  'angular.json',
  'pyproject.toml',
];

function extractRelativeImportPaths(diffText: string, changedFiles: string[]): string[] {
  const candidateFiles = new Set<string>();

  // Derive test file counterparts for changed source files
  for (const file of changedFiles) {
    const ext = path.posix.extname(file);
    const base = file.slice(0, file.length - ext.length);
    if (ext === '.ts' || ext === '.tsx' || ext === '.js' || ext === '.jsx') {
      if (!file.includes('.spec.') && !file.includes('.test.')) {
        candidateFiles.add(`${base}.spec${ext}`);
        candidateFiles.add(`${base}.test${ext}`);
      }
    }
    if (ext === '.py' && !file.includes('test_') && !file.endsWith('_test.py')) {
      candidateFiles.add(`${base}_test.py`);
      candidateFiles.add(`test_${path.posix.basename(file)}`);
    }
    if (ext === '.java' && !file.endsWith('Test.java')) {
      candidateFiles.add(`${base}Test.java`);
    }
    if (ext === '.go' && !file.endsWith('_test.go')) {
      candidateFiles.add(`${base}_test.go`);
    }
    if (ext === '.cs' && !file.endsWith('Tests.cs')) {
      candidateFiles.add(`${base}Tests.cs`);
    }
  }

  // Extract relative ES/CJS imports from added/context lines in diff
  const importRegex = /(?:from\s+['"]|require\(\s*['"]|import\s+['"]|using\s+)(\.\.?\/[^'"\s;]+|[A-Za-z0-9_.]+)/g;
  const changedDirs = Array.from(new Set(changedFiles.map((f) => path.posix.dirname(f))));

  let m: RegExpExecArray | null;
  while ((m = importRegex.exec(diffText)) !== null) {
    const rel = m[1];
    for (const dir of changedDirs) {
      const resolved = path.posix.normalize(path.posix.join(dir, rel));
      if (!resolved.startsWith('..')) {
        if (path.posix.extname(resolved)) {
          candidateFiles.add(resolved);
        } else {
          candidateFiles.add(`${resolved}.ts`);
          candidateFiles.add(`${resolved}.js`);
          candidateFiles.add(`${resolved}/index.ts`);
        }
      }
    }
  }

  // ai_generated_code: Resolve Python, Java, Go, and C# imports to likely source files for polyglot PR context
  const pythonImport = /(?:^|\n)\+?\s*(?:from\s+([A-Za-z0-9_.]+)\s+import|import\s+([A-Za-z0-9_.]+))/g;
  while ((m = pythonImport.exec(diffText)) !== null) {
    const mod = (m[1] || m[2] || '').replace(/\./g, '/');
    if (mod) {
      candidateFiles.add(`${mod}.py`);
      candidateFiles.add(`${mod}/__init__.py`);
    }
  }
  const javaImport = /(?:^|\n)\+?\s*import\s+(?:static\s+)?([A-Za-z0-9_.]+)\s*;/g;
  while ((m = javaImport.exec(diffText)) !== null) {
    const parts = m[1].split('.');
    const cls = parts[parts.length - 1];
    if (cls && cls !== '*') candidateFiles.add(`${parts.slice(0, -1).join('/')}/${cls}.java`);
  }
  const goImport = /(?:^|\n)\+?\s*(?:import\s+)?"([A-Za-z0-9_./-]+)"/g;
  while ((m = goImport.exec(diffText)) !== null) {
    const pkg = m[1].split('/').pop();
    if (pkg) candidateFiles.add(`${pkg}.go`);
  }
  const csharpUsing = /(?:^|\n)\+?\s*using\s+([A-Za-z0-9_.]+)\s*;/g;
  while ((m = csharpUsing.exec(diffText)) !== null) {
    const cls = m[1].split('.').pop();
    if (cls) candidateFiles.add(`${cls}.cs`);
  }

  // Exclude files already fully represented in changedFiles when we want extra context,
  // though keeping changed source files (full file context) up to limit is very helpful.
  return Array.from(candidateFiles).slice(0, 24);
}

export class ContextIntelligenceService {
  public static invalidateCacheForPr(pullRequestWatchId: string) {
    for (const key of CONTEXT_CACHE.keys()) {
      if (key.startsWith(`${pullRequestWatchId}:`)) {
        CONTEXT_CACHE.delete(key);
      }
    }
  }

  public static async buildContext(params: {
    orgId: string;
    integration: Integration;
    prWatch: PullRequestWatch;
    explicitJiraKeys?: string[];
    maxDiffBytes?: number;
    forceRefresh?: boolean;
  }): Promise<{ context: FullReviewContext; warnings: string[] }> {
    const { orgId, integration, prWatch, explicitJiraKeys = [], maxDiffBytes = 180000, forceRefresh = false } = params;
    const warnings: string[] = [];

    if (!VcsProviderService.isSupportedProvider(integration.provider)) {
      throw new Error(`AI PR Review does not support ${integration.provider} integrations.`);
    }

    const bitbucket = await VcsProviderService.getPullRequestContext(
      integration,
      prWatch.repository,
      prWatch.prNumber,
      maxDiffBytes
    );

    const cacheKey = `${prWatch.id}:${bitbucket.headCommitSha || 'no-sha'}:${explicitJiraKeys.slice().sort().join(',')}`;
    if (!forceRefresh) {
      const cached = CONTEXT_CACHE.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) {
        return { context: cached.context, warnings };
      }
      const dbCache = await prisma.aiPrReviewContextCache.findUnique({ where: { cacheKey } }).catch(() => null);
      if (dbCache && dbCache.expiresAt.getTime() > Date.now()) {
        return { context: dbCache.contextJson as any, warnings };
      }
    }

    // Extract Jira keys from PR title, description, source branch, commits, and explicit user links
    const linkedJiraKeys = extractJiraKeys(
      [
        bitbucket.title,
        bitbucket.description,
        bitbucket.sourceBranch,
        ...bitbucket.commits.map((c) => c.message),
      ],
      explicitJiraKeys
    );

    const jiraResult = await JiraContextService.fetchJiraIssues(orgId, linkedJiraKeys);
    warnings.push(...jiraResult.warnings);

    // Fetch repository context beyond diff lines (standards + changed full files + imported deps + test files)
    const repositoryFiles: RepositoryContextFile[] = [];
    const fetchedPaths = new Set<string>();
    const commitRef = bitbucket.headCommitSha || bitbucket.sourceBranch;

    const tryFetchRepoFile = async (filePath: string, reason: string, maxChars = 7000) => {
      if (!filePath || fetchedPaths.has(filePath) || repositoryFiles.length >= 16) return;
      fetchedPaths.add(filePath);
      const file = await VcsProviderService.getRepositoryFile(
        integration,
        prWatch.repository,
        commitRef,
        filePath,
        maxChars
      );
      if (file) {
        repositoryFiles.push({
          path: filePath,
          reason,
          content: redactSecrets(file.content),
          truncated: file.truncated,
        });
      }
    };

    // 1. Repository standards & config files
    await Promise.all(
      STANDARDS_CANDIDATES.map((candidate) => tryFetchRepoFile(candidate, 'Repository configuration & standards', 4500))
    );

    // 2. Full contents of top changed source files (to understand surrounding functions/classes/auth)
    await Promise.all(
      bitbucket.changedFiles.slice(0, 6).map((f) => tryFetchRepoFile(f, 'Changed file full context', 7500))
    );

    // 3. Related imported services/models/tests
    const relatedCandidates = extractRelativeImportPaths(bitbucket.rawDiff, bitbucket.changedFiles);
    await Promise.all(
      relatedCandidates.map((f) => tryFetchRepoFile(f, 'Related module / test counterpart', 5500))
    );

    // 4. Reverse-consumer discovery (sibling/parent directory files referencing changed modules or exported symbols)
    const changedDirs = Array.from(
      new Set(
        bitbucket.changedFiles.flatMap((f) => {
          const dir = path.posix.dirname(f);
          const parent = path.posix.dirname(dir);
          return [dir, parent].filter((d) => d && d !== '.');
        })
      )
    ).slice(0, 4);

    const changedBasenames = bitbucket.changedFiles
      .map((f) => path.posix.basename(f, path.posix.extname(f)).replace(/\.(service|controller|router|component|model)$/, ''))
      .filter((b) => b.length >= 3);
    const exportedSymbols = extractExportedSymbolsPure(bitbucket.rawDiff);
    const searchTokens = Array.from(new Set([...changedBasenames, ...exportedSymbols])).slice(0, 12);

    if (changedDirs.length > 0 && searchTokens.length > 0 && repositoryFiles.length < 22) {
      const dirEntries = (
        await Promise.all(
          changedDirs.map((dir) => VcsProviderService.listDirectory(integration, prWatch.repository, commitRef, dir))
        )
      ).flat();

      const candidateConsumers = Array.from(new Set(dirEntries))
        .filter((p) => /\.(ts|tsx|js|jsx|py|go)$/i.test(p) && !fetchedPaths.has(p))
        .slice(0, 10);

      for (const consumerPath of candidateConsumers) {
        if (repositoryFiles.length >= 22) break;
        fetchedPaths.add(consumerPath);
        const file = await VcsProviderService.getRepositoryFile(
          integration,
          prWatch.repository,
          commitRef,
          consumerPath,
          5000
        );
        if (!file) continue;
        const referencesChanged = searchTokens.some((tok) => file.content.includes(tok));
        if (referencesChanged) {
          repositoryFiles.push({
            path: consumerPath,
            reason: 'Reverse consumer / caller referencing modified symbols',
            content: redactSecrets(file.content),
            truncated: file.truncated,
          });
        }
      }
    }

    const pkgFile = repositoryFiles.find((f) => f.path === 'package.json');
    const dependencySignals: string[] = [];
    if (pkgFile) {
      try {
        const pkg = JSON.parse(pkgFile.content);
        const deps = Object.keys(pkg.dependencies || {});
        const devDeps = Object.keys(pkg.devDependencies || {});
        if (deps.length) dependencySignals.push(`Dependencies: ${deps.slice(0, 30).join(', ')}`);
        if (devDeps.length) dependencySignals.push(`DevDependencies: ${devDeps.slice(0, 20).join(', ')}`);
        if (pkg.scripts) dependencySignals.push(`Scripts: ${Object.keys(pkg.scripts).join(', ')}`);
      } catch {
        // Ignore unparseable package.json
      }
    }

    const standardsParts = repositoryFiles
      .filter((f) => f.reason === 'Repository configuration & standards')
      .map((f) => `${f.path} (${f.content.length} chars)`);

    // Historical review context for this PR
    const existingSession = await prisma.aiPrReviewSession.findUnique({
      where: { pullRequestWatchId: prWatch.id },
      include: {
        findings: {
          orderBy: { lastDetectedIteration: 'desc' },
          take: 30,
        },
        decisions: {
          orderBy: { createdAt: 'desc' },
          take: 5,
        },
      },
    });

    let historicalSummary = 'No previous AI review iterations for this PR.';
    if (existingSession && existingSession.currentIterationNumber > 0) {
      const openCount = existingSession.findings.filter((f) =>
        ['OPEN', 'REOPENED', 'IN_PROGRESS', 'ACKNOWLEDGED'].includes(f.status)
      ).length;
      const resolvedCount = existingSession.findings.filter((f) => f.status === 'RESOLVED').length;
      const dismissedCount = existingSession.findings.filter((f) =>
        ['DISMISSED', 'FALSE_POSITIVE'].includes(f.status)
      ).length;
      historicalSummary = `Previous iterations: ${existingSession.currentIterationNumber}. Tracked findings: ${openCount} open/active, ${resolvedCount} resolved, ${dismissedCount} dismissed/false-positive. Last human decision: ${existingSession.humanDecision || 'None yet'}.`;
    }

    let publishedFollowUpSummary = '';
    if (existingSession) {
      await PrReviewFollowUpService.syncProviderResolution(existingSession.id).catch(() => undefined);
      publishedFollowUpSummary = await PrReviewFollowUpService.buildPublishedFollowUpSummary({
        sessionId: existingSession.id,
        previousHeadSha: existingSession.headCommitSha,
        currentHeadSha: bitbucket.headCommitSha,
        integration,
        repository: prWatch.repository,
      }).catch(() => '');
    }

    // Retrieve Business Plans, Solution Plans, RFCs, Decisions & Synced Repo Docs from Knowledge Base
    const solutionDocs = await SolutionKnowledgeService.retrieveForPrReview(orgId, {
      repository: prWatch.repository,
      prTitle: bitbucket.title,
      prDescription: bitbucket.description,
      changedFiles: bitbucket.changedFiles,
      jiraSummaries: jiraResult.issues.map((j) => `${j.key} ${j.summary}`),
      limit: 6,
    }).catch(() => []);

    const context: FullReviewContext = {
      pullRequestWatchId: prWatch.id,
      orgId,
      integrationId: integration.id,
      bitbucket: {
        ...bitbucket,
        rawDiff: redactSecrets(bitbucket.rawDiff),
        description: redactSecrets(bitbucket.description),
      },
      jiraIssues: jiraResult.issues,
      hasJiraContext: jiraResult.issues.length > 0,
      linkedJiraKeys,
      repositoryFiles,
      solutionDocs,
      standardsSummary: standardsParts.length
        ? `Detected standards/config files: ${standardsParts.join(', ')}`
        : 'No root README/tsconfig/package.json detected at repository root.',
      dependencySignals,
      historicalSummary,
      publishedFollowUpSummary: publishedFollowUpSummary || undefined,
      cachedAt: new Date().toISOString(),
    };

    if (CONTEXT_CACHE.size >= MAX_CACHE_ENTRIES) {
      const firstKey = CONTEXT_CACHE.keys().next().value;
      if (firstKey) CONTEXT_CACHE.delete(firstKey);
    }
    CONTEXT_CACHE.set(cacheKey, { expiresAt: Date.now() + CACHE_TTL_MS, context });
    await prisma.aiPrReviewContextCache.upsert({
      where: { cacheKey },
      update: { contextJson: context as any, expiresAt: new Date(Date.now() + CACHE_TTL_MS), headCommitSha: bitbucket.headCommitSha || 'no-sha' },
      create: {
        orgId,
        pullRequestWatchId: prWatch.id,
        headCommitSha: bitbucket.headCommitSha || 'no-sha',
        cacheKey,
        contextJson: context as any,
        expiresAt: new Date(Date.now() + CACHE_TTL_MS),
      },
    }).catch(() => {});

    return { context, warnings };
  }
}
