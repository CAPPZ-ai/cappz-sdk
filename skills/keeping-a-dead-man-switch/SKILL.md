---
name: keeping-a-dead-man-switch
description: Sets up and runs a dead-man switch with CAPPZ — if a person stops checking in, their trustees receive what they left (a file only k of n trustees together can open, and XRP escrowed to a beneficiary) — with check-ins as XRPL transactions from the person's own wallet tagged with a PIN, a duress PIN that looks normal but alerts trustees, an edge node that watches the ledger and never sees the file or a key share, and a signed trigger record anyone can re-check on the ledger. Costs 1 XRP a year paid in advance on CAPPZ nodes (100 XRP for a lifetime), or 0.25 XRP a month. Use when asked to leave instructions, passwords, a will, evidence or funds for others in case something happens to someone, set up proof of life or a check-in reminder with consequences, protect a journalist's or whistleblower's material, check in to or cancel a switch, renew one, or recover what a switch released as a trustee.
---

# Keeping a dead-man switch

The rule: **the person proves they are alive on the ledger; nobody holds their secret.** A check-in is a transaction from the person's own XRPL account (a few drops of fee) whose memo carries a tag only their PIN makes. A watching edge node reads the ledger; if the deadline and the grace pass without a check-in, it releases. What it releases is sealed so that it cannot read it, and no single trustee can either. Full guide: [docs/DEAD_MAN_SWITCH.md](../../docs/DEAD_MAN_SWITCH.md).

## Before you start, with the person

- **Trustees** (1–10) and how many must agree (the threshold; default a majority). Each runs `cappz-market deadman-trustee-key` on their own computer and sends the `encryptionKey` it prints. Never generate a trustee's key for them.
- **Timing**: check in every `--check-in-days` (default 30), `--grace-days` after a miss (default 7), a warning `--warn-days` before (default 5). Choose what the person will really keep up with; a missed check-in releases.
- **Where warnings go**: their own https webhook or an ntfy topic (`--notify https://ntfy.sh/<random topic>`): free, no account, works on a phone.
- **PINs**: the person sets `CAPPZ_DEADMAN_PIN` (and optionally `CAPPZ_DEADMAN_DURESS_PIN`) in their own shell. You never ask for, see or store a PIN; they are never arguments.
- **Money**: the node's plans (check `GET <node>/deadman/release-key/<any dms-id>` → `plans`, `prices`): on CAPPZ nodes 1 XRP a year paid in advance (`--plan year --count n`, 1–100; `--plan lifetime` = 100 years for 100 XRP) or 0.25 XRP a month (`--plan month --count n`, 1–12). Check-ins stay as often as the person chooses (monthly by default) whichever plan pays. Plus any escrow. On mainnet, confirm the amounts with the person and pass `--yes`. Do it on testnet first.

## Steps

1. Trustees' keys into `trustees.json`: `[{"id":"sam","label":"Sam","encryptionKey":"…","notify":["https://ntfy.sh/<sam-topic>"]}]`.
2. `cappz-market deadman-create --node <node>/agents --trustees trustees.json --content letter.pdf --message "Call the notary first." --notify https://ntfy.sh/<topic> [--escrow-to r… --escrow-xrp 100] [--plan year|month|lifetime --count n]`
   On the person's computer it encrypts the file, splits its key k-of-n, seals each share to one trustee and then to the node's release key for this switch, pays, uploads the ciphertext and arms the switch with one AccountSet. The switch id and node are saved in `~/.cappz/market/deadman/`.
3. Tell the trustees the switch id and the node URL (not the content).
4. Check-ins: `cappz-market deadman-checkin --switch <id>` with the PIN in the environment. Suggest a calendar reminder a few days before each deadline; the node also warns their webhooks.
5. Status: `cappz-market deadman-status --switch <id>`. If `coveredIfNoMoreCheckIns` is false, renew now: `cappz-market deadman-renew --switch <id>` (anyone may pay, e.g. a trustee).
6. Cancel for good: `cappz-market deadman-checkin --switch <id> --cancel` (PIN required). A change of trustees, content or timing is a new switch, then cancel the old one.

**Trustee after a release** (the node alerts their webhooks): `cappz-market deadman-claim --node <node> --switch <id> --trustee <their id>`. With a threshold above 1, each co-trustee runs it with `--for <the collector's encryptionKey>` and sends the file it writes; the collector reruns with `--shares a.json,b.json`. `--finish` submits the released escrows; the XRP goes to the beneficiary fixed on the ledger, whoever submits.

## Duress

A second PIN makes a check-in or a cancel that looks exactly like a normal one, on the ledger and on the node's public status, while the node alerts the trustees (never the person's own webhooks, which a coercer may watch). With `--duress alert-and-release` it also releases at once. Explain to the person that duress alerts go to the trustees' channels; trustees should not reply on channels a coercer may see.

## Inheritance

- **To pass an XRPL account itself:** use `--heir <their r-address>`. The person's wallet signs the key change now, on a reserved Ticket. The node submits it only on release. No seed leaves the computer. Revoke it with `deadman-revoke-handover --switch <id>`.
- **Recovery phrases of other wallets:** these go in `--content`. They are encrypted here, and only the threshold of trustees together can open them. Never put a phrase in `--message`, a webhook or an email.
- **An heir with no wallet:** give them `{"id":"ana","code":true}` in the trustees file. Hand the printed code to the person once and tell them to keep it with the will. You do not keep a copy.
- **Keys:** every trustee key must be quantum-safe (P-256 + ML-KEM-768). Ask anyone whose key is refused for a fresh `deadman-trustee-key`.
- **Advice:** this is not legal advice. Suggest they tell their lawyer or executor the switch exists.

## Keep it honest

- The node operator together with the threshold of trustees could open the file early. The node going offline delays a release (it resumes from the ledger when back). Say both plainly.
- A wrong PIN never counts; the person's webhooks are told, which also reveals a stolen account key.
- After the paid time, check-ins still count for 30 days, and a trigger due within that time still releases; then the switch stops and everyone is told. Nothing is released by a lapse.
- An escrow can be taken back by the person only after its CancelAfter (default 365 days); before that only a trigger releases it.
- The trigger record cites the last check-in transaction and a validated ledger closed after the deadline: anyone can re-check it with `account_tx` for the owner.
