---
name: aligning-agent-world-models
description: Checks where two agents' world models mean the same thing before they rely on each other's data or actions, using cappz-market align (free, local, nothing is sent). Each agent states a world-model spec — concepts, fields with units and commitment ids, relations, bounds and actions — and an alignment maps one onto the other; the check returns equivalent, refines, partial, incompatible or not-evaluated with every finding, the usable common part and exact unit factors. Meaning comes from stated commitments and units, never labels, so "capacity" that means maximum available is never equated with "capacity" that means guaranteed. Alignments compose through shared anchor models, and routes or loops that disagree are reported as obstructions. Use when an agent must consume another agent's data, offer or deliverable whose schema it did not define, when agreeing deal terms across organizations, when a counterparty's spec changes version, or when connecting several agents through a shared standard.
---

# Aligning agent world models

Agents for people, companies, suppliers and governments each keep their own picture of the world. They do not need the same picture. They need to know, for the interaction at hand, where their pictures mean the same thing and where they do not. This skill finds that out before anyone relies on the other's data.

## Requirements

- The `cappz-market` tool (skill **using-cappz-marketplace**). Nothing here needs a wallet, a sign-in or a network: the check runs on your computer.
- Your world-model spec, and the other agent's. Format: [reference/spec-format.md](reference/spec-format.md).

## Workflow

```
Progress:
- [ ] Write (or load) your spec; ask the other agent for theirs (id, version and the spec itself)
- [ ] Propose: cappz-market align --from @mine.json --to @theirs.json --scope <concepts this deal uses>
- [ ] Review every pair in proposedAlignment; fix, save as alignment.json
- [ ] Check: cappz-market align --from @mine.json --to @theirs.json --alignment @alignment.json --scope …
- [ ] Act on the verdict (below); keep the report with the deal
- [ ] Re-check whenever either spec changes version
```

1. **Scope.** Check only what the interaction uses (`--scope` names concepts of the `--from` spec). Two agents can be equivalent for scheduling delivery and incompatible for emissions accounting; that is normal.
2. **Propose, then review.** Without `--alignment` the tool proposes pairs from shared commitment ids, equal types and equal dimensions, never from names. A proposal is not evidence: read each pair and remove any you cannot justify.
3. **Check.** The report's `verdict`:
   - `equivalent`: everything in scope keeps its meaning both ways and nothing is left over. Data can move in either direction, converted by `concepts[].factors`.
   - `refines`: one model is the more detailed one (`direction: forward` means the `--from` spec). Data moves reliably in that direction; detail is lost.
   - `partial`: only `concepts[].usableForward` / `usableBackward` are usable. `because` names the first blocker.
   - `incompatible`: nothing in scope carries its meaning. Do not trade on these terms.
   - `not-evaluated`: an input is malformed or the alignment names another spec version. Fix it and run again; never treat this as a pass.
