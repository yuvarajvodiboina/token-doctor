import type { Call } from './types.ts';

export type Provider = 'anthropic' | 'openai' | 'google';

/** List prices in USD per million tokens. */
export interface Price {
  provider: Provider;
  input: number;
  output: number;
  cacheRead: number;
  /** A higher rate for the whole request once its prompt is larger than `over` tokens. */
  long?: { over: number; input: number; cacheRead: number; output: number };
  /** The price applies to calls before this date (YYYY-MM-DD, UTC); a later entry takes over. */
  until?: string;
}

/** Per-token rates for one call, after picking the tier and the date. */
export interface Rates {
  provider: Provider;
  input: number;
  output: number;
  cacheRead: number;
  write5m: number;
  write1h: number;
}

const A = (input: number, output: number, cacheRead: number): Price => ({ provider: 'anthropic', input, output, cacheRead });
const O = (input: number, cacheRead: number, output: number, long?: [number, number, number]): Price => ({
  provider: 'openai',
  input,
  output,
  cacheRead,
  ...(long ? { long: { over: 272_000, input: long[0], cacheRead: long[1], output: long[2] } } : {}),
});
const G = (input: number, cacheRead: number, output: number, extra: Partial<Price> = {}): Price => ({ provider: 'google', input, output, cacheRead, ...extra });

/**
 * First-party standard-tier list prices, from the providers' pricing pages (read December 2026).
 * A more specific prefix must come before a shorter one that also matches (opus-5-5 before opus-5).
 */
const TABLE: Array<[prefix: string, price: Price]> = [
  // Anthropic. Cache writes: 1.25x input for the 5-minute TTL, 2x for 1 hour.
  ['claude-fable-5-2', A(8, 40, 0.2)],
  ['claude-mythos-5-2', A(8, 40, 0.2)],
  ['claude-fable-5-1', A(10, 50, 0.25)],
  ['claude-mythos-5-1', A(10, 50, 0.25)],
  ['claude-fable-5', A(10, 50, 1)],
  ['claude-mythos-5', A(10, 50, 1)],
  ['claude-opus-5-5', A(4, 20, 0.2)],
  ['claude-opus-5', A(5, 25, 0.5)],
  // Opus 4 and 4.1 were priced higher than the later 4.x models.
  ['claude-opus-4-1', A(15, 75, 1.5)],
  ['claude-opus-4-2025', A(15, 75, 1.5)],
  ['claude-opus-4', A(5, 25, 0.5)],
  ['claude-sonnet-5-5', A(2, 10, 0.1)],
  ['claude-sonnet-5', A(2, 10, 0.2)],
  // Sonnet 4 and 4.5 with the 1M context window: prompts over 200K tokens cost more.
  ['claude-sonnet-4-5', { ...A(3, 15, 0.3), long: { over: 200_000, input: 6, cacheRead: 0.6, output: 22.5 } }],
  ['claude-sonnet-4-2025', { ...A(3, 15, 0.3), long: { over: 200_000, input: 6, cacheRead: 0.6, output: 22.5 } }],
  ['claude-sonnet-4', A(3, 15, 0.3)],
  ['claude-haiku-5-5', { ...A(0.1, 0.5, 0.01), long: { over: 100_000, input: 0.5, cacheRead: 0.05, output: 2.5 } }],
  ['claude-haiku-4', A(1, 5, 0.1)],
  // OpenAI. Prompts over 272K tokens are billed at the long-context rate.
  ['gpt-6.3-astra', O(8, 0.4, 40, [16, 0.8, 60])],
  ['gpt-6.2-astra', O(8, 0.4, 40, [16, 0.8, 60])],
  ['gpt-6.2-sol', O(2, 0.1, 10, [4, 0.2, 15])],
  ['gpt-6.1-sol', O(2, 0.1, 10, [4, 0.2, 15])],
  ['gpt-6.1-terra', O(1, 0.05, 5, [2, 0.1, 7.5])],
  ['gpt-6-astra', O(10, 1, 50, [20, 2, 75])],
  ['gpt-6-sol', O(2, 0.2, 10, [4, 0.4, 15])],
  ['gpt-6-luna', O(0.1, 0.01, 0.5, [0.2, 0.02, 0.75])],
  ['gpt-5.6-sol', O(5, 0.5, 30, [10, 1, 45])],
  ['gpt-5.6-terra', O(2, 0.2, 12, [4, 0.4, 18])],
  ['gpt-5.6-luna', O(0.2, 0.02, 1.2, [0.4, 0.04, 1.8])],
  ['gpt-5.5-pro', O(30, 30, 180, [60, 60, 270])],
  ['gpt-5.5', O(5, 0.5, 30, [10, 1, 45])],
  ['gpt-5.4-pro', O(30, 30, 180, [60, 60, 270])],
  ['gpt-5.4-mini', O(0.75, 0.075, 4.5)],
  ['gpt-5.4-nano', O(0.2, 0.02, 1.25)],
  ['gpt-5.4', O(2.5, 0.25, 15, [5, 0.5, 22.5])],
  ['gpt-5.3-codex', O(1.75, 0.175, 14)],
  ['gpt-5.2-pro', O(21, 21, 168)],
  ['gpt-5.2', O(1.75, 0.175, 14)],
  ['gpt-5.1', O(1.25, 0.125, 10)],
  ['gpt-4.1-mini', O(0.4, 0.1, 1.6)],
  ['gpt-4.1', O(2, 0.5, 8)],
  ['gpt-4o-mini', O(0.15, 0.075, 0.6)],
  ['gpt-4o', O(2.5, 1.25, 10)],
  // Google. Implicit caching only: cached tokens are billed at the cache rate, writes aren't reported.
  ['gemini-4-carbon', G(4, 0.2, 20)],
  ['gemini-4-argon', G(4, 0.2, 20)],
  ['gemini-4-neon', G(3, 0.15, 15)],
  ['gemini-4-hydrogen', G(1.5, 0.075, 7.5)],
  ['gemini-3.8-flash', G(0.75, 0.075, 3.75, { until: '2027-01-01' })],
  ['gemini-3.8-flash', G(1.5, 0.15, 7.5)],
  ['gemini-3.6-flash', G(0.75, 0.075, 3.75, { until: '2027-01-01' })],
  ['gemini-3.6-flash', G(1.5, 0.15, 7.5)],
  ['gemini-3.5-flash-lite', G(0.3, 0.03, 2.5)],
  ['gemini-3.1-flash-lite', G(0.25, 0.025, 1.5)],
  ['gemini-3.1-pro', G(2, 0.2, 12, { long: { over: 200_000, input: 4, cacheRead: 0.4, output: 18 } })],
  ['gemini-3-flash', G(0.5, 0.05, 3)],
  ['gemini-2.5-flash-lite', G(0.1, 0.01, 0.4)],
];

