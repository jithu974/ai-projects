import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { AskQuestionUseCase } from '../../application/ask-question.js';
import { SUPPORTED_MIME_TYPES } from '../../domain/document.js';

const askHeadersSchema = z.object({
  'x-tenant-id': z.uuid(),
});

const askBodySchema = z.object({
  question: z.string().trim().min(3).max(2000),
  topK: z.number().int().min(1).max(20).optional(),
  scoreThreshold: z.number().min(-1).max(1).optional(),
  filters: z
    .object({
      documentIds: z.array(z.uuid()).max(50).optional(),
      mimeTypes: z.array(z.enum(SUPPORTED_MIME_TYPES)).optional(),
      chunkTypes: z.array(z.enum(['text', 'table', 'list', 'code'])).optional(),
    })
    .optional(),
  retrieval: z
    .object({
      strategy: z.enum(['dense', 'keyword', 'hybrid', 'auto']).optional(),
      fusionMethod: z.enum(['rrf', 'weighted']).optional(),
      rrfK: z.number().int().min(1).max(200).optional(),
      denseWeight: z.number().min(0).max(1).optional(),
      keywordWeight: z.number().min(0).max(1).optional(),
      queryEnhancement: z.enum(['none', 'rewrite', 'expand', 'multi_query', 'hyde']).optional(),
      parentDocumentRetrieval: z.boolean().optional(),
    })
    .optional(),
  rerank: z
    .object({
      enabled: z.boolean().optional(),
      candidateTopK: z.number().int().min(5).max(50).optional(),
      topN: z.number().int().min(1).max(15).optional(),
      minScore: z.number().min(0).max(1).optional(),
    })
    .optional(),
  context: z
    .object({
      ordering: z.enum(['lost_in_the_middle', 'score_desc']).optional(),
      compressionEnabled: z.boolean().optional(),
      maxContextTokens: z.number().int().min(200).max(8000).optional(),
    })
    .optional(),
  conversationHistory: z
    .array(
      z.object({
        role: z.enum(['user', 'assistant']),
        content: z.string().trim().min(1).max(2000),
      }),
    )
    .max(10)
    .optional(),
  includeDebug: z.boolean().optional(),
});

export function createAskRoutes(askQuestionUseCase: AskQuestionUseCase): FastifyPluginAsyncZod {
  return async (app) => {
    app.post(
      '/api/v1/ask',
      {
        schema: {
          headers: askHeadersSchema,
          body: askBodySchema,
        },
      },
      async (request) => {
        const {
          question,
          topK,
          scoreThreshold,
          filters,
          retrieval,
          rerank,
          context,
          conversationHistory,
          includeDebug,
        } = request.body;

        return askQuestionUseCase.execute({
          tenantId: request.headers['x-tenant-id'],
          question,
          topK,
          scoreThreshold,
          filters,
          retrieval,
          rerank,
          context,
          conversationHistory,
          includeDebug,
        });
      },
    );
  };
}