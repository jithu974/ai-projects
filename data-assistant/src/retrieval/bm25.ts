const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'can', 'do', 'does',
  'for', 'from', 'has', 'have', 'how', 'in', 'is', 'it', 'many', 'much',
  'of', 'on', 'or', 'our', 'that', 'the', 'their', 'this', 'to', 'was',
  'we', 'were', 'what', 'when', 'where', 'which', 'who', 'will', 'with',
]);

export interface Bm25Document {
  id: string;
  text: string;
}

export interface Bm25ScoredItem {
  id: string;
  score: number;
  matchedTerms: string[];
  exactPhraseHit: boolean;
}

export interface Bm25Options {
  k1?: number | undefined;
  b?: number | undefined;
  exactPhraseBoost?: number | undefined;
}

export function tokenizeForBm25(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9_-]+/)
    .map((t) => t.replace(/^[-_]+|[-_]+$/g, ''))
    .filter((t) => t.length > 1 && !STOP_WORDS.has(t));
}

export function extractQuotedPhrases(query: string): string[] {
  const phrases: string[] = [];
  const regex = /"([^"]{2,})"/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(query)) !== null) {
    const phrase = match[1]?.trim().toLowerCase();
    if (phrase) phrases.push(phrase);
  }
  return phrases;
}

/**
 * Extracts exact enterprise identifiers such as HR-001, API_V2, ERR_429, ISO-27001.
 */
export function extractExactIdentifiers(query: string): string[] {
  const matches = query.match(/\b[A-Za-z]{2,}[-_][A-Za-z0-9]{2,}\b/g) ?? [];
  return Array.from(new Set(matches.map((m) => m.toLowerCase())));
}

export function scoreWithBm25(
  query: string,
  documents: readonly Bm25Document[],
  options: Bm25Options = {},
): Bm25ScoredItem[] {
  if (documents.length === 0) return [];

  const k1 = options.k1 ?? 1.5;
  const b = options.b ?? 0.75;
  const exactPhraseBoost = options.exactPhraseBoost ?? 3.0;

  const queryTerms = Array.from(new Set(tokenizeForBm25(query)));
  const exactPhrases = extractQuotedPhrases(query);
  const exactIdentifiers = extractExactIdentifiers(query);

  if (queryTerms.length === 0 && exactPhrases.length === 0) {
    return [];
  }

  const N = documents.length;
  const tokenizedDocs = documents.map((doc) => {
    const tokens = tokenizeForBm25(doc.text);
    const tf = new Map<string, number>();
    for (const token of tokens) {
      tf.set(token, (tf.get(token) ?? 0) + 1);
    }
    return {
      id: doc.id,
      lowerText: doc.text.toLowerCase(),
      length: tokens.length,
      tf,
    };
  });

  const totalLength = tokenizedDocs.reduce((sum, d) => sum + d.length, 0);
  const avgdl = totalLength > 0 ? totalLength / N : 1;

  // Document frequency per query term across candidate set
  const df = new Map<string, number>();
  for (const term of queryTerms) {
    let count = 0;
    for (const doc of tokenizedDocs) {
      if ((doc.tf.get(term) ?? 0) > 0) count += 1;
    }
    df.set(term, count);
  }

  const scored: Bm25ScoredItem[] = [];

  for (const doc of tokenizedDocs) {
    let score = 0;
    const matchedTerms: string[] = [];

    for (const term of queryTerms) {
      const freq = doc.tf.get(term) ?? 0;
      if (freq === 0) continue;
      matchedTerms.push(term);

      const docFreq = df.get(term) ?? 0;
      // Robertson-Sparck Jones IDF with +1 smoothing so single-doc matches stay strictly positive
      const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
      const tfNorm = (freq * (k1 + 1)) / (freq + k1 * (1 - b + b * (doc.length / avgdl)));
      score += idf * tfNorm;
    }

    let exactPhraseHit = false;
    for (const phrase of exactPhrases) {
      if (doc.lowerText.includes(phrase)) {
        exactPhraseHit = true;
        score += exactPhraseBoost;
      }
    }
    for (const code of exactIdentifiers) {
      if (doc.lowerText.includes(code)) {
        exactPhraseHit = true;
        score += exactPhraseBoost;
      }
    }

    if (score > 0) {
      scored.push({
        id: doc.id,
        score: Number(score.toFixed(4)),
        matchedTerms,
        exactPhraseHit,
      });
    }
  }

  scored.sort((a, bItem) => bItem.score - a.score);
  return scored;
}