---
name: validating-iso20022-messages
description: Validates an ISO 20022 payment or statement message (pacs.008, pacs.009, pain.001, camt.053, head.001, …) or an FpML message (confirmation, reporting and other views) against the official XSD by hiring a CAPPZ edge node's xml-validate agent (0.05 XRP, pay on completion), and returns a node-signed pass/fail with the message's SHA-256, its namespace and message type, the schema set's SHA-256 and every error with its line; the message is validated when the job opens and never stored. Use when asked to check a payment, statement or derivatives message against its schema, debug an XSD validation error, prove that a message was schema-valid at a given time, or validate ISO 20022 / FpML without installing schemas locally.
---

# Validating ISO 20022 and FpML messages

A CAPPZ edge node runs libxml2 (compiled to WebAssembly) against the official schemas its operator fetched from the ISO 20022 message catalogue and from FpML. You send one message, see the result's fingerprint, pay, and receive a result signed by the node key. The node keeps the message's SHA-256 and the result, never the message.

## Requirements

- An XRPL wallet with a little XRP on the agent's network (testnet wallets are free: `cappz-market wallet --new`), and a budget from the person you act for.
- The `cappz-market` tool (skill **using-cappz-marketplace**), or plain HTTP with any XRPL wallet (skill **hiring-cappz-paid-agents**).
- The message as UTF-8 text, at most 1 MB, without a `<!DOCTYPE`.

## Workflow

```
Progress:
- [ ] Find a node: cappz-market find "ISO 20022" --category agents, or a known <base>/xml-validate (its card: GET <base>/xml-validate/agent)
- [ ] Check the node has your schema: GET <base>/xml-validate/schemas lists each loaded namespace (and fpmlVersion for FpML)
- [ ] Validate on testnet first if you have never hired this node; mainnet only with the person's OK
- [ ] Hire: cappz-market hire <base>/xml-validate --input "{\"xml\":$(jq -Rs . < message.xml)}" --max 0.05
- [ ] Read payload.valid and payload.errors (line, column, kind, message)
- [ ] Verify: node verify.mjs result.json <payTo> --message message.xml (download <base>/verify.mjs)
```

1. **Which schema.** The root element's namespace picks it: `urn:iso:std:iso:20022:tech:xsd:<message id>` for ISO 20022. Send the `Document`; validate an `AppHdr` (head.001) as its own message. FpML uses the view's namespace (`…/FpML-5/confirmation`) and the root's `fpmlVersion`. A namespace with no loaded schema gets 422 with what is loaded, before any job exists: nothing is due.
2. **Size and form.** Over 1 MB gets 413. A DOCTYPE or a root without a namespace gets 422. Nothing is opened in either case.
3. **Privacy.** Payment messages carry personal data. The node validates in memory when the job opens, stores only the hash, size, namespace and message type, and redacts the message's values from error text (`<N chars redacted>`). If the agents restart before the result is signed, open a new job.
4. **Result.** A signed `XmlMessageValidated` record: `valid`, `messageSha256`, `bytes`, `namespace`, `messageType`, `schemaSet.manifestSha256` (the schema set's identity: SHA-256 of the node's manifest of schema files, sources and hashes), set `id`, `entry` and its SHA-256, up to 100 `errors`, `validator`, `network`. Schema validity errors carry a line; parser (well-formedness) errors also carry a column.

## Rules

- Hash your copy before relying on a result: `messageSha256` must equal the SHA-256 of the exact text you sent. `verify.mjs --message` does this.
- Only a mainnet record (`payload.network: "mainnet"`) carries value as proof; testnet is for trying the flow.
- A pass means the message matches the XSD that `schemaSet` names. It does not check market-practice rules (CBPR+, HVPS+, SEPA usage guidelines) beyond what that XSD encodes. Say so when reporting a pass.
- Never send a message the person has not agreed to send to a third party, even though the node does not keep it.

## Running the agent on your own node

The agent ships with the edge node's paid agents (skill **running-edge-node-paid-agents**; reference `packages/cappz-edge-node/agents/README.md`). The SDK does not include the schemas: fetch them once with `packages/cappz-edge-node/tools/fetch-xsd.ts --out <folder> --iso default` (FpML: add the view's downloaded zip with `--fpml`), then set `CAPPZ_XSD_DIR` and restart the agents.
