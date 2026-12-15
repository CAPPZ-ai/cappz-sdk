// @vitest-environment node
/**
 * 16.18.0 — world-model alignment: equivalence, refinement, partial compatibility, incompatibility,
 * stale references, composition through an anchor, and routes or loops that disagree. The deliberate
 * traps: the same label with a different meaning, the same concept in different units, and a schema
 * that matches but whose meaning was never stated.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  checkAlignment, checkLoop, compareRoutes, composeAlignments, conversionFactor, specProblems, specRef, suggestAlignment,
  type WorldModelAlignment, type WorldModelSpec,
} from '@cappz/sdk/worldmodel';

const supplier = (capacity: string): WorldModelSpec => ({
  format: 'cappz-world-model/1', id: 'supplier/energy', version: '1',
  concepts: [{
    id: 'GenerationCapacity', label: 'Capacity', commitments: ['energy:offer/firm-capacity'],
    fields: [
      { id: 'value', type: 'number', unit: 'MW', commitments: [`energy:capacity/${capacity}`], required: true },
      { id: 'interval', type: 'interval', unit: 'h', commitments: ['energy:delivery/period'], required: true },
      { id: 'reliability', type: 'number', unit: '1', commitments: ['energy:probability/delivery'] },
      { id: 'node', type: 'string', commitments: ['grid:node/id'], required: true },
      { id: 'contract', type: 'enum', values: ['Firm', 'Interruptible'], commitments: ['energy:obligation/kind'] },
    ],
  }],
  constraints: [{ id: 'min', concept: 'GenerationCapacity', field: 'value', op: '>=', value: 1 }],
});

const procurement: WorldModelSpec = {
  format: 'cappz-world-model/1', id: 'buyer/procurement', version: '3',
  concepts: [{
    id: 'AvailableSupply', label: 'Capacity', commitments: ['energy:offer/firm-capacity'],
    fields: [
      { id: 'quantity', type: 'number', unit: 'kW', commitments: ['energy:capacity/guaranteed'], required: true },
      { id: 'period', type: 'interval', unit: 'min', commitments: ['energy:delivery/period'], required: true },
      { id: 'confidence', type: 'number', unit: '%', commitments: ['energy:probability/delivery'] },
      { id: 'location', type: 'string', commitments: ['grid:node/id'], required: true },
      { id: 'obligation', type: 'enum', values: ['Unconditional', 'Conditional'], commitments: ['energy:obligation/kind'] },
    ],
  }],
  constraints: [{ id: 'atLeast', concept: 'AvailableSupply', field: 'quantity', op: '>=', value: 500 }],
};

async function align(from: WorldModelSpec, to: WorldModelSpec, concepts: WorldModelAlignment['concepts'], extra: Partial<WorldModelAlignment> = {}): Promise<WorldModelAlignment> {
  return { format: 'cappz-world-model-alignment/1', from: await specRef(from), to: await specRef(to), concepts, ...extra };
}

const energyFields = [
  { from: 'value', to: 'quantity' }, { from: 'interval', to: 'period' }, { from: 'reliability', to: 'confidence' },
  { from: 'node', to: 'location' }, { from: 'contract', to: 'obligation', values: { Firm: 'Unconditional', Interruptible: 'Conditional' } },
];

describe('world-model specs and units', () => {
  it('rejects malformed specs with reasons', () => {
    expect(specProblems({ format: 'x' })).toEqual(expect.arrayContaining([expect.stringMatching(/format/), expect.stringMatching(/concepts/)]));
    const bad = supplier('guaranteed');
    bad.concepts[0].fields.push({ id: 'value', type: 'number' });
    expect(specProblems(bad)).toEqual([expect.stringMatching(/field id value is used twice/)]);
    expect(specProblems(supplier('guaranteed'))).toEqual([]);
  });

  it('converts within a dimension exactly and never across dimensions or currencies', () => {
    expect(conversionFactor('MW', 'kW')).toBe(1000);
    expect(conversionFactor('MWh', 'kWh')).toBe(1000);
    expect(conversionFactor('USD/MWh', 'USD/kWh')).toBeCloseTo(0.001, 12);
    expect(conversionFactor('MW', 'MWh')).toBeNull();
    expect(conversionFactor('USD', 'EUR')).toBeNull();
    expect(conversionFactor('furlongs', 'furlongs')).toBe(1);
    expect(conversionFactor('furlongs', 'm')).toBeNull();
  });
});

describe('checkAlignment', () => {
  it('equivalent: same meaning, different names and units, with the exact factors', async () => {
    const from = supplier('guaranteed');
    const al = await align(from, procurement, [{ from: 'GenerationCapacity', to: 'AvailableSupply', fields: energyFields }]);
    const r = await checkAlignment(from, procurement, al);
    // The supplier bound (>= 1 MW = 1000 kW) implies the buyer's (>= 500 kW), but not the other way.
    expect(r.findings.map((f) => `${f.kind}:${f.direction}`)).toEqual(['constraint-unguaranteed:backward']);
    expect(r.verdict).toBe('refines');
    expect(r.direction).toBe('forward');
    expect(r.concepts[0].factors).toMatchObject({ value: 1000, interval: 60, reliability: 100 });
    expect(r.trust).toEqual({ level: 'checked', signed: null, proved: null });

    const both = { ...procurement, constraints: [{ id: 'atLeast', concept: 'AvailableSupply', field: 'quantity', op: '>=' as const, value: 1, unit: 'MW' }] };
    const al2 = await align(from, both, al.concepts);
    const r2 = await checkAlignment(from, both, al2);
    expect(r2.findings).toEqual([]);
    expect(r2.verdict).toBe('equivalent');
  });

  it('the capacity trap: same label and unit, different commitment → the field is blocked, never equated', async () => {
    const from = supplier('max-available');
    const al = await align(from, procurement, [{ from: 'GenerationCapacity', to: 'AvailableSupply', fields: energyFields }]);
    const r = await checkAlignment(from, procurement, al);
    const conflict = r.findings.filter((f) => f.kind === 'commitment-conflict');
    expect(conflict.map((f) => f.direction).sort()).toEqual(['backward', 'forward']);
    expect(conflict[0].because).toMatch(/energy:capacity\/(guaranteed|max-available)/);
    expect(r.verdict).toBe('partial');
    expect(r.because).toMatch(/value|quantity/);
    expect(r.concepts[0].usableForward).not.toContain('value');
    expect(r.concepts[0].usableForward).toEqual(expect.arrayContaining(['interval', 'node']));
  });

  it('same concept in incommensurable units fails that field', async () => {
    const energy = { ...procurement, concepts: [{ ...procurement.concepts[0], fields: procurement.concepts[0].fields.map((f) => (f.id === 'quantity' ? { ...f, unit: 'MWh' } : f)) }] };
    const from = supplier('guaranteed');
    const r = await checkAlignment(from, energy, await align(from, energy, [{ from: 'GenerationCapacity', to: 'AvailableSupply', fields: energyFields }]));
    expect(r.findings.some((f) => f.kind === 'unit-mismatch' && f.at === 'GenerationCapacity.value')).toBe(true);
    expect(r.verdict).toBe('partial');
  });

  it('matching schemas with no stated meaning are never equivalent', async () => {
    const strip = (s: WorldModelSpec): WorldModelSpec => ({ ...s, constraints: [], concepts: s.concepts.map((c) => ({ ...c, commitments: undefined, fields: c.fields.map((f) => ({ ...f, commitments: undefined })) })) });
    const a = strip(supplier('guaranteed')), b = strip(procurement);
    const r = await checkAlignment(a, b, await align(a, b, [{ from: 'GenerationCapacity', to: 'AvailableSupply', fields: energyFields }]));
    expect(r.verdict).toBe('partial');
    expect(r.findings.filter((f) => f.kind === 'meaning-unstated').length).toBeGreaterThanOrEqual(5);
  });

  it('a concept-level conflict makes everything in scope unusable → incompatible', async () => {
    const other = { ...procurement, concepts: [{ ...procurement.concepts[0], commitments: ['energy:offer/indicative-capacity'] }] };
    const from = supplier('guaranteed');
    const r = await checkAlignment(from, other, await align(from, other, [{ from: 'GenerationCapacity', to: 'AvailableSupply', fields: energyFields }]));
    expect(r.verdict).toBe('incompatible');
    expect(r.because).toMatch(/firm-capacity|indicative-capacity/);
  });

  it('a required field nothing maps to blocks that direction', async () => {
    const from = supplier('guaranteed');
    const r = await checkAlignment(from, procurement, await align(from, procurement, [{ from: 'GenerationCapacity', to: 'AvailableSupply', fields: energyFields.filter((f) => f.from !== 'node') }]));
    expect(r.findings).toContainEqual(expect.objectContaining({ kind: 'required-unmapped', direction: 'forward', at: 'AvailableSupply.location' }));
    expect(r.concepts[0].forward).toBe('fails');
  });

  it('not-evaluated when the alignment names another version of a spec', async () => {
    const from = supplier('guaranteed');
    const al = await align(from, procurement, [{ from: 'GenerationCapacity', to: 'AvailableSupply', fields: energyFields }]);
    const amended = { ...from, version: '2' };
    const r = await checkAlignment(amended, procurement, al);
    expect(r.verdict).toBe('not-evaluated');
    expect(r.findings[0].kind).toBe('stale-reference');
  });

  it('is deterministic: same inputs, same report', async () => {
    const from = supplier('max-available');
    const al = await align(from, procurement, [{ from: 'GenerationCapacity', to: 'AvailableSupply', fields: energyFields }]);
    expect(await checkAlignment(from, procurement, al)).toEqual(await checkAlignment(from, procurement, al));
  });
});

describe('suggestAlignment', () => {
  it('pairs by commitments, types and units — not by labels', async () => {
    const from = supplier('guaranteed');
    const al = await suggestAlignment(from, procurement);
    expect(al.concepts).toHaveLength(1);
    const pairs = Object.fromEntries(al.concepts[0].fields.map((f) => [f.from, f.to]));
    expect(pairs).toMatchObject({ value: 'quantity', interval: 'period', reliability: 'confidence', node: 'location', contract: 'obligation' });
    expect(al.provenance).toMatch(/not evidence/);
    // A decoy with the right label and wrong dimension is not chosen.
    const decoy = { ...procurement, concepts: [{ ...procurement.concepts[0], fields: [{ id: 'value', label: 'value', type: 'number' as const, unit: 'MWh', commitments: ['energy:volume/scheduled'] }, ...procurement.concepts[0].fields] }] };
    const al2 = await suggestAlignment(from, decoy);
    expect(al2.concepts[0].fields.find((f) => f.from === 'value')?.to).toBe('quantity');
  });
});

describe('composition and coherence', () => {
  const anchor: WorldModelSpec = {
    format: 'cappz-world-model/1', id: 'anchor/energy-offer', version: '1',
    concepts: [{ id: 'Offer', commitments: ['energy:offer/firm-capacity'], fields: [
      { id: 'power', type: 'number', unit: 'W', commitments: ['energy:capacity/guaranteed'], required: true },
      { id: 'window', type: 'interval', unit: 's', commitments: ['energy:delivery/period'], required: true },
      { id: 'probability', type: 'number', unit: '1', commitments: ['energy:probability/delivery'] },
      { id: 'node', type: 'string', commitments: ['grid:node/id'], required: true },
      { id: 'obligation', type: 'enum', values: ['firm', 'conditional'], commitments: ['energy:obligation/kind'] },
    ] }],
  };

  it('A→anchor→B composes to A→B and that composite checks like a direct alignment', async () => {
    const a = supplier('guaranteed');
    const toAnchor = await align(a, anchor, [{ from: 'GenerationCapacity', to: 'Offer', fields: [
      { from: 'value', to: 'power' }, { from: 'interval', to: 'window' }, { from: 'reliability', to: 'probability' }, { from: 'node', to: 'node' },
      { from: 'contract', to: 'obligation', values: { Firm: 'firm', Interruptible: 'conditional' } },
    ] }]);
    const fromAnchor = await align(anchor, procurement, [{ from: 'Offer', to: 'AvailableSupply', fields: [
      { from: 'power', to: 'quantity' }, { from: 'window', to: 'period' }, { from: 'probability', to: 'confidence' }, { from: 'node', to: 'location' },
      { from: 'obligation', to: 'obligation', values: { firm: 'Unconditional', conditional: 'Conditional' } },
    ] }]);
    const composed = composeAlignments(toAnchor, fromAnchor);
    expect(composed.provenance).toMatch(/anchor\/energy-offer/);
    const direct = await align(a, procurement, [{ from: 'GenerationCapacity', to: 'AvailableSupply', fields: energyFields }]);
    expect(compareRoutes(composed, direct).state).toBe('coherent');
    const r = await checkAlignment(a, procurement, composed);
    expect(r.verdict).toBe('refines');

    // A direct alignment that swaps the obligation values disagrees with the route through the anchor.
    const swapped = await align(a, procurement, [{ from: 'GenerationCapacity', to: 'AvailableSupply', fields: energyFields.map((f) => (f.from === 'contract' ? { ...f, values: { Firm: 'Conditional', Interruptible: 'Unconditional' } } : f)) }]);
    const c = compareRoutes(composed, swapped);
    expect(c.state).toBe('obstruction');
    expect(c.differences.map((d) => d.at)).toEqual(['GenerationCapacity.contract=Firm', 'GenerationCapacity.contract=Interruptible']);
  });

  it('a loop that does not come back to itself is an obstruction; one that does is coherent', async () => {
    const a = supplier('guaranteed');
    const ab = await align(a, anchor, [{ from: 'GenerationCapacity', to: 'Offer', fields: [{ from: 'value', to: 'power' }, { from: 'contract', to: 'obligation', values: { Firm: 'firm', Interruptible: 'conditional' } }] }]);
    const back = await align(anchor, a, [{ from: 'Offer', to: 'GenerationCapacity', fields: [{ from: 'power', to: 'value' }, { from: 'obligation', to: 'contract', values: { firm: 'Firm', conditional: 'Interruptible' } }] }]);
    expect(checkLoop([ab, back]).state).toBe('coherent');
    const twisted = { ...back, concepts: [{ ...back.concepts[0], fields: [{ from: 'power', to: 'value' }, { from: 'obligation', to: 'contract', values: { firm: 'Interruptible', conditional: 'Firm' } }] }] };
    const r = checkLoop([ab, twisted]);
    expect(r.state).toBe('obstruction');
    expect(r.differences[0].at).toBe('GenerationCapacity.contract=Firm');
  });

  it('legs that do not meet at the same spec version are not composed', async () => {
    const a = supplier('guaranteed');
    const ab = await align(a, anchor, [{ from: 'GenerationCapacity', to: 'Offer', fields: [] }]);
    const other = await align({ ...anchor, version: '2' }, procurement, [{ from: 'Offer', to: 'AvailableSupply', fields: [] }]);
    expect(() => composeAlignments(ab, other)).toThrow(/do not meet/);
    expect(checkLoop([ab, other]).state).toBe('not-comparable');
  });
});

describe('cappz-market align', () => {
  it('proposes and checks locally, and refuses an unusable spec with the reason', async () => {
    const { commandOf } = await import('../../packages/cappz-market/commands');
    const out = await commandOf('align')!.run({ from: JSON.stringify(supplier('max-available')), to: JSON.stringify(procurement) }, { demo: true } as never);
    expect(out.verdict).toBe('partial');
    expect(out.proposal).toMatch(/proposed, not given/);
    await expect(commandOf('align')!.run({ from: '{"format":"x"}', to: JSON.stringify(procurement) }, { demo: true } as never)).rejects.toThrow(/not a usable world-model spec/);
  });
});

describe('the proof level (HoTTLean certificate source and Lean verdict)', () => {
  const example = async () => {
    const { readFileSync } = await import('node:fs');
    const dir = new URL('../../skills/aligning-agent-world-models/examples/', import.meta.url);
    const read = (f: string) => JSON.parse(readFileSync(new URL(f, dir), 'utf8'));
    return { from: read('supplier.json') as WorldModelSpec, to: read('procurement.json') as WorldModelSpec, al: read('alignment.json') as WorldModelAlignment };
  };

  it('the shipped example is equivalent, and its certificate names every field and the alignment', async () => {
    const { leanCertificateSource } = await import('@cappz/sdk/worldmodel');
    const { from, to, al } = await example();
    const report = await checkAlignment(from, to, al);
    expect(report.verdict).toBe('equivalent');
    const { source, declarations } = leanCertificateSource(from, to, al, report);
    expect(declarations).toEqual([{ name: `wmcert_${report.alignmentSha256.slice(0, 16)}_0_GenerationCapacity`, from: 'GenerationCapacity', to: 'AvailableSupply', fields: 5, kind: 'equivalence' }]);
    expect(source).toMatch(/^import WorldModels\.Equiv\n/);
    expect(source).toContain(report.alignmentSha256);
    expect(source).toContain('C4 = GenerationCapacity.contract  ↦  D2 = AvailableSupply.obligation');
    // 16.20.0: records are balanced Σ-trees.
    expect(source).toContain('WMEquiv (Σ (_ : Σ (_ : Σ (_ : C0), C1), C2), Σ (_ : C3), C4) (Σ (_ : Σ (_ : Σ (_ : D0), D1), D2), Σ (_ : D3), D4)');
    expect(source).toContain('(wm_pair (wm_pair (wm_pair e0 e1) e2) (wm_pair e3 e4))');
    expect(source).not.toMatch(/sorry|axiom /);
    expect(source).toContain(`#print axioms HoTT0.${declarations[0].name}`);
  });

  it('refuses to generate a proof for anything but an equivalence', async () => {
    const { leanCertificateSource, permutationTerm } = await import('@cappz/sdk/worldmodel');
    const from = supplier('max-available');
    const al = await align(from, procurement, [{ from: 'GenerationCapacity', to: 'AvailableSupply', fields: energyFields }]);
    const report = await checkAlignment(from, procurement, al);
    expect(() => leanCertificateSource(from, procurement, al, report)).toThrow(/Only an equivalent or refining alignment/);
    expect(() => permutationTerm(['A', 'B'], [0, 0])).toThrow(/permutation/);
    expect(permutationTerm(['A', 'B', 'C'], [0, 1, 2])).toBe('(wm_id (Σ (_ : A), Σ (_ : B), C))');
    expect(permutationTerm(['A', 'B'], [1, 0])).toBe('(wm_swap A B)');
  });

  // 16.20.0 — one direct reordering term between record shapes; proofs are reflexivity.
  it('reorders fields with one direct term between balanced shapes', async () => {
    const { reorderTerm, balancedShape, shapeType } = await import('@cappz/sdk/worldmodel');
    expect(balancedShape([0, 1, 2, 3, 4])).toEqual([[[0, 1], 2], [3, 4]]);
    expect(shapeType([[0, 1], 2], ['A', 'B', 'C'])).toBe('Σ (_ : Σ (_ : A), B), C');
    expect(reorderTerm([0, 1], [0, 1], ['A', 'B'])).toBe('(wm_id (Σ (_ : A), B))');
    const t = reorderTerm([[0, 1], 2], [2, [1, 0]], ['A', 'B', 'C']);
    expect(t).toContain('fun (p : Σ (_ : Σ (_ : A), B), C) => (⟨p.2, ⟨p.1.2, p.1.1⟩⟩ : Σ (_ : C), Σ (_ : B), A)');
    expect(t).toContain('fun (q : Σ (_ : C), Σ (_ : B), A) => (⟨⟨q.2.2, q.2.1⟩, q.1⟩ : Σ (_ : Σ (_ : A), B), C)');
    expect(t).toContain('⟨fun _ => Identity.rfl₀, fun _ => Identity.rfl₀⟩');
    expect(() => reorderTerm([0, 1], [0, 2], ['A', 'B', 'C'])).toThrow(/same field positions/);
  });

  // 16.20.0 — refinements: a split of the detailed record, and an embedding of what the other side sees.
  it('generates a refinement certificate in either direction, with embeddings where enum values do not cover', async () => {
    const { leanCertificateSource, readLeanRun } = await import('@cappz/sdk/worldmodel');
    const dir = new URL('../../skills/aligning-agent-world-models/examples/', import.meta.url);
    const read = (f: string) => JSON.parse(readFileSync(new URL(f, dir), 'utf8'));
    const plant = read('plant.json') as WorldModelSpec, dispatch = read('dispatch.json') as WorldModelSpec, al = read('alignment-dispatch.json') as WorldModelAlignment;
    const report = await checkAlignment(plant, dispatch, al);
    expect([report.verdict, report.direction]).toEqual(['refines', 'forward']);
    const { source, declarations, library } = leanCertificateSource(plant, dispatch, al, report);
    expect(library).toBe('WorldModels.Refine');
    expect(declarations.map((d) => d.kind)).toEqual(['split', 'refinement']);
    expect(source).toContain('WMEquiv (Σ (_ : Σ (_ : Σ (_ : C0), C1), C2), Σ (_ : C3), C4) (Σ (_ : Σ (_ : Σ (_ : C0), C1), C3), Σ (_ : C2), C4)');
    expect(source).toContain('(e0 : WMEquiv C0 D0) (e1 : WMEquiv C1 D2) (m3 : WMEmbed C3 D1) :');
    expect(source).toContain('C2 = PlantOffer.rampRate  (detail the other side drops)');
    expect(() => leanCertificateSource(plant, dispatch, al, report, { univalent: true })).toThrow(/univalent applies only to an equivalent/);

    // The same pair the other way round: the detailed side is still the plant, now the alignment's target.
    const back = { ...al, from: al.to, to: al.from, concepts: [{ from: 'DispatchOffer', to: 'PlantOffer', fields: [
      { from: 'megawatts', to: 'capacity' }, { from: 'site', to: 'node' }, { from: 'terms', to: 'contract', values: { Unconditional: 'Firm', Conditional: 'Interruptible' } },
    ] }] } as WorldModelAlignment;
    const r2 = await checkAlignment(dispatch, plant, back);
    expect([r2.verdict, r2.direction]).toEqual(['refines', 'backward']);
    const b = leanCertificateSource(dispatch, plant, back, r2);
    expect(b.source).toContain('C is the detailed side (example/energy-plant)');
    expect(b.source).toContain('(e0 : WMEquiv C0 D0) (e1 : WMEquiv C1 D2) (m3 : WMEmbed C3 D1) :');

    // A split or refinement may use no theory axiom.
    const [split] = declarations;
    const leanAx = `depends on axioms: [propext,\n Quot.sound]\n`;
    const withUv = `HoTT0.${split.name} : SynthLean.CheckedDef ((SynthLean.Axioms.empty Lean.Name).snoc HoTT0.setUv₀₀.l HoTT0.setUv₀₀.name HoTT0.setUv₀₀.tp ⋯ ⋯)\n'HoTT0.${split.name}' ${leanAx}`;
    expect(readLeanRun({ exitCode: 0, output: withUv }, [split])).toMatchObject({ state: 'rejected', because: expect.stringMatching(/uses HoTT0\.setUv₀₀/) });
  });

  it('reads Lean output strictly: exit 0 is not enough', async () => {
    const { readLeanRun } = await import('@cappz/sdk/worldmodel');
    const decl = [{ name: 'wmcert_x_0_C', from: 'C', to: 'D', fields: 2, kind: 'equivalence' as const }];
    const ok = `HoTT0.wmcert_x_0_C : SynthLean.CheckedDef (SynthLean.Axioms.empty Lean.Name)\n'HoTT0.wmcert_x_0_C' depends on axioms: [propext,\n Classical.choice,\n Quot.sound,\n SynthLean.EqTp.inv_Id,\n SynthLean.EqTp.inv_pi,\n SynthLean.EqTp.inv_sigma]\n`;
    expect(readLeanRun({ exitCode: 0, output: ok }, decl)).toMatchObject({ state: 'proved', declarations: [{ theoryAxioms: [], leanAxioms: expect.arrayContaining(['propext', 'SynthLean.EqTp.inv_sigma']) }] });
    expect(readLeanRun({ exitCode: 0, output: ok.replace('Quot.sound', 'sorryAx') }, decl).state).toBe('rejected');
    expect(readLeanRun({ exitCode: 0, output: ok.replace('Quot.sound', 'HoTT0.myAxiom') }, decl)).toMatchObject({ state: 'rejected', because: expect.stringMatching(/HoTT0\.myAxiom/) });
    expect(readLeanRun({ exitCode: 1, output: `x.lean:3:0: error: Type mismatch\n${ok}` }, decl).state).toBe('rejected');
    expect(readLeanRun({ exitCode: 0, output: '' }, decl).state).toBe('not-evaluated');
    // 16.20.0: an environment with an axiom added still mentions Axioms.empty; it must not read as none.
    const withTheory = ok.replace('SynthLean.CheckedDef (SynthLean.Axioms.empty Lean.Name)', 'SynthLean.CheckedDef ((SynthLean.Axioms.empty Lean.Name).snoc HoTT0.setUv₀₀.l HoTT0.setUv₀₀.name HoTT0.setUv₀₀.tp ⋯ ⋯)');
    expect(readLeanRun({ exitCode: 0, output: withTheory }, decl)).toMatchObject({ state: 'rejected', because: expect.stringMatching(/wmcert_x_0_C uses HoTT0\.setUv₀₀/), declarations: [{ theoryAxioms: ['HoTT0.setUv₀₀'] }] });
  });

  // 16.20.0 — the univalent level: a path per concept, allowed to use set univalence and nothing else.
  it('generates a univalent certificate and accepts set univalence only for its paths', async () => {
    const { leanCertificateSource, readLeanRun, theoryAxiomsOf } = await import('@cappz/sdk/worldmodel');
    const { from, to, al } = await example();
    const report = await checkAlignment(from, to, al);
    const { source, declarations, library } = leanCertificateSource(from, to, al, report, { univalent: true });
    expect(library).toBe('WorldModels.Univalence');
    expect(source).toMatch(/^import WorldModels\.Univalence\n/);
    expect(declarations.map((d) => d.kind)).toEqual(['equivalence', 'path']);
    const [eq, path] = declarations;
    expect(source).toContain(`Identity (Σ (_ : Σ (_ : Σ (_ : C0), C1), C2), Σ (_ : C3), C4) (Σ (_ : Σ (_ : Σ (_ : D0), D1), D2), Σ (_ : D3), D4) :=`);
    expect(source).toContain(`wm_path (wm_isSet_prod (wm_isSet_prod (wm_isSet_prod hC0 hC1) hC2) (wm_isSet_prod hC3 hC4))`);
    expect(source).toContain(`(${eq.name} e0 e1 e2 e3 e4)`);
    // Lean's real output for this certificate (wrapped after the colon for the path).
    const leanAx = `depends on axioms: [propext,\n Classical.choice,\n Quot.sound,\n SynthLean.EqTp.inv_Id,\n SynthLean.EqTp.inv_pi,\n SynthLean.EqTp.inv_sigma]\n`;
    const out = `HoTT0.${eq.name} : SynthLean.CheckedDef (SynthLean.Axioms.empty Lean.Name)\n'HoTT0.${eq.name}' ${leanAx}HoTT0.${path.name} :\n  SynthLean.CheckedDef ((SynthLean.Axioms.empty Lean.Name).snoc HoTT0.setUv₀₀.l HoTT0.setUv₀₀.name HoTT0.setUv₀₀.tp ⋯ ⋯)\n'HoTT0.${path.name}' ${leanAx}`;
    expect(readLeanRun({ exitCode: 0, output: out }, declarations)).toMatchObject({
      state: 'proved', because: expect.stringMatching(/set univalence/),
      declarations: [{ kind: 'equivalence', theoryAxioms: [] }, { kind: 'path', theoryAxioms: ['HoTT0.setUv₀₀'] }],
    });
    expect(theoryAxiomsOf('((SynthLean.Axioms.empty Lean.Name).snoc HoTT0.setUv₀₀.l HoTT0.setUv₀₀.name HoTT0.setUv₀₀.tp ⋯ ⋯).snoc HoTT0.funext₀₀.l HoTT0.funext₀₀.name x ⋯ ⋯)')).toEqual(['HoTT0.setUv₀₀', 'HoTT0.funext₀₀']);
    expect(theoryAxiomsOf('(SynthLean.Axioms.empty Lean.Name)')).toEqual([]);
    expect(theoryAxiomsOf('something unreadable')).toBeNull();
  });
});


// 16.21.0 — route coherence at the proof level: through an anchor and directly, every record lands on the same record.
describe('route coherence certificate', () => {
  const dir = new URL('../../skills/aligning-agent-world-models/examples/', import.meta.url);
  const read = (f: string) => JSON.parse(readFileSync(new URL(f, dir), 'utf8'));
  const inputs = () => ({ a: read('supplier.json'), b: read('anchor.json'), c: read('procurement.json'), ab: read('alignment-supplier-anchor.json'), bc: read('alignment-anchor-procurement.json'), ac: read('alignment.json') });

  it('states, per concept, that both routes agree on every record given per-field agreement', async () => {
    const { leanCoherenceSource } = await import('../lib/worldModel/leanCoherence');
    const x = inputs();
    const reports = { ab: await checkAlignment(x.a, x.b, x.ab), bc: await checkAlignment(x.b, x.c, x.bc), ac: await checkAlignment(x.a, x.c, x.ac) };
    const { source, declarations } = leanCoherenceSource({ ...x, reports });
    expect(declarations.map((d) => d.kind)).toEqual(['equivalence', 'equivalence', 'equivalence', 'coherence']);
    expect(source).toContain('(h4 : (x : A4) → Identity (f4.1 (e4.1 x)) (d4.1 x))');
    expect(source).toMatch(/\(r : Σ \(_ : Σ \(_ : Σ \(_ : A0\), A1\), A2\), Σ \(_ : A3\), A4\) → Identity \(\(wm_comp \(wmcert_ab_/);
    expect(source).toContain('A0 = GenerationCapacity.value  ↦  B0 = Offer.power  ↦  C1 = AvailableSupply.quantity');
    // A route that is not equivalent is not proved.
    expect(() => leanCoherenceSource({ ...x, reports: { ...reports, ab: { ...reports.ab, verdict: 'partial' } } })).toThrow(/equivalent alignments/);
    // Alignments that do not meet at the same B are refused.
    expect(() => leanCoherenceSource({ ...x, bc: { ...x.bc, from: { ...x.bc.from, sha256: '0'.repeat(64) } }, reports: { ...reports, bc: { ...reports.bc, from: { ...reports.bc.from, sha256: '0'.repeat(64) } } } })).toThrow(/do not chain/);
  });

  it('refuses before Lean when the deterministic route check finds an obstruction', async () => {
    const { proveRouteCoherence } = await import('../lib/worldModel/prover');
    const x = inputs();
    const swapped = await align(x.a, x.c, [{ ...x.ac.concepts[0], fields: x.ac.concepts[0].fields.map((f: { from: string }) => (f.from === 'contract' ? { ...f, values: { Firm: 'Conditional', Interruptible: 'Unconditional' } } : f)) }]);
    const r = await proveRouteCoherence({ ...x, ac: swapped }, { hottleanDir: '/nowhere', workDir: '/tmp/cappz-route-test' });
    expect(r).toMatchObject({ state: 'not-evaluated', because: expect.stringMatching(/obstruction.*never proved/) });
  });
});
