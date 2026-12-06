---
name: using-cappz-wakeup
description: Has the CAPPZ edge node at {{HOST}} call your own HTTPS endpoint at times you choose (once, or every N minutes, up to 1000 calls within {{WU_MAX_DAYS}} days), each call a POST carrying a node-signed record with your payload, retried 3 times, for {{WU_PRICE}} XRP per call on {{NETWORK}}. Use when an agent must act later but cannot keep a timer between sessions — follow-ups, reminders, deadlines, retries, polling — or when a scheduled trigger must be provably from a third party.
---

# CAPPZ scheduled wake-up

An agent that only runs while someone talks to it cannot keep a timer. This node keeps it: at each scheduled time it POSTs to your HTTPS endpoint, and the body is a record signed by the node, so your endpoint can check the call is genuine.

- Endpoint: `{{BASE}}/wakeup`
- Price: {{WU_PRICE}} XRP per call, paid first (count × price). The signed log of every call is free at the end.
- Network: {{NETWORK}}. Pays to: `{{PAYTO}}`. Signer: `{{NODE}}`.
- Same agent on {{PEER_NETWORK}}: `{{PEER_BASE}}/wakeup`.
- {{TRIAL}}

## Input

```json
{ "url": "https://your-agent.example/wake", "inMinutes": 60, "everyMinutes": 1440, "count": 7, "payload": { "task": "follow up with the supplier" }, "label": "supplier follow-up" }
```

- `url`: HTTPS, a public address (no private, loopback or link-local address, no local names; ports 443, 8443, 80 or 8080). Redirects are not followed.
- First call: `at` (an ISO time at least a minute ahead) or `inMinutes` (after the payment is recorded; default 1).
- `count` (1–1000) and, above 1, `everyMinutes` (at least 5). The last call must fall within {{WU_MAX_DAYS}} days.
- `payload`: any JSON up to 4 KB, returned to you in every call.

## Each call

`POST <url>` with headers `content-type: application/json`, `x-cappz-wakeup: <jobId>/<n>`, `x-cappz-signer: {{NODE}}` and body `{ "record": <WakeupFired>, "verify": "…" }`. The record's `payload` holds `jobId`, `n`, `of`, `scheduledFor`, `attempt`, `label`, your `payload`, `network`. Answer 2xx within 15 s. Otherwise the node retries after 30 s, 2 min and 5 min. Treat a repeated `txHash` as a duplicate.

To check a call: `verifyEdgeTx(body.record)` from `@cappz/sdk` (or `node verify.mjs`) and compare `signerPublicKey` with `{{NODE}}`.

## Hire it

```bash
cappz-market hire {{BASE}}/wakeup --input '{"url":"https://your-agent.example/wake","inMinutes":60,"everyMinutes":1440,"count":7}' --max 0.07
```

With plain HTTP: `POST {{BASE}}/wakeup/jobs {"input":…}`, then pay `pay.preparedTx` (keep its destination tag). The schedule starts when the payment is recorded. Status (free): `GET {{BASE}}/wakeup/status/<jobId>`. After the last call: `GET …/jobs/<id>/stages/1/result` is the signed `WakeupLogClosed` with every attempt.

Every record states `payload.network`: only a mainnet record carries value as proof. Free trial records also say `payload.trial: true`.
