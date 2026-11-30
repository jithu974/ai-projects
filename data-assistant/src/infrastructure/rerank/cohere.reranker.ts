import type {
  IReranker,
  RerankProviderResult,
  RerankRequest,
} from '../../domain/rerank.js';

interface CohereV2RerankResponse {
  results?: Array<{
    index: number;
    relevance_score: number;
  }>;
  meta?: {
    billed_units?: {
      search_units?: number;
    };
  };
}

/**
 * Cohere Rerank API v2 adapter using Node 22 native fetch (zero extra SDK bloat).
 * Works with free Cohere Trial API keys (10 RPM, 1,000 calls/month).
 */
export class CohereReranker implements IReranker {
  public readonly providerName = 'cohere' as const;
  private readonly endpoint: string;

  constructor(
    private readonly apiKey: string,
    public readonly modelName = 'rerank-v3.5',
    endpoint = 'https://api.cohere.com/v2/rerank',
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
        new Error(`Cohere Rerank HTTP ${response.status}: ${bodyText.slice(0, 240)}`),
        { status: response.status },
      );
      throw err;
    }

    const payload = (await response.json()) as CohereV2RerankResponse;
    const rawResults = payload.results ?? [];
    const searchUnits = payload.meta?.billed_units?.search_units ?? 1;

    // Cohere production reference pricing: ~$2.00 per 1,000 search units ($0.002/unit); $0 on Trial key
    const referenceProductionCostUsd = Number((searchUnits * 0.002).toFixed(6));

    return {
      provider: this.providerName,
      model: this.modelName,
      results: rawResults.map((item) => ({
        index: item.index,
        relevanceScore: Number(item.relevance_score.toFixed(4)),
      })),
      latencyMs: Math.round(performance.now() - startedAt),
      billedSearchUnits: searchUnits,
      estimatedCostUsd: 0,
      referenceProductionCostUsd,
    };
  }
}