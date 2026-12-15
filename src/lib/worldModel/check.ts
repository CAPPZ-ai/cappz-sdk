/**
 * 16.18.0 — world-model alignment: the check.
 *
 * Given two world-model specs and an alignment between them, decide in each direction what meaning
 * survives, and classify the whole as equivalent, refines (one model is the more detailed one),
 * partial (only a listed common part is usable), incompatible, or not-evaluated (an input is missing,
 * malformed or names another version).
 *
 * Rules (each finding says which one fired):
 * - Meaning moves from sender to receiver only when every commitment the receiver relies on is one the
 *   sender states. Two commitments in the same group (`energy:capacity/guaranteed` vs
 *   `energy:capacity/max-available`) that differ are a conflict, and the item fails. A commitment the
 *   sender simply does not state makes the item conditional. Nothing stated on either side is
 *   `meaning-unstated`, also conditional: matching labels or units are never evidence of meaning.
 * - Numbers carry over only between equal dimensions, with the exact factor (units.ts).
 * - A receiver's bound on a field is preserved only when a sender's bound on the mapped field implies
 *   it; otherwise each value must be checked (conditional).
 * - Relation multiplicity: the sender's must be at least as strict as the receiver's.
 *
 * Deterministic, local, no network: the same inputs give the same report and the same hash anywhere.
 */
import { canonicalJson, sha256HexOf } from '../identity/canonical';
import { conversionFactor } from './units';
import {
  ALIGNMENT_FORMAT, REPORT_FORMAT, SPEC_FORMAT,
  type AlignmentReport, type ConceptMapping, type ConceptOutcome, type Finding, type FindingKind, type Preservation,
  type RelationKind, type SpecRef, type WorldModelAlignment, type WorldModelConcept, type WorldModelConstraint,
  type WorldModelField, type WorldModelSpec,
} from './types';

export const CHECKER_VERSION = '1.0.0';
const SCOPE_NOTE = 'This report is about meaning only: whether the two specs mean the same thing where the alignment says they do. Two agents can agree on what a delivery date means and still disagree on its value; values keep their own source, time and evidence.';

// ─── Hashes and references ─────────────────────────────────────────

export const specSha256 = (spec: WorldModelSpec) => sha256HexOf(canonicalJson(spec));
export const alignmentSha256 = (al: WorldModelAlignment) => sha256HexOf(canonicalJson(al));
export async function specRef(spec: WorldModelSpec): Promise<SpecRef> { return { id: spec.id, version: spec.version, sha256: await specSha256(spec) }; }

// ─── Structural validation ────────────────────────────────────────

const ID = /^[A-Za-z0-9][A-Za-z0-9_.:\-/]{0,127}$/;
const KINDS: RelationKind[] = ['one-to-one', 'many-to-one', 'one-to-many', 'many-to-many'];

function dupes(ids: string[]): string[] { const seen = new Set<string>(); return ids.filter((x) => (seen.has(x) ? true : (seen.add(x), false))); }

