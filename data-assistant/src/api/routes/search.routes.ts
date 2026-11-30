import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { VectorSearchUseCase } from '../../application/vector-search.js';
import { SUPPORTED_MIME_TYPES } from '../../domain/document.js';
import type { IRetriever } from '../../domain/rag.js';
import type { ContextBuilder } from '../../generation/context-builder.js';
import type { RetrievalBenchmarkService } from '../../retrieval/benchmark.js';
import type { RerankerService } from '../../infrastructure/rerank/reranker.service.js';

const searchHeadersSchema = z.object({
  'x-tenant-id': z.uuid(),
});

const filtersSchema = z
  .object({
    documentIds: z.array(z.uuid()).max(50).optional(),
    mimeTypes: z.array(z.enum(SUPPORTED_MIME_TYPES)).optional(),
    chunkTypes: z.array(z.enum(['text', 'table', 'list', 'code'])).optional(),
  })
  .optional();

const retrievalFlagsSchema = z
  .object({
    strategy: z.enum(['dense', 'keyword', 'hybrid', 'auto']).optional(),
    fusionMethod: z.enum(['rrf', 'weighted']).optional(),
    rrfK: z.number().int().min(1).max(200).optional(),
    denseWeight: z.number().min(0).max(1).optional(),
    keywordWeight: z.number().min(0).max(1).optional(),
    queryEnhancement: z.enum(['none', 'rewrite', 'expand', 'multi_query', 'hyde']).optional(),
    parentDocumentRetrieval: z.boolean().optional(),
  })
  .optional();

const conversationTurnSchema = z.object({
  role: z.enum(['user', 'assistant']),
  content: z.string().trim().min(1).max(2000),
});

const vectorSearchBodySchema = z.object({
  query: z.string().trim().min(2).max(2000),
  topK: z.number().int().min(1).max(50).default(5),
  scoreThreshold: z.number().min(-1).max(1).optional(),
  filters: filtersSchema,
});

const hybridSearchBodySchema = z.object({
  query: z.string().trim().min(2).max(2000),
  topK: z.number().int().min(1).max(50).default(5),
  scoreThreshold: z.number().min(-1).max(1).optional(),
  filters: filtersSchema,
  retrieval: retrievalFlagsSchema,
  conversationHistory: z.array(conversationTurnSchema).max(10).optional(),
});

const rerankCompareBodySchema = z.object({
  query: z.string().trim().min(2).max(2000),
  candidateTopK: z.number().int().min(5).max(50).default(30),
  topN: z.number().int().min(1).max(15).default(6),
  minScore: z.number().min(0).max(1).default(0.1),
  maxContextTokens: z.number().int().min(200).max(8000).default(1800),
  ordering: z.enum(['lost_in_the_middle', 'score_desc']).default('lost_in_the_middle'),
  compressionEnabled: z.boolean().default(true),
  filters: filtersSchema,
  retrieval: retrievalFlagsSchema,
});

const benchmarkBodySchema = z.object({
  topK: z.number().int().min(1).max(20).default(5),
  cases: z
    .array(
      z
        .object({
          id: z.string().trim().min(1).max(64),
          query: z.string().trim().min(2).max(1000),
          expectedDocumentIds: z.array(z.uuid()).optional(),
          expectedChunkIds: z.array(z.uuid()).optional(),
          expectedKeywords: z.array(z.string().trim().min(1)).optional(),
        })
        .refine(
          (c) =>
            (c.expectedDocumentIds?.length ?? 0) > 0 ||
            (c.expectedChunkIds?.length ?? 0) > 0 ||
            (c.expectedKeywords?.length ?? 0) > 0,
          {
            message:
              'Each benchmark case must provide expectedDocumentIds, expectedChunkIds, or expectedKeywords',
          },
        ),
    )
    .min(1)
    .max(50),
  strategies: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(64),
        flags: retrievalFlagsSchema.unwrap(),
      }),
    )
    .max(10)
    .optional(),
});

export interface SearchRouteDependencies {
  vectorSearchUseCase: VectorSearchUseCase;
  advancedRetriever?: IRetriever | undefined;
  benchmarkService?: RetrievalBenchmarkService | undefined;
  rerankerService?: RerankerService | undefined;
  contextBuilder?: ContextBuilder | undefined;
}

