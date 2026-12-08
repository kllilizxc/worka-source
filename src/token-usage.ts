import type { StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm';

export function splitCachedInput(usage: TokenUsage): TokenUsage {
  return {
    ...usage,
    inputTokens: Math.max(0, usage.inputTokens - (usage.cacheReadTokens ?? 0) - (usage.cacheWriteTokens ?? 0)),
    totalTokens: usage.totalTokens ?? usage.inputTokens + usage.outputTokens,
  };
}

export async function* splitCachedInputStream(stream: AsyncIterable<StreamChunk>): AsyncGenerator<StreamChunk> {
  for await (const chunk of stream) {
    yield chunk.type === 'usage' ? { ...chunk, usage: splitCachedInput(chunk.usage) } : chunk;
  }
}
