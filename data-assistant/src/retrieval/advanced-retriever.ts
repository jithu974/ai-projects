import { and, eq, inArray } from 'drizzle-orm';
import type { SupportedMimeType } from '../domain/document.js';
import type {
  IRetriever,
  RetrievalQuery,
  RetrievalResponse,
  RetrievedChunk,
} from '../domain/rag.js';
import type {
  FusionMethod,
  QueryEnhancementMode,
  RetrievalStrategy,
} from '../domain/retrieval.js';
import type { Database } from '../infrastructure/db/client.js';
import { chunks, documents } from '../infrastructure/db/schema.js';
import { fuseRankedLists, type RankedSourceList } from './fusion.js';
import type { IKeywordRetriever } from './keyword-retriever.js';
import type { QueryEnhancer } from './query-enhancer.js';
import type { QueryRouter } from './query-router.js';

export interface AdvancedRetrieverDefaults {
  strategy: RetrievalStrategy;
  fusionMethod: FusionMethod;
  rrfK: number;
  denseWeight: number;
  keywordWeight: number;
  candidateMultiplier: number;
  queryEnhancement: QueryEnhancementMode;
  parentDocumentEnabled: boolean;
}

export class AdvancedRetriever implements IRetriever {
  constructor(
    private readonly denseRetriever: IRetriever,
    private readonly keywordRetriever: IKeywordRetriever,
    private readonly queryRouter: QueryRouter,
    private readonly queryEnhancer: QueryEnhancer,
    private readonly db: Database,
    private readonly defaults: AdvancedRetrieverDefaults,
  ) {}

  async execute(req: RetrievalQuery): Promise<RetrievalResponse> {
    const totalStart = performance.now();

    const requestedStrategy = req.retrieval?.strategy ?? this.defaults.strategy;
    const fusionMethod = req.retrieval?.fusionMethod ?? this.defaults.fusionMethod;
    const rrfK = req.retrieval?.rrfK ?? this.defaults.rrfK;
    const enhancementMode = req.retrieval?.queryEnhancement ?? this.defaults.queryEnhancement;
    const parentDocEnabled =
      req.retrieval?.parentDocumentRetrieval ?? this.defaults.parentDocumentEnabled;

    // 1. Route query (auto or explicit strategy)
    const route = this.queryRouter.route({
      query: req.query,
      requestedStrategy,
      defaultDenseWeight: req.retrieval?.denseWeight ?? this.defaults.denseWeight,
      defaultKeywordWeight: req.retrieval?.keywordWeight ?? this.defaults.keywordWeight,
    });

    // 2. Enhance query (none / rewrite / expand / multi_query / hyde / conversational)
    const enhancement = await this.queryEnhancer.enhance({
      query: req.query,
      mode: enhancementMode,
      conversationHistory: req.conversationHistory,
    });

    const candidateTopK = Math.min(
      50,
      Math.max(req.topK, req.topK * this.defaults.candidateMultiplier),
    );

    const runDense = route.selectedStrategy === 'dense' || route.selectedStrategy === 'hybrid';
    const runKeyword = route.selectedStrategy === 'keyword' || route.selectedStrategy === 'hybrid';

    // Only apply raw cosine scoreThreshold on single-branch dense queries;
    // in hybrid mode we let RRF/weighted fusion combine both rankings without prematurely dropping BM25 wins.
    const denseThreshold =
      route.selectedStrategy === 'dense' ? req.scoreThreshold : undefined;

    let denseMs = 0;
    let keywordMs = 0;
    let model = 'hybrid';
    let dimensions = 0;
    let embeddingCacheHit = false;
    let denseCandidatesCount = 0;
    let keywordCandidatesCount = 0;

    const rankedLists: RankedSourceList[] = [];

    // 3. Execute dense & keyword branches in parallel for each search query
    await Promise.all(
      enhancement.searchQueries.map(async (subQuery) => {
        const branchPromises: Promise<void>[] = [];

        if (runDense) {
          branchPromises.push(
            (async () => {
              const t0 = performance.now();
              const denseRes = await this.denseRetriever.execute({
                tenantId: req.tenantId,
                query: subQuery,
                topK: candidateTopK,
                scoreThreshold: denseThreshold,
                documentIds: req.documentIds,
                mimeTypes: req.mimeTypes,
                chunkTypes: req.chunkTypes,
              });
              denseMs = Math.max(denseMs, Math.round(performance.now() - t0));
              model = denseRes.model;
              dimensions = denseRes.dimensions;
              embeddingCacheHit = embeddingCacheHit || denseRes.embeddingCacheHit;
              denseCandidatesCount += denseRes.results.length;

              rankedLists.push({
                source: 'dense',
                weight: route.denseWeight / enhancement.searchQueries.length,
                hits: denseRes.results.map((r) => ({
                  ...r,
                  denseScore: r.score,
                  matchedFrom: ['dense'],
                })),
              });
            })(),
          );
        }

        if (runKeyword) {
          branchPromises.push(
            (async () => {
              const t0 = performance.now();
              const kwHits = await this.keywordRetriever.search({
                tenantId: req.tenantId,
                query: subQuery,
                topK: candidateTopK,
                documentIds: req.documentIds,
                mimeTypes: req.mimeTypes,
                chunkTypes: req.chunkTypes,
              });
              keywordMs = Math.max(keywordMs, Math.round(performance.now() - t0));
              keywordCandidatesCount += kwHits.length;

              rankedLists.push({
                source: 'keyword',
                weight: route.keywordWeight / enhancement.searchQueries.length,
                hits: kwHits,
              });
            })(),
          );
        }

        await Promise.all(branchPromises);
      }),
    );

    // 4. Fuse candidate lists (or return direct branch results for single-query pure dense/keyword)
    const fusionStart = performance.now();
    let results: RetrievedChunk[];

    if (
      enhancement.searchQueries.length === 1 &&
      route.selectedStrategy !== 'hybrid' &&
      rankedLists.length === 1
    ) {
      results = rankedLists[0]!.hits.slice(0, req.topK);
    } else {
      results = fuseRankedLists(rankedLists, {
        method: fusionMethod,
        rrfK,
        topK: req.topK,
      });
    }
    const fusionMs = Math.round(performance.now() - fusionStart);

    // 5. Optional Parent-Document Hydration (swaps granular child hits for full parent context)
    const parentStart = performance.now();
    let parentHydratedCount = 0;

    if (parentDocEnabled && results.length > 0) {
      const hydrated = await this.hydrateParentDocuments(req.tenantId, results);
      results = hydrated.chunks;
      parentHydratedCount = hydrated.hydratedCount;
    }
    const parentHydrationMs = Math.round(performance.now() - parentStart);
    const totalMs = Math.round(performance.now() - totalStart);

    return {
      query: req.query,
      model: runDense ? model : 'postgres-bm25',
      dimensions,
      embeddingCacheHit,
      latencyMs: totalMs,
      results,
      trace: {
        route,
        enhancement,
        fusionMethod,
        rrfK,
        denseCandidatesCount,
        keywordCandidatesCount,
        parentHydratedCount,
        timingsMs: {
          enhancement: enhancement.latencyMs,
          dense: denseMs,
          keyword: keywordMs,
          fusion: fusionMs,
          parentHydration: parentHydrationMs,
          total: totalMs,
        },
      },
    };
  }

