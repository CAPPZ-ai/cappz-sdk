/**
 * 16.18.0 — world-model alignment: the shapes.
 *
 * A world-model spec is what an agent states about the part of the world it acts on: its concepts and
 * their fields (each with a unit and what it commits to), the relations between concepts, the bounds
 * its fields keep and the actions it can take. Two agents with different specs can work together only
 * where an alignment between them preserves that meaning; the checker (check.ts) decides where.
 *
 * Meaning is carried by commitment ids (for example `energy:capacity/guaranteed`) and units, never by
 * labels: two fields both called "capacity" mean nothing alike until their commitments say so. Labels
 * are display text only and the checker never reads them.
 */

export const SPEC_FORMAT = 'cappz-world-model/1' as const;
export const ALIGNMENT_FORMAT = 'cappz-world-model-alignment/1' as const;
export const REPORT_FORMAT = 'cappz-world-model-check/1' as const;

export type FieldType = 'number' | 'string' | 'boolean' | 'time' | 'interval' | 'enum' | 'ref';

export interface WorldModelField {
  id: string;
  /** Display only. */
  label?: string;
  type: FieldType;
  /** Unit of a number or interval (see units.ts); an unknown unit matches only itself. */
  unit?: string;
  /** Enum values (ids). */
  values?: string[];
  /** For `ref`: the concept id this field points at. */
  ref?: string;
  /** What the field means, as commitment ids. */
  commitments?: string[];
  required?: boolean;
}

export interface WorldModelConcept {
  id: string;
  label?: string;
  commitments?: string[];
  fields: WorldModelField[];
}

/** Multiplicity: from-many and to-many flags. one-to-one is the strictest. */
export type RelationKind = 'one-to-one' | 'many-to-one' | 'one-to-many' | 'many-to-many';

export interface WorldModelRelation {
  id: string;
  label?: string;
  from: string;
  to: string;
  kind: RelationKind;
  commitments?: string[];
}

export type ConstraintOp = '>=' | '<=' | '==' | 'in';

/** A bound one field keeps: `<concept>.<field> <op> <value> [unit]`. */
export interface WorldModelConstraint {
  id: string;
  concept: string;
  field: string;
  op: ConstraintOp;
  value: number | string | boolean | string[];
  /** Unit of a numeric value; defaults to the field's unit. */
  unit?: string;
}

export interface WorldModelAction {
  id: string;
  label?: string;
  /** The concept the action acts on. */
  concept: string;
  commitments?: string[];
  /** Constraint ids that must hold before the action. */
  requires?: string[];
}

export interface WorldModelSpec {
  format: typeof SPEC_FORMAT;
  /** Owner-chosen id, stable across versions. */
  id: string;
  version: string;
  /** Party id or wallet address of the owner (display; a signature, not this field, proves it). */
  owner?: string;
  /** Prefix → the anchor model or vocabulary that defines those commitment ids (an id, address or hash). */
  vocabularies?: Record<string, string>;
  concepts: WorldModelConcept[];
  relations?: WorldModelRelation[];
  constraints?: WorldModelConstraint[];
  actions?: WorldModelAction[];
}

/** Names exactly one version of a spec. */
export interface SpecRef { id: string; version: string; sha256: string }

export interface FieldMapping {
  from: string;
  to: string;
  /** Enum fields: source value → target value. */
  values?: Record<string, string>;
}

export interface ConceptMapping {
  from: string;
  to: string;
  fields: FieldMapping[];
}

export interface WorldModelAlignment {
  format: typeof ALIGNMENT_FORMAT;
  from: SpecRef;
  to: SpecRef;
  concepts: ConceptMapping[];
  relations?: Array<{ from: string; to: string }>;
  actions?: Array<{ from: string; to: string }>;
  /** How it was found (e.g. "suggested", "hand-written", "composed"); display only. */
  provenance?: string;
}

/** One direction's outcome for one item. */
export type Preservation = 'preserves' | 'conditional' | 'fails';

export type Verdict = 'equivalent' | 'refines' | 'partial' | 'incompatible' | 'not-evaluated';

export type FindingKind =
  | 'malformed' | 'stale-reference' | 'unknown-id'
  | 'commitment-conflict' | 'commitment-lost' | 'meaning-unstated'
  | 'unit-mismatch' | 'type-mismatch' | 'enum-incomplete' | 'enum-not-injective'
  | 'required-unmapped' | 'field-unmapped'
  | 'constraint-unguaranteed' | 'relation-weaker' | 'relation-unmapped' | 'relation-inconsistent'
  | 'action-unmapped' | 'action-commitment-lost';

export interface Finding {
  kind: FindingKind;
  /** Which way it bites: forward = from→to, backward = to→from, both. */
  direction: 'forward' | 'backward' | 'both';
  /** `concept`, `concept.field`, `relation:<id>`, `constraint:<id>` or `action:<id>`, in the source spec's ids unless stated. */
  at: string;
  because: string;
}

export interface ConceptOutcome {
  from: string;
  to: string;
  forward: Preservation;
  backward: Preservation;
  /** Fields that carry their meaning forward (source ids). */
  usableForward: string[];
  /** Fields that carry their meaning backward (target ids). */
  usableBackward: string[];
  /** Source fields with no counterpart: lost going forward. */
  lostForward: string[];
  /** Target fields with no counterpart: lost going backward. */
  lostBackward: string[];
  /** Unit conversion factor per mapped number field: target value = source value × factor. */
  factors: Record<string, number>;
}

export interface AlignmentReport {
  format: typeof REPORT_FORMAT;
  checker: { name: 'cappz-world-model-check'; version: string };
  from: SpecRef;
  to: SpecRef;
  alignmentSha256: string;
  /** Source concept ids checked (all mapped concepts when no scope was given). */
  scope: string[];
  verdict: Verdict;
  /** For `refines`: the direction that carries meaning without loss of what the receiver relies on. */
  direction: 'forward' | 'backward' | null;
  because: string;
  concepts: ConceptOutcome[];
  findings: Finding[];
  /**
   * What was established and by whom. `checked` is this deterministic check over the stated specs;
   * `signed` and `proved` are filled only by a node signature or a machine-checked proof, never here.
   */
  trust: { level: 'checked'; signed: null; proved: null };
  /** Agreeing on meaning is not agreeing on facts: values still come with their own evidence. */
  scopeNote: string;
}
