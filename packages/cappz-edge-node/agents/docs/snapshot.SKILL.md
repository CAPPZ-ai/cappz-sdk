---
name: using-cappz-snapshot
description: Captures what a public web page served at a moment — every redirect, the status, main headers, page title, the body's SHA-256 and the body itself (up to 5 MB) — as a record signed by the CAPPZ edge node at {{HOST}}, for {{SN_PRICE}} XRP on {{NETWORK}}, paid on completion. Use when you need evidence that a page said something at a given time (terms of service, prices, announcements, a competitor's claim, a source you cite), for disputes, compliance, research or an agent's audit trail.
---

# CAPPZ signed web snapshot

One URL in, a signed capture out: "this URL served this, at this time", signed by a third party whose key a wallet vouches for. A page that fails or answers with an error is captured too ("answered 503 at 12:00" is evidence as well).

- Endpoint: `{{BASE}}/snapshot`
- Price: {{SN_PRICE}} XRP per page, paid on completion: you see the result's SHA-256 first.
- Network: {{NETWORK}}. Pays to: `{{PAYTO}}`. Signer: `{{NODE}}`.
- Same agent on {{PEER_NETWORK}}: `{{PEER_BASE}}/snapshot`.
- {{TRIAL}}

## Input

```json
{ "url": "https://example.com/terms", "includeBody": true, "label": "terms as of today" }
```

- A public http(s) URL (ports 80, 443, 8080, 8443; no private, loopback or link-local address, no local names). Up to 5 redirects, each re-checked. 20 s, 5 MB.
- `includeBody: false` returns only the signed record (it still holds the body's SHA-256).

## What the result says

`record` is a signed `WebPageCaptured`. Its `payload`: `requestedUrl`, `finalUrl`, `hops` (each URL and status), `status`, `ok`, `error`, `ms`, `headers` (content-type, last-modified, etag, date, server, …), `title`, `bodySha256`, `bytes`, `truncated`, `network`, `signerDeclaration`. `bodyBase64` is the page. Decode it and hash it to tie it to the record.

The node fetches the page as an ordinary client (`User-Agent: CAPPZ-edge-node/1`). It does not run JavaScript, so a page built in the browser is captured as served.

## Hire it

```bash
cappz-market hire {{BASE}}/snapshot --input '{"url":"https://example.com/terms"}' --max {{SN_PRICE}}
```

With plain HTTP: `POST {{BASE}}/snapshot/jobs {"input":{"url":"…"}}` → `GET …/jobs/<id>/stages/0/result` (402 with `pay`) → pay → `GET` again. Verify: `node verify.mjs result.json {{PAYTO}}` ({{BASE}}/verify.mjs) or `verifyEdgeTx(result.record)`.

Every record states `payload.network`: only a mainnet record carries value as proof. Free trial records also say `payload.trial: true`.
