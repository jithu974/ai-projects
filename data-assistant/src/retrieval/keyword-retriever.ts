import { and, eq, inArray, ne, or, sql, type SQL } from 'drizzle-orm';
import type { SupportedMimeType } from '../domain/document.js';
import type { RetrievedChunk } from '../domain/rag.js';
import type { KeywordSearchQuery } from '../domain/retrieval.js';
import type { Database } from '../infrastructure/db/client.js';
import { chunks, documents } from '../infrastructure/db/schema.js';
import { extractExactIdentifiers, extractQuotedPhrases, scoreWithBm25, tokenizeForBm25 } from './bm25.js';

export interface IKeywordRetriever {
  search(query: KeywordSearchQuery): Promise<RetrievedChunk[]>;
}

export class PostgresKeywordRetriever implements IKeywordRetriever {
  constructor(private readonly db: Database) {}

  async search(req: KeywordSearchQuery): Promise<RetrievedChunk[]> {
    const terms = tokenizeForBm25(req.query);
    const exactPhrases = extractQuotedPhrases(req.query);
    const exactIds = extractExactIdentifiers(req.query);

    if (terms.length === 0 && exactPhrases.length === 0) {
      return [];
    }

    // Build OR-connected tsquery so partial keyword matches enter the candidate pool for BM25 ranking
    const sanitizedOrQuery = Array.from(new Set(terms))
      .map((t) => t.replace(/[^a-z0-9]/g, ''))
      .filter((t) => t.length > 1)
      .slice(0, 16)
      .join(' | ');

    const matchPredicates: SQL[] = [];

    if (sanitizedOrQuery.length > 0) {
      matchPredicates.push(
        sql`to_tsvector('english', ${chunks.contextualContent}) @@ to_tsquery('english', ${sanitizedOrQuery})`,
      );
    }

    for (const phrase of [...exactPhrases, ...exactIds]) {
      matchPredicates.push(sql`${chunks.contextualContent} ILIKE ${`%${phrase}%`}`);
    }

    if (matchPredicates.length === 0) {
      return [];
    }

    // Mandatory tenant isolation + active flag + skip parent containers during leaf search
    const filters: SQL[] = [
      eq(chunks.tenantId, req.tenantId),
      eq(chunks.isActive, true),
      ne(chunks.chunkLevel, 'parent'),
      matchPredicates.length === 1 ? matchPredicates[0]! : or(...matchPredicates)!,
    ];

    if (req.documentIds && req.documentIds.length > 0) {
      filters.push(inArray(chunks.documentId, [...req.documentIds]));
    }
    if (req.chunkTypes && req.chunkTypes.length > 0) {
      filters.push(inArray(chunks.chunkType, [...req.chunkTypes]));
    }
    if (req.mimeTypes && req.mimeTypes.length > 0) {
      filters.push(inArray(documents.mimeType, [...req.mimeTypes]));
    }

    const candidateLimit = Math.min(200, Math.max(req.topK * 8, 40));

    const rows = await this.db
      .select({
        chunkId: chunks.id,
        documentId: chunks.documentId,
        versionId: chunks.versionId,
        parentChunkId: chunks.parentChunkId,
        pageNumber: chunks.pageNumber,
        pageEndNumber: chunks.pageEndNumber,
        headingPath: chunks.headingPath,
        chunkType: chunks.chunkType,
        content: chunks.content,
        contextualContent: chunks.contextualContent,
        documentTitle: documents.title,
        mimeType: documents.mimeType,
      })
      .from(chunks)
      .innerJoin(documents, eq(chunks.documentId, documents.id))
      .where(and(...filters))
      .limit(candidateLimit);

    if (rows.length === 0) return [];

    // Compute exact Okapi BM25 + exact-phrase/code boost over filtered candidates
    const bm25Scores = scoreWithBm25(
      req.query,
      rows.map((r) => ({ id: r.chunkId, text: r.contextualContent })),
    );

    const rowMap = new Map(rows.map((r) => [r.chunkId, r]));
    const hits: RetrievedChunk[] = [];

    for (const scored of bm25Scores.slice(0, req.topK)) {
      const row = rowMap.get(scored.id);
      if (!row) continue;
      hits.push({
        chunkId: row.chunkId,
        score: scored.score,
        keywordScore: scored.score,
        matchedFrom: ['keyword'],
        documentId: row.documentId,
        versionId: row.versionId,
        parentChunkId: row.parentChunkId,
        documentTitle: row.documentTitle,
        mimeType: row.mimeType as SupportedMimeType,
        pageNumber: row.pageNumber,
        pageEndNumber: row.pageEndNumber,
        headingPath: row.headingPath,
        chunkType: row.chunkType,
        content: row.content,
      });
    }

    return hits;
  }
}