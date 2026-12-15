/**
 * 16.18.0 — world-model alignment: a first proposal.
 *
 * Pairs concepts and fields from what the specs state (shared commitment ids or groups, equal
 * types, equal dimensions), never from labels. The result is a proposal to review and then check;
 * it is not evidence of anything. A learned or embedding-based matcher can propose instead: the
 * check treats every proposal the same.
 */
import { specRef } from './check';
import { resolveUnit, sameDimension } from './units';
import { ALIGNMENT_FORMAT, type ConceptMapping, type FieldMapping, type WorldModelAlignment, type WorldModelConcept, type WorldModelField, type WorldModelSpec } from './types';

const group = (c: string) => (c.includes('/') ? c.slice(0, c.lastIndexOf('/')) : c);

/** Shared ids count 2, shared groups 1. */
function overlap(a: string[] = [], b: string[] = []): number {
  const A = new Set(a), Ag = new Set(a.map(group));
  let n = 0;
  for (const x of b) n += A.has(x) ? 2 : Ag.has(group(x)) ? 1 : 0;
  return n;
}

function fieldScore(s: WorldModelField, t: WorldModelField): number {
  if (s.type !== t.type) return 0;
  if ((s.type === 'number' || s.type === 'interval') && !sameDimension(resolveUnit(s.unit).dimension, resolveUnit(t.unit).dimension)) return 0;
  return overlap(s.commitments, t.commitments);
}

function conceptScore(s: WorldModelConcept, t: WorldModelConcept): number {
  const own = overlap(s.commitments, t.commitments) * 3;
  let fields = 0;
  for (const f of s.fields) fields += Math.max(0, ...t.fields.map((g) => fieldScore(f, g)));
  return own + fields;
}

/** Greedy best pairs, each side used once. */
function pairUp<A, B>(as: A[], bs: B[], score: (a: A, b: B) => number): Array<[A, B]> {
  const cands: Array<[number, number, number]> = [];
  as.forEach((a, i) => bs.forEach((b, j) => { const s = score(a, b); if (s > 0) cands.push([s, i, j]); }));
  cands.sort((x, y) => y[0] - x[0] || x[1] - y[1] || x[2] - y[2]);
  const usedA = new Set<number>(), usedB = new Set<number>(), out: Array<[A, B]> = [];
  for (const [, i, j] of cands) if (!usedA.has(i) && !usedB.has(j)) { usedA.add(i); usedB.add(j); out.push([as[i], bs[j]]); }
  return out;
}

export async function suggestAlignment(from: WorldModelSpec, to: WorldModelSpec): Promise<WorldModelAlignment> {
  const concepts: ConceptMapping[] = pairUp(from.concepts, to.concepts, conceptScore).map(([s, t]) => {
    const fields: FieldMapping[] = pairUp(s.fields, t.fields, fieldScore).map(([f, g]) => {
      if (f.type !== 'enum') return { from: f.id, to: g.id };
      const tv = new Set(g.values ?? []);
      return { from: f.id, to: g.id, values: Object.fromEntries((f.values ?? []).filter((v) => tv.has(v)).map((v) => [v, v])) };
    });
    return { from: s.id, to: t.id, fields };
  });
  const conceptMap = new Map(concepts.map((m) => [m.from, m.to]));
  const relations = pairUp(from.relations ?? [], to.relations ?? [], (r, q) => (conceptMap.get(r.from) === q.from && conceptMap.get(r.to) === q.to ? 1 + overlap(r.commitments, q.commitments) : 0)).map(([r, q]) => ({ from: r.id, to: q.id }));
  const actions = pairUp(from.actions ?? [], to.actions ?? [], (a, b) => (conceptMap.get(a.concept) === b.concept ? overlap(a.commitments, b.commitments) : 0)).map(([a, b]) => ({ from: a.id, to: b.id }));
  return { format: ALIGNMENT_FORMAT, from: await specRef(from), to: await specRef(to), concepts, relations, actions, provenance: 'suggested from stated commitments, types and units: a proposal to review, not evidence' };
}
