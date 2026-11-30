import type {
  IReranker,
  RerankProviderResult,
  RerankRequest,
} from '../../domain/rerank.js';

interface JinaRerankResponse {
  results?: Array<{
    index: number;
    relevance_score: number;
  }>;
  usage?: {
    total_tokens?: number;
  };
}

/**
 * Jina AI Reranker REST adapter (https://api.jina.ai/v1/rerank) using native fetch.
 * Free API keys receive 100 RPM and 100,000 TPM.
 */
export class JinaReranker implements IReranker {
  public readonly providerName = 'jina' as const;
  private readonly endpoint: string;

  constructor(
    private readonly apiKey: string,
    public readonly modelName = 'jina-reranker-v2-base-multilingual',
    endpoint = 'https://api.jina.ai/v1/rerank',
  ) {
    this.endpoint = endpoint;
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

    const documents = request.candidates.map((c) => {
      const heading = c.headingPath.length > 0 ? `${c.documentTitle} > ${c.headingPath.join(' > ')}` : c.documentTitle;
      return `[${heading}]\n${c.content}`;
    });

    const response = await fetch(this.endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        model: this.modelName,
        query: request.query,
        documents,
        top_n: Math.min(request.topN, documents.length),
      }),
    });

    if (!response.ok) {
      const bodyText = await response.text().catch(() => '');
      const err = Object.assign(
        new Error(`Jina Rerank HTTP ${response.status}: ${bodyText.slice(0, 240)}`),
        { status: response.status },
      );
      throw err;
    }

    const payload = (await response.json()) as JinaRerankResponse;
    const rawResults = payload.results ?? [];
    const totalTokens = payload.usage?.total_tokens ?? 0;

    // Reference paid-tier rate ~$0.05 / 1M tokens ($0 on free allowance)
    const referenceProductionCostUsd = Number(((totalTokens / 1_000_000) * 0.05).toFixed(6));

    return {
      provider: this.providerName,
      model: this.modelName,
      results: rawResults.map((item) => ({
        index: item.index,
        relevanceScore: Number(item.relevance_score.toFixed(4)),
      })),
      latencyMs: Math.round(performance.now() - startedAt),
      billedTokens: totalTokens,
      estimatedCostUsd: 0,
      referenceProductionCostUsd,
    };
  }
}