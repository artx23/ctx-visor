import { createHash } from 'node:crypto';
import { countTokens } from 'gpt-tokenizer/encoding/o200k_base';
import { estimateTokensFast } from '../shared/token-estimate.js';

const EMPTY_DISALLOWED_SPECIAL = new Set<string>();
const DEFAULT_MAX_EXACT_CHARS = 1024 * 1024;
const DEFAULT_SCHEMA_CACHE_LIMIT = 2_048;

export interface TokenCountResult {
  tokens: number;
  exact: boolean;
}

export interface TokenProfilerOptions {
  maxSchemaCacheEntries?: number;
  maxExactProfileChars?: number;
}

function safeSerializePayload(payload: unknown): string {
  if (typeof payload === 'string') {
    return payload;
  }
  if (payload === undefined || payload === null) {
    return '';
  }
  try {
    return JSON.stringify(payload) ?? '';
  } catch {
    return '';
  }
}

export class TokenProfiler {
  private readonly schemaCache = new Map<string, TokenCountResult>();
  private readonly maxSchemaCacheEntries: number;
  private readonly maxExactChars: number;

  public constructor(options: TokenProfilerOptions = {}) {
    this.maxSchemaCacheEntries = Math.max(
      32,
      options.maxSchemaCacheEntries ?? DEFAULT_SCHEMA_CACHE_LIMIT,
    );
    this.maxExactChars = Math.max(
      4_096,
      options.maxExactProfileChars ?? DEFAULT_MAX_EXACT_CHARS,
    );
  }

  public get cachedSchemaCount(): number {
    return this.schemaCache.size;
  }

  public profileText(text: string): TokenCountResult {
    if (!text) {
      return { tokens: 0, exact: true };
    }

    if (text.length <= this.maxExactChars) {
      try {
        const tokens = countTokens(text, { disallowedSpecial: EMPTY_DISALLOWED_SPECIAL });
        return { tokens, exact: true };
      } catch {
        return { tokens: estimateTokensFast(text), exact: false };
      }
    }

    // Above the bounded whole-input BPE budget, tokenize the prefix exactly and extrapolate tail density.
    let prefixEnd = this.maxExactChars;
    const code = text.charCodeAt(prefixEnd - 1);
    if (code >= 0xd800 && code <= 0xdbff && prefixEnd < text.length) {
      prefixEnd += 1;
    }

    try {
      const prefixTokens = countTokens(text.slice(0, prefixEnd), {
        disallowedSpecial: EMPTY_DISALLOWED_SPECIAL,
      });
      const density = prefixTokens / prefixEnd;
      const estimatedTotal = prefixTokens + Math.ceil((text.length - prefixEnd) * density);
      return { tokens: estimatedTotal, exact: false };
    } catch {
      return { tokens: estimateTokensFast(text), exact: false };
    }
  }

  public profilePayload(payload: unknown): TokenCountResult {
    return this.profileText(safeSerializePayload(payload));
  }

  public profileToolSchema(schemaJson: string): TokenCountResult {
    if (!schemaJson) {
      return { tokens: 0, exact: true };
    }

    const cacheKey =
      schemaJson.length <= 256
        ? `raw:${schemaJson}`
        : `sha:${createHash('sha256').update(schemaJson).digest('hex')}`;

    const cached = this.schemaCache.get(cacheKey);
    if (cached !== undefined) {
      this.schemaCache.delete(cacheKey);
      this.schemaCache.set(cacheKey, cached);
      return cached;
    }

    const counted = this.profileText(schemaJson);
    if (this.schemaCache.size >= this.maxSchemaCacheEntries) {
      const oldestKey = this.schemaCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.schemaCache.delete(oldestKey);
      }
    }
    this.schemaCache.set(cacheKey, counted);
    return counted;
  }
}