/** Problems that make a spec unusable; empty when it is well formed. */
export function specProblems(spec: unknown): string[] {
  const s = spec as WorldModelSpec;
  const out: string[] = [];
  if (!s || typeof s !== 'object') return ['The spec is not a JSON object.'];
  if (s.format !== SPEC_FORMAT) out.push(`format must be "${SPEC_FORMAT}".`);
  if (typeof s.id !== 'string' || !ID.test(s.id)) out.push('id must be a short id (letters, digits, . _ : - /).');
  if (typeof s.version !== 'string' || !s.version) out.push('version is required.');
  if (!Array.isArray(s.concepts) || !s.concepts.length) { out.push('concepts must be a non-empty array.'); return out; }
  const conceptIds = s.concepts.map((c) => c?.id);
  for (const d of dupes(conceptIds)) out.push(`concept id ${d} is used twice.`);
  const concepts = new Map(s.concepts.map((c) => [c.id, c]));
  for (const c of s.concepts) {
    if (typeof c.id !== 'string' || !ID.test(c.id)) { out.push(`concept id ${JSON.stringify(c.id)} is not a valid id.`); continue; }
    if (!Array.isArray(c.fields)) { out.push(`concept ${c.id}: fields must be an array.`); continue; }
    for (const d of dupes(c.fields.map((f) => f.id))) out.push(`concept ${c.id}: field id ${d} is used twice.`);
    for (const f of c.fields) {
      if (typeof f.id !== 'string' || !ID.test(f.id)) out.push(`concept ${c.id}: field id ${JSON.stringify(f.id)} is not a valid id.`);
      if (!['number', 'string', 'boolean', 'time', 'interval', 'enum', 'ref'].includes(f.type)) out.push(`${c.id}.${f.id}: type ${JSON.stringify(f.type)} is not one of number, string, boolean, time, interval, enum, ref.`);
      if (f.type === 'enum' && (!Array.isArray(f.values) || !f.values.length)) out.push(`${c.id}.${f.id}: an enum needs values.`);
      if (f.type === 'enum' && Array.isArray(f.values)) for (const d of dupes(f.values)) out.push(`${c.id}.${f.id}: enum value ${d} is listed twice.`);
      if (f.type === 'ref' && (!f.ref || !concepts.has(f.ref))) out.push(`${c.id}.${f.id}: ref must name a concept of this spec.`);
    }
  }
  for (const d of dupes((s.relations ?? []).map((r) => r.id))) out.push(`relation id ${d} is used twice.`);
  for (const r of s.relations ?? []) {
    if (!concepts.has(r.from) || !concepts.has(r.to)) out.push(`relation ${r.id}: from and to must name concepts of this spec.`);
    if (!KINDS.includes(r.kind)) out.push(`relation ${r.id}: kind must be one of ${KINDS.join(', ')}.`);
  }
  for (const d of dupes((s.constraints ?? []).map((k) => k.id))) out.push(`constraint id ${d} is used twice.`);
  for (const k of s.constraints ?? []) {
    const f = concepts.get(k.concept)?.fields.find((x) => x.id === k.field);
    if (!f) { out.push(`constraint ${k.id}: ${k.concept}.${k.field} is not a field of this spec.`); continue; }
    if (!['>=', '<=', '==', 'in'].includes(k.op)) out.push(`constraint ${k.id}: op must be >=, <=, == or in.`);
    if ((k.op === '>=' || k.op === '<=') && typeof k.value !== 'number') out.push(`constraint ${k.id}: ${k.op} needs a number.`);
    if (k.op === 'in' && !Array.isArray(k.value)) out.push(`constraint ${k.id}: in needs a list.`);
  }
  for (const d of dupes((s.actions ?? []).map((a) => a.id))) out.push(`action id ${d} is used twice.`);
  const constraintIds = new Set((s.constraints ?? []).map((k) => k.id));
  for (const a of s.actions ?? []) {
    if (!concepts.has(a.concept)) out.push(`action ${a.id}: concept must name a concept of this spec.`);
    for (const r of a.requires ?? []) if (!constraintIds.has(r)) out.push(`action ${a.id}: requires ${r}, which is not a constraint of this spec.`);
  }
  return out;
}

/** Problems with an alignment against the two specs it names; empty when usable. */
export function alignmentProblems(al: unknown, from: WorldModelSpec, to: WorldModelSpec): string[] {
  const a = al as WorldModelAlignment;
  const out: string[] = [];
  if (!a || typeof a !== 'object') return ['The alignment is not a JSON object.'];
  if (a.format !== ALIGNMENT_FORMAT) out.push(`format must be "${ALIGNMENT_FORMAT}".`);
  if (!Array.isArray(a.concepts)) { out.push('concepts must be an array.'); return out; }
  const fc = new Map(from.concepts.map((c) => [c.id, c])), tc = new Map(to.concepts.map((c) => [c.id, c]));
  for (const d of dupes(a.concepts.map((m) => m.from))) out.push(`source concept ${d} is mapped twice.`);
  for (const d of dupes(a.concepts.map((m) => m.to))) out.push(`target concept ${d} is mapped twice.`);
  for (const m of a.concepts) {
    const s = fc.get(m.from), t = tc.get(m.to);
    if (!s) out.push(`concept ${m.from} is not in ${from.id}.`);
    if (!t) out.push(`concept ${m.to} is not in ${to.id}.`);
    if (!s || !t) continue;
    if (!Array.isArray(m.fields)) { out.push(`${m.from}→${m.to}: fields must be an array.`); continue; }
    for (const d of dupes(m.fields.map((f) => f.from))) out.push(`${m.from}.${d} is mapped twice.`);
    for (const d of dupes(m.fields.map((f) => f.to))) out.push(`${m.to}.${d} is a target twice.`);
    for (const f of m.fields) {
      if (!s.fields.some((x) => x.id === f.from)) out.push(`${m.from}.${f.from} is not a field of ${from.id}.`);
      if (!t.fields.some((x) => x.id === f.to)) out.push(`${m.to}.${f.to} is not a field of ${to.id}.`);
    }
  }
  const fr = new Set((from.relations ?? []).map((r) => r.id)), tr = new Set((to.relations ?? []).map((r) => r.id));
  for (const r of a.relations ?? []) { if (!fr.has(r.from)) out.push(`relation ${r.from} is not in ${from.id}.`); if (!tr.has(r.to)) out.push(`relation ${r.to} is not in ${to.id}.`); }
  const fa = new Set((from.actions ?? []).map((x) => x.id)), ta = new Set((to.actions ?? []).map((x) => x.id));
  for (const r of a.actions ?? []) { if (!fa.has(r.from)) out.push(`action ${r.from} is not in ${from.id}.`); if (!ta.has(r.to)) out.push(`action ${r.to} is not in ${to.id}.`); }
  return out;
}

