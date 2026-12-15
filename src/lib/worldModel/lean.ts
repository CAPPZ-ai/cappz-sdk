/**
 * 16.18.0 — world-model alignment: the proof level (generator; pure, no I/O).
 *
 * Turns an `equivalent` alignment into a Lean file for HoTTLean's `hott0` theory. The file states,
 * per mapped concept, that the source record (its fields as a right-nested Σ in spec order) is
 * equivalent to the target record (its fields in the target's order), given an equivalence for each
 * field's values: `WMEquiv (Σ C₁, Σ C₂, C₃) (Σ D₃, Σ D₁, D₂)` from `e_i : WMEquiv C_i D_π(i)`.
 *
 * What this proves, and what it does not:
 * - It proves the alignment's field map is a structure-preserving bijection of records: a
 *   bi-invertible map (isEquiv₀₀) built from the WorldModels building blocks, checked by HoTTLean's
 *   certifying typechecker and Lean's kernel, in every model of the theory (it uses no theory axiom).
 * - The per-field value equivalences (unit factors, enum bijections) are hypotheses. The
 *   deterministic check (check.ts) establishes those exactly; the proof covers the structure.
 * - Commitments (meaning ids) are matched by the check, not by Lean.
 *
 * The runner (tools/wm-prove.ts) compiles the file with `lake env lean` and records the result.
 */
import type { AlignmentReport, WorldModelAlignment, WorldModelSpec } from './types';

/** The library the generated file imports (HoTTLean checkout, lean_lib WorldModels). */
export const LEAN_LIBRARY_MODULE = 'WorldModels.Equiv';
/** Lean axioms a certificate may depend on: Lean's three, and HoTTLean's permitted syntax lemmas. */
export const ALLOWED_LEAN_AXIOMS = ['propext', 'Classical.choice', 'Quot.sound', 'SynthLean.EqTp.inv_Id', 'SynthLean.EqTp.inv_pi', 'SynthLean.EqTp.inv_sigma'] as const;

export interface LeanCertificateSource {
  /** The Lean file, ready for `lake env lean`. */
  source: string;
  /** One Lean declaration per concept, with its source/target concept ids. */
  declarations: Array<{ name: string; from: string; to: string; fields: number }>;
}

const paren = (t: string) => (t.includes(' ') ? `(${t})` : t);
/** Right-nested Σ of the given types. */
function nest(ts: string[]): string {
  if (ts.length === 1) return ts[0];
  return `Σ (_ : ${ts[0]}), ${nest(ts.slice(1))}`;
}
const id = (t: string) => `(wm_id ${paren(t)})`;
/** The type of an identity term, or null when the term is not an identity. */
function idType(term: string): string | null {
  const m = /^\(wm_id (.*)\)$/.exec(term);
  if (!m) return null;
  const t = m[1];
  return t.startsWith('(') && t.endsWith(')') ? t.slice(1, -1) : t;
}
/** Composition, dropping identities (they only cost checking time). */
const comp = (a: string, b: string) => (idType(a) !== null ? b : idType(b) !== null ? a : `(wm_comp ${a} ${b})`);
/** Pairing; two identities pair to the identity on the pair type. */
function pair(a: string, b: string): string {
  const ta = idType(a), tb = idType(b);
  return ta !== null && tb !== null ? id(`Σ (_ : ${ta}), ${tb}`) : `(wm_pair ${a} ${b})`;
}

/** WMEquiv (nest xs) (nest [xs[k], …xs without k]). */
function bring(xs: string[], k: number): string {
  if (k === 0) return id(nest(xs));
  if (xs.length === 2) return `(wm_swap ${paren(xs[0])} ${paren(xs[1])})`;
  if (k === 1) {
    const r = nest(xs.slice(2));
    // (x0,(x1,R)) → ((x0,x1),R) → ((x1,x0),R) → (x1,(x0,R))
    return comp(`(wm_assoc_inv ${paren(xs[0])} ${paren(xs[1])} ${paren(r)})`,
      comp(pair(`(wm_swap ${paren(xs[0])} ${paren(xs[1])})`, id(r)), `(wm_assoc ${paren(xs[1])} ${paren(xs[0])} ${paren(r)})`));
  }
  // (x0, rest) → (x0, (xk, rest')) → (xk, (x0, rest'))
  const rest = xs.slice(1);
  const rest2 = [rest[k - 1], ...rest.filter((_, i) => i !== k - 1)];
  return comp(pair(id(xs[0]), bring(rest, k - 1)), bring([xs[0], ...rest2], 1));
}

