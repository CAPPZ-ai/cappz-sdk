/**
 * 16.18.0 — world-model alignment: units and dimensions.
 *
 * A unit resolves to a dimension (exponents over mass, length, time, current, temperature, amount,
 * plus one dimension per currency and one for counted items) and a factor to the base unit. Two
 * fields can carry the same quantity only when their dimensions are equal; the factor between them is
 * then exact. Currencies never convert: a rate is a fact about a moment, not about meaning.
 * A unit not in the table resolves to its own dimension, so it matches only itself.
 */

export type Dimension = Record<string, number>;
export interface ResolvedUnit { unit: string; dimension: Dimension; factor: number; known: boolean }

const D = (o: Dimension): Dimension => o;
const ENERGY = D({ M: 1, L: 2, T: -2 });
const POWER = D({ M: 1, L: 2, T: -3 });

const BASE: Record<string, { dimension: Dimension; factor: number }> = {
  // dimensionless
  '1': { dimension: {}, factor: 1 },
  ratio: { dimension: {}, factor: 1 },
  '%': { dimension: {}, factor: 0.01 },
  bp: { dimension: {}, factor: 0.0001 },
  // counted items
  each: { dimension: { count: 1 }, factor: 1 },
  count: { dimension: { count: 1 }, factor: 1 },
  dozen: { dimension: { count: 1 }, factor: 12 },
  // time
  ms: { dimension: { T: 1 }, factor: 0.001 },
  s: { dimension: { T: 1 }, factor: 1 },
  min: { dimension: { T: 1 }, factor: 60 },
  h: { dimension: { T: 1 }, factor: 3600 },
  d: { dimension: { T: 1 }, factor: 86400 },
  day: { dimension: { T: 1 }, factor: 86400 },
  week: { dimension: { T: 1 }, factor: 604800 },
  // mass
  g: { dimension: { M: 1 }, factor: 0.001 },
  kg: { dimension: { M: 1 }, factor: 1 },
  t: { dimension: { M: 1 }, factor: 1000 },
  lb: { dimension: { M: 1 }, factor: 0.45359237 },
  // length, area, volume
  mm: { dimension: { L: 1 }, factor: 0.001 },
  cm: { dimension: { L: 1 }, factor: 0.01 },
  m: { dimension: { L: 1 }, factor: 1 },
  km: { dimension: { L: 1 }, factor: 1000 },
  mi: { dimension: { L: 1 }, factor: 1609.344 },
  ft: { dimension: { L: 1 }, factor: 0.3048 },
  m2: { dimension: { L: 2 }, factor: 1 },
  ha: { dimension: { L: 2 }, factor: 10000 },
  acre: { dimension: { L: 2 }, factor: 4046.8564224 },
  L: { dimension: { L: 3 }, factor: 0.001 },
  m3: { dimension: { L: 3 }, factor: 1 },
  gal: { dimension: { L: 3 }, factor: 0.003785411784 },
  // energy and power
  J: { dimension: ENERGY, factor: 1 },
  kJ: { dimension: ENERGY, factor: 1e3 },
  MJ: { dimension: ENERGY, factor: 1e6 },
  Wh: { dimension: ENERGY, factor: 3600 },
  kWh: { dimension: ENERGY, factor: 3.6e6 },
  MWh: { dimension: ENERGY, factor: 3.6e9 },
  GWh: { dimension: ENERGY, factor: 3.6e12 },
  W: { dimension: POWER, factor: 1 },
  kW: { dimension: POWER, factor: 1e3 },
  MW: { dimension: POWER, factor: 1e6 },
  GW: { dimension: POWER, factor: 1e9 },
  // temperature differences only (absolute scales have offsets and are not linear factors)
  K: { dimension: { Θ: 1 }, factor: 1 },
  // amount, current
  mol: { dimension: { N: 1 }, factor: 1 },
  A: { dimension: { I: 1 }, factor: 1 },
};

/** ISO 4217-style codes and ledger assets: each its own dimension, factor 1. */
const CURRENCY = /^(?:[A-Z]{3}|XRP|RLUSD|CAPPZ)$/;

function single(u: string): ResolvedUnit {
  const b = BASE[u];
  if (b) return { unit: u, dimension: b.dimension, factor: b.factor, known: true };
  if (CURRENCY.test(u)) return { unit: u, dimension: { [`currency:${u}`]: 1 }, factor: 1, known: true };
  return { unit: u, dimension: { [`unit:${u}`]: 1 }, factor: 1, known: false };
}

function combine(a: Dimension, b: Dimension, sign: 1 | -1): Dimension {
  const out: Dimension = { ...a };
  for (const [k, v] of Object.entries(b)) { const n = (out[k] ?? 0) + sign * v; if (n) out[k] = n; else delete out[k]; }
  return out;
}

/** Resolves `MW`, `USD/MWh`, `kg/m3`, … (one level of `/`). Undefined unit = dimensionless. */
export function resolveUnit(unit: string | undefined): ResolvedUnit {
  const u = (unit ?? '1').trim() || '1';
  const parts = u.split('/');
  if (parts.length > 2) return single(u);
  const num = single(parts[0].trim());
  if (parts.length === 1) return num;
  const den = single(parts[1].trim());
  return { unit: u, dimension: combine(num.dimension, den.dimension, -1), factor: num.factor / den.factor, known: num.known && den.known };
}

export function sameDimension(a: Dimension, b: Dimension): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of keys) if ((a[k] ?? 0) !== (b[k] ?? 0)) return false;
  return true;
}

/** Target value = source value × factor, or null when the dimensions differ. */
export function conversionFactor(fromUnit: string | undefined, toUnit: string | undefined): number | null {
  const a = resolveUnit(fromUnit), b = resolveUnit(toUnit);
  if (!sameDimension(a.dimension, b.dimension)) return null;
  return a.factor / b.factor;
}
