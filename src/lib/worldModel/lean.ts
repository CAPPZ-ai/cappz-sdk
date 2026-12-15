/**
 * 16.18.0 — world-model alignment: the proof level (generator; pure, no I/O).
 *
 * Turns a checked alignment into a Lean file for HoTTLean's `hott0` theory, per mapped concept:
 * - `equivalent`: the source record is equivalent to the target record (`WMEquiv`), given an equivalence
 *   for each field's values; with `univalent` (16.20.0) also that the two record types are equal (a path).
 * - `refines` (16.20.0): the detailed record splits into the part the other side sees and the detail it
 *   drops (`WMEquiv`), and that part embeds into the other side's record (`WMEmbed`: a map with a left
 *   inverse), given an equivalence for each field's values, or an embedding where an enum's values do not
 *   cover the other side's.
 *
 * Records are balanced binary Σ-trees of their fields (16.20.0; right-nested before). Field order is
 * changed by one direct term whose proofs are reflexivity, not a chain of swaps: about 20 s for 5 fields
 * (was 80 s), 70 s for 10, 190 s for 15 on a desktop CPU.
 *
 * What this proves, and what it does not:
 * - The structure: the field map is a bijection (or a split plus an embedding) of records, checked by
 *   HoTTLean's certifying typechecker and Lean's kernel. Equivalences, splits and refinements use no
 *   theory axiom (they hold in every model); a path uses set univalence only.
 * - The per-field value maps (unit factors, enum maps) are hypotheses. The deterministic check (check.ts)
 *   establishes those exactly; commitments (meaning ids) are matched by the check, not by Lean.
 *
 * The runner (tools/wm-prove.ts) compiles the file with `lake env lean` and records the result.
 */
import type { AlignmentReport, WorldModelAlignment, WorldModelField, WorldModelSpec } from './types';

/** The library an equivalence certificate imports (HoTTLean checkout, lean_lib WorldModels). */
export const LEAN_LIBRARY_MODULE = 'WorldModels.Equiv';
/** 16.20.0 — the library a univalent certificate imports (adds the path blocks over WorldModels.Equiv). */
export const LEAN_UNIVALENCE_MODULE = 'WorldModels.Univalence';
/** 16.20.0 — the library a refinement certificate imports (adds WMEmbed over WorldModels.Equiv). */
export const LEAN_REFINEMENT_MODULE = 'WorldModels.Refine';
export type LeanDeclarationKind = 'equivalence' | 'path' | 'split' | 'refinement' | 'coherence';
/**
 * HoTTLean theory axioms a declaration may use, by kind. Equivalences, splits and refinements use none, so
 * they hold in every model of the theory. A path uses set univalence (`HoTT0.setUv₀₀`): sound with HoTT0's
 * other axioms in GroupoidModel.SetModel.uHomSeq (setModelHott₀Interp_wf_all), refuted in GroupoidModel.uHomSeq.
 */
export const ALLOWED_THEORY_AXIOMS: Readonly<Record<LeanDeclarationKind, readonly string[]>> = { equivalence: [], path: ['HoTT0.setUv₀₀'], split: [], refinement: [], coherence: [] };
/** Lean axioms a certificate may depend on: Lean's three, and HoTTLean's permitted syntax lemmas. */
export const ALLOWED_LEAN_AXIOMS = ['propext', 'Classical.choice', 'Quot.sound', 'SynthLean.EqTp.inv_Id', 'SynthLean.EqTp.inv_pi', 'SynthLean.EqTp.inv_sigma'] as const;

export interface LeanCertificateSource {
  /** The Lean file, ready for `lake env lean`. */
  source: string;
  /**
   * The Lean declarations, with the concepts they are about (`from`/`to` as in the alignment):
   * per concept an equivalence (and a path with `univalent`), or for a refinement a split (when detail is
   * dropped) and a refinement.
   */
  declarations: Array<{ name: string; from: string; to: string; fields: number; kind: LeanDeclarationKind }>;
  /** The module the file imports. */
  library: string;
}

export interface LeanCertificateOptions {
  /**
   * Also prove, per concept, that the two record types are equal (a path in the universe, by set univalence),
   * given that every field's value type is a set. Anything stated about one side's records then holds for the
   * other's (`wm_transport`). Uses the theory axiom `HoTT0.setUv₀₀`; the equivalence alone uses none.
   * Only for an `equivalent` report.
   */
  univalent?: boolean;
}

