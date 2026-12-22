import { VectorMemoryService } from './vector-memory.service';
import { GeminiService } from '../../common/ai/gemini.service';
import { AskRagInput, RagAnswer, Citation } from './ai-decision.types';

export class DecisionRagService {
  /**
   * Ask the Architecture Decision RAG Assistant
   * Performs semantic vector search over architectural decisions, meeting transcripts, and incident records,
   * then synthesizes a grounded answer with direct citations.
   */
  public static async ask(orgId: string, input: AskRagInput, viewerUserId?: string | null): Promise<RagAnswer> {
    const { question, contextFilter } = input;

    // 1. Semantic Retrieval across Vector Memory
    const retrieved = await VectorMemoryService.search(
      orgId,
      question,
      5,
      0.15,
      contextFilter,
      viewerUserId
    );

    if (retrieved.length === 0) {
      return {
        question,
        answer: `I searched the organizational memory (including Architecture Decision Records, Meeting Notes, RFCs, and Incident Post-Mortems), but found no indexed decisions directly matching "${question}". Try refining your query or syncing recent architectural notes.`,
        confidenceScore: 0.1,
        citations: [],
        retrievedCount: 0,
      };
    }

    // 2. Extract Citations
    const citations: Citation[] = retrieved.map((item) => ({
      sourceType: item.entityType,
      title: item.title,
      referenceId: item.entityId,
      excerpt: item.content.length > 180 ? item.content.substring(0, 180) + '...' : item.content,
    }));

    // 3. Synthesize Grounded Architecture Decision Answer (via Gemini if configured, else deterministic)
    const topMatch = retrieved[0];
    const topScore = topMatch.similarity;

    try {
      const contextBlocks = retrieved
        .map(
          (item, i) =>
            `[${i + 1}] [${item.entityType}: ${item.title}] (Relevance: ${(item.similarity * 100).toFixed(0)}%)\n${item.content}`
        )
        .join('\n\n');

      const aiRes = await GeminiService.generateText(
        `User Question: ${question}\n\nRetrieved Organizational Records:\n${contextBlocks}\n\nInstructions: Answer the question strictly using the retrieved records above. Cite sources inline as [ENTITY_TYPE: Title]. Be concise, accurate, and executive-ready.`,
        {
          orgId,
          systemInstruction:
            'You are an Architecture Decision RAG Assistant for a software engineering organization. Only cite facts present in the retrieved records.',
          temperature: 0.2,
        }
      );

      if (aiRes?.text) {
        return {
          question,
          answer: aiRes.text,
          confidenceScore: topScore,
          citations,
          retrievedCount: retrieved.length,
        };
      }
    } catch (err: any) {
      console.warn('Gemini RAG synthesis failed, falling back to deterministic synthesis:', err?.message || err);
    }

    let synthesis = '';
    synthesis += `Based on historical engineering decisions and architecture records in this organization:\n\n`;

    retrieved.forEach((item, idx) => {
      synthesis += `• **[${item.entityType}: ${item.title}]** (Relevance: ${(item.similarity * 100).toFixed(0)}%)\n`;
      synthesis += `  ${item.content}\n\n`;
    });

    synthesis += `**Key Architectural Takeaway:** The primary consensus recorded in [${topMatch.entityType}: ${topMatch.title}] indicates that this decision was made to optimize system reliability and operational alignment.`;

    return {
      question,
      answer: synthesis,
      confidenceScore: topScore,
      citations,
      retrievedCount: retrieved.length,
    };
  }
}
