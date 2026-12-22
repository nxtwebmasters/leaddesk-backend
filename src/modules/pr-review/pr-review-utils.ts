import crypto from 'crypto';

export const SEVERITY_RANK: Record<string, number> = {
  CRITICAL: 5,
  HIGH: 4,
  MEDIUM: 3,
  LOW: 2,
  INFORMATIONAL: 1,
};

const TOKEN_SECRET_PATTERNS: RegExp[] = [
  /\b(ATATT3x[A-Za-z0-9_\-=+/]{20,})\b/g,
  /\b(AIza[0-9A-Za-z\-_]{25,})\b/g,
  /\b(sk-[A-Za-z0-9\-_]{20,})\b/g,
  /\b(ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
  /\b(glpat-[A-Za-z0-9\-_]{20,})\b/g,
  /\b(xox[baprs]-[A-Za-z0-9\-]{15,})\b/g,
  /Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi,
  /Basic\s+[A-Za-z0-9+/=]{16,}/gi,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
];

const KEY_VALUE_SECRET_PATTERN =
  /((?:password|secret|api_?key|access_?token|private_?key|jwt_?secret)\s*[:=]\s*['"])([^'"\n]{8,})(['"])/gi;

export function redactSecretsPure(input: string): string {
  if (!input) return '';
  let out = input;
  for (const pattern of TOKEN_SECRET_PATTERNS) {
    out = out.replace(pattern, '[REDACTED_SECRET]');
  }
  out = out.replace(KEY_VALUE_SECRET_PATTERN, '$1[REDACTED]$3');
  return out;
}

export function sanitizeUntrustedContentPure(label: string, content: string, maxChars = 12000): string {
  const safe = redactSecretsPure(content || '')
    .replace(/<\/?system>/gi, '[system-tag]')
    .replace(/<\/?instructions>/gi, '[instructions-tag]')
    .slice(0, maxChars);
  const tag = label.toUpperCase().replace(/[^A-Z0-9_]/g, '_');
  return `<<<UNTRUSTED_${tag}>>>\n${safe}\n<<<END_UNTRUSTED_${tag}>>>`;
}

/**
 * ai_generated_code: providers may report abbreviated hashes (Bitbucket Cloud uses 12 chars),
 * so two SHAs are the same commit when either is a prefix of the other.
 */
export function commitShasMatchPure(left?: string | null, right?: string | null): boolean {
  const a = (left || '').trim().toLowerCase();
  const b = (right || '').trim().toLowerCase();
  if (!a || !b) return false;
  return a === b || a.startsWith(b) || b.startsWith(a);
}

/**
 * ai_generated_code: true only when both SHAs are present and they are not the same commit.
 */
export function isStaleHeadPure(reviewedSha?: string | null, liveSha?: string | null): boolean {
  if (!reviewedSha || !liveSha) return false;
  return !commitShasMatchPure(reviewedSha, liveSha);
}

export function computeFindingFingerprintPure(
  category: string,
  filePath: string | null | undefined,
  title: string
): string {
  const normCategory = (category || 'general').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const normFile = (filePath || 'global').toLowerCase().replace(/^\.?\//, '').trim();
  const normTitle = (title || '')
    .toLowerCase()
    .replace(/\bline\s*\d+\b/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .slice(0, 8)
    .join(' ');

  return crypto
    .createHash('sha256')
    .update(`${normCategory}|${normFile}|${normTitle}`)
    .digest('hex')
    .slice(0, 24);
}

const JIRA_KEY_REGEX = /\b([A-Z][A-Z0-9]{1,14}-\d+)\b/g;

export function extractJiraKeysPure(
  sources: Array<string | null | undefined>,
  explicitKeys: string[] = []
): string[] {
  const seen = new Set<string>();
  const result: string[] = [];

  const add = (key: string) => {
    const norm = key.trim().toUpperCase();
    if (!/^[A-Z][A-Z0-9]{1,14}-\d+$/.test(norm)) return;
    if (!seen.has(norm)) {
      seen.add(norm);
      result.push(norm);
    }
  };

  for (const k of explicitKeys) {
    if (k) add(k);
  }

  for (const src of sources) {
    if (!src) continue;
    let match: RegExpExecArray | null;
    JIRA_KEY_REGEX.lastIndex = 0;
    while ((match = JIRA_KEY_REGEX.exec(src)) !== null) {
      add(match[1]);
    }
  }

  return result;
}

export function adfToPlainTextPure(node: any): string {
  if (!node) return '';
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(adfToPlainTextPure).join('');

  switch (node.type) {
    case 'text':
      return node.text || '';
    case 'hardBreak':
      return '\n';
    case 'mention':
      return node.attrs?.text || '@user';
    case 'inlineCard':
      return node.attrs?.url || '';
    case 'paragraph':
    case 'heading':
    case 'blockquote':
      return `${(node.content || []).map(adfToPlainTextPure).join('')}\n`;
    case 'codeBlock':
      return `\n\`\`\`\n${(node.content || []).map(adfToPlainTextPure).join('')}\n\`\`\`\n`;
    case 'bulletList':
    case 'orderedList':
    case 'taskList':
      return `${(node.content || []).map(adfToPlainTextPure).join('')}\n`;
    case 'listItem':
    case 'taskItem': {
      const prefix = node.attrs?.state === 'DONE' ? '- [x] ' : '- ';
      return `${prefix}${(node.content || []).map(adfToPlainTextPure).join('').trim()}\n`;
    }
    case 'doc':
      return (node.content || []).map(adfToPlainTextPure).join('\n').trim();
    default:
      if (Array.isArray(node.content)) {
        return node.content.map(adfToPlainTextPure).join('');
      }
      return '';
  }
}

export function extractAcceptanceCriteriaPure(descriptionText: string): string[] {
  if (!descriptionText) return [];
  const lines = descriptionText.split(/\r?\n/).map((l) => l.trim());
  const acLines: string[] = [];

  let inAcSection = false;
  for (const line of lines) {
    if (/^(?:#+\s*)?(?:acceptance criteria|ac|requirements|definition of done|expected behavior)\s*:?$/i.test(line)) {
      inAcSection = true;
      continue;
    }
    if (inAcSection && /^#+\s+/.test(line)) {
      inAcSection = false;
      continue;
    }
    if (inAcSection) {
      const cleaned = line.replace(/^[-*•\d.)\[\]x\s]+/i, '').trim();
      if (cleaned.length > 4) {
        acLines.push(cleaned);
      }
    }
  }

  if (acLines.length === 0) {
    for (const line of lines) {
      if (/^(?:-\s*\[[ x]\]|[-*•]\s+|\d+\.\s+)/i.test(line)) {
        const cleaned = line.replace(/^(?:-\s*\[[ x]\]|[-*•]|\d+\.)\s*/i, '').trim();
        if (cleaned.length > 6) acLines.push(cleaned);
      }
    }
  }

  return Array.from(new Set(acLines)).slice(0, 25);
}

export function splitBitbucketDiffByFilePure(rawDiff: string): Array<{ filePath: string; diffChunk: string }> {
  if (!rawDiff) return [];
  const chunks = rawDiff.split(/^diff --git /m).filter((c) => c.trim().length > 0);
  return chunks.map((chunk) => {
    const fullChunk = `diff --git ${chunk}`;
    const firstLine = chunk.split('\n')[0] || '';
    const match = firstLine.match(/a\/(.+?)\s+b\/(.+)/);
    const filePath = match?.[2] || match?.[1] || 'unknown';
    return { filePath: filePath.trim(), diffChunk: fullChunk };
  });
}

export function consolidateAgentFindingsPure<
  T extends {
    category: string;
    title: string;
    description: string;
    severity: string;
    confidence: number;
    filePath?: string | null;
    lineStart?: number | null;
    lineEnd?: number | null;
    evidence: string;
    recommendedCorrection?: string | null;
    suggestedComment?: string | null;
  },
>(agentResults: Array<{ agentName: string; findings: T[] }>) {
  const byFingerprint = new Map<
    string,
    T & { fingerprint: string; agentName: string; mergedAgents: string[] }
  >();

  for (const agent of agentResults) {
    for (const f of agent.findings) {
      const fp = computeFindingFingerprintPure(f.category, f.filePath, f.title);
      const existing = byFingerprint.get(fp);

      if (!existing) {
        byFingerprint.set(fp, {
          ...f,
          fingerprint: fp,
          agentName: agent.agentName,
          mergedAgents: [agent.agentName],
        });
      } else {
        if (!existing.mergedAgents.includes(agent.agentName)) {
          existing.mergedAgents.push(agent.agentName);
        }
        if ((SEVERITY_RANK[f.severity] || 0) > (SEVERITY_RANK[existing.severity] || 0)) {
          existing.severity = f.severity;
        }
        existing.confidence = Math.max(existing.confidence, f.confidence);
        if (!existing.lineStart && f.lineStart) {
          existing.lineStart = f.lineStart;
          existing.lineEnd = f.lineEnd;
        }
        if (f.evidence && !existing.evidence.includes(f.evidence)) {
          existing.evidence = `${existing.evidence}\n[${agent.agentName}] ${f.evidence}`;
        }
        if (
          f.recommendedCorrection &&
          (!existing.recommendedCorrection ||
            f.recommendedCorrection.length > existing.recommendedCorrection.length)
        ) {
          existing.recommendedCorrection = f.recommendedCorrection;
        }
        if (
          f.suggestedComment &&
          (!existing.suggestedComment || f.suggestedComment.length > existing.suggestedComment.length)
        ) {
          existing.suggestedComment = f.suggestedComment;
        }
      }
    }
  }

  return Array.from(byFingerprint.values()).sort(
    (a, b) => (SEVERITY_RANK[b.severity] || 0) - (SEVERITY_RANK[a.severity] || 0)
  );
}

/**
 * Lightweight in-memory sliding-window rate limiter for mutation/LLM endpoints.
 */
export class SlidingWindowRateLimiter {
  private readonly hits = new Map<string, number[]>();
  private readonly maxRequests: number;
  private readonly windowMs: number;

  constructor(maxRequests: number, windowMs: number) {
    this.maxRequests = maxRequests;
    this.windowMs = windowMs;
  }

  public check(key: string, nowMs = Date.now()): { allowed: boolean; retryAfterSeconds: number; remaining: number } {
    const cutoff = nowMs - this.windowMs;
    const list = (this.hits.get(key) || []).filter((ts) => ts > cutoff);

    if (list.length >= this.maxRequests) {
      const oldest = list[0];
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + this.windowMs - nowMs) / 1000));
      this.hits.set(key, list);
      return { allowed: false, retryAfterSeconds, remaining: 0 };
    }

    list.push(nowMs);
    this.hits.set(key, list);
    if (this.hits.size > 2000) {
      const firstKey = this.hits.keys().next().value;
      if (firstKey) this.hits.delete(firstKey);
    }
    return {
      allowed: true,
      retryAfterSeconds: 0,
      remaining: Math.max(0, this.maxRequests - list.length),
    };
  }
}

