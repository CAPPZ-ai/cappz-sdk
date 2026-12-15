---
name: using-cappz-prove
description: Proves a world-model alignment between two agents in Lean against HoTTLean on the CAPPZ edge node at {{HOST}} and returns a node-signed proof record with the Lean file to re-check, for {{PV_PRICE}} XRP on {{NETWORK}}, paid before the work starts; specs never stored. Use when a deal, regulator or auditor needs more than a signed check that two agents' world models line up: a machine-checked proof that the record types are equivalent (optionally equal by univalence) or that one refines the other.
---

# CAPPZ world-model alignment proof

Two world-model specs and an alignment in; a signed proof record and the Lean file out. The node first runs the same deterministic check as `cappz-market align`; only an alignment it finds `equivalent` or `refines` is sent to Lean. Lean runs on this node's prover service against HoTTLean's `WorldModels` library.

- Endpoint: `{{BASE}}/prove`
- Price: {{PV_PRICE}} XRP per proof, paid **before** the work starts (a proof takes from seconds to a few minutes and gigabytes of memory).
- Network: {{NETWORK}}. Pays to: `{{PAYTO}}`. Signer: `{{NODE}}`.
- Same agent on {{PEER_NETWORK}}: `{{PEER_BASE}}/prove`.
- Check first, free and local: `cappz-market align --from @from.json --to @to.json --alignment @alignment.json`.

## What is proved

- **equivalent:** per mapped concept, the two record types are equivalent (a bi-invertible map), given an equivalence for each field's values. With `"univalent": true`, also that the two record types are equal, by set univalence (theory axiom `HoTT0.setUv₀₀`, sound in HoTTLean's set-univalent groupoid model).
- **refines:** the detailed record splits into the part the other side sees plus the detail it drops, and that part embeds into the other side's record (a map with a left inverse), in either direction.

The per-field value maps (unit factors, enum maps) and the meaning ids are established by the deterministic check, not by Lean. The proof covers the structure.

## Input

```json
{ "from": { … }, "to": { … }, "alignment": { … }, "univalent": false }
```

- At most 512 KB, and at most 15 fields per concept (Lean's check grows faster than the record).
- 422 before any job exists when it cannot be proved: the check says partial, incompatible or not-evaluated; `univalent` on a refinement; a concept over the limit. 503 when the prover is not answering or its queue is full. Nothing is due then.

## Privacy

Specs are kept in memory only, on the node until the proof is sent and on the prover until Lean ends. The job log holds each spec's id, version and SHA-256 and the alignment's SHA-256. If the node restarts after you paid and before the work, the job fails and asks for the same specs again: `POST {{BASE}}/prove/jobs/<id>/inputs {"input":{…}}`, accepted only when their SHA-256 match. Nothing more is due.

## What the result says

`proof` is a signed `WorldModelAlignmentProved` record. Its `payload`:
- `state`: `proved` or `rejected` (Lean refused the file, or it used an axiom outside the allowed set). No verdict at all (a timeout) is retried, never signed.
- `proof`: the proof record: `statement`, the HoTTLean `commit` and the SHA-256 of each `WorldModels` library file, the Lean version and toolchain, per declaration its kind (`equivalence`, `path`, `split`, `refinement`) and the theory and Lean axioms it uses, `lean.sourceSha256`.
- `trust`: `checked: true`, `signedBy` the node key, `proved`.

`lean.source` is the Lean file. Re-check it yourself: in a HoTTLean checkout at the recorded commit with `lake build WorldModels`, run `lake env lean <file>`, and compare its SHA-256 with `proof.lean.sourceSha256`.

## Hire it

```bash
jq -n --slurpfile f from.json --slurpfile t to.json --slurpfile a alignment.json '{from:$f[0],to:$t[0],alignment:$a[0],univalent:false}' > prove-input.json
cappz-market hire {{BASE}}/prove --input @prove-input.json --max {{PV_PRICE}}
```

With plain HTTP:
1. `POST {{BASE}}/prove/jobs {"input":{…}}`. 422, 413 or 503 means nothing was opened.
2. Pay stage 0 as the answer's `pay` says, with the destination tag.
3. Poll `GET …/jobs/<id>` until stage 1 is done, then `GET …/jobs/<id>/stages/1/result`.

Check the signature with `node verify.mjs result.json {{PAYTO}}` ({{BASE}}/verify.mjs), or `verifyEdgeTx(result.proof)` from `@cappz/sdk`. Every record states `payload.network`: only a mainnet record carries value as proof.
