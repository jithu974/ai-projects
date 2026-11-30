import { z } from 'zod';
import type {
  IReranker,
  RerankProviderResult,
  RerankRequest,
  RerankScoredCandidate,
} from '../../domain/rerank.js';
import type { LlmService } from '../../infrastructure/llm/llm.service.js';

const llmRerankSchema = z.object({
  scores: z.array(
    z.object({
      index: z.number().int().min(0),
      score: z.number().min(0).max(1),
    }),
  ),
});

/**
 * Listwise LLM reranker reusing the configured free-tier LlmService (Gemini Flash-Lite / Groq).
 * Caps candidate previews at 350 chars each so batching 15-25 passages stays inside free TPM quotas.
 */
export class LlmReranker implements IReranker {
  public readonly providerName = 'llm' as const;

  constructor(private readonly llmService: LlmService) {}

  get modelName(): string {
    return this.llmService.modelName;
  }

  async rerank(request: RerankRequest): Promise<RerankProviderResult> {
    const startedAt = performance.now();
    if (request.candidates.length === 0) {
      return {
        provider: this.providerName,
        model: this.modelName,
        results: [],
        latencyMs: 0,
        estimatedCostUsd: 0,
        referenceProductionCostUsd: 0,
      };
    }

    // Cap listwise window to 20 candidates to stay well inside Groq's 8,000 TPM free limit
    const window = request.candidates.slice(0, 20);
    const formattedPassages = window
      .map((c, idx) => {
        const heading =
          c.headingPath.length > 0 ? `${c.documentTitle} > ${c.headingPath.join(' > ')}` : c.documentTitle;
        const preview = c.content.replace(/\s+/g, ' ').trim().slice(0, 350);
        return `[${idx}] (${heading}) ${preview}`;
      })
      .join('\n');

    const res = await this.llmService.generate({
      systemPrompt: [
        'You are a precision search relevance judge.',
        'Score how directly each numbered passage answers the user query on a scale from 0.0 (irrelevant) to 1.0 (exact direct answer).',
        'Output ONLY valid JSON matching: {"scores":[{"index":0,"score":0.95}]}. No markdown fences, no commentary.',
      ].join(' '),
      userPrompt: `Query: ${request.query}\n\nPassages:\n${formattedPassages}\n\nReturn JSON scores for every passage index 0..${window.length - 1}:`,
      temperature: 0.0,
      maxOutputTokens: 350,
    });

    const jsonText = res.text
      .replace(/^```json\s*/i, '')
      .replace(/^```\s*/i, '')
      .replace(/```$/i, '')
      .trim();

    const parsed = llmRerankSchema.parse(JSON.parse(jsonText));

    const validMap = new Map<number, number>();
    for (const item of parsed.scores) {
      if (item.index >= 0 && item.index < window.length) {
        validMap.set(item.index, Number(item.score.toFixed(4)));
      }
    }

    const scored: RerankScoredCandidate[] = Array.from(validMap.entries())
      .map(([index, relevanceScore]) => ({ index, relevanceScore }))
      .sort((a, b) => b.relevanceScore - a.relevanceScore)
      .slice(0, request.topN);

    if (scored.length === 0) {
      throw new Error('LLM reranker returned zero valid scored indices');
    }

    // Reference paid Flash-Lite rate ~$0.10/1M input + $0.40/1M output ($0 on free tier)
    const refCost =
      (res.usage.promptTokens / 1_000_000) * 0.1 +
      (res.usage.completionTokens / 1_000_000) * 0.4;

    return {
      provider: this.providerName,
      model: res.model,
      results: scored,
      latencyMs: Math.round(performance.now() - startedAt),
      billedTokens: res.usage.totalTokens,
      estimatedCostUsd: 0,
      referenceProductionCostUsd: Number(refCost.toFixed(6)),
    };
  }
}