/**
 * Splits a large unified diff into size-bounded batches on file boundaries so
 * large PRs can be summarized/reviewed across all modified files.
 */
export function chunkDiffForLargePrPure(
  rawDiff: string,
  maxBatchChars = 28000
): Array<{ batchIndex: number; files: string[]; diffText: string }> {
  const fileChunks = splitBitbucketDiffByFilePure(rawDiff);
  if (fileChunks.length === 0) return [];

  const batches: Array<{ batchIndex: number; files: string[]; diffText: string }> = [];
  let currentFiles: string[] = [];
  let currentText = '';

  for (const fc of fileChunks) {
    const piece =
      fc.diffChunk.length > maxBatchChars
        ? `${fc.diffChunk.slice(0, maxBatchChars)}\n... [single-file diff truncated at ${maxBatchChars} chars] ...`
        : fc.diffChunk;

    if (currentText.length > 0 && currentText.length + piece.length + 1 > maxBatchChars) {
      batches.push({
        batchIndex: batches.length,
        files: currentFiles,
        diffText: currentText,
      });
      currentFiles = [];
      currentText = '';
    }

    currentFiles.push(fc.filePath);
    currentText = currentText ? `${currentText}\n${piece}` : piece;
  }

  if (currentText.length > 0) {
    batches.push({
      batchIndex: batches.length,
      files: currentFiles,
      diffText: currentText,
    });
  }

  return batches;
}

