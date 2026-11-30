import { describe, expect, it } from 'vitest';
import type { RetrievedChunk } from '../../../src/domain/rag.js';
import {
  extractExactIdentifiers,
  extractQuotedPhrases,
  scoreWithBm25,
} from '../../../src/retrieval/bm25.js';
import { fuseRankedLists, normalizeMinMax } from '../../../src/retrieval/fusion.js';
import { QueryRouter } from '../../../src/retrieval/query-router.js';

function makeHit(chunkId: string, score: number, content: string): RetrievedChunk {
  return {
    chunkId,
    score,
    documentId: 'doc-1',
    versionId: 'ver-1',
    documentTitle: 'Employee Handbook',
    mimeType: 'text/markdown',
    pageNumber: 1,
    pageEndNumber: 1,
    headingPath: ['Annual Leave'],
    chunkType: 'text',
    content,
  };
}

describe('Okapi BM25 & Exact Identifier Scoring', () => {
  it('ranks exact identifier matches and rare terms highest with length normalization', () => {
    const docs = [
      {
        id: 'c1',
        text: 'Policy HR-004 grants 30 annual leave days and 10 carryover days for 3+ years tenure.',
      },
      {
        id: 'c2',
        text: 'General employee benefits handbook covering office perks, snacks, commuter transit, gym discounts, and general leave guidelines across the company.',
      },
      {
        id: 'c3',
        text: 'Ergonomic remote equipment stipend is $1,000 per year.',
      },
    ];

    const ranked = scoreWithBm25('HR-004 carryover days', docs);
    expect(ranked[0]?.id).toBe('c1');
    expect(ranked[0]?.exactPhraseHit).toBe(true);
    expect(ranked.find((r) => r.id === 'c3')).toBeUndefined();
  });

  it('extracts quoted phrases and hyphenated policy/error codes', () => {
    expect(extractQuotedPhrases('Check "annual leave carryover" rules')).toEqual([
      'annual leave carryover',
    ]);
    expect(extractExactIdentifiers('Explain HR-004 and ERR_502 timeout')).toEqual([
      'hr-004',
      'err_502',
    ]);
  });
});

describe('Fusion Engine (RRF vs Min-Max Weighted)', () => {
  it('RRF promotes dual-consensus chunks over single-source hits', () => {
    const denseHits = [
      makeHit('c-dense-only', 0.88, 'General PTO overview'),
      makeHit('c-consensus', 0.82, 'HR-004 Annual leave carryover table'),
      makeHit('c-third', 0.70, 'Probation rules'),
    ];
    const keywordHits = [
      makeHit('c-consensus', 15.2, 'HR-004 Annual leave carryover table'),
      makeHit('c-kw-only', 12.4, 'HR-004 appendix form'),
    ];

    const fused = fuseRankedLists(
      [
        { source: 'dense', weight: 0.5, hits: denseHits },
        { source: 'keyword', weight: 0.5, hits: keywordHits },
      ],
      { method: 'rrf', rrfK: 60, topK: 5 },
    );

    expect(fused[0]?.chunkId).toBe('c-consensus');
    expect(fused[0]?.matchedFrom).toEqual(['dense', 'keyword']);
    expect(fused[0]?.denseScore).toBe(0.82);
    expect(fused[0]?.keywordScore).toBe(15.2);
  });

  it('Min-Max normalization handles uniform lists cleanly and respects weights', () => {
    expect(normalizeMinMax([0.5, 0.5])).toEqual([1, 1]);
    expect(normalizeMinMax([2, 6, 10])).toEqual([0, 0.5, 1]);

    const fused = fuseRankedLists(
      [
        { source: 'dense', weight: 0.8, hits: [makeHit('d1', 0.9, 'a'), makeHit('d2', 0.1, 'b')] },
        { source: 'keyword', weight: 0.2, hits: [makeHit('d2', 12.0, 'b'), makeHit('d1', 2.0, 'a')] },
      ],
      { method: 'weighted', rrfK: 60, topK: 2 },
    );

    expect(fused[0]?.chunkId).toBe('d1');
    expect(fused[0]?.score).toBeCloseTo(0.8, 4);
    expect(fused[1]?.chunkId).toBe('d2');
    expect(fused[1]?.score).toBeCloseTo(0.2, 4);
  });
});

describe('QueryRouter', () => {
  const router = new QueryRouter();

  it('routes policy/error code queries to keyword-heavy hybrid in auto mode', () => {
    const decision = router.route({
      query: 'What does HR-004 say about leave?',
      requestedStrategy: 'auto',
      defaultDenseWeight: 0.5,
      defaultKeywordWeight: 0.5,
    });

    expect(decision.selectedStrategy).toBe('hybrid');
    expect(decision.keywordWeight).toBe(0.75);
    expect(decision.denseWeight).toBe(0.25);
  });

  it('honors explicit strategy overrides', () => {
    const decision = router.route({
      query: 'HR-004',
      requestedStrategy: 'dense',
      defaultDenseWeight: 0.5,
      defaultKeywordWeight: 0.5,
    });
    expect(decision.selectedStrategy).toBe('dense');
    expect(decision.keywordWeight).toBe(0);
  });
});