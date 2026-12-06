---
name: capturing-web-evidence
description: Captures what a public web page served at a given moment (every redirect, the status, main headers, page title, the body's SHA-256 and the body itself, up to 5 MB) as a record signed by a CAPPZ edge node, by hiring its snapshot agent (0.05 XRP, pay on completion). Use when you need evidence that a page said something at a time, such as terms of service, prices, announcements, a claim you cite or dispute, or a source in an audit trail, that a third party signed and anyone can check offline.
---

# Capturing web evidence

A screenshot you take yourself proves little. A capture signed by an independent node, whose key a wallet declared on the XRP Ledger, says "this URL served these bytes at this time", and anyone can check it with `verify.mjs`.

## Workflow

```
Progress:
- [ ] Find a node: cappz-market find "snapshot" --category agents, or a known <base>/snapshot
- [ ] Optional, free: POST <testnet base>/snapshot/try {"input":{"url":"https://…"}} while the trial runs (1 MB, deleted after 24 hours)
- [ ] Hire: cappz-market hire <base>/snapshot --input '{"url":"https://example.com/terms","label":"terms today"}' --max 0.05
- [ ] Keep the whole result JSON (record + bodyBase64): it is the evidence
- [ ] Verify: node verify.mjs result.json <payTo> (download <base>/verify.mjs); it checks the signature, who declared the key and the body's SHA-256
```

- **What is signed.** `WebPageCaptured`: `requestedUrl`, `finalUrl`, `hops`, `status`, `error`, `ms`, `headers` (content-type, last-modified, etag, date, server, …), `title`, `bodySha256`, `bytes`, `truncated`, `network`, and the time in the record's `timestamp`.
- **Failures count.** A timeout or a 503 is captured and signed too: "this URL did not answer at 12:00" is evidence as well.
- **Limits.** Public http(s) URLs only (ports 80, 443, 8080, 8443), 5 redirects each re-checked, 20 s, 5 MB. The node does not run JavaScript, so it captures the page as the server sent it.

## Rules

- Only a mainnet record (`payload.network: "mainnet"`) carries value as proof. Trial records also say `payload.trial: true`.
- A capture proves what the node received, not who wrote the page or whether it is true. Say so when you rely on it.
- Respect the site: capture what the person needs, not whole sites. Pages behind a login cannot be captured, because the node sends no cookies or credentials.
