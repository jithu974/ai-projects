import { describe, expect, it } from 'vitest';
import type { RetrievedChunk } from '../../../src/domain/rag.js';
import {
  ContextBuilder,
  detectConflictingSources,
  orderLostInTheMiddle,
} from '../../../src/generation/context-builder.js';
import { Cl100kTokenizer } from '../../../src/ingestion/chunking/tokenizer.js';

function makeChunk(overrides: Partial<RetrievedChunk> & { chunkId: string; content: string }): RetrievedChunk {
  return {
    score: 0.8,
    documentId: 'doc-1',
    versionId: 'ver-1',
    documentTitle: 'Employee Handbook',
    mimeType: 'text/markdown',
    pageNumber: 1,
    pageEndNumber: 1,
    headingPath: ['Annual Leave'],
    chunkType: 'text',
    ...overrides,
  };
}

describe('Context Engineering (Bookend Ordering, Near-Dedup, Compression & Conflicts)', () => {
  const tokenizer = new Cl100kTokenizer(1000);
  const builder = new ContextBuilder(tokenizer);

  it('orders ranked chunks to mitigate Lost-in-the-Middle (edges hold highest ranks)', () => {
    expect(orderLostInTheMiddle(['r1', 'r2', 'r3', 'r4', 'r5', 'r6'])).toEqual([
      'r1',
      'r3',
      'r5',
      'r6',
      'r4',
      'r2',
    ]);
  });

  it('removes near-duplicate overlapping chunks via word-trigram Jaccard threshold', () => {
    const baseText =
      'Full-time employees with three or more years of tenure receive 30 paid annual leave days and may carry over 10 days into the next calendar year.';
    const nearCopy =
      'Full-time employees with three or more years of tenure receive 30 paid annual leave days and may carry over 10 days into the following calendar year.';

    const built = builder.build(
      [
        makeChunk({ chunkId: 'c1', content: baseText, rerankScore: 0.95 }),
        makeChunk({ chunkId: 'c2', content: nearCopy, rerankScore: 0.91 }),
      ],
      1000,
      { dedupJaccardThreshold: 0.72 },
    );

    expect(built.sources).toHaveLength(1);
    expect(built.sources[0]?.chunkId).toBe('c1');
    expect(built.nearDuplicatesRemovedCount).toBe(1);
  });

  it('compresses verbose prose chunks while keeping Markdown tables atomic', () => {
    const verboseProse = [
      'The company headquarters in Stockholm was renovated in spring 2024 with brighter lighting and ergonomic desks.',
      'Our cafeteria serves vegetarian lunch specials every Tuesday and Thursday afternoon for visiting guests.',
      'Full-time employees with 3+ years tenure receive 30 days of paid annual leave and 10 carryover days.',
      'Parking permits in the basement garage are assigned by lottery at the start of each autumn semester.',
      'Bike storage racks near entrance B require an active employee access badge to unlock.',
      'Annual leave requests exceeding five consecutive business days require manager approval two weeks in advance.',
      'Office plants are maintained weekly by an external facilities vendor every Wednesday morning.',
      'Guest Wi-Fi credentials rotate automatically on the first Monday of each month via the IT intranet.',
    ].join(' ');

    const tableChunk = makeChunk({
      chunkId: 'c-table',
      chunkType: 'table',
      content: '| Tenure | Annual Days | Carryover |\n|---|---|---|\n| 0-2 yrs | 25 | 5 |\n| 3+ yrs | 30 | 10 |',
    });

    const built = builder.build(
      [makeChunk({ chunkId: 'c-prose', content: verboseProse }), tableChunk],
      1200,
      {
        query: 'How many annual leave days and carryover days do 3+ year employees receive?',
        compressionEnabled: true,
        ordering: 'score_desc',
      },
    );

    const proseSource = built.sources.find((s) => s.chunkId === 'c-prose');
    const tableSource = built.sources.find((s) => s.chunkId === 'c-table');

    expect(proseSource?.compressed).toBe(true);
    expect(built.tokensSavedByCompression).toBeGreaterThan(0);
    expect(built.formattedContext).toContain('30 days of paid annual leave');
    expect(tableSource?.compressed).toBe(false);
    expect(built.formattedContext).toContain('| 3+ yrs | 30 | 10 |');
  });

  it('flags numeric and polarity conflicts across competing documents', () => {
    const conflicts = detectConflictingSources([
      {
        sourceLabel: 'S1',
        chunkId: 'c1',
        documentId: 'doc-2026',
        documentTitle: '2026 Employee Handbook',
        content: 'Full-time employees accrue annual leave and receive 30 days with 10 days carryover.',
      },
      {
        sourceLabel: 'S2',
        chunkId: 'c2',
        documentId: 'doc-2023-draft',
        documentTitle: '2023 Legacy Memo',
        content: 'Full-time employees accrue annual leave and receive 25 days with 5 days carryover.',
      },
    ]);

    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.conflictType).toBe('NUMERIC_DISCREPANCY');
    expect(conflicts[0]?.sourceLabels).toEqual(['S1', 'S2']);
  });
});