/**
 * Extracts exported TypeScript/JavaScript/Python/Go symbol names from diff/source lines
 * to help locate reverse consumers across the repository.
 */
export function extractExportedSymbolsPure(text: string): string[] {
  if (!text) return [];
  const symbols = new Set<string>();
  const patterns = [
    /\bexport\s+(?:async\s+)?(?:class|function|interface|type|enum|const)\s+([A-Za-z_][A-Za-z0-9_]{2,})/g,
    /^[+-]?\s*(?:def|class|func)\s+([A-Za-z_][A-Za-z0-9_]{2,})/gm,
  ];
  for (const re of patterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      if (m[1]) symbols.add(m[1]);
    }
  }
  return Array.from(symbols).slice(0, 20);
}

export interface SandboxRunnerSpec {
  stack: 'NODE' | 'PYTHON' | 'GO' | 'NONE';
  dockerImage: string;
  command: string;
  reason?: string;
}

/**
 * Detects the appropriate isolated container image and test command from repository files.
 */
export function detectSandboxRunnerPure(
  repoFiles: Array<{ path: string; content: string }>,
  changedFiles: string[] = []
): SandboxRunnerSpec {
  const byPath = new Map(repoFiles.map((f) => [f.path.toLowerCase(), f.content]));

  const pkgRaw = byPath.get('package.json');
  if (pkgRaw) {
    try {
      const pkg = JSON.parse(pkgRaw);
      const testScript = String(pkg?.scripts?.test || '');
      if (testScript && !testScript.includes('no test specified')) {
        return {
          stack: 'NODE',
          dockerImage: 'node:20-alpine',
          command: 'npm test',
        };
      }
    } catch {
      // Ignore malformed package.json
    }
  }

  if (byPath.has('go.mod') || changedFiles.some((f) => f.endsWith('_test.go'))) {
    return {
      stack: 'GO',
      dockerImage: 'golang:1.22-alpine',
      command: 'go test ./...',
    };
  }

  if (
    byPath.has('pyproject.toml') ||
    byPath.has('pytest.ini') ||
    changedFiles.some((f) => /(?:^|\/)test_[^/]+\.py$|_test\.py$/i.test(f))
  ) {
    return {
      stack: 'PYTHON',
      dockerImage: 'python:3.12-alpine',
      command: 'python -m pytest -q',
    };
  }

  return {
    stack: 'NONE',
    dockerImage: '',
    command: '',
    reason: 'No runnable Node, Python, or Go test configuration detected in repository files.',
  };
}

