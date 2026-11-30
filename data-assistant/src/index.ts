import { buildServer } from './api/server.js';
import { AskQuestionUseCase } from './application/ask-question.js';
import { IngestDocumentUseCase } from './application/ingest-document.js';
import { VectorSearchUseCase } from './application/vector-search.js';
import { ContextBuilder } from './generation/context-builder.js';
import { PromptBuilder } from './generation/prompt-builder.js';
import { RedisClient } from './infrastructure/cache/redis.js';
import { PostgresClient } from './infrastructure/db/client.js';
import { RedisEmbeddingCache } from './infrastructure/embeddings/embedding-cache.js';
import { EmbeddingService } from './infrastructure/embeddings/embedding.service.js';
import { createEmbeddingProvider } from './infrastructure/embeddings/provider-factory.js';
import { createLlmProvider } from './infrastructure/llm/llm-factory.js';
import { LlmService } from './infrastructure/llm/llm.service.js';
import { IngestionQueue, IngestionWorker } from './infrastructure/queue/ingestion.queue.js';
import { LocalDiskObjectStorage } from './infrastructure/storage/local-disk-storage.js';
import { QdrantVectorStore } from './infrastructure/vector/qdrant-vector-store.js';
import { QdrantVectorClient } from './infrastructure/vector/qdrant.js';
import { ChunkerRegistry } from './ingestion/chunking/chunker-registry.js';
import { Cl100kTokenizer } from './ingestion/chunking/tokenizer.js';
import { ParserRegistry } from './ingestion/parsers/parser-registry.js';
import { AdvancedRetriever } from './retrieval/advanced-retriever.js';
import { RetrievalBenchmarkService } from './retrieval/benchmark.js';
import { PostgresKeywordRetriever } from './retrieval/keyword-retriever.js';
import { QueryEnhancer } from './retrieval/query-enhancer.js';
import { QueryRouter } from './retrieval/query-router.js';
import { createReranker } from './infrastructure/rerank/reranker-factory.js';
import { RerankerService } from './infrastructure/rerank/reranker.service.js';
import { loadConfig } from './shared/config.js';