export function createSearchRoutes(deps: SearchRouteDependencies): FastifyPluginAsyncZod {
  return async (app) => {
    // Phase 4: Direct dense vector search endpoint
    app.post(
      '/api/v1/search/vector',
      {
        schema: {
          headers: searchHeadersSchema,
          body: vectorSearchBodySchema,
        },
      },
      async (request) => {
        const { query, topK, scoreThreshold, filters } = request.body;
        return deps.vectorSearchUseCase.execute({
          tenantId: request.headers['x-tenant-id'],
          query,
          topK,
          scoreThreshold,
          documentIds: filters?.documentIds,
          mimeTypes: filters?.mimeTypes,
          chunkTypes: filters?.chunkTypes,
        });
      },
    );

    // Phase 6: Configurable hybrid / keyword / routed / enhanced search endpoint
    if (deps.advancedRetriever) {
      const retriever = deps.advancedRetriever;
      app.post(
        '/api/v1/search/hybrid',
        {
          schema: {
            headers: searchHeadersSchema,
            body: hybridSearchBodySchema,
          },
        },
        async (request) => {
          const { query, topK, scoreThreshold, filters, retrieval, conversationHistory } =
            request.body;
          return retriever.execute({
            tenantId: request.headers['x-tenant-id'],
            query,
            topK,
            scoreThreshold,
            documentIds: filters?.documentIds,
            mimeTypes: filters?.mimeTypes,
            chunkTypes: filters?.chunkTypes,
            retrieval,
            conversationHistory,
          });
        },
      );
    }

    // Phase 7: Before-vs-After Reranking & Context Engineering Inspector
    if (deps.advancedRetriever && deps.rerankerService && deps.contextBuilder) {
      const retriever = deps.advancedRetriever;
      const reranker = deps.rerankerService;
      const contextBuilder = deps.contextBuilder;

      app.post(
        '/api/v1/search/rerank-compare',
        {
          schema: {
            headers: searchHeadersSchema,
            body: rerankCompareBodySchema,
          },
        },
        async (request) => {
          const {
            query,
            candidateTopK,
            topN,
            minScore,
            maxContextTokens,
            ordering,
            compressionEnabled,
            filters,
            retrieval,
          } = request.body;

          const stage1 = await retriever.execute({
            tenantId: request.headers['x-tenant-id'],
            query,
            topK: candidateTopK,
            documentIds: filters?.documentIds,
            mimeTypes: filters?.mimeTypes,
            chunkTypes: filters?.chunkTypes,
            retrieval,
          });

          const stage2 = await reranker.rerank({
            query,
            candidates: stage1.results,
            topN,
            minScore,
          });

          const builtContext = contextBuilder.build(stage2.chunks, maxContextTokens, {
            query,
            ordering,
            compressionEnabled,
            detectConflicts: true,
          });

          return {
            query,
            stage1: {
              latencyMs: stage1.latencyMs,
              candidateCount: stage1.results.length,
              topBeforeRerank: stage1.results.slice(0, topN).map((c, idx) => ({
                rank: idx + 1,
                chunkId: c.chunkId,
                documentTitle: c.documentTitle,
                pageNumber: c.pageNumber,
                score: c.score,
                excerpt: c.content.slice(0, 160),
              })),
            },
            stage2: {
              provider: stage2.provider,
              model: stage2.model,
              fallbackUsed: stage2.fallbackUsed,
              latencyMs: stage2.latencyMs,
              estimatedCostUsd: stage2.estimatedCostUsd,
              referenceProductionCostUsd: stage2.referenceProductionCostUsd,
              filteredOutCount: stage2.filteredOutCount,
              deltas: stage2.deltas,
            },
            contextEngineering: {
              orderingStrategy: builtContext.orderingStrategy,
              finalChunkCount: builtContext.sources.length,
              totalContextTokens: builtContext.totalContextTokens,
              rawTokensBeforeCompression: builtContext.rawTokensBeforeCompression,
              tokensSavedByCompression: builtContext.tokensSavedByCompression,
              nearDuplicatesRemovedCount: builtContext.nearDuplicatesRemovedCount,
              droppedChunksCount: builtContext.droppedChunksCount,
              conflicts: builtContext.conflicts,
              finalOrderedSources: builtContext.sources,
            },
          };
        },
      );
    }

    // Phase 6: Side-by-side retrieval strategy benchmark endpoint
    if (deps.benchmarkService) {
      const benchmark = deps.benchmarkService;
      app.post(
        '/api/v1/search/benchmark',
        {
          schema: {
            headers: searchHeadersSchema,
            body: benchmarkBodySchema,
          },
        },
        async (request) => {
          return benchmark.run({
            tenantId: request.headers['x-tenant-id'],
            topK: request.body.topK,
            cases: request.body.cases,
            strategies: request.body.strategies,
          });
        },
      );
    }
  };
}