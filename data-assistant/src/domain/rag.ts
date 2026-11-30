import type { ChunkContentType } from './chunk.js';
import type { SupportedMimeType } from './document.js';
import type { LlmTokenUsage } from './llm.js';
import type {
  ConversationTurn,
  RetrievalFeatureFlags,
  RetrievalTrace,
} from './retrieval.js';

export interface RetrievedChunk {
  chunkId: string;
  score: number;
  documentId: string;
  versionId: string;
  documentTitle: string;
  mimeType: SupportedMimeType;
  pageNumber: number;
  pageEndNumber: number;
  headingPath: string[];
  chunkType: string;
  content: string;
  parentChunkId?: string | null | undefined;
  matchedFrom?: ('dense' | 'keyword')[] | undefined;
  denseScore?: number | undefined;
  keywordScore?: number | undefined;
  hydratedFromParent?: boolean | undefined;
}

export interface RetrievalQuery {
  tenantId: string;
  query: string;
  topK: number;
  scoreThreshold?: number | undefined;
  documentIds?: readonly string[] | undefined;
  mimeTypes?: readonly SupportedMimeType[] | undefined;
  chunkTypes?: readonly ChunkContentType[] | undefined;
  retrieval?: RetrievalFeatureFlags | undefined;
  conversationHistory?: readonly ConversationTurn[] | undefined;
}

export interface RetrievalResponse {
  query: string;
  model: string;
  dimensions: number;
  embeddingCacheHit: boolean;
  latencyMs: number;
  results: RetrievedChunk[];
  trace?: RetrievalTrace | undefined;
}

export interface IRetriever {
  execute(req: RetrievalQuery): Promise<RetrievalResponse>;
}

export interface ContextSourceItem {
  sourceLabel: string;
  chunkId: string;
  documentId: string;
  documentTitle: string;
  pageNumber: number;
  pageEndNumber: number;
  headingPath: string[];
  score: number;
  tokenCount: number;
  excerpt: string;
}

export interface BuiltContext {
  formattedContext: string;
  sources: ContextSourceItem[];
  totalContextTokens: number;
  droppedChunksCount: number;
}

export type RagAbstentionReason = 'NO_RELEVANT_CONTEXT' | 'INSUFFICIENT_EVIDENCE';

export interface RagDebugTrace {
  systemPrompt: string;
  userPrompt: string;
  retrievedChunks: RetrievedChunk[];
  droppedChunksCount: number;
  contextTokens: number;
  retrievalTrace?: RetrievalTrace | undefined;
}

export interface AskQuestionResult {
  question: string;
  answer: string;
  grounded: boolean;
  abstained: boolean;
  abstentionReason: RagAbstentionReason | null;
  sources: ContextSourceItem[];
  model: {
    provider: string;
    name: string;
    llmCalled: boolean;
  };
  usage: LlmTokenUsage;
  timingsMs: {
    retrieval: number;
    generation: number;
    total: number;
  };
  debug?: RagDebugTrace | undefined;
}