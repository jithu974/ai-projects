import type { FastifyBaseLogger } from 'fastify';
import type { RetrievedChunk } from '../../domain/rag.js';
import type {
  IReranker,
  RerankDelta,
  RerankExecutionResult,
  RerankProviderResult,
} from '../../domain/rerank.js';
import { isHttpTransientError, withRetry } from '../../shared/retry.js';
import { withTimeout } from '../../shared/timeout.js';
import { LexicalCrossFeatureReranker } from './lexical.reranker.js';

export interface RerankerServiceOptions {
  timeoutMs: number;
  maxRetries: number;
  fallbackToLexical: boolean;
  retryBaseDelayMs?: number | undefined;
}

export class RerankerService {
  private readonly fallbackReranker = new LexicalCrossFeatureReranker();

  constructor(
    private readonly primary: IReranker,
    private readonly options: RerankerServiceOptions,
    private readonly logger?: FastifyBaseLogger,
  ) {}

  get providerName() {
    return this.primary.providerName;
  }

  get modelName() {
    return this.primary.modelName;
  }

  async rerank(params: {
    query: string;
    candidates: readonly RetrievedChunk[];
    topN: number;
    minScore?: number | undefined;
  }): Promise<RerankExecutionResult> {
    const startedAt = performance.now();
    const { query, candidates, topN, minScore = 0 } = params;

    if (candidates.length === 0) {
      return {
        provider: this.primary.providerName,
        model: this.primary.modelName,
        fallbackUsed: false,
        inputCandidateCount: 0,
        outputCount: 0,
        filteredOutCount: 0,
        latencyMs: 0,
        estimatedCostUsd: 0,
        referenceProductionCostUsd: 0,
        chunks: [],
        deltas: [],
      };
    }

    let providerResult: RerankProviderResult;
    let fallbackUsed = false;
    let fallbackReason: string | undefined;

    try {
      providerResult = await withRetry(
        () =>
          withTimeout(
            this.primary.rerank({ query, candidates, topN }),
            this.options.timeoutMs,
            `${this.primary.providerName} reranker`,
          ),
        {
          maxRetries: this.options.maxRetries,
          baseDelayMs: this.options.retryBaseDelayMs ?? 500,
          isRetryable: (err) => {
            if (err instanceof Error && err.message.includes('timed out')) return true;
            return isHttpTransientError(err);
          },
          onRetry: (attempt, delayMs, err) => {
            this.logger?.warn(
              {
                provider: this.primary.providerName,
                attempt,
                delayMs,
                err: err instanceof Error ? err.message : String(err),
              },
              'Retrying transient reranker error',
            );
          },
        },
      );
    } catch (err) {
      if (!this.options.fallbackToLexical || this.primary.providerName === 'lexical') {
        throw err;
      }
      fallbackUsed = true;
      fallbackReason = err instanceof Error ? err.message : String(err);
      this.logger?.warn(
        {
          primaryProvider: this.primary.providerName,
          reason: fallbackReason,
        },
        'Primary reranker failed; falling back to local lexical cross-feature reranker',
      );
      providerResult = await this.fallbackReranker.rerank({ query, candidates, topN });
    }

    const rerankedChunks: RetrievedChunk[] = [];
    const deltas: RerankDelta[] = [];
    let filteredOutCount = 0;

    for (const item of providerResult.results) {
      const candidate = candidates[item.index];
      if (!candidate) continue;

      if (item.relevanceScore < minScore) {
        filteredOutCount += 1;
        continue;
      }

      const originalRank = item.index + 1;
      const rerankedRank = rerankedChunks.length + 1;

      rerankedChunks.push({
        ...candidate,
        rerankScore: item.relevanceScore,
        originalRank,
      });

      deltas.push({
        chunkId: candidate.chunkId,
        documentTitle: candidate.documentTitle,
        pageNumber: candidate.pageNumber,
        originalRank,
        rerankedRank,
        rankDelta: originalRank - rerankedRank,
        originalScore: candidate.score,
        rerankScore: item.relevanceScore,
      });
    }

    return {
      provider: providerResult.provider,
      model: providerResult.model,
      fallbackUsed,
      ...(fallbackReason !== undefined ? { fallbackReason } : {}),
      inputCandidateCount: candidates.length,
      outputCount: rerankedChunks.length,
      filteredOutCount,
      latencyMs: Math.round(performance.now() - startedAt),
      estimatedCostUsd: providerResult.estimatedCostUsd,
      referenceProductionCostUsd: providerResult.referenceProductionCostUsd,
      chunks: rerankedChunks,
      deltas,
    };
  }
}