/** WMEquiv (nest xs) (nest order.map(i => xs[i])). */
export function permutationTerm(xs: string[], order: number[]): string {
  if (xs.length !== order.length || new Set(order).size !== order.length || order.some((i) => i < 0 || i >= xs.length)) throw new Error('order must be a permutation of the field positions.');
  if (xs.length === 1) return id(xs[0]);
  const k = order[0];
  const head = bring(xs, k);
  const tail = xs.filter((_, i) => i !== k);
  const tailIndex = (i: number) => (i < k ? i : i - 1);
  const rest = permutationTerm(tail, order.slice(1).map(tailIndex));
  return comp(head, pair(id(xs[k]), rest));
}

/** Pairs the per-field equivalences: WMEquiv (nest Cs) (nest Ds-in-source-order). */
function pairs(es: string[]): string { return es.length === 1 ? es[0] : pair(es[0], pairs(es.slice(1))); }

const leanName = (s: string) => s.replace(/[^A-Za-z0-9_]/g, '_');
const comment = (s: string) => s.replace(/[\r\n]/g, ' ').replace(/-\//g, '- /');

/**
 * The Lean file for an `equivalent` report. Throws when the report is not `equivalent` or does not
 * belong to these inputs: only an equivalence has a bijection to prove.
 */
export function leanCertificateSource(from: WorldModelSpec, to: WorldModelSpec, al: WorldModelAlignment, report: AlignmentReport): LeanCertificateSource {
  if (report.verdict !== 'equivalent') throw new Error(`Only an equivalent alignment can be proved as a record equivalence; this one is ${report.verdict}.`);
  if (report.from.sha256 !== al.from.sha256 || report.to.sha256 !== al.to.sha256) throw new Error('The report was made for other spec versions than the alignment names.');
  const tag = report.alignmentSha256.slice(0, 16);
  const lines: string[] = [
    `import ${LEAN_LIBRARY_MODULE}`,
    '',
    `-- CAPPZ world-model certificate (generated). Alignment sha256 ${report.alignmentSha256}`,
    `-- from ${comment(from.id)}@${comment(from.version)} (${report.from.sha256})`,
    `-- to   ${comment(to.id)}@${comment(to.version)} (${report.to.sha256})`,
    '',
    'noncomputable section',
    // A bound, not a hope: the runner also stops Lean at its own timeout.
    'set_option maxHeartbeats 2000000',
    'namespace HoTT0',
    '',
  ];
  const declarations: LeanCertificateSource['declarations'] = [];
  for (const [ci, cId] of report.scope.entries()) {
    const m = al.concepts.find((x) => x.from === cId)!;
    const src = from.concepts.find((c) => c.id === m.from)!, tgt = to.concepts.find((c) => c.id === m.to)!;
    const srcFields = src.fields.map((f) => f.id), tgtFields = tgt.fields.map((f) => f.id);
    const toOf = new Map(m.fields.map((f) => [f.from, f.to]));
    const C = srcFields.map((_, i) => `C${i}`), D = tgtFields.map((_, j) => `D${j}`);
    const jOf = srcFields.map((f) => tgtFields.indexOf(toOf.get(f)!));
    if (jOf.some((j) => j < 0) || new Set(jOf).size !== tgtFields.length) throw new Error(`${m.from}→${m.to} is not a bijection of fields; an equivalent report should not have allowed it.`);
    // Source-ordered target types D_{j(i)}; then permute into target order.
    const dInSourceOrder = jOf.map((j) => D[j]);
    const order = tgtFields.map((_, j) => jOf.indexOf(j));
    const name = `wmcert_${tag}_${ci}_${leanName(m.from)}`;
    declarations.push({ name, from: m.from, to: m.to, fields: srcFields.length });
    lines.push(`-- ${comment(m.from)} → ${comment(m.to)}`);
    srcFields.forEach((f, i) => lines.push(`--   C${i} = ${comment(m.from)}.${comment(f)}  ↦  D${jOf[i]} = ${comment(m.to)}.${comment(tgtFields[jOf[i]])}`));
    const binders = srcFields.map((_, i) => `(e${i} : WMEquiv C${i} D${jOf[i]})`).join(' ');
    lines.push(`hott0 def ${name} {${[...C, ...D].join(' ')} : Type}`);
    lines.push(`    ${binders} :`);
    lines.push(`    WMEquiv (${nest(C)}) (${nest(D)}) :=`);
    lines.push(`  ${comp(pairs(srcFields.map((_, i) => `e${i}`)), permutationTerm(dInSourceOrder, order))}`);
    lines.push('');
  }
  lines.push('end HoTT0', '');
  for (const d of declarations) lines.push(`#check HoTT0.${d.name}`, `#print axioms HoTT0.${d.name}`);
  return { source: lines.join('\n') + '\n', declarations };
}

export interface LeanRunOutput { exitCode: number; output: string }

export interface ProofCheck {
  state: 'proved' | 'rejected' | 'not-evaluated';
  because: string;
  /** Per declaration: HoTTLean theory axioms it uses (empty = holds in every model) and Lean axioms. */
  declarations: Array<{ name: string; theoryAxioms: string[] | null; leanAxioms: string[] | null }>;
}

/**
 * Reads `lake env lean` output for a generated file. A zero exit code is not enough: Lean exits 0 on
 * `sorry`, so every declaration must be printed as a CheckedDef and depend only on allowed axioms.
 */
export function readLeanRun(run: LeanRunOutput, declarations: LeanCertificateSource['declarations']): ProofCheck {
  const out = run.output;
  const decls = declarations.map((d) => {
    // Plain string search (declaration names are generated, but no RegExp is built from data).
    const checkedAt = out.indexOf(`HoTT0.${d.name} : SynthLean.CheckedDef (`);
    let theory: string[] | null = null;
    if (checkedAt >= 0) {
      const start = checkedAt + `HoTT0.${d.name} : SynthLean.CheckedDef (`.length;
      const env = out.slice(start, out.indexOf('\n', start) < 0 ? undefined : out.indexOf('\n', start)).replace(/\)\s*$/, '').trim();
      theory = env.includes('Axioms.empty') ? [] : [env];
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
    return { name: d.name, theoryAxioms: theory, leanAxioms: lean };
  });
  if (/declaration uses 'sorry'|sorryAx/.test(out)) return { state: 'rejected', because: 'The proof uses sorry.', declarations: decls };
  if (run.exitCode !== 0 || /(^|\n)[^\n]*error[:(]/.test(out)) return { state: 'rejected', because: `Lean refused the file (exit ${run.exitCode}).`, declarations: decls };
  const missing = decls.filter((d) => d.theoryAxioms === null || d.leanAxioms === null);
  if (missing.length) return { state: 'not-evaluated', because: `No checked result was printed for ${missing.map((d) => d.name).join(', ')}.`, declarations: decls };
  const allowed = new Set<string>(ALLOWED_LEAN_AXIOMS);
  const extra = [...new Set(decls.flatMap((d) => d.leanAxioms!.filter((a) => !allowed.has(a))))];
  if (extra.length) return { state: 'rejected', because: `Depends on axioms outside the allowed set: ${extra.join(', ')}.`, declarations: decls };
  return { state: 'proved', because: decls.every((d) => d.theoryAxioms!.length === 0) ? 'Every record equivalence is a checked HoTTLean term that uses no theory axiom, and Lean depends only on allowed axioms.' : 'Checked; see the theory axioms each declaration uses.', declarations: decls };
}
