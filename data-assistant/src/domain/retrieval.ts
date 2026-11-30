import type { ChunkContentType } from './chunk.js';
import type { SupportedMimeType } from './document.js';

export type RetrievalStrategy = 'dense' | 'keyword' | 'hybrid' | 'auto';
export type EffectiveRetrievalStrategy = 'dense' | 'keyword' | 'hybrid';
export type FusionMethod = 'rrf' | 'weighted';
export type QueryEnhancementMode = 'none' | 'rewrite' | 'expand' | 'multi_query' | 'hyde';

export interface ConversationTurn {
  role: 'user' | 'assistant';
  content: string;
}

export interface RetrievalFeatureFlags {
  strategy?: RetrievalStrategy | undefined;
  fusionMethod?: FusionMethod | undefined;
  rrfK?: number | undefined;
  denseWeight?: number | undefined;
  keywordWeight?: number | undefined;
  queryEnhancement?: QueryEnhancementMode | undefined;
  parentDocumentRetrieval?: boolean | undefined;
}

export interface RetrievalRouteDecision {
  requestedStrategy: RetrievalStrategy;
  selectedStrategy: EffectiveRetrievalStrategy;
  denseWeight: number;
  keywordWeight: number;
  suggestedChunkTypes?: readonly ChunkContentType[] | undefined;
  reason: string;
}

export interface QueryEnhancementResult {
  mode: QueryEnhancementMode;
  originalQuery: string;
  standaloneQuery: string;
  searchQueries: string[];
  usedLlm: boolean;
  latencyMs: number;
}

export interface RetrievalTrace {
  route: RetrievalRouteDecision;
  enhancement: QueryEnhancementResult;
  fusionMethod: FusionMethod;
  rrfK: number;
  denseCandidatesCount: number;
  keywordCandidatesCount: number;
  parentHydratedCount: number;
  timingsMs: {
    enhancement: number;
    dense: number;
    keyword: number;
    fusion: number;
    parentHydration: number;
    total: number;
  };
}

export interface KeywordSearchQuery {
  tenantId: string;
  query: string;
  topK: number;
  documentIds?: readonly string[] | undefined;
  mimeTypes?: readonly SupportedMimeType[] | undefined;
  chunkTypes?: readonly ChunkContentType[] | undefined;
}

export interface BenchmarkCase {
  id: string;
  query: string;
  expectedDocumentIds?: readonly string[] | undefined;
  expectedChunkIds?: readonly string[] | undefined;
  expectedKeywords?: readonly string[] | undefined;
}

export interface BenchmarkStrategySpec {
  name: string;
  flags: RetrievalFeatureFlags;
}

export interface BenchmarkCaseMetrics {
  caseId: string;
  query: string;
  hitAtK: boolean;
  recallAtK: number;
  reciprocalRank: number;
  latencyMs: number;
  returnedCount: number;
  topChunkId: string | null;
  topScore: number | null;
}

export interface BenchmarkStrategySummary {
  strategyName: string;
  flags: RetrievalFeatureFlags;
  hitRateAtK: number;
  avgRecallAtK: number;
  mrr: number;
  avgLatencyMs: number;
  cases: BenchmarkCaseMetrics[];
}

export interface RetrievalBenchmarkReport {
  tenantId: string;
  topK: number;
  totalCases: number;
  executedAt: string;
  strategies: BenchmarkStrategySummary[];
}