/** Cache write multipliers on the input price. OpenAI's 30-minute writes match Anthropic's 5-minute ones. */
const WRITE: Record<Provider, { short: number; long: number }> = {
  anthropic: { short: 1.25, long: 2 },
  openai: { short: 1.25, long: 2.5 },
  google: { short: 1, long: 1 },
};

/** The list price of a model at a time (epoch ms; now if omitted). */
export function priceFor(model: string, ts = Date.now()): Price | undefined {
  for (const [prefix, price] of TABLE) {
    if (!model.startsWith(prefix)) continue;
    if (price.until && ts >= Date.parse(`${price.until}T00:00:00Z`)) continue;
    return price;
  }
  return undefined;
}

const M = 1_000_000;

/** Per-token rates for a call, using its date and its prompt size for long-context tiers. */
export function ratesFor(c: Pick<Call, 'model' | 'ts' | 'input' | 'cacheRead' | 'cacheWrite'> & { fast?: boolean }): Rates | undefined {
  const p = priceFor(c.model, c.ts || Date.now());
  if (!p) return undefined;
  const prompt = c.input + c.cacheRead + c.cacheWrite;
  const t = p.long && prompt > p.long.over ? p.long : p;
  const w = WRITE[p.provider];
  // Anthropic's fast mode bills every token class at twice the standard rate.
  const x = c.fast && p.provider === 'anthropic' ? 2 : 1;
  return {
    provider: p.provider,
    input: (t.input * x) / M,
    output: (t.output * x) / M,
    cacheRead: (t.cacheRead * x) / M,
    write5m: (t.input * w.short * x) / M,
    write1h: (t.input * w.long * x) / M,
  };
}

/** Full cost of one call, or undefined when the model is not in the table. */
export function callCost(c: Call): number | undefined {
  const r = ratesFor(c);
  if (!r) return undefined;
  // Older logs may lack the TTL split: treat the unsplit remainder as short-lived writes.
  const split = c.cacheWrite5m + c.cacheWrite1h;
  const w5 = c.cacheWrite5m + Math.max(0, c.cacheWrite - split);
  return c.input * r.input + w5 * r.write5m + c.cacheWrite1h * r.write1h + c.cacheRead * r.cacheRead + c.output * r.output;
}

/**
 * What one prompt token costs when it is not served from cache: the write price where the
 * provider writes it to cache (Anthropic), the plain input price otherwise.
 */
export function writePricePerToken(c: Call): number | undefined {
  const r = ratesFor(c);
  if (!r) return undefined;
  if (c.cacheWrite <= 0) return r.input;
  return c.cacheWrite1h > c.cacheWrite5m ? r.write1h : r.write5m;
}

export function readPricePerToken(c: Call): number | undefined {
  return ratesFor(c)?.cacheRead;
}

/** The provider of a model that has no price, from its name. */
export function providerOf(model: string): Provider {
  if (/^(gpt|o\d|codex|chatgpt)/i.test(model)) return 'openai';
  if (/^gemini/i.test(model)) return 'google';
  return 'anthropic';
}

/** How long a cache entry most likely lives after its last use, by provider and TTL. */
export function cacheLifetime(c: Call): { ms: number; label: '5m' | '30m' | '1h' } {
  const p = priceFor(c.model, c.ts || Date.now())?.provider ?? providerOf(c.model);
  if (p === 'openai') return { ms: 30 * 60_000, label: '30m' };
  if (p === 'anthropic' && c.cacheWrite1h > c.cacheWrite5m) return { ms: 60 * 60_000, label: '1h' };
  return { ms: 5 * 60_000, label: '5m' };
}