// ─── Commitments ──────────────────────────────────────────────────

const group = (c: string) => (c.includes('/') ? c.slice(0, c.lastIndexOf('/')) : c);
const worst = (...ps: Preservation[]): Preservation => (ps.includes('fails') ? 'fails' : ps.includes('conditional') ? 'conditional' : 'preserves');

/** One direction: sender states `s`, receiver relies on `r`. */
function commitmentsFlow(s: string[] | undefined, r: string[] | undefined, at: string, direction: 'forward' | 'backward', out: Finding[]): Preservation {
  const S = new Set(s ?? []), R = r ?? [];
  if (!S.size && !R.length) return 'conditional'; // reported once per item as meaning-unstated by the caller
  let p: Preservation = 'preserves';
  for (const c of R) {
    if (S.has(c)) continue;
    const rival = [...S].find((x) => group(x) === group(c));
    if (rival) { out.push({ kind: 'commitment-conflict', direction, at, because: `The receiver relies on ${c}; the sender commits to ${rival} instead.` }); p = 'fails'; }
    else { out.push({ kind: 'commitment-lost', direction, at, because: `The receiver relies on ${c}; the sender does not state it.` }); p = worst(p, 'conditional'); }
  }
  return p;
}

function unstated(s: string[] | undefined, r: string[] | undefined): boolean { return !(s ?? []).length && !(r ?? []).length; }

// ─── Constraints ──────────────────────────────────────────────────

const EPS = 1e-9;
const close = (a: number, b: number) => Math.abs(a - b) <= EPS * Math.max(1, Math.abs(a), Math.abs(b));

/** Does sender bound `s` (values converted by `factor`, enum values by `values`) imply receiver bound `r`? */
function implies(s: WorldModelConstraint, r: WorldModelConstraint, factor: number, sField: WorldModelField, rField: WorldModelField, values?: Record<string, string>): boolean {
  const num = (k: WorldModelConstraint, f: WorldModelField): number | null => {
    if (typeof k.value !== 'number') return null;
    const toField = conversionFactor(k.unit ?? f.unit, f.unit);
    return toField === null ? null : k.value * toField;
  };
  if (r.op === '>=' || r.op === '<=') {
    const rv = num(r, rField), sv = num(s, sField);
    if (rv === null || sv === null) return false;
    const x = sv * factor;
    if (s.op === '==') return r.op === '>=' ? x >= rv || close(x, rv) : x <= rv || close(x, rv);
    if (s.op !== r.op) return false;
    return r.op === '>=' ? x >= rv || close(x, rv) : x <= rv || close(x, rv);
  }
  const mapV = (v: unknown) => (typeof v === 'string' && values ? values[v] : v);
  if (r.op === '==') {
    if (s.op !== '==') return false;
    if (typeof r.value === 'number') { const rv = num(r, rField), sv = num(s, sField); return rv !== null && sv !== null && close(sv * factor, rv); }
    return mapV(s.value) === r.value;
  }
  // r.op === 'in'
  const allowed = new Set(Array.isArray(r.value) ? r.value : []);
  if (s.op === '==') return allowed.has(mapV(s.value) as string);
  if (s.op === 'in' && Array.isArray(s.value)) return s.value.every((v) => allowed.has(mapV(v) as string));
  return false;
}

