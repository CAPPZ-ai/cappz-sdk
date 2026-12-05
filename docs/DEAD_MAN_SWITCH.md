# Dead-man switch

If a person stops checking in, their trustees receive what they left: a file that only `threshold` of them together can open, and XRP escrowed to a beneficiary. Nothing hosted runs it. The person checks in on the XRP Ledger from their own wallet, an edge node watches the ledger, and the node can never read what it releases.

Code: `@cappz/sdk/deadman` (`src/lib/deadman/`), the node agent `packages/cappz-edge-node/agents/deadmanServer.ts`, the `cappz-market deadman-*` commands. Skill: [keeping-a-dead-man-switch](../skills/keeping-a-dead-man-switch/SKILL.md).

## How it works

| Piece | Where | What it does |
|---|---|---|
| Arm, check in, cancel | The owner's XRPL account | An `AccountSet` with a `cappz/deadman` memo. Arm carries the policy hash. A check-in or cancel carries a nonce and an HMAC tag under a key derived from the owner's PIN (PBKDF2-SHA256, 310,000 rounds, salted with the switch id). The account signature authenticates the account; the tag authenticates the person. |
| Duress | Same transaction | A second PIN gives a tag the node recognises as duress. The transaction and the node's public status look like a normal check-in or cancel; the node alerts the trustees (never the owner's webhooks) and, with `alert-and-release`, releases at once. |
| Content | Owner's computer | Encrypted under a fresh AES-256-GCM key. The key is split k-of-n (Shamir over GF(256), `crypto.getRandomValues`). Each share is sealed to one trustee's encryption key (inner, post-quantum hybrid when theirs is), then to the node's release key for this switch (outer). |
| Release key | Node | Derived per switch from `CAPPZ_DEADMAN_SECRET` (HMAC → P-256 + ML-KEM-768); nothing per switch is stored. `GET /deadman/release-key/<id>` serves it, signed. |
| Watching | Node | Reads the owner's `account_tx` forward from a cursor and the latest validated ledger every `CAPPZ_DEADMAN_POLL_SECONDS` (default 300). All times are ledger close times. |
| Trigger | Node | When a validated ledger closes after the last check-in (or arm) + `checkInDays` + `graceDays`. The signed `DeadmanTriggered` record cites the last check-in transaction and that ledger (index, hash, close time). |
| Release | Node | Strips the outer layer only and publishes the inner boxes (`/release`), the ciphertext (`/content`) and each escrow fulfillment. Alerts the trustees' webhooks. |
| Recovery | Trustees' computers | Each opens their own share; co-trustees pass shares sealed to the collector; `threshold` shares give the key; the ciphertext is checked against the SHA-256 in the policy and opened. |
| Escrow | Ledger | `EscrowCreate` from the owner to a fixed beneficiary under a PREIMAGE-SHA-256 condition, with a `CancelAfter` (default 365 days). The preimage is sealed to the node; on trigger it is published and anyone may submit `EscrowFinish`. |

## States

`pending` (paid, not armed) → `armed` → `warning` (from `deadline − warnDays`) → `grace` (after the deadline) → `triggered`; or `cancelled` (PIN cancel); or `lapsed`.

