---
name: cappz-deadman-switch
description: Sets up, checks in to, and claims from a dead-man switch on this CAPPZ edge node ({{DM_PRICE}} XRP a year paid in advance, or {{DM_MONTH_PRICE}} XRP a month; {{NETWORK}}). Check-ins are XRPL transactions from the owner's own account tagged with a PIN; on a missed deadline plus grace the node releases trustee-sealed key shares (k of n) and escrow fulfillments. Use when someone wants their trustees to receive a file or funds if they stop checking in, or a trustee needs to recover what was released.
---

# Dead-man switch on {{BASE}}

**Owner (needs cappz-market and a funded wallet on {{NETWORK}}):**

1. Each trustee runs `cappz-market deadman-trustee-key` and sends you their `encryptionKey` (public).
2. Write `trustees.json`: `[{"id":"sam","label":"Sam","encryptionKey":"…","notify":["<Sam's webhook or ntfy topic URL>"]}]`.
3. `CAPPZ_DEADMAN_PIN=… [CAPPZ_DEADMAN_DURESS_PIN=…] cappz-market deadman-create --node {{BASE}} --trustees trustees.json --content letter.pdf --check-in-days 30 --grace-days 7 --notify <your webhook or ntfy topic URL> [--escrow-to r… --escrow-xrp 100]`
   The file is encrypted on your computer; its key is split so `threshold` trustees must combine shares; each share is sealed to one trustee, then to this node's per-switch release key. You pay {{DM_PRICE}} XRP a year in advance (`--plan year --count n`, up to 100; `--plan lifetime` is 100 years), or {{DM_MONTH_PRICE}} XRP a month (`--plan month --count n`, up to 12); check-ins stay as often as you chose (monthly by default); then one AccountSet from your wallet arms the switch.
4. Check in before each deadline: `CAPPZ_DEADMAN_PIN=… cappz-market deadman-checkin --switch <id>` (ledger fee only). A wrong PIN does not count and your webhooks are told. The duress PIN checks in the same way in public and alerts your trustees.
5. Renew before the paid time ends: `cappz-market deadman-renew --switch <id>`. Unpaid for 30 days after the paid time, the switch stops; a trigger due before then still releases.

**Trustee, after a release:** `cappz-market deadman-claim --node {{BASE}} --switch <id> --trustee <your id>`. If more than one share is needed, each co-trustee runs it with `--for <your encryptionKey>` and sends you the file; you rerun with `--shares f1.json,…`. `--finish` submits released escrows (the XRP goes to the beneficiary the owner fixed on the ledger).

**Free routes:** `GET {{BASE}}/deadman/release-key/<switchId>` (signed), `GET {{BASE}}/deadman/switches/<switchId>` (state, deadline, last check-in, paid until, signed records), `…/release` and `…/content` after the trigger.

**Trust:** the node opens only the outer layer; it never sees the file or a share. The node operator plus `threshold` trustees together could open it early. The trigger record cites a validated ledger closed after the deadline and the last check-in transaction: re-check it with `account_tx` for the owner.

**Inheritance:** `--heir <r-address>` adds a handover. The owner signs `SetRegularKey(heir)` on a reserved Ticket, the signed transaction is sealed to this node, and the node submits it only on release. After that, the heir's key controls the owner's account. The node checks daily that the handover can still apply. An heir without a wallet gets a printed inheritance code (`{"id":"ana","code":true}`) and claims with `--code`. Every key must be quantum-safe (P-256 + ML-KEM-768). Emails, if this node sends them, say only what happened and where to claim.
