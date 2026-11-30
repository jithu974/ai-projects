import type { ChunkContentType } from '../domain/chunk.js';
import type { SupportedMimeType } from '../domain/document.js';
import type { AskQuestionResult, IRetriever, RerankSummary } from '../domain/rag.js';
import type { ContextOrderingStrategy, RerankDelta } from '../domain/rerank.js';
import type { ConversationTurn, RetrievalFeatureFlags } from '../domain/retrieval.js';
import type { ContextBuilder } from '../generation/context-builder.js';
import {
  INSUFFICIENT_EVIDENCE_SENTINEL,
  type PromptBuilder,
} from '../generation/prompt-builder.js';
import type { LlmService } from '../infrastructure/llm/llm.service.js';
import type { RerankerService } from '../infrastructure/rerank/reranker.service.js';

const NO_CONTEXT_MESSAGE =
  'I could not find relevant information in the uploaded company documents to answer this question.';

const INSUFFICIENT_EVIDENCE_MESSAGE =
  'The retrieved company documents do not contain enough evidence to answer this question reliably.';

export interface AskQuestionFilters {
  documentIds?: readonly string[] | undefined;
  mimeTypes?: readonly SupportedMimeType[] | undefined;
  chunkTypes?: readonly ChunkContentType[] | undefined;
}

export interface AskQuestionRerankOptions {
  enabled?: boolean | undefined;
  candidateTopK?: number | undefined;
  topN?: number | undefined;
  minScore?: number | undefined;
}

export interface AskQuestionContextOptions {
  ordering?: ContextOrderingStrategy | undefined;
  compressionEnabled?: boolean | undefined;
  maxContextTokens?: number | undefined;
}

export interface AskQuestionRequest {
  tenantId: string;
  question: string;
  topK?: number | undefined;
  scoreThreshold?: number | undefined;
  filters?: AskQuestionFilters | undefined;
  documentIds?: readonly string[] | undefined;
  mimeTypes?: readonly SupportedMimeType[] | undefined;
  chunkTypes?: readonly ChunkContentType[] | undefined;
  retrieval?: RetrievalFeatureFlags | undefined;
  rerank?: AskQuestionRerankOptions | undefined;
  context?: AskQuestionContextOptions | undefined;
  conversationHistory?: readonly ConversationTurn[] | undefined;
  includeDebug?: boolean | undefined;
}

export interface AskQuestionDefaults {
  defaultTopK: number;
  minSimilarityScore: number;
  maxContextTokens: number;
  temperature: number;
  maxOutputTokens: number;
  allowDebugExposure: boolean;
  // Phase 7 optional defaults (keeps Phase 5 unit tests 100% backward compatible)
  rerankEnabled?: boolean | undefined;
  rerankCandidateTopK?: number | undefined;
  rerankTopN?: number | undefined;
  rerankMinScore?: number | undefined;
  contextOrdering?: ContextOrderingStrategy | undefined;
  contextCompressionEnabled?: boolean | undefined;
  contextDedupJaccardThreshold?: number | undefined;
  contextConflictDetectionEnabled?: boolean | undefined;
}

export class AskQuestionUseCase {
  constructor(
    private readonly retriever: IRetriever,
    private readonly contextBuilder: ContextBuilder,
    private readonly promptBuilder: PromptBuilder,
    private readonly llmService: LlmService,
    private readonly defaults: AskQuestionDefaults,
    private readonly rerankerService?: RerankerService | undefined,
  ) {}