// ─── Record shapes: balanced binary trees of field positions ──────

/** A field position, or a pair of subtrees. */
export type RecordShape = number | [RecordShape, RecordShape];

/** The balanced tree over these positions, in order (left half rounded up). */
export function balancedShape(xs: number[]): RecordShape {
  if (!xs.length) throw new Error('A record needs at least one field.');
  if (xs.length === 1) return xs[0];
  const h = Math.ceil(xs.length / 2);
  return [balancedShape(xs.slice(0, h)), balancedShape(xs.slice(h))];
}
export const shapeLeaves = (s: RecordShape): number[] => (typeof s === 'number' ? [s] : [...shapeLeaves(s[0]), ...shapeLeaves(s[1])]);
export const mapShape = (s: RecordShape, f: (i: number) => number): RecordShape => (typeof s === 'number' ? f(s) : [mapShape(s[0], f), mapShape(s[1], f)]);
const sameShape = (a: RecordShape, b: RecordShape): boolean => (typeof a === 'number' || typeof b === 'number' ? a === b : sameShape(a[0], b[0]) && sameShape(a[1], b[1]));
/** The Σ type of a shape, with `types[i]` at position i. */
export function shapeType(s: RecordShape, types: string[]): string {
  return typeof s === 'number' ? types[s] : `Σ (_ : ${shapeType(s[0], types)}), ${shapeType(s[1], types)}`;
}
/** Projection of each position from a variable of the shape's type. */
export function projections(s: RecordShape, v: string, out = new Map<number, string>()): Map<number, string> {
  if (typeof s === 'number') out.set(s, v);
  else { projections(s[0], `${v}.1`, out); projections(s[1], `${v}.2`, out); }
  return out;
}
function tuple(s: RecordShape, leaf: (i: number) => string): string {
  return typeof s === 'number' ? leaf(s) : `⟨${tuple(s[0], leaf)}, ${tuple(s[1], leaf)}⟩`;
}
/** `op` applied up the shape: leaves by `leaf`, nodes by `(op left right)`. */
export function fold(s: RecordShape, leaf: (i: number) => string, op: string): string {
  return typeof s === 'number' ? leaf(s) : `(${op} ${fold(s[0], leaf, op)} ${fold(s[1], leaf, op)})`;
}

/**
 * WMEquiv (shapeType src) (shapeType dst) for two shapes over the same positions: one direct term, both maps
 * built from projections, both proofs reflexivity (Σ-η). The identity when the shapes are the same.
 */
export function reorderTerm(src: RecordShape, dst: RecordShape, types: string[]): string {
  const a = shapeLeaves(src), b = shapeLeaves(dst);
  if (a.length !== b.length || new Set(a).size !== a.length || [...a].sort((x, y) => x - y).join() !== [...b].sort((x, y) => x - y).join()) throw new Error('Both shapes must hold the same field positions, once each.');
  const A = shapeType(src, types), B = shapeType(dst, types);
  if (sameShape(src, dst)) return `(wm_id (${A}))`;
  const P = projections(src, 'p'), Q = projections(dst, 'q');
  const f = `fun (p : ${A}) => (${tuple(dst, (i) => P.get(i)!)} : ${B})`;
  const g = `fun (q : ${B}) => (${tuple(src, (i) => Q.get(i)!)} : ${A})`;
  return `(⟨${f}, ⟨${g}, ⟨${g}, ⟨fun _ => Identity.rfl₀, fun _ => Identity.rfl₀⟩⟩⟩⟩ : WMEquiv (${A}) (${B}))`;
}

/**
 * @deprecated 16.20.0: records are balanced trees and field order changes with `reorderTerm`. This builds the
 * 16.18 chain of swaps over a right-nested record: WMEquiv (nest xs) (nest order.map(i => xs[i])).
 */
