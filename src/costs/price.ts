export type Price = {
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
  cache_write_1h?: number;
};

export type Tokens = {
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
};

const KINDS = ['input', 'output', 'cache_read', 'cache_write'] as const;

function validRate(value: unknown): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

// USD cost of a token usage at per-million-token prices. Returns null when
// there is no price, or any rate is missing, negative, NaN or non-numeric.
export function cost(tokens: Partial<Tokens>, price: Price | undefined): number | null {
  if (price === undefined) return null;
  for (const kind of KINDS) {
    if (!validRate(price[kind])) return null;
  }
  if (price.cache_write_1h !== undefined && !validRate(price.cache_write_1h)) {
    return null;
  }
  let usd = 0;
  for (const kind of KINDS) {
    usd += (tokens[kind] ?? 0) * price[kind];
  }
  return usd / 1e6;
}
