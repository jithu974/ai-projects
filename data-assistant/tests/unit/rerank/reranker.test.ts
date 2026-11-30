import { describe, expect, it, vi } from 'vitest';
import type { ILlmProvider } from '../../../src/domain/llm.js';
import type { RetrievedChunk } from '../../../src/domain/rag.js';
import type { IReranker } from '../../../src/domain/rerank.js';
import { LlmService } from '../../../src/infrastructure/llm/llm.service.js';
import { LexicalCrossFeatureReranker } from '../../../src/infrastructure/rerank/lexical.reranker.js';
import { LlmReranker } from '../../../src/infrastructure/rerank/llm.reranker.js';
import { RerankerService } from '../../../src/infrastructure/rerank/reranker.service.js';

function makeChunk(id: string, title: string, heading: string, content: string, score: number): RetrievedChunk {
  return {
    chunkId: id,
    score,
    documentId: `doc-${id}`,
    versionId: `ver-${id}`,
    documentTitle: title,
    mimeType: 'text/markdown',
    pageNumber: 1,
    pageEndNumber: 1,
    headingPath: [heading],
    chunkType: 'text',
    content,
  };
}

const candidates: RetrievedChunk[] = [
  makeChunk('c1', 'Office Guide', 'Snacks', 'Free coffee and fruit are stocked in the kitchen daily.', 0.80),
  makeChunk('c2', 'Employee Handbook', 'General', 'Employees must log hours weekly in the HR portal.', 0.76),
  makeChunk(
    'c3',
    'Policy HR-004',
    'Contractor Leave Eligibility',
    'Under HR-004, external contractors are excluded from paid annual leave carryover.',
    0.65,
  ),
];

describe('LexicalCrossFeatureReranker & RerankerService', () => {
  it('promotes the exact matching candidate from #3 to #1 and computes positive rankDelta', async () => {
    const service = new RerankerService(new LexicalCrossFeatureReranker(), {
      timeoutMs: 2000,
      maxRetries: 0,
      fallbackToLexical: true,
    });

    const res = await service.rerank({
      query: 'HR-004 contractor annual leave carryover',
      candidates,
      topN: 2,
      minScore: 0.15,
    });

    expect(res.fallbackUsed).toBe(false);
    expect(res.chunks[0]?.chunkId).toBe('c3');
    expect(res.deltas[0]).toMatchObject({
      chunkId: 'c3',
      originalRank: 3,
      rerankedRank: 1,
      rankDelta: 2,
    });
    expect(res.filteredOutCount).toBeGreaterThanOrEqual(1);
    expect(res.estimatedCostUsd).toBe(0);
  });

  it('falls back gracefully to lexical reranker when primary Cohere/Jina hits HTTP 429', async () => {
    const failingPrimary: IReranker = {
      providerName: 'cohere',
      modelName: 'rerank-v3.5',
      rerank: vi.fn(async () => {
        throw Object.assign(new Error('429 Too Many Requests'), { status: 429 });
      }),
    };

    const service = new RerankerService(failingPrimary, {
      timeoutMs: 2000,
      maxRetries: 1,
      retryBaseDelayMs: 5,
      fallbackToLexical: true,
    });

    const res = await service.rerank({
      query: 'HR-004 contractor annual leave carryover',
      candidates,
      topN: 2,
      minScore: 0.1,
    });

    expect(failingPrimary.rerank).toHaveBeenCalledTimes(2);
    expect(res.fallbackUsed).toBe(true);
    expect(res.provider).toBe('lexical');
    expect(res.chunks[0]?.chunkId).toBe('c3');
  });

  it('parses listwise JSON scores cleanly in LlmReranker', async () => {
    const mockProvider: ILlmProvider = {
      providerName: 'gemini',
      modelName: 'gemini-3.5-flash-lite',
      generate: vi.fn(async () => ({
        text: '{"scores":[{"index":0,"score":0.05},{"index":1,"score":0.20},{"index":2,"score":0.95}]}',
        provider: 'gemini',
        model: 'gemini-3.5-flash-lite',
        finishReason: 'STOP',
        usage: { promptTokens: 120, completionTokens: 25, totalTokens: 145 },
        latencyMs: 90,
      })),
    };

    const llmReranker = new LlmReranker(
      new LlmService(mockProvider, { timeoutMs: 2000, maxRetries: 0 }),
    );
    const res = await llmReranker.rerank({
      query: 'Are contractors eligible for annual leave?',
      candidates,
      topN: 2,
    });

    expect(res.results[0]).toEqual({ index: 2, relevanceScore: 0.95 });
    expect(res.results[1]).toEqual({ index: 1, relevanceScore: 0.2 });
    expect(res.estimatedCostUsd).toBe(0);
    expect(res.referenceProductionCostUsd).toBeGreaterThan(0);
  });
});