// ─── One concept, one direction ───────────────────────────────────

interface Side { spec: WorldModelSpec; concept: WorldModelConcept }
interface DirResult { p: Preservation; usable: string[]; lost: string[]; factors: Record<string, number> }

function relationRank(k: RelationKind): [number, number] { return [k === 'many-to-one' || k === 'many-to-many' ? 1 : 0, k === 'one-to-many' || k === 'many-to-many' ? 1 : 0]; }

/**
 * Sender → receiver for one mapped concept. `pairs` are [senderField, receiverField] ids;
 * `conceptMap` maps sender concept ids to receiver concept ids (for refs).
 */
function flowConcept(snd: Side, rcv: Side, pairs: Array<[string, string, Record<string, string> | undefined]>, conceptMap: Map<string, string>, direction: 'forward' | 'backward', findings: Finding[]): DirResult {
  const at0 = direction === 'forward' ? snd.concept.id : rcv.concept.id;
  const conceptLevel = commitmentsFlow(snd.concept.commitments, rcv.concept.commitments, at0, direction, findings);
  const ps: Preservation[] = [conceptLevel];
  const usable: string[] = [], factors: Record<string, number> = {};
  const sf = new Map(snd.concept.fields.map((f) => [f.id, f])), rf = new Map(rcv.concept.fields.map((f) => [f.id, f]));
  const mappedS = new Set(pairs.map((p) => p[0])), mappedR = new Set(pairs.map((p) => p[1]));

  for (const [sId, rId, values] of pairs) {
    const s = sf.get(sId)!, r = rf.get(rId)!;
    const at = direction === 'forward' ? `${snd.concept.id}.${sId}` : `${rcv.concept.id}.${rId}`;
    let p: Preservation = 'preserves';
    const numeric = (t: string) => t === 'number' || t === 'interval';
    if (s.type !== r.type) {
      findings.push({ kind: 'type-mismatch', direction, at, because: `${s.type} cannot carry a ${r.type}.` }); ps.push('fails'); continue;
    }
    if (numeric(s.type)) {
      const f = conversionFactor(s.unit, r.unit);
      if (f === null) { findings.push({ kind: 'unit-mismatch', direction, at, because: `${s.unit ?? 'no unit'} and ${r.unit ?? 'no unit'} measure different things.` }); ps.push('fails'); continue; }
      factors[direction === 'forward' ? sId : rId] = f;
    }
    if (s.type === 'enum') {
      const map = values ?? {};
      const rv = new Set(r.values ?? []);
      const missing = (s.values ?? []).filter((v) => !rv.has(map[v]));
      if (missing.length) { findings.push({ kind: 'enum-incomplete', direction, at, because: `Values ${missing.join(', ')} have no counterpart.` }); p = worst(p, 'conditional'); }
      const images = Object.values(map);
      if (new Set(images).size !== images.length) { findings.push({ kind: 'enum-not-injective', direction, at, because: 'Two values map to the same value, so the way back is ambiguous.' }); p = worst(p, 'conditional'); }
    }
    if (s.type === 'ref' && conceptMap.get(s.ref!) !== r.ref) {
      findings.push({ kind: 'relation-inconsistent', direction, at, because: `It points at ${s.ref}, which is not mapped to ${r.ref}.` }); p = worst(p, 'conditional');
    }
    if (unstated(s.commitments, r.commitments)) { if (direction === 'forward') findings.push({ kind: 'meaning-unstated', direction: 'both', at, because: 'Neither side states what this field means; a matching name or unit is not evidence.' }); p = worst(p, 'conditional'); }
    else p = worst(p, commitmentsFlow(s.commitments, r.commitments, at, direction, findings));
    if (r.required && !s.required) { findings.push({ kind: 'required-unmapped', direction, at, because: 'Optional for the sender, required by the receiver: some records will arrive without it.' }); p = worst(p, 'conditional'); }
    ps.push(p);
    if (p !== 'fails') usable.push(sId);
  }
  for (const r of rcv.concept.fields) if (r.required && !mappedR.has(r.id)) {
    findings.push({ kind: 'required-unmapped', direction, at: `${rcv.concept.id}.${r.id}`, because: 'The receiver requires it and nothing maps to it.' }); ps.push('fails');
  }
  const lost = snd.concept.fields.filter((f) => !mappedS.has(f.id)).map((f) => f.id);

  // Receiver bounds on mapped fields must follow from sender bounds.
  const back = new Map(pairs.map(([s, r, v]) => [r, { s, v }]));
  for (const k of rcv.spec.constraints ?? []) {
    if (k.concept !== rcv.concept.id || !back.has(k.field)) continue;
    const { s: sId, v } = back.get(k.field)!;
    const sField = sf.get(sId)!, rField = rf.get(k.field)!;
    const factor = conversionFactor(sField.unit, rField.unit) ?? 1;
    const ok = (snd.spec.constraints ?? []).some((c) => c.concept === snd.concept.id && c.field === sId && implies(c, k, factor, sField, rField, v));
    if (!ok) { findings.push({ kind: 'constraint-unguaranteed', direction, at: `constraint:${k.id}`, because: `The receiver requires ${k.concept}.${k.field} ${k.op} ${JSON.stringify(k.value)}${k.unit ? ` ${k.unit}` : ''}; no bound of the sender implies it, so each value must be checked.` }); ps.push('conditional'); }
  }
  // A concept whose own meaning conflicts carries nothing, whatever its fields say.
  return { p: worst(...ps), usable: conceptLevel === 'fails' ? [] : usable, lost, factors };
}

