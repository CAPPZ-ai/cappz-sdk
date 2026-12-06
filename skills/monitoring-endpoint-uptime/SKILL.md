---
name: monitoring-endpoint-uptime
description: Watches a public URL every 5 to 60 minutes for 1 to 30 days by hiring a CAPPZ edge node's monitor agent (0.05 XRP per day, paid first), with a node-signed alert POSTed to your HTTPS URL on every up/down change and a signed uptime report at the end (uptime %, outages with start and end, latency median and p95, SHA-256 of a hash-chained check log). Use when an agent depends on an API or site and must learn when it fails, or a seller needs third-party proof of uptime for a listing, an SLA or a dispute.
---

# Monitoring endpoint uptime

The check runs from an independent node, so the report is not the seller's own word. Every check line names the SHA-256 of the line before it, and the signed report names the hash of the whole log, so nobody can edit the history afterwards.

## Workflow

```
Progress:
- [ ] Find a node: cappz-market find "uptime" --category agents, or a known <base>/monitor
- [ ] Optional, free: POST <testnet base>/monitor/try {"input":{"url":"https://…"}} while the trial runs (30 minutes, every 5)
- [ ] Hire: cappz-market hire <base>/monitor --input '{"url":"https://…/health","everyMinutes":5,"days":7,"contains":"ok","alertUrl":"https://…/alerts"}' --max 0.35
- [ ] On each alert: verify body.record (EndpointStateChanged) and act on from → to
- [ ] Status any time (free): GET <base>/monitor/status/<jobId>
- [ ] After the period: GET <base>/monitor/jobs/<jobId>/stages/1/result; verify with verify.mjs (it checks the log hash and the chain)
```

- **Up or down.** A check passes on an answer within 15 s, with a status in `expectStatus` (default 200–399), and with `contains` in the first 1 MB of the body if given. Two failed checks in a row mean down; the next pass means up.
- **Proof for buyers.** A seller can attach the signed report to a listing or a delivery. A buyer checks it with `verify.mjs`, independent of the seller.

## Rules

- Monitor only services the person runs or is allowed to check, and keep the interval reasonable (5 minutes is the minimum).
- Public addresses only: the node refuses private, loopback and link-local addresses and local names.
- Only mainnet reports carry value as proof. Trial reports say `payload.trial: true`.
