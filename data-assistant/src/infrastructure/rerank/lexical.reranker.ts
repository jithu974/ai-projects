import type {
  IReranker,
  RerankProviderResult,
  RerankRequest,
  RerankScoredCandidate,
} from '../../domain/rerank.js';
import {
  extractExactIdentifiers,
  extractQuotedPhrases,
  tokenizeForBm25,
} from '../../retrieval/bm25.js';

function countMatchedBigrams(queryTerms: readonly string[], lowerText: string): number {
  if (queryTerms.length < 2) return 0;
  let hits = 0;
  for (let i = 0; i < queryTerms.length - 1; i++) {
    const bigram = `${queryTerms[i]} ${queryTerms[i + 1]}`;
    if (lowerText.includes(bigram)) hits += 1;
  }
  return hits / (queryTerms.length - 1);
}

/**
 * Offline $0 cross-feature reranker combining:
 * 1. Query term coverage (fraction of unique query terms appearing in the chunk)
 * 2. Exact phrase / policy-code proximity (bigram & identifier matches)
 * 3. Heading & title alignment bonus
 * 4. Mild Stage-1 reciprocal rank prior
 *
 * Also acts as the automatic fallback when free external rerankers hit HTTP 429 limits.
 */
export class LexicalCrossFeatureReranker implements IReranker {
  public readonly providerName = 'lexical' as const;

  constructor(public readonly modelName = 'lexical-cross-feature-v1') {}

  async rerank(request: RerankRequest): Promise<RerankProviderResult> {
    const startedAt = performance.now();
    if (request.candidates.length === 0) {
      return {
        provider: this.providerName,
        model: this.modelName,
        results: [],
        latencyMs: 0,
        estimatedCostUsd: 0,
        referenceProductionCostUsd: 0,
      };
    }

    const queryTerms = Array.from(new Set(tokenizeForBm25(request.query)));
    const exactPhrases = extractQuotedPhrases(request.query);
    const exactIds = extractExactIdentifiers(request.query);
    const orderedTerms = tokenizeForBm25(request.query);

    const scored: RerankScoredCandidate[] = request.candidates.map((chunk, index) => {
      const headingText = `${chunk.documentTitle} ${chunk.headingPath.join(' ')}`.toLowerCase();
      const fullText = `${headingText}\n${chunk.content}`.toLowerCase();
      const docTerms = new Set(tokenizeForBm25(fullText));

      // Feature 1: Fraction of unique query terms covered by this chunk
      let matchedCount = 0;
      let headingMatches = 0;
      for (const term of queryTerms) {
        if (docTerms.has(term) || fullText.includes(term)) {
          matchedCount += 1;
          if (headingText.includes(term)) headingMatches += 1;
        }
      }
      const coverage = queryTerms.length > 0 ? matchedCount / queryTerms.length : 0;
      const headingAlignment = queryTerms.length > 0 ? headingMatches / queryTerms.length : 0;

      // Feature 2: Adjacent query bigram proximity inside the candidate text
      const bigramRatio = countMatchedBigrams(orderedTerms, fullText);

      // Feature 3: Exact code or quoted phrase hit (e.g. "HR-004")
      let exactHitBonus = 0;
      for (const literal of [...exactPhrases, ...exactIds]) {
        if (fullText.includes(literal)) {
          exactHitBonus = 1;
          break;
        }
      }

      // Feature 4: Stage-1 rank prior (gentle tie-breaker favoring top hybrid hits)
      const stage1Prior = 1 / (1 + index * 0.25);

      const raw =
        0.48 * coverage +
        0.18 * bigramRatio +
        0.14 * headingAlignment +
        0.12 * exactHitBonus +
        0.08 * stage1Prior;

      const relevanceScore = Number(Math.min(1, Math.max(0, raw)).toFixed(4));
      return { index, relevanceScore };
    });

    scored.sort((a, b) => b.relevanceScore - a.relevanceScore);

    return {
      provider: this.providerName,
      model: this.modelName,
      results: scored.slice(0, request.topN),
      latencyMs: Math.round(performance.now() - startedAt),
      estimatedCostUsd: 0,
      referenceProductionCostUsd: 0,
    };
  }
}