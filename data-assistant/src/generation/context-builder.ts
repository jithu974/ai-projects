import { createHash } from 'node:crypto';
import type { ITokenizer } from '../domain/chunk.js';
import type { BuiltContext, ContextSourceItem, RetrievedChunk } from '../domain/rag.js';
import type {
  ContextConflict,
  ContextEngineeringOptions,
  ContextOrderingStrategy,
} from '../domain/rerank.js';
import { splitIntoSentences } from '../ingestion/chunking/helpers.js';
import { tokenizeForBm25 } from '../retrieval/bm25.js';

function buildWordShingles(text: string): Set<string> {
  const words = text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 1);
  if (words.length < 3) return new Set(words);
  const shingles = new Set<string>();
  for (let i = 0; i <= words.length - 3; i++) {
    shingles.add(`${words[i]}_${words[i + 1]}_${words[i + 2]}`);
  }
  return shingles;
}

export function computeJaccardSimilarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  const smaller = a.size <= b.size ? a : b;
  const larger = a.size <= b.size ? b : a;
  for (const item of smaller) {
    if (larger.has(item)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/**
 * Mitigates the "Lost-in-the-Middle" attention drop in long LLM contexts by
 * placing the highest-ranked chunks at the start and end edges:
 *   Ranked [1, 2, 3, 4, 5, 6] -> Ordered [1, 3, 5, 6, 4, 2]
 */
export function orderLostInTheMiddle<T>(rankedItems: readonly T[]): T[] {
  if (rankedItems.length <= 2) return [...rankedItems];
  const left: T[] = [];
  const right: T[] = [];
  for (let i = 0; i < rankedItems.length; i++) {
    if (i % 2 === 0) {
      left.push(rankedItems[i]!);
    } else {
      right.unshift(rankedItems[i]!);
    }
  }
  return [...left, ...right];
}

const NEGATIVE_POLARITY_RE = /\b(not eligible|excluded|prohibited|ineligible|cannot|no longer|not permitted|never)\b/i;
const POSITIVE_POLARITY_RE = /\b(eligible|entitled|receive|granted|allowed|permitted|may claim)\b/i;
const QUANTITATIVE_TOKEN_RE = /(?:\$|€|£)?\b\d+(?:[.,]\d+)?(?:\s*(?:days?|weeks?|months?|years?|%|percent|usd|eur|sek))?\b/gi;

function extractNormalizedQuantities(text: string): Set<string> {
  const matches = text.match(QUANTITATIVE_TOKEN_RE) ?? [];
  return new Set(
    matches
      .map((m) => m.toLowerCase().replace(/\s+/g, ' ').trim())
      // Ignore bare small section numbers like "1" or "2" unless paired with units/currency
      .filter((m) => m.length >= 2 || /[$€£%]/.test(m)),
  );
}

export function detectConflictingSources(
  items: readonly {
    sourceLabel: string;
    chunkId: string;
    documentId: string;
    documentTitle: string;
    content: string;
  }[],
): ContextConflict[] {
  const conflicts: ContextConflict[] = [];
  if (items.length < 2) return conflicts;

  const analyzed = items.map((item) => ({
    ...item,
    terms: new Set(tokenizeForBm25(item.content)),
    quantities: extractNormalizedQuantities(item.content),
    hasNegation: NEGATIVE_POLARITY_RE.test(item.content),
    hasPositive: POSITIVE_POLARITY_RE.test(item.content),
  }));

  for (let i = 0; i < analyzed.length; i++) {
    for (let j = i + 1; j < analyzed.length; j++) {
      const a = analyzed[i]!;
      const b = analyzed[j]!;

      // Find shared topical terms between the two chunks
      const sharedTerms: string[] = [];
      for (const term of a.terms) {
        if (b.terms.has(term) && term.length >= 4) {
          sharedTerms.push(term);
        }
      }

      // Require strong topical overlap (>= 3 shared domain terms) before flagging conflict
      if (sharedTerms.length < 3) continue;

      // Conflict Type 1: Direct policy polarity opposition (eligible vs excluded) across sources
      const polarityConflict =
        (a.hasPositive && !a.hasNegation && b.hasNegation) ||
        (b.hasPositive && !b.hasNegation && a.hasNegation);

      if (polarityConflict) {
        conflicts.push({
          topicTerms: sharedTerms.slice(0, 5),
          conflictType: 'POLICY_POLARITY_CONFLICT',
          sourceLabels: [a.sourceLabel, b.sourceLabel],
          chunkIds: [a.chunkId, b.chunkId],
          summary: `Sources [${a.sourceLabel}] (${a.documentTitle}) and [${b.sourceLabel}] (${b.documentTitle}) contain opposing eligibility/permission statements on shared terms (${sharedTerms.slice(0, 3).join(', ')}).`,
        });
        continue;
      }

      // Conflict Type 2: Diverging quantitative figures across different documents on the same topic
      if (a.documentId !== b.documentId && a.quantities.size > 0 && b.quantities.size > 0) {
        const onlyInA = [...a.quantities].filter((q) => !b.quantities.has(q));
        const onlyInB = [...b.quantities].filter((q) => !a.quantities.has(q));
        if (onlyInA.length > 0 && onlyInB.length > 0) {
          conflicts.push({
            topicTerms: sharedTerms.slice(0, 5),
            conflictType: 'NUMERIC_DISCREPANCY',
            sourceLabels: [a.sourceLabel, b.sourceLabel],
            chunkIds: [a.chunkId, b.chunkId],
            summary: `Sources [${a.sourceLabel}] (${a.documentTitle}: ${onlyInA.slice(0, 2).join(', ')}) and [${b.sourceLabel}] (${b.documentTitle}: ${onlyInB.slice(0, 2).join(', ')}) report different figures on shared terms (${sharedTerms.slice(0, 3).join(', ')}).`,
          });
        }
      }
    }
  }

  return conflicts;
}

export class ContextBuilder {
  constructor(private readonly tokenizer: ITokenizer) {}

  /**
   * Extractive zero-LLM-cost compression:
   * - Never slices tables or fenced code blocks (keeps them atomic).
   * - Only compresses prose chunks longer than 128 tokens when a query is supplied.
   * - Retains top query-relevant sentences (plus first lead sentence) in original reading order.
   */
  private compressIfNeeded(
    chunk: RetrievedChunk,
    query: string | undefined,
    enabled: boolean,
  ): { text: string; compressed: boolean } {
    const raw = chunk.content.trim();
    if (!enabled || !query || chunk.chunkType === 'table' || chunk.chunkType === 'code') {
      return { text: raw, compressed: false };
    }

    const rawTokens = this.tokenizer.countTokens(raw);
    if (rawTokens <= 128) {
      return { text: raw, compressed: false };
    }

    const sentences = splitIntoSentences(raw);
    if (sentences.length <= 3) {
      return { text: raw, compressed: false };
    }

    const queryTerms = new Set(tokenizeForBm25(query));
    if (queryTerms.size === 0) {
      return { text: raw, compressed: false };
    }

    const scoredSentences = sentences.map((sentence, idx) => {
      const sTerms = tokenizeForBm25(sentence);
      let hits = 0;
      for (const t of sTerms) {
        if (queryTerms.has(t)) hits += 1;
      }
      const hasNumericRule = QUANTITATIVE_TOKEN_RE.test(sentence) ? 0.35 : 0;
      const leadBonus = idx === 0 ? 0.25 : 0;
      return {
        idx,
        sentence,
        score: hits + hasNumericRule + leadBonus,
      };
    });

    // Keep the top ~60% most relevant sentences (minimum 2 sentences)
    const keepCount = Math.max(2, Math.ceil(sentences.length * 0.6));
    const keptIndices = new Set(
      [...scoredSentences]
        .sort((a, b) => b.score - a.score)
        .slice(0, keepCount)
        .map((s) => s.idx),
    );

    const compressedText = sentences
      .filter((_s, idx) => keptIndices.has(idx))
      .join(' ')
      .trim();

    if (!compressedText || compressedText.length >= raw.length) {
      return { text: raw, compressed: false };
    }

    return { text: compressedText, compressed: true };
  }

  build(
    chunks: readonly RetrievedChunk[],
    maxContextTokens: number,
    options: ContextEngineeringOptions = {},
  ): BuiltContext {
    const orderingStrategy: ContextOrderingStrategy = options.ordering ?? 'score_desc';
    const compressionEnabled = Boolean(options.compressionEnabled && options.query);
    const dedupThreshold = options.dedupJaccardThreshold ?? 0.72;
    const detectConflicts = options.detectConflicts ?? false;

    const seenExactHashes = new Set<string>();
    const acceptedShingles: Set<string>[] = [];

    interface PreparedItem {
      chunk: RetrievedChunk;
      text: string;
      compressed: boolean;
      rawTokens: number;
      blockWithoutLabel: string;
      tokens: number;
    }

    const selected: PreparedItem[] = [];
    let usedTokens = 0;
    let rawTokensBeforeCompression = 0;
    let tokensSavedByCompression = 0;
    let droppedChunksCount = 0;
    let nearDuplicatesRemovedCount = 0;

    for (const chunk of chunks) {
      const rawText = chunk.content.trim();
      if (!rawText) {
        droppedChunksCount += 1;
        continue;
      }

      // 1. Exact deduplication
      const exactHash = createHash('sha256').update(rawText).digest('hex');
      if (seenExactHashes.has(exactHash)) {
        droppedChunksCount += 1;
        continue;
      }

      // 2. Near-duplicate deduplication via word-trigram Jaccard similarity
      const shingles = buildWordShingles(rawText);
      const isNearDuplicate = acceptedShingles.some(
        (existing) => computeJaccardSimilarity(shingles, existing) >= dedupThreshold,
      );
      if (isNearDuplicate) {
        droppedChunksCount += 1;
        nearDuplicatesRemovedCount += 1;
        continue;
      }

      // 3. Optional extractive compression
      const { text: processedText, compressed } = this.compressIfNeeded(
        chunk,
        options.query,
        compressionEnabled,
      );

      const section =
        chunk.headingPath.length > 0 ? ` | Section: ${chunk.headingPath.join(' > ')}` : '';
      const pageRange =
        chunk.pageEndNumber > chunk.pageNumber
          ? `Pages ${chunk.pageNumber}-${chunk.pageEndNumber}`
          : `Page ${chunk.pageNumber}`;

      const headerMeta = `Document: ${chunk.documentTitle} | ${pageRange}${section}`;
      const rawBlockSample = `[S1] ${headerMeta}\n${rawText}`;
      const rawBlockTokens = this.tokenizer.countTokens(rawBlockSample);

      const blockWithoutLabel = `${headerMeta}\n${processedText}`;
      const blockTokens = this.tokenizer.countTokens(`[S${selected.length + 1}] ${blockWithoutLabel}`);

      // 4. Token budget enforcement (always keep at least the #1 chunk, safely truncated if oversized)
      if (selected.length > 0 && usedTokens + blockTokens > maxContextTokens) {
        droppedChunksCount += 1;
        continue;
      }

      let finalBlockWithoutLabel = blockWithoutLabel;
      let finalTokens = blockTokens;

      if (selected.length === 0 && blockTokens > maxContextTokens) {
        const prefix = `[S1] `;
        const prefixTokens = this.tokenizer.countTokens(prefix);
        const allowedBodyTokens = Math.max(1, maxContextTokens - prefixTokens);
        const encoded = this.tokenizer.encode(blockWithoutLabel);
        finalBlockWithoutLabel = this.tokenizer.decode(encoded.slice(0, allowedBodyTokens)).trim();
        finalTokens = maxContextTokens;
      }

      seenExactHashes.add(exactHash);
      acceptedShingles.push(shingles);
      usedTokens += finalTokens;
      rawTokensBeforeCompression += rawBlockTokens;
      if (compressed && rawBlockTokens > finalTokens) {
        tokensSavedByCompression += rawBlockTokens - finalTokens;
      }

      selected.push({
        chunk,
        text: processedText,
        compressed,
        rawTokens: rawBlockTokens,
        blockWithoutLabel: finalBlockWithoutLabel,
        tokens: finalTokens,
      });
    }

    // 5. Apply context ordering strategy (Lost-in-the-Middle bookend vs strict descending)
    const ordered =
      orderingStrategy === 'lost_in_the_middle'
        ? orderLostInTheMiddle(selected)
        : selected;

    const blocks: string[] = [];
    const sources: ContextSourceItem[] = [];

    for (let i = 0; i < ordered.length; i++) {
      const item = ordered[i]!;
      const sourceLabel = `S${i + 1}`;
      blocks.push(`[${sourceLabel}] ${item.blockWithoutLabel}`);

      sources.push({
        sourceLabel,
        chunkId: item.chunk.chunkId,
        documentId: item.chunk.documentId,
        documentTitle: item.chunk.documentTitle,
        pageNumber: item.chunk.pageNumber,
        pageEndNumber: item.chunk.pageEndNumber,
        headingPath: item.chunk.headingPath,
        score: item.chunk.score,
        ...(item.chunk.rerankScore !== undefined ? { rerankScore: item.chunk.rerankScore } : {}),
        tokenCount: item.tokens,
        compressed: item.compressed,
        excerpt: item.text.slice(0, 240),
      });
    }

    // 6. Conflict detection across final ordered sources
    const conflicts = detectConflicts
      ? detectConflictingSources(
          ordered.map((item, idx) => ({
            sourceLabel: `S${idx + 1}`,
            chunkId: item.chunk.chunkId,
            documentId: item.chunk.documentId,
            documentTitle: item.chunk.documentTitle,
            content: item.text,
          })),
        )
      : [];

    return {
      formattedContext: blocks.join('\n\n---\n\n'),
      sources,
      totalContextTokens: usedTokens,
      rawTokensBeforeCompression,
      tokensSavedByCompression,
      droppedChunksCount,
      nearDuplicatesRemovedCount,
      orderingStrategy,
      conflicts,
    };
  }
}