async function main(): Promise<void> {
  const config = loadConfig();

  // 1. Core infrastructure clients
  const postgres = new PostgresClient(config);
  const redis = new RedisClient(config);
  const qdrant = new QdrantVectorClient(config);
  const storage = new LocalDiskObjectStorage(config.UPLOAD_STORAGE_DIR);
  const ingestionQueue = new IngestionQueue(config);

  // 2. Parsing & chunking registries
  const parserRegistry = ParserRegistry.createDefault();
  const tokenizer = new Cl100kTokenizer(config.TOKENIZER_CACHE_SIZE);
  const chunkerRegistry = ChunkerRegistry.createDefault(tokenizer);

  // 3. Deterministic embedding pipeline & Qdrant Cloud Free Tier vector store
  const embeddingProvider = createEmbeddingProvider(config);
  const embeddingCache = new RedisEmbeddingCache(redis.client);
  const embeddingService = new EmbeddingService(embeddingProvider, embeddingCache, {
    batchSize: config.EMBEDDING_BATCH_SIZE,
    maxRetries: config.EMBEDDING_MAX_RETRIES,
    cacheTtlSeconds: config.EMBEDDING_CACHE_TTL_SEC,
  });

  const vectorStore = new QdrantVectorStore(
    qdrant.client,
    config.QDRANT_COLLECTION_ALIAS,
    config.QDRANT_COLLECTION_PREFIX,
  );

  const physicalCollection = await vectorStore.ensureReady(
    embeddingProvider.modelName,
    embeddingProvider.dimensions,
  );

  // 4. Free-tier LLM service, context builder & prompt builder
  const llmProvider = createLlmProvider(config);
  const llmService = new LlmService(llmProvider, {
    timeoutMs: config.LLM_TIMEOUT_MS,
    maxRetries: config.LLM_MAX_RETRIES,
  });
  const contextBuilder = new ContextBuilder(tokenizer);
  const promptBuilder = new PromptBuilder();

  // 5. Phase 6: Hybrid Retrieval (Dense + Postgres BM25 + RRF + Query Enhancement)
  const vectorSearchUseCase = new VectorSearchUseCase(
    embeddingService,
    vectorStore,
    postgres.db,
  );
  const keywordRetriever = new PostgresKeywordRetriever(postgres.db);
  const queryRouter = new QueryRouter();
  const queryEnhancer = new QueryEnhancer(llmService, config.RETRIEVAL_MULTI_QUERY_COUNT);

  const advancedRetriever = new AdvancedRetriever(
    vectorSearchUseCase,
    keywordRetriever,
    queryRouter,
    queryEnhancer,
    postgres.db,
    {
      strategy: config.RETRIEVAL_STRATEGY,
      fusionMethod: config.RETRIEVAL_FUSION_METHOD,
      rrfK: config.RETRIEVAL_RRF_K,
      denseWeight: config.RETRIEVAL_DENSE_WEIGHT,
      keywordWeight: config.RETRIEVAL_KEYWORD_WEIGHT,
      candidateMultiplier: config.RETRIEVAL_CANDIDATE_MULTIPLIER,
      queryEnhancement: config.RETRIEVAL_QUERY_ENHANCEMENT,
      parentDocumentEnabled: config.RETRIEVAL_PARENT_DOCUMENT_ENABLED,
    },
  );
  const benchmarkService = new RetrievalBenchmarkService(advancedRetriever);

  // 6. Phase 7: RerankerService (Cohere Trial | Jina Free | LLM | Lexical + Fallback)
  const primaryReranker = createReranker(config, llmService);
  const rerankerService = new RerankerService(primaryReranker, {
    timeoutMs: config.RERANK_TIMEOUT_MS,
    maxRetries: config.RERANK_MAX_RETRIES,
    fallbackToLexical: config.RERANK_FALLBACK_TO_LEXICAL,
  });

  // 7. Application use cases (Two-Stage Retrieval -> Reranking -> Context Engineering -> LLM)
  const maxUploadBytes = config.MAX_UPLOAD_SIZE_MB * 1024 * 1024;
  const ingestUseCase = new IngestDocumentUseCase(
    postgres.db,
    storage,
    ingestionQueue,
    maxUploadBytes,
    chunkerRegistry,
    config,
  );
  const askQuestionUseCase = new AskQuestionUseCase(
    advancedRetriever,
    contextBuilder,
    promptBuilder,
    llmService,
    {
      defaultTopK: config.RAG_DEFAULT_TOP_K,
      minSimilarityScore: config.RAG_MIN_SIMILARITY_SCORE,
      maxContextTokens: config.RAG_MAX_CONTEXT_TOKENS,
      temperature: config.LLM_TEMPERATURE,
      maxOutputTokens: config.LLM_MAX_OUTPUT_TOKENS,
      allowDebugExposure: config.NODE_ENV !== 'production' && config.RAG_EXPOSE_DEBUG_PROMPT,
      rerankEnabled: config.RERANK_ENABLED,
      rerankCandidateTopK: config.RERANK_CANDIDATE_TOP_K,
      rerankTopN: config.RERANK_TOP_N,
      rerankMinScore: config.RERANK_MIN_SCORE,
      contextOrdering: config.CONTEXT_ORDERING,
      contextCompressionEnabled: config.CONTEXT_COMPRESSION_ENABLED,
      contextDedupJaccardThreshold: config.CONTEXT_DEDUP_JACCARD_THRESHOLD,
      contextConflictDetectionEnabled: config.CONTEXT_CONFLICT_DETECTION_ENABLED,
    },
    rerankerService,
  );

  // 8. Fastify HTTP server
  const app = buildServer({
    config,
    healthChecks: [postgres, redis, qdrant],
    ingestUseCase,
    vectorSearchUseCase,
    advancedRetriever,
    benchmarkService,
    rerankerService,
    contextBuilder,
    askQuestionUseCase,
  });

  app.log.info(
    {
      embeddingModel: embeddingProvider.modelName,
      qdrantCollection: physicalCollection,
      llmProvider: llmProvider.providerName,
      llmModel: llmProvider.modelName,
      retrievalStrategy: config.RETRIEVAL_STRATEGY,
      rerankEnabled: config.RERANK_ENABLED,
      rerankProvider: rerankerService.providerName,
      rerankModel: rerankerService.modelName,
      contextOrdering: config.CONTEXT_ORDERING,
      contextCompression: config.CONTEXT_COMPRESSION_ENABLED,
    },
    'Data Assistant Two-Stage Reranking & Context Engineering pipeline initialized',
  );

  // 9. Background BullMQ ingestion worker
  const worker = new IngestionWorker({
    config,
    db: postgres.db,
    storage,
    parserRegistry,
    chunkerRegistry,
    embeddingService,
    vectorStore,
    logger: app.log.child({ component: 'ingestion-worker' }),
  });

  // 10. Ordered graceful shutdown
  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info({ signal }, 'Graceful shutdown initiated');

    try {
      await app.close();
      await worker.close();
      await ingestionQueue.close();
      await Promise.allSettled([postgres.close(), redis.close()]);
      app.log.info('All connections and workers closed cleanly');
      process.exit(0);
    } catch (err) {
      app.log.error({ err }, 'Error during graceful shutdown');
      process.exit(1);
    }
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await app.listen({ host: config.HOST, port: config.PORT });
}

main().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});