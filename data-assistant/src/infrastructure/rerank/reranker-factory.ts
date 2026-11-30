import type { IReranker } from '../../domain/rerank.js';
import type { LlmService } from '../../infrastructure/llm/llm.service.js';
import type { AppConfig } from '../../shared/config.js';
import { CohereReranker } from './cohere.reranker.js';
import { JinaReranker } from './jina.reranker.js';
import { LexicalCrossFeatureReranker } from './lexical.reranker.js';
import { LlmReranker } from './llm.reranker.js';

export function createReranker(config: AppConfig, llmService: LlmService): IReranker {
  switch (config.RERANK_PROVIDER) {
    case 'cohere': {
      if (!config.COHERE_API_KEY) {
        throw new Error(
          'COHERE_API_KEY is required when RERANK_PROVIDER=cohere. ' +
            'Get a free Trial key at [https://dashboard.cohere.com/api-keys](https://dashboard.cohere.com/api-keys) or set RERANK_PROVIDER=lexical.',
        );
      }
      return new CohereReranker(config.COHERE_API_KEY, config.RERANK_MODEL);
    }
    case 'jina': {
      if (!config.JINA_API_KEY) {
        throw new Error(
          'JINA_API_KEY is required when RERANK_PROVIDER=jina. ' +
            'Get a free key at [https://jina.ai/reranker/](https://jina.ai/reranker/) or set RERANK_PROVIDER=lexical.',
        );
      }
      return new JinaReranker(config.JINA_API_KEY, config.RERANK_MODEL);
    }
    case 'llm':
      return new LlmReranker(llmService);
    case 'lexical':
      return new LexicalCrossFeatureReranker(config.RERANK_MODEL);
  }
}