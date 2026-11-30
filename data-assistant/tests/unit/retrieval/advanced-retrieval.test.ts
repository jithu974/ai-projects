import { describe, expect, it, vi } from 'vitest';
import type { ILlmProvider } from '../../../src/domain/llm.js';
import type { IRetriever, RetrievedChunk } from '../../../src/domain/rag.js';
import type { Database } from '../../../src/infrastructure/db/client.js';
import { LlmService } from '../../../src/infrastructure/llm/llm.service.js';
import { AdvancedRetriever } from '../../../src/retrieval/advanced-retriever.js';
import { RetrievalBenchmarkService } from '../../../src/retrieval/benchmark.js';
import type { IKeywordRetriever } from '../../../src/retrieval/keyword-retriever.js';
import { QueryEnhancer } from '../../../src/retrieval/query-enhancer.js';
import { QueryRouter } from '../../../src/retrieval/query-router.js';

const chunkA: RetrievedChunk = {
  chunkId: 'chunk-a',
  score: 0.45,
  documentId: 'doc-hr',
  versionId: 'ver-1',
  documentTitle: 'Employee Handbook',
  mimeType: 'text/markdown',
  pageNumber: 1,
  pageEndNumber: 1,
  headingPath: ['Annual Leave'],
  chunkType: 'table',
  content: '3+ years tenure: 30 annual leave days, max carryover 10 days.',
  parentChunkId: null,
};

const chunkB: RetrievedChunk = {
  chunkId: 'chunk-b',
  score: 0.52,
  documentId: 'doc-equip',
  versionId: 'ver-2',
  documentTitle: 'Remote Work Policy',
  mimeType: 'text/markdown',
  pageNumber: 1,
  pageEndNumber: 1,
  headingPath: ['Equipment'],
  chunkType: 'text',
  content: 'Employees receive an annual $1,000 ergonomic office equipment stipend.',
  parentChunkId: null,
};

describe('AdvancedRetriever, QueryEnhancer & Benchmark', () => {
  const mockDb = {} as Database;

  it('fuses dense + keyword branches with RRF and tracks detailed timings', async () => {
    const dense: IRetriever = {
      execute: vi.fn(async (req) => ({
        query: req.query,
        model: 'deterministic-hash-v1',
        dimensions: 384,
        embeddingCacheHit: true,
        latencyMs: 5,
        results: [chunkB, chunkA],
      })),
    };

    const keyword: IKeywordRetriever = {
      search: vi.fn(async () => [{ ...chunkA, score: 11.4, matchedFrom: ['keyword'] as ('keyword' | 'dense')[] }]),
    };

    const retriever = new AdvancedRetriever(
      dense,
      keyword,
      new QueryRouter(),
      new QueryEnhancer(null),
      mockDb,
      {
        strategy: 'hybrid',
        fusionMethod: 'rrf',
        rrfK: 60,
        denseWeight: 0.5,
        keywordWeight: 0.5,
        candidateMultiplier: 4,
        queryEnhancement: 'none',
        parentDocumentEnabled: false,
      },
    );

    const res = await retriever.execute({
      tenantId: '11111111-1111-4111-8111-111111111111',
      query: 'annual leave carryover days',
      topK: 2,
    });

    // chunkA appeared in BOTH dense (#2) and keyword (#1), beating chunkB (dense #1 only)
    expect(res.results[0]?.chunkId).toBe('chunk-a');
    expect(res.results[0]?.matchedFrom).toEqual(['dense', 'keyword']);
    expect(res.trace?.denseCandidatesCount).toBe(2);
    expect(res.trace?.keywordCandidatesCount).toBe(1);
    expect(res.trace?.fusionMethod).toBe('rrf');
  });

  it('executes multi_query enhancement via free LLM and fuses sub-queries', async () => {
    const fakeLlm: ILlmProvider = {
      providerName: 'gemini',
      modelName: 'gemini-3.5-flash-lite',
      generate: vi.fn(async () => ({
        text: 'annual leave entitlement\npaid vacation carryover days',
        provider: 'gemini',
        model: 'gemini-3.5-flash-lite',
        finishReason: 'STOP',
        usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30 },
        latencyMs: 40,
      })),
    };

    const enhancer = new QueryEnhancer(new LlmService(fakeLlm, { timeoutMs: 2000, maxRetries: 0 }), 2);
    const enhanced = await enhancer.enhance({
      query: 'vacation days',
      mode: 'multi_query',
    });

    expect(enhanced.usedLlm).toBe(true);
    expect(enhanced.searchQueries).toEqual([
      'vacation days',
      'annual leave entitlement',
      'paid vacation carryover days',
    ]);
  });

  it('benchmarks strategies and computes HitRate@K, Recall@K, and MRR accurately', async () => {
    const fakeRetriever: IRetriever = {
      execute: vi.fn(async (req) => ({
        query: req.query,
        model: 'test',
        dimensions: 384,
        embeddingCacheHit: false,
        latencyMs: 12,
        results: req.retrieval?.strategy === 'dense' ? [chunkB, chunkA] : [chunkA, chunkB],
      })),
    };

    const benchmark = new RetrievalBenchmarkService(fakeRetriever);
    const report = await benchmark.run({
      tenantId: '11111111-1111-4111-8111-111111111111',
      topK: 2,
      cases: [
        { id: 'q1', query: 'carryover days', expectedChunkIds: ['chunk-a'] },
      ],
      strategies: [
        { name: 'dense_only', flags: { strategy: 'dense' } },
        { name: 'hybrid_rrf', flags: { strategy: 'hybrid', fusionMethod: 'rrf' } },
      ],
    });

    const denseSummary = report.strategies.find((s) => s.strategyName === 'dense_only');
    const hybridSummary = report.strategies.find((s) => s.strategyName === 'hybrid_rrf');

    // Dense ranked chunk-a at #2 -> MRR = 0.5; Hybrid ranked chunk-a at #1 -> MRR = 1.0
    expect(denseSummary?.mrr).toBe(0.5);
    expect(denseSummary?.hitRateAtK).toBe(1);
    expect(hybridSummary?.mrr).toBe(1);
    expect(hybridSummary?.avgRecallAtK).toBe(1);
  });
});