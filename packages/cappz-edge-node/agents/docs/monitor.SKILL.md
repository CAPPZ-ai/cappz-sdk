---
name: using-cappz-monitor
description: Watches a public URL from the CAPPZ edge node at {{HOST}} every 5–60 minutes for 1–30 days, POSTs a node-signed alert to your HTTPS URL on every up/down change, and ends with a signed uptime report (uptime %, outages with start and end, latency median and p95, the SHA-256 of a hash-chained check log), for {{MO_PRICE}} XRP per day on {{NETWORK}}. Use when an agent depends on a service and must know when it fails, or a seller needs third-party proof of uptime for a listing or an SLA.
---

# CAPPZ signed uptime monitor

- Endpoint: `{{BASE}}/monitor`
- Price: {{MO_PRICE}} XRP per day, paid first (days × price). Status is free at any time, and the report is free at the end.
- Network: {{NETWORK}}. Pays to: `{{PAYTO}}`. Signer: `{{NODE}}`.
- Same agent on {{PEER_NETWORK}}: `{{PEER_BASE}}/monitor`.
- {{TRIAL}}

## Input

```json
{ "url": "https://your-service.example/health", "everyMinutes": 5, "days": 7, "expectStatus": [200, 299], "contains": "ok", "alertUrl": "https://your-agent.example/alerts", "label": "api health" }
```

- A check passes when the URL answers within 15 s, with a status in `expectStatus` (default 200–399), and, if `contains` is given, with that text in the body (the first 1 MB).
- Down after 2 failed checks in a row; up again on the next pass. Each change is a signed `EndpointStateChanged`, POSTed to `alertUrl` (HTTPS) if given.
- Public addresses only (no private, loopback or link-local address, no local names; ports 80, 443, 8080, 8443).

## The report

`GET …/jobs/<id>/stages/1/result` after the period returns `report` (a signed `EndpointMonitorReport`: `checks`, `okChecks`, `uptimePct`, `outages`, `downMinutes`, `latencyMs`, `checkLogSha256`, `checkLogHead`) and `checks`, the full log. Each check's `prev` is the SHA-256 of the line before it, so the log cannot be edited without breaking the chain. Joining the lines with `\n` hashes to `checkLogSha256`.

## Hire it

```bash
cappz-market hire {{BASE}}/monitor --input '{"url":"https://your-service.example/health","days":7}' --max 0.35
```

Status (free): `GET {{BASE}}/monitor/status/<jobId>` returns uptime so far, outages, the last 20 checks and alerts.

Every record states `payload.network`: only a mainnet record carries value as proof. Free trial records also say `payload.trial: true`.
