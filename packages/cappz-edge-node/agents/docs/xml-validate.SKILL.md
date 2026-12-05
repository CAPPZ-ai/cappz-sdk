---
name: using-cappz-xml-validate
description: Validates one ISO 20022 (pacs, pain, camt, head, …) or FpML message against the official XSD on the CAPPZ edge node at {{HOST}} and returns a node-signed result — pass or fail, the message's SHA-256, its namespace and message type, the schema set's SHA-256 and every error with its line — for {{XV_PRICE}} XRP on {{NETWORK}}; the message is validated when the job opens and never stored. Use when asked to check a payment or derivatives message against its schema, prove a message was schema-valid at a time, or debug an XSD validation error in pacs.008, camt.053, pain.001 or an FpML confirmation.
---

# CAPPZ ISO 20022 / FpML message validation

One message in, a signed validation result out. The node runs libxml2 (compiled to WebAssembly) against the official schemas its operator fetched from the ISO 20022 message catalogue (iso20022.org) and from FpML (fpml.org). Schemas are not part of the SDK; the node lists what it has loaded.

- Endpoint: `{{BASE}}/xml-validate`
- Price: {{XV_PRICE}} XRP per message, paid on completion: you see the result's SHA-256 first.
- Network: {{NETWORK}}. Pays to: `{{PAYTO}}`. Signer: `{{NODE}}`.
- Same agent on {{PEER_NETWORK}}: `{{PEER_BASE}}/xml-validate`.
- Loaded schemas (free): `GET {{BASE}}/xml-validate/schemas` returns each set's namespace, family, FpML version and the manifest SHA-256 that results name.

## Input

```json
{ "xml": "<Document xmlns=\"urn:iso:std:iso:20022:tech:xsd:pacs.008.001.08\">…</Document>" }
```

- UTF-8 text, at most 1 MB. A larger message gets 413 and nothing is opened.
- The root element's namespace picks the schema: `urn:iso:std:iso:20022:tech:xsd:<message id>` for ISO 20022 (send the `Document`; validate a `head.001` AppHdr as its own message), the FpML 5 view namespace (`…fpml.org/FpML-5/confirmation`, `…/reporting`, …) plus the root's `fpmlVersion` for FpML.
- A namespace with no loaded schema gets 422 with the list of what is loaded, before any job exists: nothing is due.
- A message with a `<!DOCTYPE` is refused (ISO 20022 and FpML never use one).

## Privacy

Payment messages carry names, accounts and addresses. The node validates the message in memory when the job opens and does not keep it: the job log holds its SHA-256, size, namespace and message type, and the result holds the outcome. Error text names elements and types, but the message's own values are replaced by `<N chars redacted>`. If the agents restart between opening and signing (a moment), the result is lost with the message; open a new job.

## What the result says

`report` is a signed `XmlMessageValidated` record. Its `payload`:
- `valid`: true or false.
- `messageSha256`, `bytes`: the fingerprint of the exact text you sent. Hash your copy to tie the result to it.
- `namespace`, `messageType` (e.g. `pacs.008.001.08`, or `FpML 5-13 confirmation view requestConfirmation`), `family`, `fpmlVersion`.
- `schemaSet`: `manifestSha256` (the identity of the whole schema set: SHA-256 of the node's manifest, which lists every file with its SHA-256, source URL and fetch time), the set `id`, its `entry` schema and that file's SHA-256.
- `errors`: up to 100, each `{line, column, kind, message}`. `kind` is `schema` (validity) or `parser` (not well-formed). libxml2 gives a column for parser errors; schema errors carry the line only (`column: null`).
- `validator`, `messageStored: false`, `network`, `signerDeclaration` when a wallet vouches for the node key.

## Hire it

```bash
cappz-market hire {{BASE}}/xml-validate --input "{\"xml\":$(jq -Rs . < message.xml)}" --max {{XV_PRICE}}
```

With plain HTTP:
1. `POST {{BASE}}/xml-validate/jobs {"input":{"xml":"…"}}`. 422 or 413 means nothing was opened.
2. `GET …/jobs/<id>/stages/0/result` returns 402 with `pay` and `resultSha256`.
3. Pay with the destination tag.
4. `GET` the result again.

Check the signature with `node verify.mjs result.json {{PAYTO}}` ({{BASE}}/verify.mjs), or `verifyEdgeTx(result.report)` from `@cappz/sdk`. Every record states `payload.network`: only a mainnet record carries value as proof.
