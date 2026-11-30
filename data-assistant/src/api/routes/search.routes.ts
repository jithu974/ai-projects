import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { VectorSearchUseCase } from '../../application/vector-search.js';
import { SUPPORTED_MIME_TYPES } from '../../domain/document.js';
import type { IRetriever } from '../../domain/rag.js';
import type { RetrievalBenchmarkService } from '../../retrieval/benchmark.js';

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
  vectorSearchUseCase: Pick<VectorSearchUseCase, 'execute'>;
  advancedRetriever?: IRetriever | undefined;
  benchmarkService?: RetrievalBenchmarkService | undefined;
}

const hybridSearchBodySchema = z.object({
  query: z.string().trim().min(2).max(2000),
  topK: z.number().int().min(1).max(50).default(5),
  scoreThreshold: z.number().min(-1).max(1).optional(),
  filters: filtersSchema,
  retrieval: retrievalFlagsSchema,
  conversationHistory: z.array(conversationTurnSchema).max(10).optional(),
});

export function createSearchRoutes(
  deps: SearchRouteDependencies
): FastifyPluginAsyncZod {
  return async (app) => {
    app.post(
      '/search/vector',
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
        '/search/hybrid',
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

    // Phase 6: Side-by-side retrieval strategy benchmark endpoint (HitRate@K, Recall@K, MRR, Latency)
    if (deps.benchmarkService) {
      const benchmark = deps.benchmarkService;
      app.post(
        '/search/benchmark',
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