/**
 * Splits a markdown solution/architecture document into size-bounded sections on heading boundaries
 * so large solution plans index cleanly into SemanticMemory and fit within agent context windows.
 */
export function chunkMarkdownDocumentPure(
  baseTitle: string,
  markdown: string,
  maxSectionChars = 4500
): Array<{ sectionTitle: string; content: string }> {
  const clean = (markdown || '').trim();
  if (!clean) return [];
  if (clean.length <= maxSectionChars) {
    return [{ sectionTitle: baseTitle, content: clean }];
  }

  const rawSections = clean.split(/(?=^#{1,2}\s+)/m).filter((s) => s.trim().length > 0);
  const results: Array<{ sectionTitle: string; content: string }> = [];
  let buffer = '';
  let currentHeading = baseTitle;

  const flush = () => {
    const trimmed = buffer.trim();
    if (!trimmed) return;
    if (trimmed.length <= maxSectionChars) {
      results.push({ sectionTitle: currentHeading, content: trimmed });
    } else {
      for (let offset = 0; offset < trimmed.length; offset += maxSectionChars) {
        const partNum = Math.floor(offset / maxSectionChars) + 1;
        results.push({
          sectionTitle: `${currentHeading} (Part ${partNum})`,
          content: trimmed.slice(offset, offset + maxSectionChars),
        });
      }
    }
    buffer = '';
  };

  for (const sec of rawSections) {
    const firstLine = sec.split(/\r?\n/)[0] || '';
    const headingMatch = firstLine.match(/^#{1,2}\s+(.+)/);
    const secHeading = headingMatch ? `${baseTitle} — ${headingMatch[1].trim()}` : baseTitle;

    if (buffer.length > 0 && buffer.length + sec.length > maxSectionChars) {
      flush();
      currentHeading = secHeading;
    } else if (buffer.length === 0) {
      currentHeading = secHeading;
    }

    buffer = buffer ? `${buffer}\n\n${sec}` : sec;
  }

  flush();
  return results;
}

/**
 * Hybrid relevance score combining 64-D vector similarity, query keyword overlap,
 * repository scope match, and pinned solution-plan priority.
 */
export function scoreKnowledgeRelevancePure(params: {
  vectorSimilarity: number;
  queryText: string;
  docTitle: string;
  docContent: string;
  docRepository?: string | null;
  targetRepository: string;
  entityType: string;
  pinned?: boolean;
}): number {
  let score = params.vectorSimilarity;

  const docRepo = (params.docRepository || '*').trim().toLowerCase();
  const targetRepo = (params.targetRepository || '').trim().toLowerCase();
  if (docRepo === targetRepo && targetRepo) {
    score += 0.25;
  } else if (docRepo !== '*' && docRepo !== targetRepo) {
    // Penalize docs explicitly scoped to a different repository
    score -= 0.4;
  }

  if (params.pinned || params.entityType === 'SOLUTION_PLAN' || params.entityType === 'BUSINESS_PLAN') {
    score += 0.2;
  }

  const queryTokens = Array.from(
    new Set(
      (params.queryText || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .split(/\s+/)
        .filter((t) => t.length >= 4)
    )
  ).slice(0, 25);

  if (queryTokens.length > 0) {
    const haystack = `${params.docTitle}\n${params.docContent}`.toLowerCase();
    let hits = 0;
    for (const tok of queryTokens) {
      if (haystack.includes(tok)) hits++;
    }
    score += Math.min(0.3, (hits / queryTokens.length) * 0.45);
  }

  return Number(Math.max(0, score).toFixed(4));
}
