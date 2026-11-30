import type { IRetriever, RetrievedChunk } from '../domain/rag.js';
import type {
  BenchmarkCase,
  BenchmarkCaseMetrics,
  BenchmarkStrategySpec,
  BenchmarkStrategySummary,
  RetrievalBenchmarkReport,
} from '../domain/retrieval.js';

export const DEFAULT_BENCHMARK_STRATEGIES: readonly BenchmarkStrategySpec[] = [
  { name: 'dense_only', flags: { strategy: 'dense', queryEnhancement: 'none' } },
  { name: 'keyword_bm25_only', flags: { strategy: 'keyword', queryEnhancement: 'none' } },
  {
    name: 'hybrid_rrf',
    flags: { strategy: 'hybrid', fusionMethod: 'rrf', denseWeight: 0.5, keywordWeight: 0.5, queryEnhancement: 'none' },
  },
  {
    name: 'hybrid_weighted',
    flags: { strategy: 'hybrid', fusionMethod: 'weighted', denseWeight: 0.5, keywordWeight: 0.5, queryEnhancement: 'none' },
  },
  { name: 'auto_routed', flags: { strategy: 'auto', fusionMethod: 'rrf', queryEnhancement: 'none' } },
];

function isRelevantHit(hit: RetrievedChunk, testCase: BenchmarkCase): boolean {
  if (testCase.expectedChunkIds && testCase.expectedChunkIds.length > 0) {
    if (testCase.expectedChunkIds.includes(hit.chunkId)) return true;
  }
  if (testCase.expectedDocumentIds && testCase.expectedDocumentIds.length > 0) {
    if (testCase.expectedDocumentIds.includes(hit.documentId)) return true;
  }
  if (testCase.expectedKeywords && testCase.expectedKeywords.length > 0) {
    const lower = `${hit.documentTitle} ${hit.headingPath.join(' ')} ${hit.content}`.toLowerCase();
    if (testCase.expectedKeywords.every((kw) => lower.includes(kw.toLowerCase()))) {
      return true;
    }
  }
  return false;
}

function computeCaseRecall(hits: readonly RetrievedChunk[], testCase: BenchmarkCase): number {
  if (testCase.expectedChunkIds && testCase.expectedChunkIds.length > 0) {
    const found = new Set(hits.map((h) => h.chunkId));
    const matched = testCase.expectedChunkIds.filter((id) => found.has(id)).length;
    return matched / testCase.expectedChunkIds.length;
  }
  if (testCase.expectedDocumentIds && testCase.expectedDocumentIds.length > 0) {
    const found = new Set(hits.map((h) => h.documentId));
    const matched = testCase.expectedDocumentIds.filter((id) => found.has(id)).length;
    return matched / testCase.expectedDocumentIds.length;
  }
  if (testCase.expectedKeywords && testCase.expectedKeywords.length > 0) {
    return hits.some((h) => isRelevantHit(h, testCase)) ? 1 : 0;
  }
  return 0;
}

export class RetrievalBenchmarkService {
  constructor(private readonly retriever: IRetriever) {}

  async run(params: {
    tenantId: string;
    topK: number;
    cases: readonly BenchmarkCase[];
    strategies?: readonly BenchmarkStrategySpec[] | undefined;
  }): Promise<RetrievalBenchmarkReport> {
    const strategiesToTest =
      params.strategies && params.strategies.length > 0
        ? params.strategies
        : DEFAULT_BENCHMARK_STRATEGIES;

    const summaries: BenchmarkStrategySummary[] = [];

    for (const spec of strategiesToTest) {
      const caseMetrics: BenchmarkCaseMetrics[] = [];

      for (const testCase of params.cases) {
        const res = await this.retriever.execute({
          tenantId: params.tenantId,
          query: testCase.query,
          topK: params.topK,
          retrieval: spec.flags,
        });

        let firstRelevantRank = 0;
        for (let i = 0; i < res.results.length; i++) {
          if (isRelevantHit(res.results[i]!, testCase)) {
            firstRelevantRank = i + 1;
            break;
          }
        }

        const hitAtK = firstRelevantRank > 0;
        const reciprocalRank = hitAtK ? 1 / firstRelevantRank : 0;
        const recallAtK = computeCaseRecall(res.results, testCase);

        caseMetrics.push({
          caseId: testCase.id,
          query: testCase.query,
          hitAtK,
          recallAtK: Number(recallAtK.toFixed(4)),
          reciprocalRank: Number(reciprocalRank.toFixed(4)),
          latencyMs: res.latencyMs,
          returnedCount: res.results.length,
          topChunkId: res.results[0]?.chunkId ?? null,
          topScore: res.results[0]?.score ?? null,
        });
      }

      const n = Math.max(1, caseMetrics.length);
      const hitRateAtK = caseMetrics.filter((c) => c.hitAtK).length / n;
      const avgRecallAtK = caseMetrics.reduce((s, c) => s + c.recallAtK, 0) / n;
      const mrr = caseMetrics.reduce((s, c) => s + c.reciprocalRank, 0) / n;
      const avgLatencyMs = caseMetrics.reduce((s, c) => s + c.latencyMs, 0) / n;

      summaries.push({
        strategyName: spec.name,
        flags: spec.flags,
        hitRateAtK: Number(hitRateAtK.toFixed(4)),
        avgRecallAtK: Number(avgRecallAtK.toFixed(4)),
        mrr: Number(mrr.toFixed(4)),
        avgLatencyMs: Math.round(avgLatencyMs),
        cases: caseMetrics,
      });
    }

    return {
      tenantId: params.tenantId,
      topK: params.topK,
      totalCases: params.cases.length,
      executedAt: new Date().toISOString(),
      strategies: summaries,
    };
  }
}