  async execute(input: AskQuestionRequest): Promise<AskQuestionResult> {
    const totalStart = performance.now();

    const rerankEnabled =
      Boolean(this.rerankerService) &&
      (input.rerank?.enabled ?? this.defaults.rerankEnabled ?? false);

    const finalChunkLimit = input.rerank?.topN ?? input.topK ?? this.defaults.rerankTopN ?? this.defaults.defaultTopK;
    const stage1TopK = rerankEnabled
      ? Math.max(
          finalChunkLimit,
          input.rerank?.candidateTopK ?? this.defaults.rerankCandidateTopK ?? 30,
        )
      : (input.topK ?? this.defaults.defaultTopK);

    const scoreThreshold = input.scoreThreshold ?? this.defaults.minSimilarityScore;
    const maxContextTokens = input.context?.maxContextTokens ?? this.defaults.maxContextTokens;
    const ordering = input.context?.ordering ?? this.defaults.contextOrdering ?? 'score_desc';
    const compressionEnabled =
      input.context?.compressionEnabled ?? this.defaults.contextCompressionEnabled ?? false;
    const shouldIncludeDebug = Boolean(input.includeDebug) && this.defaults.allowDebugExposure;

    const documentIds = input.filters?.documentIds ?? input.documentIds;
    const mimeTypes = input.filters?.mimeTypes ?? input.mimeTypes;
    const chunkTypes = input.filters?.chunkTypes ?? input.chunkTypes;

    const noRerankSummary: RerankSummary = {
      enabled: false,
      provider: 'none',
      model: 'none',
      fallbackUsed: false,
      inputCandidateCount: 0,
      outputCount: 0,
      filteredOutCount: 0,
      latencyMs: 0,
      estimatedCostUsd: 0,
      referenceProductionCostUsd: 0,
    };

    // Stage 1: Hybrid Candidate Retrieval (Top 30–50 when reranking, else Top-K)
    const retrievalStart = performance.now();
    const retrieval = await this.retriever.execute({
      tenantId: input.tenantId,
      query: input.question,
      topK: stage1TopK,
      scoreThreshold,
      documentIds,
      mimeTypes,
      chunkTypes,
      retrieval: input.retrieval,
      conversationHistory: input.conversationHistory,
    });
    const retrievalMs = Math.round(performance.now() - retrievalStart);

    // Gate 1 (Pre-LLM Abstention): No candidates retrieved -> skip reranking & LLM
    if (retrieval.results.length === 0) {
      return {
        question: input.question,
        answer: NO_CONTEXT_MESSAGE,
        grounded: false,
        abstained: true,
        abstentionReason: 'NO_RELEVANT_CONTEXT',
        sources: [],
        conflicts: [],
        reranking: noRerankSummary,
        model: {
          provider: this.llmService.providerName,
          name: this.llmService.modelName,
          llmCalled: false,
        },
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        timingsMs: {
          retrieval: retrievalMs,
          reranking: 0,
          contextEngineering: 0,
          generation: 0,
          total: Math.round(performance.now() - totalStart),
        },
        ...(shouldIncludeDebug
          ? {
              debug: {
                systemPrompt: '',
                userPrompt: '',
                retrievedChunks: [],
                droppedChunksCount: 0,
                nearDuplicatesRemovedCount: 0,
                tokensSavedByCompression: 0,
                orderingStrategy: ordering,
                contextTokens: 0,
                ...(retrieval.trace ? { retrievalTrace: retrieval.trace } : {}),
              },
            }
          : {}),
      };
    }

    // Stage 2: Cross-Encoder / Free-Tier Reranking (30–50 candidates -> Top 5–10)
    let workingChunks = retrieval.results;
    let rerankSummary: RerankSummary = noRerankSummary;
    let rerankDeltas: RerankDelta[] | undefined;

    if (rerankEnabled && this.rerankerService) {
      const rerankRes = await this.rerankerService.rerank({
        query: input.question,
        candidates: retrieval.results,
        topN: finalChunkLimit,
        minScore: input.rerank?.minScore ?? this.defaults.rerankMinScore ?? 0,
      });

      workingChunks = rerankRes.chunks;
      rerankDeltas = rerankRes.deltas;
      rerankSummary = {
        enabled: true,
        provider: rerankRes.provider,
        model: rerankRes.model,
        fallbackUsed: rerankRes.fallbackUsed,
        inputCandidateCount: rerankRes.inputCandidateCount,
        outputCount: rerankRes.outputCount,
        filteredOutCount: rerankRes.filteredOutCount,
        latencyMs: rerankRes.latencyMs,
        estimatedCostUsd: rerankRes.estimatedCostUsd,
        referenceProductionCostUsd: rerankRes.referenceProductionCostUsd,
      };

      // Gate 1b: All candidates filtered below reranker relevance floor -> abstain early
      if (workingChunks.length === 0) {
        return {
          question: input.question,
          answer: NO_CONTEXT_MESSAGE,
          grounded: false,
          abstained: true,
          abstentionReason: 'NO_RELEVANT_CONTEXT',
          sources: [],
          conflicts: [],
          reranking: rerankSummary,
          model: {
            provider: this.llmService.providerName,
            name: this.llmService.modelName,
            llmCalled: false,
          },
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
          timingsMs: {
            retrieval: retrievalMs,
            reranking: rerankSummary.latencyMs,
            contextEngineering: 0,
            generation: 0,
            total: Math.round(performance.now() - totalStart),
          },
          ...(shouldIncludeDebug
            ? {
                debug: {
                  systemPrompt: '',
                  userPrompt: '',
                  retrievedChunks: [],
                  droppedChunksCount: retrieval.results.length,
                  nearDuplicatesRemovedCount: 0,
                  tokensSavedByCompression: 0,
                  orderingStrategy: ordering,
                  contextTokens: 0,
                  ...(retrieval.trace ? { retrievalTrace: retrieval.trace } : {}),
                  ...(rerankDeltas ? { rerankDeltas } : {}),
                },
              }
            : {}),
        };
      }
    }

    // Stage 3: Context Engineering (Dedup + Compression + Token Budget + Conflict Check + Ordering)
    const contextStart = performance.now();
    const builtContext = this.contextBuilder.build(workingChunks, maxContextTokens, {
      query: input.question,
      ordering,
      compressionEnabled,
      dedupJaccardThreshold: this.defaults.contextDedupJaccardThreshold,
      detectConflicts: this.defaults.contextConflictDetectionEnabled ?? false,
    });
    const contextMs = Math.round(performance.now() - contextStart);

    if (builtContext.sources.length === 0) {
      return {
        question: input.question,
        answer: NO_CONTEXT_MESSAGE,
        grounded: false,
        abstained: true,
        abstentionReason: 'NO_RELEVANT_CONTEXT',
        sources: [],
        conflicts: [],
        reranking: rerankSummary,
        model: {
          provider: this.llmService.providerName,
          name: this.llmService.modelName,
          llmCalled: false,
        },
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        timingsMs: {
          retrieval: retrievalMs,
          reranking: rerankSummary.latencyMs,
          contextEngineering: contextMs,
          generation: 0,
          total: Math.round(performance.now() - totalStart),
        },
      };
    }

    // Stage 4: Grounded Prompt Construction (includes conflict warnings if detected)
    const prompt = this.promptBuilder.buildGroundedQaPrompt({
      question: input.question,
      formattedContext: builtContext.formattedContext,
      conflicts: builtContext.conflicts,
    });

    // Stage 5: Free-Tier LLM Generation
    const generationStart = performance.now();
    const llmResponse = await this.llmService.generate({
      systemPrompt: prompt.systemPrompt,
      userPrompt: prompt.userPrompt,
      temperature: this.defaults.temperature,
      maxOutputTokens: this.defaults.maxOutputTokens,
    });
    const generationMs = Math.round(performance.now() - generationStart);

    // Gate 2 (Post-LLM Abstention): Detect explicit INSUFFICIENT_EVIDENCE sentinel
    const trimmedAnswer = llmResponse.text.trim();
    const llmAbstained =
      trimmedAnswer.length === 0 ||
      trimmedAnswer.toUpperCase() === INSUFFICIENT_EVIDENCE_SENTINEL ||
      trimmedAnswer.toUpperCase().startsWith(INSUFFICIENT_EVIDENCE_SENTINEL);

    return {
      question: input.question,
      answer: llmAbstained ? INSUFFICIENT_EVIDENCE_MESSAGE : trimmedAnswer,
      grounded: !llmAbstained,
      abstained: llmAbstained,
      abstentionReason: llmAbstained ? 'INSUFFICIENT_EVIDENCE' : null,
      sources: builtContext.sources,
      conflicts: builtContext.conflicts,
      reranking: rerankSummary,
      model: {
        provider: llmResponse.provider,
        name: llmResponse.model,
        llmCalled: true,
      },
      usage: llmResponse.usage,
      timingsMs: {
        retrieval: retrievalMs,
        reranking: rerankSummary.latencyMs,
        contextEngineering: contextMs,
        generation: generationMs,
        total: Math.round(performance.now() - totalStart),
      },
      ...(shouldIncludeDebug
        ? {
            debug: {
              systemPrompt: prompt.systemPrompt,
              userPrompt: prompt.userPrompt,
              retrievedChunks: workingChunks,
              droppedChunksCount: builtContext.droppedChunksCount,
              nearDuplicatesRemovedCount: builtContext.nearDuplicatesRemovedCount,
              tokensSavedByCompression: builtContext.tokensSavedByCompression,
              orderingStrategy: builtContext.orderingStrategy,
              contextTokens: builtContext.totalContextTokens,
              ...(retrieval.trace ? { retrievalTrace: retrieval.trace } : {}),
              ...(rerankDeltas ? { rerankDeltas } : {}),
            },
          }
        : {}),
    };
  }
}