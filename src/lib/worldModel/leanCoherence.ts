/**
 * 16.21.0 — world-model alignment: route coherence at the proof level (generator; pure, no I/O).
 *
 * Two ways from A to C: through B (A→B, then B→C, typically through a shared anchor model) and directly
 * (A→C). The deterministic route check (compareRoutes) says whether they send every field to the same place
 * with the same value map. This file proves, per concept, in HoTTLean's `hott0` theory, that the two routes'
 * record maps agree on every record:
 *
 *   ∀ r, (certBC ∘ certAB) r = certAC r
 *
 * given that they agree on every field value (hypotheses h_i : ∀ x, f(e x) = d x, one per field: what the
 * deterministic check establishes from the unit factors and enum maps). The certificates are the same
 * equivalence declarations `leanCertificateSource` writes, so the theorem is about them, not about a copy.
 *
 * Only for three `equivalent` alignments whose routes send each field of A to the same field of C. A route
 * that sends a field elsewhere is an obstruction; it is reported, never proved.
 */
import { balancedShape, fold, mapShape, projections, reorderTerm, shapeType, type LeanCertificateSource, type RecordShape } from './lean';
import type { AlignmentReport, WorldModelAlignment, WorldModelSpec } from './types';

const leanName = (s: string) => s.replace(/[^A-Za-z0-9_]/g, '_');
const comment = (s: string) => s.replace(/[\r\n]/g, ' ').replace(/-\//g, '- /');

/** For one concept mapping of an equivalent alignment: jOf[i] = the target field index of source field i. */
function fieldMap(from: WorldModelSpec, to: WorldModelSpec, al: WorldModelAlignment, conceptFrom: string): { toConcept: string; jOf: number[]; srcIds: string[]; dstIds: string[] } {
  const m = al.concepts.find((x) => x.from === conceptFrom);
  if (!m) throw new Error(`${al.from.id} → ${al.to.id} does not map ${conceptFrom}.`);
  const s = from.concepts.find((c) => c.id === m.from)!, t = to.concepts.find((c) => c.id === m.to)!;
  const srcIds = s.fields.map((f) => f.id), dstIds = t.fields.map((f) => f.id);
  const toOf = new Map(m.fields.map((f) => [f.from, f.to]));
  const jOf = srcIds.map((f) => dstIds.indexOf(toOf.get(f) ?? ''));
  if (jOf.some((j) => j < 0) || new Set(jOf).size !== dstIds.length || srcIds.length !== dstIds.length) throw new Error(`${m.from} → ${m.to} is not a bijection of fields.`);
  return { toConcept: m.to, jOf, srcIds, dstIds };
}

/** The equivalence declaration over type variables `${S}i` → `${T}j` with binders `${b}i`, as lean.ts writes it. */
function equivalenceDecl(name: string, n: number, S: string, T: string, b: string, jOf: number[]): string[] {
  const Ss = Array.from({ length: n }, (_, i) => `${S}${i}`), Ts = Array.from({ length: n }, (_, j) => `${T}${j}`);
  const shape = balancedShape(Ss.map((_, i) => i));
  const reorder = reorderTerm(mapShape(shape, (i) => jOf[i]), shape, Ts);
  const paired = fold(shape, (i) => `${b}${i}`, 'wm_pair');
  return [
    `hott0 def ${name} {${[...Ss, ...Ts].join(' ')} : Type}`,
    `    ${Ss.map((_, i) => `(${b}${i} : WMEquiv ${S}${i} ${T}${jOf[i]})`).join(' ')} :`,
    `    WMEquiv (${shapeType(shape, Ss)}) (${shapeType(shape, Ts)}) :=`,
    `  ${reorder.startsWith('(wm_id ') ? paired : `(wm_comp ${paired} ${reorder})`}`,
    '',
  ];
}

/** An ap₂ tree proving Identity ⟨lhs…⟩ ⟨rhs…⟩ over a shape, from one proof per leaf. */
function apTree(s: RecordShape, types: string[], leaf: (k: number) => { lhs: string; rhs: string; proof: string }): { type: string; lhs: string; rhs: string; proof: string } {
  if (typeof s === 'number') { const l = leaf(s); return { type: types[s], ...l }; }
  const L = apTree(s[0], types, leaf), R = apTree(s[1], types, leaf);
  const T = `Σ (_ : ${L.type}), ${R.type}`;
  return {
    type: T, lhs: `⟨${L.lhs}, ${R.lhs}⟩`, rhs: `⟨${L.rhs}, ${R.rhs}⟩`,
    proof: `(@ap₂ (${L.type}) (${R.type}) (${T}) (fun (x : ${L.type}) (y : ${R.type}) => (⟨x, y⟩ : ${T})) ${L.lhs} ${L.rhs} ${R.lhs} ${R.rhs} ${L.proof} ${R.proof})`,
  };
}

export interface RouteInputs {
  a: WorldModelSpec; b: WorldModelSpec; c: WorldModelSpec;
  /** A→B, B→C (the route through B) and A→C (the direct one), each checked `equivalent`. */
  ab: WorldModelAlignment; bc: WorldModelAlignment; ac: WorldModelAlignment;
  reports: { ab: AlignmentReport; bc: AlignmentReport; ac: AlignmentReport };
}

/**
 * The Lean file proving, per concept of A in the direct alignment's scope, that the route through B and the
 * direct route agree on every record. Throws when an alignment is not `equivalent`, a report belongs to other
 * inputs, the alignments do not chain (A→B→C and A→C), or the routes disagree on a field (an obstruction).
 */
export function leanCoherenceSource(x: RouteInputs): LeanCertificateSource {
  for (const [k, al] of [['ab', x.ab], ['bc', x.bc], ['ac', x.ac]] as const) {
    const r = x.reports[k];
    if (r.verdict !== 'equivalent') throw new Error(`Route coherence is proved for equivalent alignments; ${al.from.id} → ${al.to.id} is ${r.verdict}.`);
    if (r.alignmentSha256 === '' || r.from.sha256 !== al.from.sha256 || r.to.sha256 !== al.to.sha256) throw new Error(`The ${k} report was made for other inputs than the alignment names.`);
  }
  if (x.ab.to.sha256 !== x.bc.from.sha256 || x.ab.from.sha256 !== x.ac.from.sha256 || x.bc.to.sha256 !== x.ac.to.sha256) throw new Error('The alignments do not chain: A→B and B→C must meet at the same version of B, and A→C must join the same A and C.');
  const tag = x.reports.ac.alignmentSha256.slice(0, 16);
  const lines: string[] = [
    'import WorldModels.Equiv',
    '',
    `-- CAPPZ world-model route coherence (generated). ${comment(x.a.id)} → ${comment(x.c.id)} directly, and through ${comment(x.b.id)}.`,
    `-- A→B ${x.reports.ab.alignmentSha256}`,
    `-- B→C ${x.reports.bc.alignmentSha256}`,
    `-- A→C ${x.reports.ac.alignmentSha256}`,
    `-- Records are balanced binary Σ-trees of their fields, in spec order.`,
    '',
    'noncomputable section',
    'set_option maxHeartbeats 4000000',
    'namespace HoTT0',
    '',
  ];
  const declarations: LeanCertificateSource['declarations'] = [];
  for (const [ci, cA] of x.reports.ac.scope.entries()) {
    const ab = fieldMap(x.a, x.b, x.ab, cA);
    const bc = fieldMap(x.b, x.c, x.bc, ab.toConcept);
    const ac = fieldMap(x.a, x.c, x.ac, cA);
    if (bc.toConcept !== ac.toConcept) throw new Error(`Obstruction: through ${x.b.id}, ${cA} reaches ${bc.toConcept}; directly it reaches ${ac.toConcept}.`);
    const n = ab.srcIds.length;
    const bad = ab.srcIds.filter((_, i) => bc.jOf[ab.jOf[i]] !== ac.jOf[i]);
    if (bad.length) throw new Error(`Obstruction: through ${x.b.id}, ${bad.map((f) => `${cA}.${f}`).join(', ')} reach${bad.length === 1 ? 'es' : ''} another field of ${ac.toConcept} than directly.`);
    const base = `${tag}_${ci}_${leanName(cA)}`;
    const names = { ab: `wmcert_ab_${base}`, bc: `wmcert_bc_${base}`, ac: `wmcert_ac_${base}`, coh: `wmcoh_${base}` };
    lines.push(`-- ${comment(cA)} → ${comment(ab.toConcept)} → ${comment(bc.toConcept)}, and ${comment(cA)} → ${comment(ac.toConcept)}`);
    ab.srcIds.forEach((f, i) => lines.push(`--   A${i} = ${comment(cA)}.${comment(f)}  ↦  B${ab.jOf[i]} = ${comment(ab.toConcept)}.${comment(ab.dstIds[ab.jOf[i]])}  ↦  C${ac.jOf[i]} = ${comment(ac.toConcept)}.${comment(ac.dstIds[ac.jOf[i]])}`));
    lines.push(...equivalenceDecl(names.ab, n, 'A', 'B', 'e', ab.jOf));
    // B→C's binders are indexed by B's fields (its source).
    lines.push(...equivalenceDecl(names.bc, n, 'B', 'C', 'f', bc.jOf));
    lines.push(...equivalenceDecl(names.ac, n, 'A', 'C', 'd', ac.jOf));
    for (const k of ['ab', 'bc', 'ac'] as const) declarations.push({ name: names[k], from: k === 'bc' ? ab.toConcept : cA, to: k === 'ab' ? ab.toConcept : ac.toConcept, fields: n, kind: 'equivalence' });
    const As = Array.from({ length: n }, (_, i) => `A${i}`), Bs = As.map((_, i) => `B${i}`), Cs = As.map((_, i) => `C${i}`);
    const aShape = balancedShape(As.map((_, i) => i)), cShape = aShape;
    const P = projections(aShape, 'r');
    const iOfC = new Map(ac.jOf.map((k, i) => [k, i]));
    const tree = apTree(cShape, Cs, (k) => {
      const i = iOfC.get(k)!, j = ab.jOf[i], p = P.get(i)!;
      return { lhs: `(f${j}.1 (e${i}.1 ${p}))`, rhs: `(d${i}.1 ${p})`, proof: `(h${i} ${p})` };
    });
    declarations.push({ name: names.coh, from: cA, to: ac.toConcept, fields: n, kind: 'coherence' });
    lines.push(`-- Through ${comment(x.b.id)} or directly, every record of ${comment(cA)} lands on the same record of ${comment(ac.toConcept)}, given that both routes agree on every field value.`);
    lines.push(`hott0 def ${names.coh} {${[...As, ...Bs, ...Cs].join(' ')} : Type}`);
    lines.push(`    ${As.map((_, i) => `(e${i} : WMEquiv A${i} B${ab.jOf[i]})`).join(' ')}`);
    lines.push(`    ${Bs.map((_, j) => `(f${j} : WMEquiv B${j} C${bc.jOf[j]})`).join(' ')}`);
    lines.push(`    ${As.map((_, i) => `(d${i} : WMEquiv A${i} C${ac.jOf[i]})`).join(' ')}`);
    lines.push(`    ${As.map((_, i) => `(h${i} : (x : A${i}) → Identity (f${ab.jOf[i]}.1 (e${i}.1 x)) (d${i}.1 x))`).join(' ')} :`);
    lines.push(`    (r : ${shapeType(aShape, As)}) → Identity ((wm_comp (${names.ab} ${As.map((_, i) => `e${i}`).join(' ')}) (${names.bc} ${Bs.map((_, j) => `f${j}`).join(' ')})).1 r) ((${names.ac} ${As.map((_, i) => `d${i}`).join(' ')}).1 r) :=`);
    lines.push(`  fun r => ${tree.proof}`, '');
  }
  lines.push('end HoTT0', '');
  for (const d of declarations) lines.push(`#check HoTT0.${d.name}`, `#print axioms HoTT0.${d.name}`);
  return { source: lines.join('\n') + '\n', declarations, library: 'WorldModels.Equiv' };
}
