import type { RetrievedChunk } from './rag.js';

export type RerankProviderName = 'cohere' | 'jina' | 'llm' | 'lexical';

export interface RerankRequest {
  query: string;
  candidates: readonly RetrievedChunk[];
  topN: number;
}

export interface RerankScoredCandidate {
  index: number; // Original 0-based index inside request.candidates
  relevanceScore: number; // Normalized to [0, 1]
}

export interface RerankProviderResult {
  provider: RerankProviderName;
  model: string;
  results: RerankScoredCandidate[];
  latencyMs: number;
  billedSearchUnits?: number | undefined;
  billedTokens?: number | undefined;
  estimatedCostUsd: number; // Actual billed cost ($0 on free/trial/local tiers)
  referenceProductionCostUsd: number; // Projected paid-tier cost for capacity planning
}

export interface IReranker {
  readonly providerName: RerankProviderName;
  readonly modelName: string;
  rerank(request: RerankRequest): Promise<RerankProviderResult>;
}

export interface RerankDelta {
  chunkId: string;
  documentTitle: string;
  pageNumber: number;
  originalRank: number; // 1-based rank before reranking
  rerankedRank: number; // 1-based rank after reranking
  rankDelta: number; // Positive = promoted (e.g. +4 means moved from #5 to #1)
  originalScore: number;
  rerankScore: number;
}

export interface RerankExecutionResult {
  provider: RerankProviderName;
  model: string;
  fallbackUsed: boolean;
  fallbackReason?: string | undefined;
  inputCandidateCount: number;
  outputCount: number;
  filteredOutCount: number;
  latencyMs: number;
  estimatedCostUsd: number;
  referenceProductionCostUsd: number;
  chunks: RetrievedChunk[];
  deltas: RerankDelta[];
}

export type ContextOrderingStrategy = 'lost_in_the_middle' | 'score_desc';

export interface ContextConflict {
  topicTerms: string[];
  conflictType: 'NUMERIC_DISCREPANCY' | 'POLICY_POLARITY_CONFLICT';
  sourceLabels: [string, string];
  chunkIds: [string, string];
  summary: string;
}

export interface ContextEngineeringOptions {
  query?: string | undefined;
  ordering?: ContextOrderingStrategy | undefined;
  compressionEnabled?: boolean | undefined;
  dedupJaccardThreshold?: number | undefined;
  detectConflicts?: boolean | undefined;
}