export function permutationTerm(xs: string[], order: number[]): string {
  if (xs.length !== order.length || new Set(order).size !== order.length || order.some((i) => i < 0 || i >= xs.length)) throw new Error('order must be a permutation of the field positions.');
  const nest = (ts: string[]): string => (ts.length === 1 ? ts[0] : `Σ (_ : ${ts[0]}), ${nest(ts.slice(1))}`);
  const paren = (t: string) => (t.includes(' ') ? `(${t})` : t);
  const id = (t: string) => `(wm_id ${paren(t)})`;
  const idType = (term: string): string | null => { const m = /^\(wm_id (.*)\)$/.exec(term); if (!m) return null; const t = m[1]; return t.startsWith('(') && t.endsWith(')') ? t.slice(1, -1) : t; };
  const comp = (a: string, b: string) => (idType(a) !== null ? b : idType(b) !== null ? a : `(wm_comp ${a} ${b})`);
  const pair = (a: string, b: string) => { const ta = idType(a), tb = idType(b); return ta !== null && tb !== null ? id(`Σ (_ : ${ta}), ${tb}`) : `(wm_pair ${a} ${b})`; };
  const bring = (ys: string[], k: number): string => {
    if (k === 0) return id(nest(ys));
    if (ys.length === 2) return `(wm_swap ${paren(ys[0])} ${paren(ys[1])})`;
    if (k === 1) { const r = nest(ys.slice(2)); return comp(`(wm_assoc_inv ${paren(ys[0])} ${paren(ys[1])} ${paren(r)})`, comp(pair(`(wm_swap ${paren(ys[0])} ${paren(ys[1])})`, id(r)), `(wm_assoc ${paren(ys[1])} ${paren(ys[0])} ${paren(r)})`)); }
    const rest = ys.slice(1); const rest2 = [rest[k - 1], ...rest.filter((_, i) => i !== k - 1)];
    return comp(pair(id(ys[0]), bring(rest, k - 1)), bring([ys[0], ...rest2], 1));
  };
  if (xs.length === 1) return id(xs[0]);
  const k = order[0];
  const tail = xs.filter((_, i) => i !== k);
  return comp(bring(xs, k), pair(id(xs[k]), permutationTerm(tail, order.slice(1).map((i) => (i < k ? i : i - 1)))));
}

