import type { Call } from './types.ts';

/** USD per million tokens. */
export interface Price {
  input: number;
  output: number;
  cacheRead: number;
}

/**
 * Anthropic first-party API list prices (cached November 2026).
 * Cache writes cost 1.25x input for the 5-minute TTL and 2x for the 1-hour TTL.
 * Ordered so that a more specific prefix wins (opus-5-5 before opus-5).
 */
const TABLE: Array<[prefix: string, price: Price]> = [
  ['claude-fable-5-2', { input: 8, output: 40, cacheRead: 0.2 }],
  ['claude-mythos-5-2', { input: 8, output: 40, cacheRead: 0.2 }],
  ['claude-fable-5-1', { input: 10, output: 50, cacheRead: 0.25 }],
  ['claude-mythos-5-1', { input: 10, output: 50, cacheRead: 0.25 }],
  ['claude-fable-5', { input: 10, output: 50, cacheRead: 1 }],
  ['claude-mythos-5', { input: 10, output: 50, cacheRead: 1 }],
  ['claude-opus-5-5', { input: 4, output: 20, cacheRead: 0.2 }],
  ['claude-opus-5', { input: 5, output: 25, cacheRead: 0.5 }],
  ['claude-opus-4', { input: 5, output: 25, cacheRead: 0.5 }],
  ['claude-sonnet-5-5', { input: 2, output: 10, cacheRead: 0.1 }],
  ['claude-sonnet-5', { input: 2, output: 10, cacheRead: 0.2 }],
  ['claude-sonnet-4', { input: 3, output: 15, cacheRead: 0.3 }],
  ['claude-haiku-5-5', { input: 0.1, output: 0.5, cacheRead: 0.01 }],
  ['claude-haiku-4', { input: 1, output: 5, cacheRead: 0.1 }],
];

export const WRITE_5M = 1.25;
export const WRITE_1H = 2;

export function priceFor(model: string): Price | undefined {
  for (const [prefix, price] of TABLE) if (model.startsWith(prefix)) return price;
  return undefined;
}

const M = 1_000_000;

/** Full cost of one call, or undefined when the model is not in the table. */
export function callCost(c: Call): number | undefined {
  const p = priceFor(c.model);
  if (!p) return undefined;
  // Older logs may lack the TTL split: treat the unsplit remainder as 5-minute writes.
  const split = c.cacheWrite5m + c.cacheWrite1h;
  const w5 = c.cacheWrite5m + Math.max(0, c.cacheWrite - split);
  return (
    (c.input * p.input +
      w5 * p.input * WRITE_5M +
      c.cacheWrite1h * p.input * WRITE_1H +
      c.cacheRead * p.cacheRead +
      c.output * p.output) /
    M
  );
}

/** Price of writing one token to cache, using the TTL this call actually wrote with. */
export function writePricePerToken(c: Call): number | undefined {
  const p = priceFor(c.model);
  if (!p) return undefined;
  const mult = c.cacheWrite1h > c.cacheWrite5m ? WRITE_1H : WRITE_5M;
  return (p.input * mult) / M;
}

export function readPricePerToken(model: string): number | undefined {
  const p = priceFor(model);
  return p ? p.cacheRead / M : undefined;
}
