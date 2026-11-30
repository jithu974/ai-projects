import type { FastifyBaseLogger } from 'fastify';
import type {
  ConversationTurn,
  QueryEnhancementMode,
  QueryEnhancementResult,
} from '../domain/retrieval.js';
import type { LlmService } from '../infrastructure/llm/llm.service.js';

export class QueryEnhancer {
  constructor(
    private readonly llmService: LlmService | null,
    private readonly multiQueryCount = 3,
    private readonly logger?: FastifyBaseLogger,
  ) {}

  async enhance(params: {
    query: string;
    mode: QueryEnhancementMode;
    conversationHistory?: readonly ConversationTurn[] | undefined;
  }): Promise<QueryEnhancementResult> {
    const startedAt = performance.now();
    const originalQuery = params.query.trim();
    const hasHistory = Boolean(params.conversationHistory && params.conversationHistory.length > 0);

    // Fast path: no enhancement requested and no conversation history to disambiguate
    if (params.mode === 'none' && !hasHistory) {
      return {
        mode: 'none',
        originalQuery,
        standaloneQuery: originalQuery,
        searchQueries: [originalQuery],
        usedLlm: false,
        latencyMs: Math.round(performance.now() - startedAt),
      };
    }

    // If no LLM is wired (or offline mock), fall back safely without failing search
    if (!this.llmService || this.llmService.providerName === 'mock') {
      const fallback = this.deterministicFallback(originalQuery, params.conversationHistory);
      return {
        mode: params.mode,
        originalQuery,
        standaloneQuery: fallback,
        searchQueries: [fallback],
        usedLlm: false,
        latencyMs: Math.round(performance.now() - startedAt),
      };
    }

    try {
      // Step 1: Conversational query rewriting when prior turns exist
      let standaloneQuery = originalQuery;
      let usedLlm = false;

      if (hasHistory && params.conversationHistory) {
        standaloneQuery = await this.rewriteWithHistory(originalQuery, params.conversationHistory);
        usedLlm = true;
      }

      if (params.mode === 'none') {
        return {
          mode: 'none',
          originalQuery,
          standaloneQuery,
          searchQueries: [standaloneQuery],
          usedLlm,
          latencyMs: Math.round(performance.now() - startedAt),
        };
      }

      // Step 2: Apply requested query enhancement strategy
      let searchQueries: string[];
      switch (params.mode) {
        case 'rewrite':
          searchQueries = [await this.rewriteQuery(standaloneQuery)];
          usedLlm = true;
          break;
        case 'expand':
          searchQueries = [await this.expandQuery(standaloneQuery)];
          usedLlm = true;
          break;
        case 'multi_query':
          searchQueries = await this.generateMultiQueries(standaloneQuery);
          usedLlm = true;
          break;
        case 'hyde':
          searchQueries = [standaloneQuery, await this.generateHydePassage(standaloneQuery)];
          usedLlm = true;
          break;
      }

      const deduped = Array.from(
        new Set(searchQueries.map((q) => q.trim()).filter((q) => q.length >= 2)),
      );

      return {
        mode: params.mode,
        originalQuery,
        standaloneQuery,
        searchQueries: deduped.length > 0 ? deduped : [standaloneQuery],
        usedLlm,
        latencyMs: Math.round(performance.now() - startedAt),
      };
    } catch (err) {
      // Never break retrieval if free-tier LLM rate limits during query enhancement
      this.logger?.warn(
        { err: err instanceof Error ? err.message : String(err), mode: params.mode },
        'Query enhancement failed; falling back to original query',
      );
      return {
        mode: params.mode,
        originalQuery,
        standaloneQuery: originalQuery,
        searchQueries: [originalQuery],
        usedLlm: false,
        latencyMs: Math.round(performance.now() - startedAt),
      };
    }
  }

  private deterministicFallback(
    query: string,
    history?: readonly ConversationTurn[],
  ): string {
    if (!history || history.length === 0) return query;
    const lastUserTurn = [...history].reverse().find((t) => t.role === 'user');
    return lastUserTurn ? `${lastUserTurn.content} ${query}`.trim() : query;
  }

  private async rewriteWithHistory(
    query: string,
    history: readonly ConversationTurn[],
  ): Promise<string> {
    const recent = history
      .slice(-6)
      .map((t) => `${t.role.toUpperCase()}: ${t.content}`)
      .join('\n');

    const res = await this.llmService!.generate({
      systemPrompt:
        'Rewrite the follow-up user question into a single self-contained enterprise search query using the conversation history. Output ONLY the rewritten query text with no quotes or explanations.',
      userPrompt: `Conversation:\n${recent}\n\nFollow-up question: ${query}\n\nStandalone search query:`,
      temperature: 0.0,
      maxOutputTokens: 96,
    });
    return res.text.replace(/^["']|["']$/g, '').trim() || query;
  }

  private async rewriteQuery(query: string): Promise<string> {
    const res = await this.llmService!.generate({
      systemPrompt:
        'Rewrite the user question into a concise, precise keyword-rich search query for an internal enterprise knowledge base. Remove conversational filler. Output ONLY the rewritten query.',
      userPrompt: query,
      temperature: 0.0,
      maxOutputTokens: 96,
    });
    return res.text.replace(/^["']|["']$/g, '').trim() || query;
  }

  private async expandQuery(query: string): Promise<string> {
    const res = await this.llmService!.generate({
      systemPrompt:
        'Expand the search query by appending 4 to 8 closely related corporate synonyms, policy terms, or standard acronyms (e.g. vacation -> annual leave PTO). Keep the original terms intact. Output ONLY a single plain-text expanded query string.',
      userPrompt: query,
      temperature: 0.1,
      maxOutputTokens: 120,
    });
    const expanded = res.text.replace(/^["']|["']$/g, '').trim();
    return expanded ? `${query} ${expanded}` : query;
  }

  private async generateMultiQueries(query: string): Promise<string[]> {
    const res = await this.llmService!.generate({
      systemPrompt: `Generate ${this.multiQueryCount} distinct search query variations to retrieve relevant enterprise policy and technical documents from different phrasings. Output ONLY one query per line, with no numbering, bullets, or commentary.`,
      userPrompt: query,
      temperature: 0.2,
      maxOutputTokens: 180,
    });

    const lines = res.text
      .split('\n')
      .map((line) => line.replace(/^[\d.\-*•\s]+/, '').replace(/^["']|["']$/g, '').trim())
      .filter((line) => line.length >= 3)
      .slice(0, this.multiQueryCount);

    return [query, ...lines];
  }

  private async generateHydePassage(query: string): Promise<string> {
    const res = await this.llmService!.generate({
      systemPrompt:
        'Write a concise 2-3 sentence hypothetical excerpt from an internal company policy or technical specification that directly answers the user question. Use realistic formal document terminology. Output ONLY the passage.',
      userPrompt: query,
      temperature: 0.2,
      maxOutputTokens: 160,
    });
    return res.text.trim() || query;
  }
}