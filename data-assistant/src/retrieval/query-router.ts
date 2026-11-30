import type { ChunkContentType } from '../domain/chunk.js';
import type {
  RetrievalRouteDecision,
  RetrievalStrategy,
} from '../domain/retrieval.js';
import { extractExactIdentifiers, extractQuotedPhrases } from './bm25.js';

const TABLE_LOOKUP_HINT_RE = /\b(table|matrix|rates?|tiers?|schedule|carryover|quota|limits?|stipend|allowance)\b/i;

export class QueryRouter {
  route(params: {
    query: string;
    requestedStrategy: RetrievalStrategy;
    defaultDenseWeight: number;
    defaultKeywordWeight: number;
  }): RetrievalRouteDecision {
    const { query, requestedStrategy, defaultDenseWeight, defaultKeywordWeight } = params;

    if (requestedStrategy !== 'auto') {
      return {
        requestedStrategy,
        selectedStrategy: requestedStrategy,
        denseWeight: requestedStrategy === 'keyword' ? 0 : defaultDenseWeight,
        keywordWeight: requestedStrategy === 'dense' ? 0 : defaultKeywordWeight,
        reason: `Explicit strategy "${requestedStrategy}" requested via configuration or caller flag`,
      };
    }

    const exactIds = extractExactIdentifiers(query);
    const quoted = extractQuotedPhrases(query);

    // 1. Exact identifier / policy code / quoted literal -> strongly favor BM25 keyword precision
    if (exactIds.length > 0 || quoted.length > 0) {
      return {
        requestedStrategy: 'auto',
        selectedStrategy: 'hybrid',
        denseWeight: 0.25,
        keywordWeight: 0.75,
        reason: `Detected exact code/quoted phrase (${[...exactIds, ...quoted].join(', ')}); routing to keyword-weighted hybrid`,
      };
    }

    // 2. Very short 1–2 word entity lookup -> favor keyword while keeping dense signal
    const wordCount = query.trim().split(/\s+/).filter(Boolean).length;
    if (wordCount <= 2) {
      return {
        requestedStrategy: 'auto',
        selectedStrategy: 'hybrid',
        denseWeight: 0.35,
        keywordWeight: 0.65,
        reason: 'Short keyword-style query (<= 2 words); weighting BM25 higher in hybrid fusion',
      };
    }

    // 3. Structured numeric/table lookup hint -> balanced hybrid (and surface hint in trace)
    if (TABLE_LOOKUP_HINT_RE.test(query)) {
      const suggestedChunkTypes: ChunkContentType[] = ['table', 'text'];
      return {
        requestedStrategy: 'auto',
        selectedStrategy: 'hybrid',
        denseWeight: 0.45,
        keywordWeight: 0.55,
        suggestedChunkTypes,
        reason: 'Detected structured table/policy lookup terms; routing to balanced hybrid search',
      };
    }

    // 4. General natural-language enterprise query -> balanced hybrid
    return {
      requestedStrategy: 'auto',
      selectedStrategy: 'hybrid',
      denseWeight: defaultDenseWeight,
      keywordWeight: defaultKeywordWeight,
      reason: 'General natural-language query; routing to balanced hybrid retrieval',
    };
  }
}