/**
 * 16.18.0 — world-model alignment: composition and coherence.
 *
 * Millions of agents cannot each align with every other one. Each aligns its spec to one or more
 * shared anchor models, and two agents meet through an anchor: A→anchor and anchor→B compose into
 * A→B, which is then checked like any alignment (check.ts). Composition is exact: concept and field
 * maps compose, enum value maps compose, and anything one leg drops is dropped.
 *
 * Where two routes between the same specs exist (a direct alignment and a composed one, or a loop
 * A→B→C→A), they must agree. A disagreement is an obstruction: the agents involved cannot share one
 * interpretation along those routes, and the report says where, instead of choosing one route.
 */
import { ALIGNMENT_FORMAT, type ConceptMapping, type SpecRef, type WorldModelAlignment } from './types';

const sameRef = (a: SpecRef, b: SpecRef) => a.id === b.id && a.version === b.version && a.sha256 === b.sha256;

/** a→b then b→c gives a→c. Throws when the legs do not meet at the same spec version. */
export function composeAlignments(ab: WorldModelAlignment, bc: WorldModelAlignment): WorldModelAlignment {
  if (!sameRef(ab.to, bc.from)) throw new Error(`The legs do not meet: the first ends at ${ab.to.id}@${ab.to.version}, the second starts at ${bc.from.id}@${bc.from.version} (or their hashes differ).`);
  const concepts: ConceptMapping[] = [];
  for (const m1 of ab.concepts) {
    const m2 = bc.concepts.find((m) => m.from === m1.to);
    if (!m2) continue;
    const fields = [];
    for (const f1 of m1.fields) {
      const f2 = m2.fields.find((f) => f.from === f1.to);
      if (!f2) continue;
      let values: Record<string, string> | undefined;
      if (f1.values || f2.values) {
        values = {};
        for (const [x, y] of Object.entries(f1.values ?? {})) { const z = f2.values?.[y]; if (z !== undefined) values[x] = z; }
      }
      fields.push(values ? { from: f1.from, to: f2.to, values } : { from: f1.from, to: f2.to });
    }
    concepts.push({ from: m1.from, to: m2.to, fields });
  }
  const chain = (x?: Array<{ from: string; to: string }>, y?: Array<{ from: string; to: string }>) =>
    (x ?? []).flatMap((p) => { const q = (y ?? []).find((r) => r.from === p.to); return q ? [{ from: p.from, to: q.to }] : []; });
  return { format: ALIGNMENT_FORMAT, from: ab.from, to: bc.to, concepts, relations: chain(ab.relations, bc.relations), actions: chain(ab.actions, bc.actions), provenance: `composed via ${ab.to.id}@${ab.to.version}` };
}

/** Composes a path of alignments left to right. */
export function composeChain(path: WorldModelAlignment[]): WorldModelAlignment {
  if (!path.length) throw new Error('An empty path has nothing to compose.');
  return path.slice(1).reduce((acc, next) => composeAlignments(acc, next), path[0]);
}

export interface RouteDifference {
  /** `concept`, `concept.field`, `concept.field=value`, `relation:<id>` or `action:<id>`, in the source spec's ids. */
  at: string;
  routeA: string | null;
  routeB: string | null;
}

export interface CoherenceReport {
  state: 'coherent' | 'obstruction' | 'not-comparable';
  because: string;
  /** Where both routes are defined and disagree. */
  differences: RouteDifference[];
  /** Defined by one route only: not a disagreement, but not confirmed by the other route either. */
  onlyOneRoute: RouteDifference[];
}

function table(al: WorldModelAlignment): Map<string, string> {
  const t = new Map<string, string>();
  for (const m of al.concepts) {
    t.set(m.from, m.to);
    for (const f of m.fields) {
      t.set(`${m.from}.${f.from}`, `${m.to}.${f.to}`);
      for (const [x, y] of Object.entries(f.values ?? {})) t.set(`${m.from}.${f.from}=${x}`, `${m.to}.${f.to}=${y}`);
    }
  }
  for (const r of al.relations ?? []) t.set(`relation:${r.from}`, `relation:${r.to}`);
  for (const a of al.actions ?? []) t.set(`action:${a.from}`, `action:${a.to}`);
  return t;
}

/** Do two routes between the same two spec versions agree wherever both are defined? */
export function compareRoutes(routeA: WorldModelAlignment, routeB: WorldModelAlignment): CoherenceReport {
  if (!sameRef(routeA.from, routeB.from) || !sameRef(routeA.to, routeB.to)) {
    return { state: 'not-comparable', because: 'The routes do not join the same two spec versions.', differences: [], onlyOneRoute: [] };
  }
  const a = table(routeA), b = table(routeB);
  const differences: RouteDifference[] = [], onlyOneRoute: RouteDifference[] = [];
  for (const k of new Set([...a.keys(), ...b.keys()])) {
    const x = a.get(k) ?? null, y = b.get(k) ?? null;
    if (x !== null && y !== null) { if (x !== y) differences.push({ at: k, routeA: x, routeB: y }); }
    else onlyOneRoute.push({ at: k, routeA: x, routeB: y });
  }
  differences.sort((p, q) => p.at.localeCompare(q.at)); onlyOneRoute.sort((p, q) => p.at.localeCompare(q.at));
  if (differences.length) return { state: 'obstruction', because: `The routes disagree at ${differences.length} place(s), first at ${differences[0].at}: ${differences[0].routeA} by one route, ${differences[0].routeB} by the other.`, differences, onlyOneRoute };
  return { state: 'coherent', because: onlyOneRoute.length ? `The routes agree wherever both are defined; ${onlyOneRoute.length} item(s) are carried by one route only.` : 'The routes agree everywhere.', differences, onlyOneRoute };
}

/** A loop A→…→A must come back to where it started: compare its composite with the identity. */
export function checkLoop(path: WorldModelAlignment[]): CoherenceReport {
  let round: WorldModelAlignment;
  try { round = composeChain(path); } catch (e) { return { state: 'not-comparable', because: (e as Error).message, differences: [], onlyOneRoute: [] }; }
  if (!sameRef(round.from, round.to)) return { state: 'not-comparable', because: `The path starts at ${round.from.id}@${round.from.version} and ends at ${round.to.id}@${round.to.version}; a loop must end where it starts.`, differences: [], onlyOneRoute: [] };
  const differences: RouteDifference[] = [];
  for (const [k, v] of table(round)) {
    if (v !== k) differences.push({ at: k, routeA: v, routeB: k });
  }
  differences.sort((p, q) => p.at.localeCompare(q.at));
  if (differences.length) return { state: 'obstruction', because: `Going round the loop moves ${differences[0].at} to ${differences[0].routeA}; ${differences.length} item(s) do not come back to themselves.`, differences, onlyOneRoute: [] };
  return { state: 'coherent', because: 'Every item that survives the loop comes back to itself.', differences: [], onlyOneRoute: [] };
}