Payment (16.8.0): a year paid in advance (`{"plan": "year", "count": 1–100}`; 100 years is the lifetime plan) or a month at a time (`{"plan": "month", "count": 1–12}`); the node sets each price (CAPPZ's node: 1 XRP a year, 0.25 XRP a month; `GET /deadman/release-key/<id>` lists `plans` and `prices`). Check-ins stay as often as the policy says, monthly by default, whichever plan pays. The older `{"periods": n}` input still means months. Anyone may renew. After the paid time, check-ins still count and a trigger due still releases for 30 more days; then the switch is `lapsed`: nothing is released and owner and trustees are told. A policy is refused when `checkInDays + graceDays` does not fit the paid time plus those 30 days, so every switch can trigger at least once.

## Alerts (to the webhooks in the policy; ntfy.sh topics get plain text)

| Event | Owner | Trustees |
|---|---|---|
| Check-in with a wrong PIN | yes | — |
| Warning, grace | yes | — |
| Paid time ending / not covered | yes | — |
| Duress | **never** | yes |
| Triggered and released | yes | yes, with the owner's note |
| Cancelled | — | yes |
| Lapsed | yes | yes |

## Inheritance: an account passes to an heir, without handing over a seed

`--heir r…` (CLI) or the heir field (web, passkey wallet) does this:

1. Your wallet reserves a Ticket on your account. This is one TicketCreate transaction, and it locks a 0.2 XRP owner reserve.
2. Your wallet signs, without submitting, `SetRegularKey(heir)` on that Ticket. The transaction has a fixed fee and no `LastLedgerSequence`, so it stays valid until the Ticket is used.
3. The signed blob is sealed to the node's release key, and the policy keeps only its SHA-256.
4. On release, the node submits the blob. From then on the heir's own key signs for your account: XRP, tokens, NFTs, escrows, everything in it. The trigger record cites the submission. The release publishes the blob, so anyone can submit it again if the node's attempt failed.
5. To revoke, use the Ticket for a no-op (`deadman-revoke-handover`). After that the blob can never apply.
6. The node checks once a day that the handover would still work. It warns you if the Ticket is gone, the master key that signed it was disabled, or the regular key changed. Re-sign after any of these.

Crossmark submits as it signs, so it is refused here: it would hand the account over at once.

For other wallets (hardware wallets, exchange accounts, other chains), put their recovery phrases or instructions in the switch's file. The file is encrypted on your device, and only `threshold` trustees together can open it.

**Heirs without a wallet** get an inheritance code: 32 characters (160 bits), printed once, never stored or sent. Their share is sealed to a quantum-safe key derived from the code, the switch id and their trustee name. Put the code in the will, or keep it sealed with your papers. After a release they open their share on the trustee page, or with `deadman-claim --code` / `CAPPZ_DEADMAN_HEIR_CODE`. Anyone holding a code can open that share after a release, so treat it like a key. It opens nothing before then.

**Email.** The owner's and trustees' email addresses are sealed to the node. On a node with email set up, alerts are emailed as well as posted to webhooks. An email says what happened and links the claim page. It never carries a seed, a share, a key or the file. Email is not end-to-end private, so the secret itself always stays encrypted until the trustee opens it on their own device.

This is not legal advice. Control of an account passes on the ledger, but tax, estate debts and the law of the place still apply to what the heir receives.

## Quantum safety

- **Seals.** Every seal (shares, PIN verifiers, escrow preimages, handovers, emails, share files for co-trustees) is hybrid P-256 + ML-KEM-768. A trustee key, node release key or co-trustee key without the ML-KEM half is refused, both when building and in `policyProblem`.
- **Content.** The content is AES-256-GCM.
- **Key splitting.** Shamir over GF(256) is information-theoretic.
- **Tags.** Check-in tags are HMAC-SHA256 under a PBKDF2 PIN key.
- **What hides nothing.** XRPL and node signatures (secp256k1 / Ed25519) authenticate, but they hide nothing. A future quantum forger of your account key could check in for you, which delays a release. It could not open anything.
- **Wallet keys on a device.** A web wallet's key is hybrid once that device holds its recovery phrase's pqSeed: sign in once with the phrase. Otherwise the trustee page asks for that.

## What it protects against, and what it does not

- A stolen account seed alone cannot check in or cancel (no PIN tag), and the owner is told of the attempt.
- The node never holds a readable share, the content or a PIN. A node operator acting alone can release early only shares that are still sealed to the trustees.
- **Remaining trust:** the node operator plus `threshold` trustees together could open the content early; a node offline delays a release (it catches up from the ledger); lost `CAPPZ_DEADMAN_SECRET` means no release for any switch on that node. Operators back it up with `node.env`.
- Public: the owner's check-in transactions are on the ledger (their account, a memo, a time). The status page shows deadline and last check-in, never duress.

## Running it on a node

Set `CAPPZ_DEADMAN_SECRET` (32+ random characters) in `node.env`, optionally `CAPPZ_DEADMAN_PRICE_YEAR_XRP` (default 1) and `CAPPZ_DEADMAN_PRICE_MONTH_XRP` (default 0.25; `CAPPZ_DEADMAN_PRICE_XRP` is no longer read), `CAPPZ_DEADMAN_POLL_SECONDS`, `CAPPZ_DEADMAN_MAX_CONTENT_KB` (default 4096), and restart the agents. Data: `<CAPPZ_AGENT_DATA>/deadman/`. Test: `deno test --config deno.json --allow-read --allow-write --allow-env packages/cappz-edge-node/agents/deadman_server_test.ts`; rules: `npx vitest run src/test/deadman-switch.test.ts`.

## Replaces

The CAPPZ app's earlier dead-man switch ran as hosted functions (`dms-api`, `dms-heartbeat-monitor`, `dms-trigger-executor`, `dms-oracle-webhook`, `dms-duress-alert`) over hosted tables. It accepted unauthenticated check-ins, stored key shares in the clear, never kept a recoverable key, and never sent its duress alert. This design has no hosted part.
