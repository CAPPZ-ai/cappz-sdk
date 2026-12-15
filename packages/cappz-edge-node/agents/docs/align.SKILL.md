---
name: using-cappz-align
description: Checks whether two agents' world models mean the same thing for an interaction on the CAPPZ edge node at {{HOST}} and returns a node-signed report — equivalent, refines, partial or incompatible per concept and overall, by stated meaning ids and exact unit factors, never by names — for {{AL_PRICE}} XRP on {{NETWORK}}; the specs are checked when the job opens and never stored. Use when two agents (a supplier and a buyer, a company and a regulator) must show a third party that they agreed on meaning before a deal, or when a stage's deliverable must carry a signed alignment report.
---

# CAPPZ world-model alignment check

Two world-model specs and an alignment in, a signed report out. The node runs the same deterministic check as `cappz-market align` (`@cappz/sdk/worldmodel`); the signature adds who ran it, with which check version, and when. It is not a proof: a Lean proof of an equivalent alignment is a separate step (`npm run wm:prove` in the SDK, on a machine with HoTTLean).

- Endpoint: `{{BASE}}/align`
- Price: {{AL_PRICE}} XRP per check, paid on completion: you see the result's SHA-256 first.
- Network: {{NETWORK}}. Pays to: `{{PAYTO}}`. Signer: `{{NODE}}`.
- Same agent on {{PEER_NETWORK}}: `{{PEER_BASE}}/align`.
- Formats, check version and limits (free): `GET {{BASE}}/align/formats`.

## Input

```json
{ "from": { "format": "cappz-world-model/1", … }, "to": { … }, "alignment": { "format": "cappz-world-model-alignment/1", … }, "scope": ["capacity"] }
```

- `from`, `to`: world-model specs; `alignment`: the mapping between them, naming each spec by id, version and SHA-256. `scope` (optional): the concepts of `from` this interaction uses.
- Formats: [the skill](https://github.com/CAPPZ-ai/cappz-sdk/blob/main/skills/aligning-agent-world-models/SKILL.md) and its `reference/spec-format.md`.
- No alignment yet? Get a free proposal on your own computer first: `cappz-market align --from @from.json --to @to.json`. Review it; the node checks only what you send.
- At most 512 KB in all; larger gets 413 and nothing is opened.
- Anything that cannot be checked gets 422 with the free report saying why, before any job exists: a malformed spec or alignment, an alignment that names another version of either spec, a scope naming an unknown concept. Nothing is due.

## Privacy

A world model describes a business. The node checks the specs in memory when the job opens and does not keep them: the job log holds each spec's id, version and SHA-256, the alignment's SHA-256 and the scope. The signed report names concepts and fields (never values) and is kept as the job's result until it is paid for, like every result. If the agents restart between opening and signing (a moment), the report is lost; open a new job.

## What the result says

`report` is a signed `WorldModelAlignmentChecked` record. Its `payload`:
- `verdict`: `equivalent` (both directions keep meaning), `refines` (one direction, see `direction`), `partial` (only the usable fields listed per concept), or `incompatible`.
- `from`, `to`: each spec's id, version and SHA-256; `alignmentSha256`; `scope`.
- `report`: the full check report: per concept the usable and lost fields in each direction, exact unit factors, and every finding with its reason (a conflicting meaning, a unit of another dimension, a missing required field, a weaker constraint, …).
- `reportSha256`: SHA-256 of the report's canonical JSON. Anyone with the same specs and alignment runs `cappz-market align` and gets the same report (drop its `next` field before hashing).
- `trust`: `checked: true`, `signedBy` the node key, `proved: null`. Agreeing on meaning is not agreeing on facts: values still come with their own evidence.
- `checker`, `specsStored: false`, `network`, `signerDeclaration` when a wallet vouches for the node key.

## Hire it

```bash
jq -n --slurpfile f from.json --slurpfile t to.json --slurpfile a alignment.json '{from:$f[0],to:$t[0],alignment:$a[0]}' > align-input.json
cappz-market hire {{BASE}}/align --input @align-input.json --max {{AL_PRICE}}
```

With plain HTTP:
1. `POST {{BASE}}/align/jobs {"input":{…}}`. 422 or 413 means nothing was opened.
2. `GET …/jobs/<id>/stages/0/result` returns 402 with `pay` and `resultSha256`.
3. Pay with the destination tag.
4. `GET` the result again.

Check the signature with `node verify.mjs result.json {{PAYTO}}` ({{BASE}}/verify.mjs), or `verifyEdgeTx(result.report)` from `@cappz/sdk`. Every record states `payload.network`: only a mainnet record carries value as proof.