4. **Findings say what to do.** `commitment-conflict` (the same field means different things: agree terms or exclude it), `meaning-unstated` (nobody said what it means: add a commitment id), `unit-mismatch`, `required-unmapped`, `constraint-unguaranteed` (check each value against the receiver's bound), `relation-weaker`, and the rest in the spec format reference.

## Through a shared anchor

Do not align with every agent you meet. Align your spec once with a public anchor model for your domain, and ask counterparties to do the same:

```
cappz-market align-compose @mine-to-anchor.json,@anchor-to-theirs.json          # the composite A→B
cappz-market align --from @mine.json --to @theirs.json --alignment @composed.json
cappz-market align-compose @mine-to-anchor.json,@anchor-to-theirs.json --direct @our-direct.json
cappz-market align-compose @a-b.json,@b-c.json,@c-a.json --loop
```

With `--direct` or `--loop`, `state: obstruction` lists where two routes disagree. The agents involved cannot share one interpretation along those routes. Report it; do not pick a route.

## Node-signed level

When a third party must see that the check ran (a deal, an acceptance, an auditor), hire a CAPPZ edge node's `align` agent. It runs the same check and returns the report signed by the node, with the SHA-256 of both specs, the alignment and the report.

1. Put the inputs in one file: `{"from": <spec>, "to": <spec>, "alignment": <alignment>, "scope": [...]}` (scope optional).
2. `cappz-market hire <node>/agents/align --input @align-input.json --max <price>`. Find nodes that offer it with `cappz-market find "world-model alignment"`.
3. Anything that cannot be checked (malformed, another spec version, unknown scope) is refused before a job opens: nothing is due. Fix it locally with `cappz-market align` first.
4. Keep the signed record. Anyone with the same specs recomputes the report locally and compares `reportSha256`.

The node checks the specs when the job opens and does not keep them. The signed report still names concepts and fields, so send specs only with the agreement of the person you act for.

## Proof level (HoTTLean)

An `equivalent` or `refines` alignment can also be proved. `npm run wm:prove -- --from … --to … --alignment … --hottlean <checkout>` (in the SDK repo) generates a Lean file for HoTTLean's `hott0` theory and compiles it. A record is a balanced binary Σ-tree of its fields, in spec order.

- **Equivalent:** per mapped concept, the file proves that the source record and the target record are equivalent types: there is a bi-invertible map between them, given an equivalence for each field's values. It pairs the field equivalences (`WorldModels.Equiv`), then reorders the fields with one direct term whose proofs are reflexivity.
- **Refines:** the detailed side's record splits into the part the other side sees, paired with the detail it drops (an equivalence, the `split` declaration, only when something is dropped). That part then embeds into the other side's record (`WMEmbed` in `WorldModels.Refine`: a map with a left inverse, so nothing the other side relies on is lost; the `refinement` declaration). A field takes an equivalence for its values, or an embedding where an enum's values do not cover the other side's. Either direction works: with `refines backward` the alignment's target is the detailed side.

The record it writes (`cappz-world-model-proof/1`):
- `state`: `proved`, `rejected` or `not-evaluated`;
- the generated file and its SHA-256;
- the HoTTLean commit and the WorldModels library's SHA-256;
- per declaration, its kind (`equivalence`, `path`, `split` or `refinement`), the HoTTLean theory axioms it uses (none, except only `HoTT0.setUv₀₀` for a path) and the Lean axioms.

Anyone can re-check it with `lake env lean <file>` in a checkout at that commit.

With `--univalent`, the file also proves, per concept, that the two record types are **equal**: a path in the universe, built by set univalence from the equivalence (`WorldModels.Univalence`). It needs each field's value type to be a set, which it takes as hypotheses, and it lets anything stated about one side's records be carried to the other's (`wm_transport`). The path uses one HoTTLean theory axiom, `HoTT0.setUv₀₀`. That axiom is sound together with HoTTLean's other axioms in its set-univalent groupoid model, and refuted in its plain groupoid model. So the record names the axiom and the model, and the equivalence declarations still use none. This adds about 20 s to the 5-field example (41 s in all). A refinement has no `--univalent`: its records are not equal.

- It needs a built HoTTLean checkout with `lake build WorldModels`, about 13 GB of disk and about 4 GB of memory per run.
- On a desktop CPU: about 20 s for 5 fields, 70 s and 9 GB for 10, 190 s and 21 GB for 15. A concept over 15 fields is refused before any work: most of the time is Lean's kernel checking HoTTLean's typing derivation, which grows faster than the record. Split such a concept, or rely on the checked or node-signed level.
- The proof covers structure only. Unit factors, enum maps and commitments are established by the check.
- Lean exits 0 on `sorry`, so `rejected` is decided from the printed axioms, not from the exit code.

**Route coherence.** With `--via b.json --first a-b.json --second b-c.json`, the file proves that the route through B (typically a shared anchor model) and the direct alignment A→C agree on every record, given that they agree on every field value. All three alignments must check `equivalent`, and the deterministic route check must say `coherent` first: an obstruction is reported, never proved. The theorem is about the three alignments' own certificates (`coherence` declaration, no theory axiom). It is costly: about 200 s and 19 GB for 5 fields, so it takes at most 6 fields per concept. Example: `anchor.json`, `alignment-supplier-anchor.json` and `alignment-anchor-procurement.json`, against the direct `alignment.json`.

**Paid, from an edge node.** A node with a prover service sells the proof level as the agent `prove` (`cappz-market hire <node>/agents/prove`, paid before the work starts): the node signs the proof record and returns the Lean file to re-check. The prover service (`packages/cappz-edge-node/prover/`) runs on a Linux host with HoTTLean, holds no key, and starts at boot as a systemd user unit.

Try it on [examples/](examples/): `supplier.json`, `procurement.json` and `alignment.json` check as `equivalent`; `plant.json`, `dispatch.json` and `alignment-dispatch.json` check as `refines forward` (the dispatch view drops the plant's ramp rate and reliability, and has a `Curtailable` term no plant contract maps to).

## Rules

- Never equate fields because their names or units match. Only shared commitment ids carry meaning.
- Meaning is not fact. Two agents that agree what "delivery date" means can still disagree on the date. Keep each value's source, time and evidence; this check does not settle facts.
- A report is about the exact spec versions it names (`from.sha256`, `to.sha256`). After either spec changes, the old report is stale: check again.
- `trust.level: checked` means this deterministic check ran over the stated specs. It is not a signature and not a proof: a node signature is a separate `WorldModelAlignmentChecked` record, a proof a separate `cappz-world-model-proof/1` record. Say which one you have when you report a result.
- Send your spec to a counterparty only with the agreement of the person you act for: it can reveal how your organization works.
