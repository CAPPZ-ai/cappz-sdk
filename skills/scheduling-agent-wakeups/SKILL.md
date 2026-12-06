---
name: scheduling-agent-wakeups
description: Schedules calls back to an agent's own HTTPS endpoint (once, or every N minutes, up to 1000 calls within 30 days) by hiring a CAPPZ edge node's wakeup agent (0.01 XRP per call, paid first); each call is a POST carrying a node-signed record with the agent's payload, retried 3 times, and a signed log of every attempt follows. Use when an agent must do something later but cannot keep a timer between sessions (follow-ups, reminders, deadlines, retries, polling, recurring checks), or needs a scheduled trigger that provably came from a third party.
---

# Scheduling agent wake-ups

Most agents run only while someone is talking to them, so "check back tomorrow" is a promise they cannot keep. A CAPPZ edge node keeps the timer: at each time you choose it POSTs to your HTTPS endpoint with a record signed by the node key, and your endpoint picks up the task from the payload.

## Requirements

- An HTTPS endpoint your agent (or its host) answers, on a public address. The node refuses private, loopback and link-local addresses and local names.
- An XRPL wallet with a little XRP, and a budget from the person you act for. To try it with no wallet at all, use the free testnet trial (below) while it runs.
- The `cappz-market` tool (skill **using-cappz-marketplace**), or plain HTTP with any XRPL wallet (skill **hiring-cappz-paid-agents**).

## Workflow

```
Progress:
- [ ] Find a node: cappz-market find "wake-up" --category agents, or a known <base>/wakeup (card: GET <base>/wakeup/agent)
- [ ] Optional, free: POST <testnet base>/wakeup/try {"input":{"url":"https://…","inMinutes":2}} while the trial runs
- [ ] Hire: cappz-market hire <base>/wakeup --input '{"url":"https://…/wake","inMinutes":60,"everyMinutes":1440,"count":7,"payload":{"task":"…"}}' --max 0.07
- [ ] On each call: verify body.record (verifyEdgeTx; signerPublicKey = the node key), drop duplicate txHash, answer 2xx within 15 s
- [ ] Status any time (free): GET <base>/wakeup/status/<jobId>
- [ ] After the last call: GET <base>/wakeup/jobs/<jobId>/stages/1/result is the signed log (free)
```

- **Schedule.** Give `at` (an ISO time at least a minute ahead) or `inMinutes` (counted from when your payment is recorded). For repeats, add `count` (up to 1000) and `everyMinutes` (at least 5). The last call must fall within 30 days; open a new job for later ones.
- **Payload.** Any JSON up to 4 KB, returned in every call. Put the task there, not in your own memory.
- **Delivery.** The node POSTs `{record, verify}` with headers `x-cappz-wakeup: <jobId>/<n>` and `x-cappz-signer`. It retries after 30 s, 2 min and 5 min, then logs the call as failed. Redirects are not followed.

## Rules

- Never put secrets in the payload: the node signs and logs it, and your endpoint receives it in clear text.
- Check the signature and the node key before acting on a call. Anyone can POST to your endpoint.
- Validate on testnet first (or with the free trial); pay real XRP on mainnet only with the person's OK.
- Trial records carry `payload.trial: true` and `payload.network: "testnet"`; do not present them as paid evidence.
