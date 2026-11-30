import type { RetrievedChunk } from '../domain/rag.js';
import type { FusionMethod } from '../domain/retrieval.js';

export interface RankedSourceList {
  source: 'dense' | 'keyword';
  weight: number;
  hits: readonly RetrievedChunk[];
}

export interface FusionOptions {
  method: FusionMethod;
  rrfK: number;
  topK: number;
}

/**
 * Min-max normalizes a list of scores to [0, 1].
 * If all scores in a non-empty list are equal (e.g., single hit), assigns 1.0 so the signal isn't zeroed out.
 */
export function normalizeMinMax(scores: readonly number[]): number[] {
  if (scores.length === 0) return [];
  let min = Infinity;
  let max = -Infinity;
  for (const s of scores) {
    if (s < min) min = s;
    if (s > max) max = s;
  }
  const range = max - min;
  if (range === 0) {
    return scores.map((s) => (s > 0 ? 1 : 0));
  }
  return scores.map((s) => (s - min) / range);
}

export function fuseRankedLists(
  lists: readonly RankedSourceList[],
  options: FusionOptions,
): RetrievedChunk[] {
  interface Accumulator {
    chunk: RetrievedChunk;
    fusedScore: number;
    sources: Set<'dense' | 'keyword'>;
    denseScore?: number | undefined;
    keywordScore?: number | undefined;
  }

  const accMap = new Map<string, Accumulator>();

  const totalWeight = lists.reduce((sum, l) => sum + (l.hits.length > 0 ? l.weight : 0), 0);

  for (const list of lists) {
    if (list.hits.length === 0 || list.weight <= 0) continue;

    const normalizedScores =
      options.method === 'weighted'
        ? normalizeMinMax(list.hits.map((h) => h.score))
        : [];

    for (let idx = 0; idx < list.hits.length; idx++) {
      const hit = list.hits[idx]!;
      const rank = idx + 1;

      const contribution =
        options.method === 'rrf'
          ? list.weight / (options.rrfK + rank)
          : (totalWeight > 0 ? list.weight / totalWeight : list.weight) *
            (normalizedScores[idx] ?? 0);

      const existing = accMap.get(hit.chunkId);
      if (existing) {
        existing.fusedScore += contribution;
        existing.sources.add(list.source);
        if (list.source === 'dense') {
          existing.denseScore = Math.max(existing.denseScore ?? -Infinity, hit.score);
        } else {
          existing.keywordScore = Math.max(existing.keywordScore ?? -Infinity, hit.score);
        }
      } else {
        accMap.set(hit.chunkId, {
          chunk: hit,
          fusedScore: contribution,
          sources: new Set([list.source]),
          denseScore: list.source === 'dense' ? hit.score : hit.denseScore,
          keywordScore: list.source === 'keyword' ? hit.score : hit.keywordScore,
        });
      }
    }
  }

  const fused = Array.from(accMap.values())
    .sort((a, b) => b.fusedScore - a.fusedScore)
    .slice(0, options.topK)
    .map((entry): RetrievedChunk => ({
      ...entry.chunk,
      score: Number(entry.fusedScore.toFixed(6)),
      matchedFrom: Array.from(entry.sources),
      ...(entry.denseScore !== undefined ? { denseScore: entry.denseScore } : {}),
      ...(entry.keywordScore !== undefined ? { keywordScore: entry.keywordScore } : {}),
    }));

  return fused;
}