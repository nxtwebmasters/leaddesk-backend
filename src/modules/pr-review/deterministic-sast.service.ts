// ai_generated_code: Deterministic secret, migration, and dependency grounding facts for PR review agents
export interface GroundedFact {
  category: 'SECRET' | 'MIGRATION' | 'DEPENDENCY' | 'TEST_DELETION' | 'SARIF';
  severity: 'CRITICAL' | 'HIGH' | 'MEDIUM';
  title: string;
  evidence: string;
  filePath?: string | null;
}

const SECRET_PATTERNS = [
  /AKIA[0-9A-Z]{16}/,
  /ghp_[A-Za-z0-9]{20,}/,
  /xox[baprs]-[A-Za-z0-9-]{10,}/,
  /-----BEGIN (?:RSA |OPENSSH |EC )?PRIVATE KEY-----/,
  /(?:api[_-]?key|secret|token)\s*[:=]\s*['"][A-Za-z0-9_\-]{16,}['"]/i,
];

export class DeterministicSastService {
  public static analyze(diffText: string, changedFiles: string[]): GroundedFact[] {
    const facts: GroundedFact[] = [];
    const lines = String(diffText || '').split('\n');
    for (const line of lines) {
      if (!line.startsWith('+') || line.startsWith('+++')) continue;
      for (const pattern of SECRET_PATTERNS) {
        if (pattern.test(line)) {
          facts.push({
            category: 'SECRET',
            severity: 'CRITICAL',
            title: 'Potential secret material added in diff',
            evidence: line.slice(0, 240),
          });
          break;
        }
      }
      if (/DROP\s+TABLE|DROP\s+COLUMN|TRUNCATE\s+TABLE/i.test(line)) {
        facts.push({
          category: 'MIGRATION',
          severity: 'HIGH',
          title: 'Destructive schema change detected',
          evidence: line.slice(0, 240),
        });
      }
    }

    const lockfileTouched = changedFiles.some((f) => /package-lock\.json|pnpm-lock\.yaml|yarn\.lock|poetry\.lock|go\.sum/.test(f));
    if (lockfileTouched) {
      facts.push({
        category: 'DEPENDENCY',
        severity: 'MEDIUM',
        title: 'Lockfile changed',
        evidence: changedFiles.filter((f) => /lock|go\.sum/.test(f)).join(', '),
      });
    }

    const deletedTests = changedFiles.filter((f) => /\.(spec|test)\.(t|j)sx?$/.test(f) && diffText.includes(`--- a/${f}`));
    if (deletedTests.length) {
      facts.push({
        category: 'TEST_DELETION',
        severity: 'HIGH',
        title: 'Test files removed',
        evidence: deletedTests.join(', '),
      });
    }
    return facts;
  }

  public static blastRadius(changedFiles: string[], facts: GroundedFact[]) {
    const securityTouched = changedFiles.some((f) => /auth|security|crypto|secret|permission/i.test(f));
    const migrationTouched = changedFiles.some((f) => /migration|prisma\/schema/i.test(f));
    const score = Math.min(
      100,
      changedFiles.length * 3 + (securityTouched ? 25 : 0) + (migrationTouched ? 20 : 0) + facts.filter((f) => f.severity === 'CRITICAL').length * 15
    );
    return {
      score,
      riskLevel: score >= 70 ? 'HIGH' : score >= 40 ? 'MEDIUM' : 'LOW',
      securityTouched,
      migrationTouched,
      filesChanged: changedFiles.length,
    };
  }

  // ai_generated_code: Convert CI SARIF/ESLint/Semgrep reports into grounded PR review facts
  public static parseSarif(report: any): GroundedFact[] {
    const facts: GroundedFact[] = [];
    const runs = Array.isArray(report?.runs) ? report.runs : Array.isArray(report?.sarif?.runs) ? report.sarif.runs : [];
    for (const run of runs) {
      const results = Array.isArray(run?.results) ? run.results : [];
      for (const result of results.slice(0, 40)) {
        const level = String(result?.level || 'warning').toLowerCase();
        const severity: GroundedFact['severity'] =
          level === 'error' ? 'HIGH' : level === 'note' ? 'MEDIUM' : 'MEDIUM';
        const location = result?.locations?.[0]?.physicalLocation;
        const filePath = location?.artifactLocation?.uri || null;
        facts.push({
          category: /secret|token|password|credential/i.test(String(result?.ruleId || result?.message?.text || ''))
            ? 'SECRET'
            : 'SARIF',
          severity: /secret|token|password|credential/i.test(String(result?.ruleId || result?.message?.text || ''))
            ? 'CRITICAL'
            : severity,
          title: String(result?.ruleId || run?.tool?.driver?.name || 'SARIF finding').slice(0, 180),
          evidence: String(result?.message?.text || result?.message || 'SARIF result').slice(0, 240),
          filePath,
        });
      }
    }
    return facts;
  }
}