const leanName = (s: string) => s.replace(/[^A-Za-z0-9_]/g, '_');
const comment = (s: string) => s.replace(/[\r\n]/g, ' ').replace(/-\//g, '- /');
const isIdentity = (t: string) => t.startsWith('(wm_id ');

/** Does the value map carry every sender value onto every receiver value, one to one? (else: an embedding) */
function valueMapIsBijective(s: WorldModelField, r: WorldModelField, values: Record<string, string> | undefined): boolean {
  if (s.type !== 'enum') return true;
  const sv = s.values ?? [], rv = new Set(r.values ?? []);
  const images = sv.map((v) => (values ?? {})[v]);
  return images.every((v) => v !== undefined && rv.has(v)) && new Set(images).size === sv.length && new Set(images).size === rv.size;
}

/**
 * The Lean file for an `equivalent` or `refines` report. Throws for any other verdict, when the report does
 * not belong to these inputs, or when `univalent` is asked for a refinement (its records are not equal).
 */
export function leanCertificateSource(from: WorldModelSpec, to: WorldModelSpec, al: WorldModelAlignment, report: AlignmentReport, opts: LeanCertificateOptions = {}): LeanCertificateSource {
  if (report.verdict !== 'equivalent' && report.verdict !== 'refines') throw new Error(`Only an equivalent or refining alignment can be proved; this one is ${report.verdict}.`);
  if (report.verdict === 'refines' && opts.univalent) throw new Error('A refinement keeps detail on one side, so its records are not equal: univalent applies only to an equivalent alignment.');
  if (report.from.sha256 !== al.from.sha256 || report.to.sha256 !== al.to.sha256) throw new Error('The report was made for other spec versions than the alignment names.');
  const refining = report.verdict === 'refines';
  const backward = refining && report.direction === 'backward';
  const library = refining ? LEAN_REFINEMENT_MODULE : opts.univalent ? LEAN_UNIVALENCE_MODULE : LEAN_LIBRARY_MODULE;
  const tag = report.alignmentSha256.slice(0, 16);
  const lines: string[] = [
    `import ${library}`,
    '',
    `-- CAPPZ world-model certificate (generated). Alignment sha256 ${report.alignmentSha256}`,
    `-- from ${comment(from.id)}@${comment(from.version)} (${report.from.sha256})`,
    `-- to   ${comment(to.id)}@${comment(to.version)} (${report.to.sha256})`,
    ...(refining ? [`-- refines ${backward ? 'backward' : 'forward'}: C is the detailed side (${comment(backward ? to.id : from.id)}), D the other.`] : []),
    `-- Records are balanced binary Σ-trees of their fields, in spec order.`,
    '',
    'noncomputable section',
    // A bound, not a hope: the runner also stops Lean at its own timeout.
    'set_option maxHeartbeats 4000000',
    'namespace HoTT0',
    '',
  ];
  const declarations: LeanCertificateSource['declarations'] = [];
  for (const [ci, cId] of report.scope.entries()) {
    const m = al.concepts.find((x) => x.from === cId)!;
    const fromC = from.concepts.find((c) => c.id === m.from)!, toC = to.concepts.find((c) => c.id === m.to)!;
    // C: the sending (detailed) side; D: the receiving side. Forward and equivalent: from → to.
    const [sc, rc] = backward ? [toC, fromC] : [fromC, toC];
    const pairsSR = m.fields.map((f) => (backward
      ? { s: f.to, r: f.from, values: f.values ? Object.fromEntries(Object.entries(f.values).map(([a, b]) => [b, a])) : undefined }
      : { s: f.from, r: f.to, values: f.values }));
    const sIds = sc.fields.map((f) => f.id), rIds = rc.fields.map((f) => f.id);
    const C = sIds.map((_, i) => `C${i}`), D = rIds.map((_, j) => `D${j}`);
    const jOfI = new Map<number, number>();
    for (const p of pairsSR) jOfI.set(sIds.indexOf(p.s), rIds.indexOf(p.r));
    const mapped = sIds.map((_, i) => i).filter((i) => jOfI.has(i));
    if ([...jOfI.entries()].some(([i, j]) => i < 0 || j < 0) || new Set(jOfI.values()).size !== rIds.length || mapped.length !== rIds.length) {
      throw new Error(`${m.from}→${m.to}: every field of ${rc.id} must receive exactly one field of ${sc.id}; this ${report.verdict} report should not have allowed it.`);
    }
    const lost = sIds.map((_, i) => i).filter((i) => !jOfI.has(i));
    if (!refining && lost.length) throw new Error(`${m.from}→${m.to} leaves fields over; an equivalent report should not have allowed it.`);
    const bijective = new Map(mapped.map((i) => {
      const p = pairsSR.find((x) => x.s === sIds[i])!;
      return [i, valueMapIsBijective(sc.fields[i], rc.fields[jOfI.get(i)!], p.values)];
    }));
    lines.push(`-- ${comment(sc.id)} → ${comment(rc.id)}`);
    mapped.forEach((i) => lines.push(`--   C${i} = ${comment(sc.id)}.${comment(sIds[i])}  ↦  D${jOfI.get(i)} = ${comment(rc.id)}.${comment(rIds[jOfI.get(i)!])}${bijective.get(i) ? '' : '  (embedding: the values do not cover the other side\'s)'}`));
    lost.forEach((i) => lines.push(`--   C${i} = ${comment(sc.id)}.${comment(sIds[i])}  (detail the other side drops)`));
    const binders = mapped.map((i) => (bijective.get(i) ? `(e${i} : WMEquiv C${i} D${jOfI.get(i)})` : `(m${i} : WMEmbed C${i} D${jOfI.get(i)})`)).join(' ');
    // Pair the field maps over the mapped positions in sending order, then reorder the receiving fields.
    const mappedShape = balancedShape(mapped);
    const dShape = balancedShape(rIds.map((_, j) => j));
    const reorderD = reorderTerm(mapShape(mappedShape, (i) => jOfI.get(i)!), dShape, D);
    const typeVars = `{${[...C, ...D].join(' ')} : Type}`;
    const base = `${tag}_${ci}_${leanName(m.from)}`;

    if (!refining) {
      const name = `wmcert_${base}`;
      declarations.push({ name, from: m.from, to: m.to, fields: sIds.length, kind: 'equivalence' });
      const paired = fold(mappedShape, (i) => `e${i}`, 'wm_pair');
      lines.push(`hott0 def ${name} ${typeVars}`, `    ${binders} :`, `    WMEquiv (${shapeType(balancedShape(mapped), C)}) (${shapeType(dShape, D)}) :=`);
      lines.push(`  ${isIdentity(reorderD) ? paired : `(wm_comp ${paired} ${reorderD})`}`, '');
      if (opts.univalent) {
        const pathName = `wmpath_${base}`;
        declarations.push({ name: pathName, from: m.from, to: m.to, fields: sIds.length, kind: 'path' });
        lines.push(`-- The two record types are equal, given that every field's value type is a set (set univalence).`);
        lines.push(`hott0 def ${pathName} ${typeVars}`);
        lines.push(`    ${[...C.map((c) => `(h${c} : isSet₀ ${c})`), ...D.map((d) => `(h${d} : isSet₀ ${d})`)].join(' ')}`);
        lines.push(`    ${binders} :`, `    Identity (${shapeType(mappedShape, C)}) (${shapeType(dShape, D)}) :=`);
        lines.push(`  wm_path ${fold(mappedShape, (i) => `h${C[i]}`, 'wm_isSet_prod')} ${fold(dShape, (j) => `h${D[j]}`, 'wm_isSet_prod')} (${name} ${mapped.map((i) => `e${i}`).join(' ')})`, '');
      }
      continue;
    }
    if (lost.length) {
      const name = `wmsplit_${base}`;
      declarations.push({ name, from: m.from, to: m.to, fields: sIds.length, kind: 'split' });
      const all = balancedShape(sIds.map((_, i) => i));
      const split: RecordShape = [mappedShape, balancedShape(lost)];
      lines.push(`-- ${comment(sc.id)} is the part ${comment(rc.id)} sees paired with the detail it drops, and nothing else.`);
      lines.push(`hott0 def ${name} {${C.join(' ')} : Type} :`, `    WMEquiv (${shapeType(all, C)}) (${shapeType(split, C)}) :=`);
      lines.push(`  ${reorderTerm(all, split, C)}`, '');
    }
    const name = `wmrefine_${base}`;
    declarations.push({ name, from: m.from, to: m.to, fields: sIds.length, kind: 'refinement' });
    const embedded = fold(mappedShape, (i) => (bijective.get(i) ? `(wm_embed_of_equiv e${i})` : `m${i}`), 'wm_embed_pair');
    lines.push(`-- The part ${comment(rc.id)} sees is carried into its record with a left inverse: nothing it relies on is lost.`);
    lines.push(`hott0 def ${name} ${typeVars}`, `    ${binders} :`, `    WMEmbed (${shapeType(mappedShape, C)}) (${shapeType(dShape, D)}) :=`);
    lines.push(`  ${isIdentity(reorderD) ? embedded : `(wm_embed_comp ${embedded} (wm_embed_of_equiv ${reorderD}))`}`, '');
  }
  lines.push('end HoTT0', '');
  for (const d of declarations) lines.push(`#check HoTT0.${d.name}`, `#print axioms HoTT0.${d.name}`);
  return { source: lines.join('\n') + '\n', declarations, library };
}

export interface LeanRunOutput { exitCode: number; output: string }

export interface ProofCheck {
  state: 'proved' | 'rejected' | 'not-evaluated';
  because: string;
  /** Per declaration: HoTTLean theory axioms it uses (empty = holds in every model) and Lean axioms. */
  declarations: Array<{ name: string; kind: LeanDeclarationKind; theoryAxioms: string[] | null; leanAxioms: string[] | null }>;
}

/**
 * Reads `lake env lean` output for a generated file. A zero exit code is not enough: Lean exits 0 on
 * `sorry`, so every declaration must be printed as a CheckedDef and depend only on allowed axioms.
 */
/**
 * The theory axioms named in a printed CheckedDef environment: `(SynthLean.Axioms.empty Lean.Name)` is none;
 * each `.snoc <decl>.l <decl>.name …` adds one. Before 16.20.0 any environment mentioning Axioms.empty read
 * as none, so a certificate using set univalence would have been reported as using no axiom.
 */
export function theoryAxiomsOf(env: string): string[] | null {
  const e = env.trim();
  if (/^\(?\s*SynthLean\.Axioms\.empty\s+Lean\.Name\s*\)?$/.test(e)) return [];
  const names = [...e.matchAll(/\.snoc\s+([A-Za-z0-9_.₀-₉']+)\.l\s/g)].map((m) => m[1]);
  return names.length ? names : null;
}

export function readLeanRun(run: LeanRunOutput, declarations: LeanCertificateSource['declarations']): ProofCheck {
  const out = run.output;
  const decls = declarations.map((d) => {
    // Plain string search (declaration names are generated, but no RegExp is built from data).
    // Lean may wrap a long answer after the colon, so whitespace between the name and CheckedDef is free.
    let theory: string[] | null = null;
    const nameAt = out.indexOf(`HoTT0.${d.name} :`);
    if (nameAt >= 0) {
      const after = out.slice(nameAt + `HoTT0.${d.name} :`.length).replace(/^\s+/, '');
      if (after.startsWith('SynthLean.CheckedDef ')) {
        // The environment may wrap too: it ends where Lean's next answer (`#check` or `#print axioms`) starts.
        const body = after.slice('SynthLean.CheckedDef '.length);
        const ends = [body.indexOf('\nHoTT0.'), body.indexOf("\n'HoTT0.")].filter((i) => i >= 0);
        theory = theoryAxiomsOf(body.slice(0, ends.length ? Math.min(...ends) : undefined).replace(/\s+/g, ' '));
      }
    }
    let lean: string[] | null = null;
    const head = `'HoTT0.${d.name}' `;
    const at = out.indexOf(head);
    if (at >= 0) {
      const rest = out.slice(at + head.length);
      if (rest.startsWith('does not depend on any axioms')) lean = [];
      else if (rest.startsWith('depends on axioms: [')) {
        const body = rest.slice('depends on axioms: ['.length, rest.indexOf(']') < 0 ? undefined : rest.indexOf(']'));
        lean = body.split(',').map((x) => x.trim()).filter(Boolean);
      }
    }
    return { name: d.name, kind: d.kind ?? 'equivalence', theoryAxioms: theory, leanAxioms: lean };
  });
  if (/declaration uses 'sorry'|sorryAx/.test(out)) return { state: 'rejected', because: 'The proof uses sorry.', declarations: decls };
  if (run.exitCode !== 0 || /(^|\n)[^\n]*error[:(]/.test(out)) return { state: 'rejected', because: `Lean refused the file (exit ${run.exitCode}).`, declarations: decls };
  const missing = decls.filter((d) => d.theoryAxioms === null || d.leanAxioms === null);
  if (missing.length) return { state: 'not-evaluated', because: `No checked result was printed for ${missing.map((d) => d.name).join(', ')}.`, declarations: decls };
  const allowed = new Set<string>(ALLOWED_LEAN_AXIOMS);
  const extra = [...new Set(decls.flatMap((d) => d.leanAxioms!.filter((a) => !allowed.has(a))))];
  if (extra.length) return { state: 'rejected', because: `Depends on axioms outside the allowed set: ${extra.join(', ')}.`, declarations: decls };
  const foreign = decls.flatMap((d) => d.theoryAxioms!.filter((a) => !ALLOWED_THEORY_AXIOMS[d.kind].includes(a)).map((a) => `${d.name} uses ${a}`));
  if (foreign.length) return { state: 'rejected', because: `Uses HoTTLean theory axioms it may not: ${foreign.join('; ')}.`, declarations: decls };
  const has = (k: LeanDeclarationKind) => decls.some((d) => d.kind === k);
  const parts = [
    has('equivalence') ? 'every record equivalence' : '',
    has('split') ? 'every split of the detailed record' : '',
    has('refinement') ? 'every refinement (an embedding with a left inverse)' : '',
    has('coherence') ? 'every route-coherence theorem' : '',
  ].filter(Boolean);
  return {
    state: 'proved',
    because: `Checked by HoTTLean and Lean: ${parts.join(', ')} uses no theory axiom${has('path') ? '; every path uses set univalence (HoTT0.setUv₀₀) only, sound in HoTTLean\'s set-univalent groupoid model' : ''}; Lean depends only on allowed axioms.`,
    declarations: decls,
  };
}
