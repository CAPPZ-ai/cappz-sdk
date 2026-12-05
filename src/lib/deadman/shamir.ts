/**
 * COPE node crystallized.
 * Node ID: v16-07-00-deadman-shamir
 * Provenance: m/44'/144'/100'/principles/cope/v1#identity
 *
 * Shamir secret sharing over GF(2^8) (AES polynomial 0x11b), byte by byte, with
 * coefficients from crypto.getRandomValues. Any `threshold` of the shares give the
 * secret; fewer give nothing about it. A share is { x, y } with x in 1..255 and y
 * as long as the secret.
 */

const EXP = new Uint8Array(510);
const LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x; LOG[x] = i;
    // multiply by the generator 3: x*2 ^ x, reduced by 0x11b
    x ^= (x << 1) ^ ((x & 0x80) ? 0x11b : 0);
    x &= 0xff;
  }
  for (let i = 255; i < 510; i++) EXP[i] = EXP[i - 255];
}
const mul = (a: number, b: number) => (a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]]);
const div = (a: number, b: number) => { if (b === 0) throw new Error('division by zero'); return a === 0 ? 0 : EXP[LOG[a] + 255 - LOG[b]]; };

export interface Share { x: number; y: Uint8Array }

export function splitSecret(secret: Uint8Array, shares: number, threshold: number): Share[] {
  if (!Number.isInteger(shares) || !Number.isInteger(threshold) || threshold < 1 || shares < threshold || shares > 255) throw new Error('Need 1 ≤ threshold ≤ shares ≤ 255.');
  if (!secret.length) throw new Error('Nothing to split.');
  const out: Share[] = Array.from({ length: shares }, (_, i) => ({ x: i + 1, y: new Uint8Array(secret.length) }));
  const coeff = new Uint8Array(threshold);
  for (let b = 0; b < secret.length; b++) {
    coeff[0] = secret[b];
    crypto.getRandomValues(coeff.subarray(1));
    for (const s of out) {
      // Horner: c0 + x(c1 + x(c2 + …))
      let y = 0;
      for (let k = threshold - 1; k >= 0; k--) y = mul(y, s.x) ^ coeff[k];
      s.y[b] = y;
    }
  }
  coeff.fill(0);
  return out;
}

export function combineShares(shares: readonly Share[]): Uint8Array {
  if (!shares.length) throw new Error('No shares.');
  const xs = shares.map((s) => s.x);
  if (new Set(xs).size !== xs.length || xs.some((x) => !(x >= 1 && x <= 255))) throw new Error('Shares must have distinct x in 1..255.');
  const len = shares[0].y.length;
  if (shares.some((s) => s.y.length !== len)) throw new Error('Shares differ in length: they are not from one split.');
  const out = new Uint8Array(len);
  for (let i = 0; i < shares.length; i++) {
    // Lagrange basis at 0: Π x_j / (x_j − x_i), subtraction is XOR
    let li = 1;
    for (let j = 0; j < shares.length; j++) if (j !== i) li = mul(li, div(xs[j], xs[j] ^ xs[i]));
    for (let b = 0; b < len; b++) out[b] ^= mul(shares[i].y[b], li);
  }
  return out;
}
