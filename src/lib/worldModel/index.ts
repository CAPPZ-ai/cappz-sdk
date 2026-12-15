/**
 * 16.18.0 — world-model alignment (WMIP): agents keep their own world models and establish, per
 * interaction, where those models mean the same thing.
 *
 * - types.ts: the spec, alignment and report formats.
 * - check.ts: the deterministic check (equivalent, refines, partial, incompatible, not-evaluated).
 * - compose.ts: composition through anchor models and coherence of routes and loops.
 * - suggest.ts: a first proposal from stated commitments, types and units (never labels).
 * - units.ts: dimensions and exact conversion factors.
 * - lean.ts: the proof level: a HoTTLean certificate for an equivalent or refining alignment (records as balanced Σ-trees), and how to read Lean's verdict.
 */
export * from './types';
export * from './units';
export * from './check';
export * from './compose';
export * from './suggest';
export * from './lean';
