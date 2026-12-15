# World-model spec, alignment and report formats

Library: `@cappz/sdk/worldmodel` (`src/lib/worldModel/`). All three are plain JSON. Hashes are SHA-256 over canonical JSON (keys sorted at every depth, no whitespace).

## Spec (`cappz-world-model/1`)

```json
{
  "format": "cappz-world-model/1",
  "id": "supplier/energy",
  "version": "1",
  "vocabularies": { "energy": "anchor/energy-offer@1" },
  "concepts": [{
    "id": "GenerationCapacity",
    "commitments": ["energy:offer/firm-capacity"],
    "fields": [
      { "id": "value", "type": "number", "unit": "MW", "commitments": ["energy:capacity/guaranteed"], "required": true },
      { "id": "interval", "type": "interval", "unit": "h", "commitments": ["energy:delivery/period"], "required": true },
      { "id": "node", "type": "string", "commitments": ["grid:node/id"], "required": true },
      { "id": "contract", "type": "enum", "values": ["Firm", "Interruptible"], "commitments": ["energy:obligation/kind"] }
    ]
  }],
  "relations": [{ "id": "deliversTo", "from": "GenerationCapacity", "to": "Node", "kind": "many-to-one" }],
  "constraints": [{ "id": "min", "concept": "GenerationCapacity", "field": "value", "op": ">=", "value": 1 }],
  "actions": [{ "id": "curtail", "concept": "GenerationCapacity", "commitments": ["energy:action/curtail"], "requires": ["min"] }]
}
```

- **Field types:** `number`, `string`, `boolean`, `time`, `interval`, `enum` (with `values`) and `ref` (with `ref`: a concept id).
- **Commitments** are ids of the form `<vocabulary>:<group>/<meaning>`.
  - Two ids in the same group that differ are a conflict: `energy:capacity/guaranteed` and `energy:capacity/max-available`.
  - `vocabularies` names where each prefix is defined: an anchor model id, an address or a hash.
- **Units:**
  - SI and common units (`W kW MW GW`, `J Wh kWh MWh`, `s min h d week`, `g kg t lb`, `m km mi ft`, `m2 ha acre`, `L m3 gal`, `%`, `bp`, `each`, `count`, `mol`, `A`, `K`).
  - One level of `/`, as in `USD/MWh`.
  - Currencies (three-letter codes, `XRP`, `RLUSD`, `CAPPZ`): each is its own dimension and never converts.
  - Any other unit matches only itself.
- `label` fields are display text. The check never reads them.

## Alignment (`cappz-world-model-alignment/1`)

```json
{
  "format": "cappz-world-model-alignment/1",
  "from": { "id": "supplier/energy", "version": "1", "sha256": "…" },
  "to": { "id": "buyer/procurement", "version": "3", "sha256": "…" },
  "concepts": [{ "from": "GenerationCapacity", "to": "AvailableSupply", "fields": [
    { "from": "value", "to": "quantity" },
    { "from": "contract", "to": "obligation", "values": { "Firm": "Unconditional", "Interruptible": "Conditional" } }
  ] }],
  "relations": [{ "from": "deliversTo", "to": "suppliedAt" }],
  "actions": [{ "from": "curtail", "to": "reduce" }]
}
```

`from` and `to` name exact spec versions. A spec with a different hash makes the check `not-evaluated` (`stale-reference`).

## Report (`cappz-world-model-check/1`)

| Field | Meaning |
|---|---|
| `verdict` | `equivalent`, `refines`, `partial`, `incompatible` or `not-evaluated` |
| `direction` | For `refines`: `forward` when the `from` spec is the more detailed one, `backward` when the `to` spec is |
| `because` | One sentence; for `partial` and `incompatible` it names the first blocker |
| `concepts[]` | Per mapped concept: `forward`/`backward` (`preserves`, `conditional` or `fails`); usable and lost fields; `factors` (target = source × factor) |
| `findings[]` | `kind`, `direction` (`forward`, `backward` or `both`), `at` (in the `from` spec's ids), `because` |
| `trust` | `{ level: "checked", signed: null, proved: null }` |
| `scopeNote` | Meaning only, not facts |

### Finding kinds

| Kind | Effect | What to do |
|---|---|---|
| `commitment-conflict` | fails | The same item means different things. Agree on terms, or leave it out of scope |
| `commitment-lost` | conditional | The receiver relies on a meaning the sender does not state. Ask the sender to state it |
| `meaning-unstated` | conditional | Neither side states the meaning. Add commitment ids |
| `unit-mismatch` | fails | The dimensions differ, e.g. power against energy |
| `type-mismatch` | fails | |
| `enum-incomplete` | conditional | Some values have no counterpart |
| `enum-not-injective` | conditional | Values merge, so the way back is ambiguous |
| `required-unmapped` | fails or conditional | The receiver requires a field that nothing (or only an optional field) provides |
| `constraint-unguaranteed` | conditional | No sender bound implies the receiver's bound. Check each value |
| `relation-weaker` | conditional | The sender's multiplicity is looser than the receiver's |
| `relation-unmapped` | lost or conditional | A relation is carried by one side only |
| `relation-inconsistent` | fails | The mapped ends of a relation, ref or action don't correspond |
| `action-unmapped` | lost | An action has no counterpart |
| `action-commitment-lost` | conditional | |
| `malformed`, `stale-reference`, `unknown-id` | not-evaluated | Fix the inputs |

### How the verdict is decided

- **`equivalent`:** everything in scope preserves its meaning in both directions, and nothing is lost on either side.
- **`refines` (forward):** everything preserves going forward, and nothing on the `to` side is left unmapped. Backward is the mirror case.
- **`partial`:** some field in some concept is usable in at least one direction.
- **`incompatible`:** nothing in scope is usable in either direction.