  private async hydrateParentDocuments(
    tenantId: string,
    hits: readonly RetrievedChunk[],
  ): Promise<{ chunks: RetrievedChunk[]; hydratedCount: number }> {
    // Look up parentChunkIds for any hits that don't already carry them
    const missingParentLookupIds = hits
      .filter((h) => h.parentChunkId === undefined)
      .map((h) => h.chunkId);

    const childToParent = new Map<string, string | null>();
    for (const h of hits) {
      if (h.parentChunkId !== undefined) {
        childToParent.set(h.chunkId, h.parentChunkId);
      }
    }

    if (missingParentLookupIds.length > 0) {
      const childRows = await this.db
        .select({ id: chunks.id, parentChunkId: chunks.parentChunkId })
        .from(chunks)
        .where(
          and(
            eq(chunks.tenantId, tenantId),
            eq(chunks.isActive, true),
            inArray(chunks.id, missingParentLookupIds),
          ),
        );
      for (const row of childRows) {
        childToParent.set(row.id, row.parentChunkId);
      }
    }

    const parentIds = Array.from(
      new Set(
        hits
          .map((h) => childToParent.get(h.chunkId))
          .filter((id): id is string => typeof id === 'string' && id.length > 0),
      ),
    );

    if (parentIds.length === 0) {
      return { chunks: [...hits], hydratedCount: 0 };
    }

    const parentRows = await this.db
      .select({
        id: chunks.id,
        documentId: chunks.documentId,
        versionId: chunks.versionId,
        pageNumber: chunks.pageNumber,
        pageEndNumber: chunks.pageEndNumber,
        headingPath: chunks.headingPath,
        chunkType: chunks.chunkType,
        content: chunks.content,
        documentTitle: documents.title,
        mimeType: documents.mimeType,
      })
      .from(chunks)
      .innerJoin(documents, eq(chunks.documentId, documents.id))
      .where(
        and(
          eq(chunks.tenantId, tenantId),
          eq(chunks.isActive, true),
          inArray(chunks.id, parentIds),
        ),
      );

    const parentMap = new Map(parentRows.map((p) => [p.id, p]));
    const seenChunkIds = new Set<string>();
    const hydrated: RetrievedChunk[] = [];
    let hydratedCount = 0;

    for (const hit of hits) {
      const parentId = childToParent.get(hit.chunkId);
      const parent = parentId ? parentMap.get(parentId) : undefined;

      if (parent) {
        // Deduplicate if multiple child chunks belong to the same parent section
        if (seenChunkIds.has(parent.id)) continue;
        seenChunkIds.add(parent.id);
        hydratedCount += 1;

        hydrated.push({
          ...hit,
          chunkId: parent.id,
          parentChunkId: null,
          documentId: parent.documentId,
          versionId: parent.versionId,
          documentTitle: parent.documentTitle,
          mimeType: parent.mimeType as SupportedMimeType,
          pageNumber: parent.pageNumber,
          pageEndNumber: parent.pageEndNumber,
          headingPath: parent.headingPath,
          chunkType: parent.chunkType,
          content: parent.content,
          hydratedFromParent: true,
        });
      } else {
        if (seenChunkIds.has(hit.chunkId)) continue;
        seenChunkIds.add(hit.chunkId);
        hydrated.push(hit);
      }
    }

    return { chunks: hydrated, hydratedCount };
  }
}