import type { LocalUsageCost } from '../../shared/ipc-protocol.js';
import type { ModelCall } from './model-usage.js';

/** USD per million tokens. */
interface TokenRates {
  input: number;
  cached: number;
  output: number;
}

interface ModelPrice extends TokenRates {
  /** Rates for the whole call once its prompt, cached part included, is longer than this. */
  long?: TokenRates & { overPromptTokens: number };
}

const CACHE_WRITE_FACTOR = 1.25;
const HOUR_CACHE_WRITE_FACTOR = 2;
const FAST_MODE_FACTOR = 2;

function price(input: number, cached: number, output: number): ModelPrice {
  return { input, cached, output };
}

function gptPrice(input: number, cached: number, output: number): ModelPrice {
  return {
    input,
    cached,
    output,
    long: {
      overPromptTokens: 272_000,
      input: input * 2,
      cached: cached * 2,
      output: output * 1.5,
    },
  };
}

/**
 * Public standard API prices, checked on 2026-12-22:
 * - https://platform.claude.com/docs/en/about-claude/pricing
 * - https://developers.openai.com/api/docs/pricing
 * - https://ai.google.dev/gemini-api/docs/pricing
 *
 * A model that is not listed gets no estimate, never a guess from a similar name.
 */
const MODEL_PRICES = new Map<string, ModelPrice>([
  ['claude-fable-5-2', price(8, 0.2, 40)],
  ['claude-fable-5-1', price(10, 0.25, 50)],
  ['claude-fable-5', price(10, 1, 50)],
  ['claude-opus-5-6', price(4, 0.2, 20)],
  ['claude-opus-5-5', price(4, 0.2, 20)],
  ['claude-opus-5', price(5, 0.5, 25)],
  ['claude-opus-4-8', price(5, 0.5, 25)],
  ['claude-opus-4-7', price(5, 0.5, 25)],
  ['claude-opus-4-6', price(5, 0.5, 25)],
  ['claude-opus-4-5', price(5, 0.5, 25)],
  ['claude-opus-4-1', price(15, 1.5, 75)],
  ['claude-opus-4', price(15, 1.5, 75)],
  ['claude-sonnet-5-6', price(2, 0.1, 10)],
  ['claude-sonnet-5-5', price(2, 0.1, 10)],
  ['claude-sonnet-5', price(2, 0.2, 10)],
  ['claude-sonnet-4-6', price(3, 0.3, 15)],
  ['claude-sonnet-4-5', price(3, 0.3, 15)],
  ['claude-sonnet-4', price(3, 0.3, 15)],
  [
    'claude-haiku-5-5',
    {
      ...price(0.1, 0.01, 0.5),
      long: { overPromptTokens: 100_000, ...price(0.5, 0.05, 2.5) },
    },
  ],
  ['claude-haiku-4-5', price(1, 0.1, 5)],

  ['gpt-6.3-astra', gptPrice(8, 0.4, 40)],
  ['gpt-6.2-astra', gptPrice(8, 0.4, 40)],
  ['gpt-6-astra', gptPrice(10, 1, 50)],
  ['gpt-6.2-sol', gptPrice(2, 0.1, 10)],
  ['gpt-6.1-sol', gptPrice(2, 0.1, 10)],
  ['gpt-6-sol', gptPrice(2, 0.2, 10)],
  ['gpt-6.1-terra', gptPrice(1, 0.05, 5)],
  ['gpt-6-luna', gptPrice(0.1, 0.01, 0.5)],
  ['gpt-5.6-sol', gptPrice(5, 0.5, 30)],
  ['gpt-5.6-terra', gptPrice(2, 0.2, 12)],
  ['gpt-5.6-luna', gptPrice(0.2, 0.02, 1.2)],
  ['gpt-5.5', gptPrice(5, 0.5, 30)],
  ['gpt-5.4', gptPrice(2.5, 0.25, 15)],
  ['gpt-5.4-mini', price(0.75, 0.075, 4.5)],
  ['gpt-5.2', price(1.75, 0.175, 14)],
  ['gpt-5.1', price(1.25, 0.125, 10)],

  ['gemini-4-carbon', price(4, 0.2, 20)],
  ['gemini-4-neon', price(3, 0.15, 15)],
  ['gemini-4-hydrogen', price(1.5, 0.075, 7.5)],
]);

/** Drops what does not change the price: a context window tag and a release date. */
function priceKey(model: string): string {
  return model
    .toLowerCase()
    .replace(/\[1m\]$/, '')
    .replace(/-20\d{2}-?\d{2}-?\d{2}$/, '');
}

/** Null when the model has no known public price. */
export function estimateCallCost(call: ModelCall): LocalUsageCost | null {
  const listed = call.model === null ? undefined : MODEL_PRICES.get(priceKey(call.model));
  if (!listed) {
    return null;
  }
  const { newInputTokens, cacheReadTokens, cacheWriteTokens, outputTokens } = call.tokens;
  const promptTokens = newInputTokens + cacheReadTokens + cacheWriteTokens;
  const rates = listed.long && promptTokens > listed.long.overPromptTokens ? listed.long : listed;
  const hourWrites = Math.min(cacheWriteTokens, call.hourCacheWriteTokens ?? 0);
  const weightedInput =
    newInputTokens +
    (cacheWriteTokens - hourWrites) * CACHE_WRITE_FACTOR +
    hourWrites * HOUR_CACHE_WRITE_FACTOR;
  const perToken = (call.isFast ? FAST_MODE_FACTOR : 1) / 1_000_000;
  return {
    newContextUsd: weightedInput * rates.input * perToken,
    cachedUsd: cacheReadTokens * rates.cached * perToken,
    outputUsd: outputTokens * rates.output * perToken,
  };
}
