import { randomUUID } from 'node:crypto';
import multipart from '@fastify/multipart';
import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import {
  hasZodFastifySchemaValidationErrors,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import type { AskQuestionUseCase } from '../application/ask-question.js';
import { CheckReadinessUseCase } from '../application/check-readiness.js';
import type { IngestDocumentUseCase } from '../application/ingest-document.js';
import type { VectorSearchUseCase } from '../application/vector-search.js';
import type { IHealthCheckable } from '../domain/health.js';
import type { IRetriever } from '../domain/rag.js';
import type { ContextBuilder } from '../generation/context-builder.js';
import { buildLoggerOptions } from '../observability/logger.js';
import type { RetrievalBenchmarkService } from '../retrieval/benchmark.js';
import type { RerankerService } from '../infrastructure/rerank/reranker.service.js';
import type { AppConfig } from '../shared/config.js';
import { AppError } from '../shared/errors.js';
import { createAskRoutes } from './routes/ask.routes.js';
import { createDocumentRoutes } from './routes/document.routes.js';
import { createHealthRoutes } from './routes/health.routes.js';
import { createSearchRoutes } from './routes/search.routes.js';

export interface ServerDependencies {
  config: AppConfig;
  healthChecks: readonly IHealthCheckable[];
  ingestUseCase?: IngestDocumentUseCase | undefined;
  vectorSearchUseCase?: VectorSearchUseCase | undefined;
  advancedRetriever?: IRetriever | undefined;
  benchmarkService?: RetrievalBenchmarkService | undefined;
  rerankerService?: RerankerService | undefined;
  contextBuilder?: ContextBuilder | undefined;
  askQuestionUseCase?: AskQuestionUseCase | undefined;
}

const MULTIPART_CLIENT_ERROR_MAP: Record<string, { statusCode: number; code: string }> = {
  FST_REQ_FILE_TOO_LARGE: { statusCode: 413, code: 'PAYLOAD_TOO_LARGE' },
  FST_FILES_LIMIT: { statusCode: 400, code: 'VALIDATION_ERROR' },
  FST_INVALID_MULTIPART_CONTENT_TYPE: { statusCode: 400, code: 'VALIDATION_ERROR' },
  FST_PARTS_LIMIT: { statusCode: 400, code: 'VALIDATION_ERROR' },
};

function isFastifyError(err: unknown): err is FastifyError {
  return err instanceof Error && 'code' in err && typeof (err as FastifyError).code === 'string';
}

export function buildServer({
  config,
  healthChecks,
  ingestUseCase,
  vectorSearchUseCase,
  advancedRetriever,
  benchmarkService,
  rerankerService,
  contextBuilder,
  askQuestionUseCase,
}: ServerDependencies): FastifyInstance {
  const app = Fastify({
    logger: buildLoggerOptions(config) ?? false,
    genReqId: (req) => {
      const incoming = req.headers['x-request-id'];
      return typeof incoming === 'string' && incoming.length > 0 ? incoming : randomUUID();
    },
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  // Enforce streaming upload caps before files buffer in RAM
  app.register(multipart, {
    limits: {
      files: 1,
      fields: 5,
      fileSize: config.MAX_UPLOAD_SIZE_MB * 1024 * 1024,
    },
  });

  // Propagate correlation ID on every HTTP response
  app.addHook('onSend', async (request, reply) => {
    reply.header('x-request-id', request.id);
  });

  // Centralized exception handler
  app.setErrorHandler((err, request, reply) => {
    if (hasZodFastifySchemaValidationErrors(err)) {
      return reply.status(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Request validation failed',
          requestId: request.id,
          details: err.validation,
        },
      });
    }

    if (err instanceof AppError) {
      if (!err.isOperational) {
        request.log.error({ err }, 'Non-operational AppError');
      } else {
        request.log.warn({ err, code: err.code }, err.message);
      }
      return reply.status(err.statusCode).send({
        error: {
          code: err.code,
          message: err.message,
          requestId: request.id,
          ...(err.details !== undefined ? { details: err.details } : {}),
        },
      });
    }

    if (isFastifyError(err)) {
      const mappedMultipart = MULTIPART_CLIENT_ERROR_MAP[err.code];
      if (mappedMultipart) {
      request.log.warn({ err, code: err.code }, err.message);
      return reply.status(mappedMultipart.statusCode).send({
        error: {
          code: mappedMultipart.code,
          message: err.message,
          requestId: request.id,
        },
      });
      }
    }

    request.log.error({ err }, 'Unhandled exception');
    return reply.status(500).send({
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: 'An unexpected error occurred',
        requestId: request.id,
      },
    });
  });

  const checkReadiness = new CheckReadinessUseCase(
    healthChecks,
    config.HEALTH_CHECK_TIMEOUT_MS,
  );
  app.register(createHealthRoutes(checkReadiness));

  if (ingestUseCase) {
    app.register(createDocumentRoutes(ingestUseCase), { prefix: '/api/v1' });
  }

  if (vectorSearchUseCase) {
    app.register(
      createSearchRoutes({
        vectorSearchUseCase,
        advancedRetriever,
        benchmarkService,
        rerankerService,
        contextBuilder,
      }),
    );
  }

  if (askQuestionUseCase) {
    app.register(createAskRoutes(askQuestionUseCase));
  }

  return app;
}