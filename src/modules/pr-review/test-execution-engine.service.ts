import { Integration } from '@prisma/client';
import { prisma } from '../../common/prisma';
import { AgentTestScenarioOutput, FullReviewContext } from './pr-review.types';
export class TestExecutionEngineService {
  // Saves the test scenarios the review suggests and the CI result, if the integration reports one.
  // Nxt Work Suite never runs code from a pull request.
  public static async executeAndRecordTests(params: {
    iterationId: string;
    integration: Integration;
    context: FullReviewContext;
    generatedScenarios: AgentTestScenarioOutput[];
  }) {
    const { iterationId, integration, context, generatedScenarios } = params;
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

    // 2. Result reported by CI
    const ciStatus = (integration.config as any)?.lastCiCheckStatus || (context as any)?.ciCheckStatus || null;
    const ciRun = await prisma.aiPrReviewTestRun.create({
      data: {
        iterationId,
        kind: 'UNIT',
        name: 'CI status',
        status: ciStatus === 'PASSED' ? 'PASSED' : ciStatus === 'FAILED' ? 'FAILED' : 'NOT_EXECUTED',
        isolationMode: 'NONE',
        reason: ciStatus
          ? `Ingested CI check-run status: ${ciStatus}.`
          : 'No CI result was reported for this pull request.',
      },
    });
    createdRuns.push(ciRun);
    return createdRuns;
  }
}