// ─── The whole check ──────────────────────────────────────────────

export interface CheckOptions {
  /** Source concept ids the interaction uses; default every mapped concept. */
  scope?: string[];
}

function invertPairs(m: ConceptMapping): Array<[string, string, Record<string, string> | undefined]> {
  return m.fields.map((f) => [f.to, f.from, f.values ? Object.fromEntries(Object.entries(f.values).map(([a, b]) => [b, a])) : undefined]);
}

export async function checkAlignment(from: WorldModelSpec, to: WorldModelSpec, al: WorldModelAlignment, opts: CheckOptions = {}): Promise<AlignmentReport> {
  const fromRef = await specRef(from).catch(() => ({ id: String(from?.id), version: String(from?.version), sha256: '' }));
  const toRef = await specRef(to).catch(() => ({ id: String(to?.id), version: String(to?.version), sha256: '' }));
  const alSha = await alignmentSha256(al).catch(() => '');
  const base = { format: REPORT_FORMAT, checker: { name: 'cappz-world-model-check' as const, version: CHECKER_VERSION }, from: fromRef, to: toRef, alignmentSha256: alSha, trust: { level: 'checked' as const, signed: null, proved: null }, scopeNote: SCOPE_NOTE };
  const notEvaluated = (kind: FindingKind, problems: string[], at: string): AlignmentReport => ({
    ...base, scope: opts.scope ?? [], verdict: 'not-evaluated', direction: null, because: problems[0], concepts: [],
    findings: problems.map((because) => ({ kind, direction: 'both', at, because })),
  });

  const sp = specProblems(from), tp = specProblems(to);
  if (sp.length) return notEvaluated('malformed', sp.map((x) => `source spec: ${x}`), 'spec:from');
  if (tp.length) return notEvaluated('malformed', tp.map((x) => `target spec: ${x}`), 'spec:to');
  const ap = alignmentProblems(al, from, to);
  if (ap.length) return notEvaluated('malformed', ap.map((x) => `alignment: ${x}`), 'alignment');
  const stale: string[] = [];
  for (const [name, named, actual] of [['source', al.from, fromRef], ['target', al.to, toRef]] as const) {
    if (named?.id !== actual.id || named?.version !== actual.version || named?.sha256 !== actual.sha256) stale.push(`The alignment names ${name} ${named?.id}@${named?.version} (${String(named?.sha256).slice(0, 12)}…); the ${name} spec given is ${actual.id}@${actual.version} (${actual.sha256.slice(0, 12)}…). Re-check the alignment against this version.`);
  }
  if (stale.length) return notEvaluated('stale-reference', stale, 'alignment');

  const findings: Finding[] = [];
  const fc = new Map(from.concepts.map((c) => [c.id, c])), tc = new Map(to.concepts.map((c) => [c.id, c]));
  const scope = opts.scope?.length ? [...new Set(opts.scope)] : al.concepts.map((m) => m.from);
  const unknownScope = scope.filter((c) => !fc.has(c));
  if (unknownScope.length) return notEvaluated('unknown-id', unknownScope.map((c) => `Scope names ${c}, which is not a concept of ${from.id}.`), 'scope');
  const conceptMap = new Map(al.concepts.map((m) => [m.from, m.to]));
  const reverseMap = new Map(al.concepts.map((m) => [m.to, m.from]));

  const concepts: ConceptOutcome[] = [];
  const dirs: { forward: Preservation[]; backward: Preservation[] } = { forward: [], backward: [] };
  const lostAny = { forward: false, backward: false };
  for (const cId of scope) {
    const m = al.concepts.find((x) => x.from === cId);
    if (!m) {
      findings.push({ kind: 'unknown-id', direction: 'both', at: cId, because: 'In scope but not mapped to any concept of the other spec.' });
      concepts.push({ from: cId, to: '', forward: 'fails', backward: 'fails', usableForward: [], usableBackward: [], lostForward: fc.get(cId)!.fields.map((f) => f.id), lostBackward: [], factors: {} });
      dirs.forward.push('fails'); dirs.backward.push('fails'); continue;
    }
    const S: Side = { spec: from, concept: fc.get(m.from)! }, T: Side = { spec: to, concept: tc.get(m.to)! };
    if (unstated(S.concept.commitments, T.concept.commitments)) findings.push({ kind: 'meaning-unstated', direction: 'both', at: cId, because: 'Neither side states what this concept means; a matching name is not evidence.' });
    const fw = flowConcept(S, T, m.fields.map((f) => [f.from, f.to, f.values]), conceptMap, 'forward', findings);
    const bw = flowConcept(T, S, invertPairs(m), reverseMap, 'backward', findings);
    concepts.push({ from: m.from, to: m.to, forward: fw.p, backward: bw.p, usableForward: fw.usable, usableBackward: bw.usable, lostForward: fw.lost, lostBackward: bw.lost, factors: fw.factors });
    dirs.forward.push(fw.p); dirs.backward.push(bw.p);
    if (fw.lost.length) lostAny.forward = true;
    if (bw.lost.length) lostAny.backward = true;
  }

  // Relations between concepts in scope.
  const inScope = new Set(scope);
  const tRel = new Map((to.relations ?? []).map((r) => [r.id, r]));
  const relMap = new Map((al.relations ?? []).map((r) => [r.from, r.to]));
  const relBack = new Map((al.relations ?? []).map((r) => [r.to, r.from]));
  for (const r of from.relations ?? []) {
    if (!inScope.has(r.from) || !inScope.has(r.to)) continue;
    const at = `relation:${r.id}`;
    const tId = relMap.get(r.id);
    if (!tId) { findings.push({ kind: 'relation-unmapped', direction: 'forward', at, because: 'The sender relates these concepts; the alignment does not carry the relation, so it is lost going forward.' }); lostAny.forward = true; continue; }
    const t = tRel.get(tId)!;
    if (conceptMap.get(r.from) !== t.from || conceptMap.get(r.to) !== t.to) { findings.push({ kind: 'relation-inconsistent', direction: 'both', at, because: `It is mapped to ${t.id}, whose ends are not the images of ${r.from} and ${r.to}.` }); dirs.forward.push('fails'); dirs.backward.push('fails'); continue; }
    const [a1, a2] = relationRank(r.kind), [b1, b2] = relationRank(t.kind);
    if (a1 > b1 || a2 > b2) { findings.push({ kind: 'relation-weaker', direction: 'forward', at, because: `The sender allows ${r.kind}; the receiver expects ${t.kind}, so each link must be checked.` }); dirs.forward.push('conditional'); }
    if (b1 > a1 || b2 > a2) { findings.push({ kind: 'relation-weaker', direction: 'backward', at, because: `The receiver allows ${t.kind}; the sender expects ${r.kind}, so each link must be checked going back.` }); dirs.backward.push('conditional'); }
    if (!unstated(r.commitments, t.commitments)) {
      dirs.forward.push(commitmentsFlow(r.commitments, t.commitments, at, 'forward', findings));
      dirs.backward.push(commitmentsFlow(t.commitments, r.commitments, `relation:${t.id}`, 'backward', findings));
    }
  }
  const scopeImages = new Set(scope.map((c) => conceptMap.get(c)).filter(Boolean) as string[]);
  for (const t of to.relations ?? []) {
    if (!scopeImages.has(t.from) || !scopeImages.has(t.to) || relBack.has(t.id)) continue;
    findings.push({ kind: 'relation-unmapped', direction: 'backward', at: `relation:${t.id}`, because: 'The receiver relates these concepts; nothing on the sender carries the relation, so it is lost going back and unproven going forward.' });
    dirs.forward.push('conditional'); lostAny.backward = true;
  }

  // Actions on concepts in scope.
  const tAct = new Map((to.actions ?? []).map((x) => [x.id, x]));
  const actMap = new Map((al.actions ?? []).map((x) => [x.from, x.to]));
  for (const a of from.actions ?? []) {
    if (!inScope.has(a.concept)) continue;
    const tId = actMap.get(a.id);
    if (!tId) { findings.push({ kind: 'action-unmapped', direction: 'forward', at: `action:${a.id}`, because: 'The other side has no mapped action for it.' }); lostAny.forward = true; continue; }
    const t = tAct.get(tId)!;
    if (conceptMap.get(a.concept) !== t.concept) { findings.push({ kind: 'relation-inconsistent', direction: 'both', at: `action:${a.id}`, because: `It acts on ${a.concept}; its counterpart acts on ${t.concept}, which is not its image.` }); dirs.forward.push('fails'); dirs.backward.push('fails'); continue; }
    if (unstated(a.commitments, t.commitments)) { findings.push({ kind: 'meaning-unstated', direction: 'both', at: `action:${a.id}`, because: 'Neither side states what the action commits to.' }); dirs.forward.push('conditional'); dirs.backward.push('conditional'); }
    else {
      const before = findings.length;
      dirs.forward.push(commitmentsFlow(a.commitments, t.commitments, `action:${a.id}`, 'forward', findings));
      dirs.backward.push(commitmentsFlow(t.commitments, a.commitments, `action:${t.id}`, 'backward', findings));
      for (const f of findings.slice(before)) if (f.kind === 'commitment-lost') f.kind = 'action-commitment-lost';
    }
  }

  // Verdict.
  const allF = worst(...dirs.forward), allB = worst(...dirs.backward);
  const anyUsable = concepts.some((c) => c.usableForward.length > 0 || c.usableBackward.length > 0);
  let verdict: AlignmentReport['verdict'], direction: AlignmentReport['direction'] = null, because: string;
  if (allF === 'preserves' && allB === 'preserves' && !lostAny.forward && !lostAny.backward) {
    verdict = 'equivalent'; because = 'Every concept, field, relation and action in scope keeps its meaning in both directions, and nothing is left over on either side.';
  } else if (allF === 'preserves' && !lostAny.backward && allB !== 'fails') {
    verdict = 'refines'; direction = 'forward'; because = `${from.id} is the more detailed model: everything ${to.id} relies on is carried forward; detail of ${from.id} is lost going forward.`;
  } else if (allB === 'preserves' && !lostAny.forward && allF !== 'fails') {
    verdict = 'refines'; direction = 'backward'; because = `${to.id} is the more detailed model: everything ${from.id} relies on is carried back; detail of ${to.id} is lost going back.`;
  } else if (anyUsable) {
    verdict = 'partial';
    const blocked = findings.filter((f) => ['commitment-conflict', 'unit-mismatch', 'type-mismatch', 'relation-inconsistent', 'required-unmapped', 'unknown-id'].includes(f.kind));
    because = blocked.length ? `Only the listed common part is usable. First blocker: ${blocked[0].at} — ${blocked[0].because}` : 'Only the listed common part is usable; the rest needs each value checked or a stated meaning (see findings).';
  } else {
    verdict = 'incompatible';
    const first = findings.find((f) => f.kind === 'commitment-conflict') ?? findings[0];
    because = first ? `Nothing in scope carries its meaning in either direction. ${first.at} — ${first.because}` : 'Nothing in scope carries its meaning in either direction.';
  }
  return { ...base, scope, verdict, direction, because, concepts, findings };
}
