# Paid agents for an edge node

Pay-per-job agents an edge node can sell on the CAPPZ Marketplace, built on the SDK's paid-agent kit (`@cappz/sdk/paidAgent`). Buyers pay in XRP on the XRP Ledger. The node's Ed25519 key signs every result, and anyone can check it offline.

| Agent | What the buyer gets | Price (default) | Schedule |
|---|---|---|---|
| `timestamp` | A receipt saying the node saw a SHA-256 at a time. The file never leaves the buyer. | 0.05 XRP | On completion: the buyer sees the receipt's SHA-256, pays, then downloads it |
| `webhook` | A webhook URL for 30 days. Each POST becomes a signed record, and at the end a signed bundle of all records. | 2 XRP | 30% deposit opens the URL; 70% when the bundle is ready |
| `draw` (15.47.0) | A fair draw: winners picked from a list by the hash of an XRP Ledger ledger closed after the list was locked. Anyone can recompute them. | 0.1 XRP | Pay first (the whole price); the signed draw is free when ready |
| `vault-check` (15.49.0) | A signed report on a pooled XRPL account: whether a guard co-signer is load-bearing or a stolen key could move money alone; with a policy, the worst case; with the guard's approvals, every recent outflow matched. Read from the ledger, no key held. | 1 XRP | On completion |
| `xml-validate` (16.7.0) | One ISO 20022 or FpML message validated against the official XSD (libxml2 in WASM): signed pass/fail, message SHA-256, namespace and message type, schema set SHA-256, errors by line. The message is validated when the job opens and never stored. Needs schemas in `CAPPZ_XSD_DIR`. | 0.05 XRP | On completion |
| `align` (16.19.0) | Two agents' world-model specs and an alignment checked with the SDK's deterministic check: a signed report per concept and overall (equivalent, refines, partial, incompatible) by meaning ids and exact unit factors, with the SHA-256 of both specs, the alignment and the report. The specs are checked when the job opens and never stored. | 0.05 XRP | On completion |
| `prove` (16.21.0) | The same alignment proved in Lean against HoTTLean by a keyless prover service on a Linux host (`../prover/server.ts`): a signed proof record (proved or rejected, HoTTLean commit, library hashes, axioms per declaration) and the Lean file to re-check. Off unless `CAPPZ_PROVER_URL` and `CAPPZ_PROVER_TOKEN` are set. | 0.5 XRP | Before the work |
| `deadman` (16.7.0) | A dead-man switch: the owner checks in with XRPL transactions from their own account tagged with a PIN; on a missed deadline plus grace the node publishes trustee-sealed key shares (k of n) and escrow fulfillments, with a signed trigger record citing the ledger. A duress PIN alerts trustees. The node never sees the content or a share. Needs `CAPPZ_DEADMAN_SECRET`. Guide: [docs/DEAD_MAN_SWITCH.md](../../../docs/DEAD_MAN_SWITCH.md). | 1 XRP per 30 days | Pay first, 1–12 periods; the period report is free |
| `wakeup` (16.9.0) | Calls the buyer's HTTPS endpoint at chosen times (once, or every N ≥ 5 minutes, up to 1000 calls within 30 days), each POST carrying a node-signed `WakeupFired` with the buyer's payload; 3 retries; a signed log of every attempt. | 0.01 XRP per call | Pay first (calls × price); the log is a free completion |
| `snapshot` (16.9.0) | What a public URL served at a moment: redirects, status, main headers, title, body SHA-256 and the body (≤ 5 MB), signed (`WebPageCaptured`). Failures are captured too. | 0.05 XRP | On completion |
| `monitor` (16.9.0) | Checks a public URL every 5–60 minutes for 1–30 days; signed `EndpointStateChanged` alerts to the buyer's HTTPS URL; a signed uptime report (uptime %, outages, latency, SHA-256 of the hash-chained check log). | 0.05 XRP per day | Pay first (days × price); the report is a free completion |
| `vault-guard` (15.49.0) | The node is the vault's guard co-signer for 30 days: co-signs only inside the owner's outflow policy, signs every decision, reconciles every 10 minutes and POSTs an alert on any outflow it did not approve, then a signed period report. Needs `CAPPZ_VAULT_GUARD_SECRET`. | 10 XRP per 30 days | Pay first, **from the vault**; the report is free |
| `outflow-guard` (16.10.0) | The node is the independent guard co-signer for a **group** of hot wallets on several chains (XRP Ledger signer list, EVM nested Safes, Bitcoin Taproot, Solana SPL token multisig, Cardano native script or Plutus validator) under one owner-signed policy: per-chain destinations and caps plus one combined budget across chains, the next nonce / unspent inputs only, never a delegation (EIP-7702), durable nonce or change of control. Every leg read every block; signed alerts (`OutflowUnapproved`, `OutflowGovernanceChange`, `OutflowDelegationDetected`, `OutflowWatchGap`); on the owners' triggers it pauses and calls their webhook. Needs `CAPPZ_OUTFLOW_GUARD_SECRET` and `CAPPZ_LEDGER_RPC_<LEDGER>` per non-XRPL ledger. Guide: [docs/OUTFLOW_GUARD.md](../../../docs/OUTFLOW_GUARD.md). | 10 XRP per leg per 30 days | Pay first; the period report is free |
| `outflow-watch` (16.10.0) | Read-only per-block watch of accounts the node does not guard: signed alerts for outflows outside a declared allowlist and caps (or not in the owner's signed feed), changes of control, delegations and gaps; a signed report. | 0.1 XRP per leg per day | Pay first (legs × days); the report is free |
| `delegation-exposure` (16.10.0) | A signed report on up to 20 EVM addresses: EIP-7702 delegations (known or unknown delegate), funds in EOAs where no guard can stand, ERC-20 and Permit2 allowances to unlisted spenders; incomplete reads are `unknown`. | 1 XRP | On completion |

Each agent speaks the paid-agent protocol that `cappz-market hire` uses (see [skills/hiring-cappz-paid-agents](../../../skills/hiring-cappz-paid-agents/SKILL.md)). The server also serves docs for both kinds of reader, filled with the instance's live price, network, payout address and signer:

| Path | For |
|---|---|
| `/agents/` | People: what each agent does, try-it forms (hash a file in the browser, pay from any XRPL wallet, download the receipt) and an in-browser verifier. Agents asking for JSON get the agent list with doc links. |
| `/agents/llms.txt` | Agents: one page with the fastest path |
| `/agents/<agent>/SKILL.md` | An Agent Skill per agent |
| `/agents/openapi.json` | OpenAPI 3.1 for every route |
| `/agents/verify.mjs` | Offline verifier: `node verify.mjs receipt.json <node key, or the declaring wallet's r-address>` (Node 20+ or Deno, no dependencies) |
| `/agents/key-declarations.json` | The wallet-signed declaration of the node key and any revocations (15.44.0) |
| `/agents/<agent>/agent` | Agent card (price, stages, payTo, network, signer) with a `docs` field linking the above |
| `/.well-known/agent-card.json` | 16.7.0: one signed A2A agent card for the instance: every agent with price, network, stages and docs, the peer instance (`CAPPZ_AGENT_PEER_BASE`) and who declared the node key. Signed by the node key (detached JWS, `verifyAgentCard` in `@cappz/sdk/marketplace` checks it); served unsigned, with header `x-cappz-card-signing: paused`, while signing is paused. The proxy must route this path (see Run). |

A browser opening an agent's URL, for example from its marketplace card, is redirected to that agent's try-it form.

## Wakeup, snapshot and monitor (16.9.0)

`wakeup.ts`, `snapshot.ts` and `monitor.ts` reach URLs the buyer chooses, so every request goes through `publicUrl.ts`: http(s) on ports 80, 443, 8080 or 8443 only, no credentials in the URL, no local names (localhost, *.local, *.lan, *.internal, *.home.arpa) and not this node's own host, and the name must resolve only to public unicast addresses (private, loopback, link-local, CGNAT, multicast, documentation and reserved ranges are refused, IPv4 and IPv6 including mapped, NAT64 and 6to4 forms). Redirects are followed by hand (at most 5) and each hop is checked again; wake-up calls and alerts follow none. Time and size are capped (snapshot 20 s and 5 MB, monitor checks 15 s and 1 MB).

### Firewall (do this once)

A name can resolve to a public address when checked and to a private one a moment later (DNS rebinding). The second wall is the host firewall: block the agents' outbound traffic to private ranges. On Windows, as administrator:

```powershell
$deno = (Get-Command deno).Source
New-NetFirewallRule -DisplayName "CAPPZ agents: no LAN" -Direction Outbound -Program $deno -Action Block -RemoteAddress 10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,169.254.0.0/16,100.64.0.0/10,fc00::/7,fe80::/10
```

The agents need no LAN access: they talk to the TLS proxy on 127.0.0.1 (not blocked) and to public XRPL servers.

### Free testnet trial

On the testnet instance only, `CAPPZ_TRIAL_UNTIL` (an ISO time) opens `POST /agents/<wakeup|snapshot|monitor>/try {"input":…}` with no wallet and no payment until then: one wake-up within 10 minutes, one page up to 1 MB, a 30-minute monitor every 5 minutes. Every trial record carries `trial: true` and `network: testnet`. Each caller (the last `X-Forwarded-For` hop, written by Caddy) gets `CAPPZ_TRIAL_PER_CALLER_PER_DAY` trials per agent (default 5), and the node `CAPPZ_TRIAL_PER_DAY` (default 300). Results are served at `GET /agents/<agent>/try/<trialId>` and deleted after 24 hours. When the date passes, `/try` answers 410 and the docs stop offering it. Mainnet never offers it.

Tests: `deno test --config deno.json --allow-read --allow-write --allow-env packages/cappz-edge-node/agents/watch_agents_test.ts` (fake resolver, network and clock).

## Fair draw (15.47.0)

Giveaways, raffles, audit samples, selection by lot: the organizer wants winners nobody can say were rigged.

1. The buyer opens a job with the list (`entries`, up to 10,000) or only its fingerprint (`entriesSha256` = SHA-256 of `JSON.stringify(entries)`, plus `count`, up to 1,000,000), `winners`, an optional `drawAt` (≤ `CAPPZ_DRAW_MAX_DAYS`) and `public`.
2. They pay the one stage. The node then signs `DrawCommitted`: fingerprint, count, winners, draw time (never sooner than `CAPPZ_DRAW_MIN_LEAD_SECONDS` after the commitment) and `afterLedger`, the latest validated ledger. The commitment is appended to `<data>/draw/commitments.jsonl`, served at `/agents/draw/log` and `/agents/draw/commitments/<jobId>`. Each names the one before it (`seq`, `previousCommitment`).
3. At the draw time the node finds the first validated ledger closed at or after it (binary search from `afterLedger`), seeds rule `cappz-draw/v1` with its hash, picks, and signs `DrawPerformed`. The result (stage 1, free) holds both records, the winners and the entries if sent. With `public: true` it is also served at `/agents/draw/draws/<jobId>`, a page that re-checks it in the browser.

Why nobody can steer it: the list is paid for and locked before the seed ledger exists. The seed depends only on the ledger hash and the list, so a second commitment of the same list draws the same winners. Another list costs another commitment, and every commitment is on the public log. A buyer who pays after the requested draw time gets the earliest allowed time instead; the commitment records both.

The rule is written out in `draw.ts` and in the served `draw/SKILL.md`. `verify.mjs` repeats it without dependencies: `node verify.mjs draw.json <payout r-address> [--entries list.txt]`. The draw's work waits for its time, so the server matches its payments itself (`watchLong`, as for the webhook) rather than through `tick()`.

## Vault check and vault guard (15.49.0)

Both agents use the SDK's Vault Guard (`src/lib/treasury/vaultGuard.ts`; guide `docs/VAULT_GUARD.md`); the agent code is in `vault.ts`.

- **Guard keys.** Each vault's guard key is derived as HMAC-SHA256(`CAPPZ_VAULT_GUARD_SECRET`, `cappz-vault-guard/v1|<network>|<vault>`), with the first 16 bytes used as Ed25519 entropy. The same vault always gets the same guard address, so renewals keep the signer list. Nothing per vault is stored. Rotating the receipt key (`CAPPZ_NODE_KEY`) never changes a guard. `GET /agents/vault-guard/guard/<vault>` returns the address (free).
- **Who may start or change a guard.** A period counts only when **the vault paid it**. A job with a policy different from the vault's current one counts only if its payment was signed **without** the guard: the master key before setup, or the recovery keys. Operators can renew the same policy through the guard but can never loosen it. Unauthorised jobs answer co-sign with 403. Tested on testnet: a loosened policy paid through the guard returns `policy-change-needs-recovery`, and a stranger's payment returns `not-from-vault`.
- **Co-signing.** `POST /agents/vault-guard/cosign/<jobId> {"tx": <autofilled for 2 signers>}`. The node reads the account's next sequence, the current ledger and its validated history since the first guard period, counts the window (validated outflows plus approvals not yet expired), and signs a `VaultCosignDecided` record either way. The approval is appended to `<data>/vault-guard/approvals-<vault>.jsonl` **before** the blob is returned. Requests are serialised, so two can't share one window.
- **Watching.** Every `CAPPZ_VAULT_RECONCILE_SECONDS` (default 600), each active, authorised period reconciles its vault. Each new unapproved outflow becomes a signed `VaultOutflowUnapproved` record in `alerts-<vault>.jsonl`, POSTed to the buyer's `alertUrl`.
- **End of period:** a signed `VaultGuardPeriodClosed` report (decisions, reconciliation, alerts, setup state, authorisation), free.
- **Back up** `CAPPZ_VAULT_GUARD_SECRET` with `node.env`, and `<data>/vault-guard/` with the jobs. A lost secret changes every guard address; customers then need their recovery keys.
- **Real testnet run:** `npx vite-node tools/vault-agents-testnet.ts` starts this server on 127.0.0.1:41470 with throwaway keys and runs every step above with real payments.

## Sealed store (16.5.0)

Storage a group of wallets shares and only its members can open (`sealed.ts` rules, `sealedServer.ts` I/O; SDK `@cappz/sdk/sealed`). Writers seal each object on their own machine; the node stores ciphertext only.

- **Boxes.** A job `{"gb", "writers", "label"?}` opens a box of whole gigabytes for `CAPPZ_SEALED_DAYS` (default 30) at `CAPPZ_SEALED_PRICE_XRP_PER_GB` × gb, paid up front (`priceFor`). `{"renews": "<boxId>", "gb"?}` pays the next period: it starts when the current one ends, or at payment if later. After the last period the box is read-only for `CAPPZ_SEALED_GRACE_DAYS` (default 7), then its bytes are deleted and `SealedBoxPurged` is signed; the records stay. A renewal paid after the grace never revives a box (refund it by hand). The free second stage is the signed period report.
- **Writes.** `POST /agents/sealed-store/boxes/<boxId>/objects`: sealed bytes as the body, the wallet-signed write record (base64url JSON) in `x-cappz-sealed-record`. The node checks signature, writer, clock (±10 min), size and SHA-256 while streaming, object size (`CAPPZ_SEALED_MAX_OBJECT_MB`, default 256), quota, and that the record names the object's current version (409 otherwise), then signs `SealedObjectStored`. `POST …/purges` frees a version (`SealedVersionPurged`). Reads (`GET …/boxes/<id>`, `GET …/blobs/<sha256>`) and the key directory (`POST /keys`, `POST /keys/revocations`, `GET /keys/<wallet>`) are free.
- **Drive and capacity.** `CAPPZ_SEALED_STORE_DIR` puts the store on any drive (a USB disk, e.g. `D:\cappz-sealed`), one subfolder per network; `run-agents.ps1` grants read and write there. If the drive is missing at start, the sealed store answers 503 and the other agents run. `CAPPZ_SEALED_MAX_GB` (default 50) caps what the instance sells at once: quotas of paid boxes that are active or in grace (16.5.1: unpaid openings reserve nothing, so nobody can block the node with free openings; two buyers paying for the last space at once may oversell it by one box, and each box still enforces its own quota). Keep the sum over instances under the drive's free space.
- **Tests:** rules in `src/test/edge-node-sealed.test.ts`; the routes end to end under Deno: `deno test --config deno.json --allow-read --allow-write --allow-env packages/cappz-edge-node/agents/sealed_server_test.ts`.

## World-model alignment check (16.19.0)

`align.ts` on `src/lib/worldModel` (the same check as `cappz-market align`; no disk, no network, no setting beyond its price).

- **Settings:** `CAPPZ_ALIGN_PRICE_XRP` (default 0.05).
- **Before any payment:** bodies over 512 KB (413); a malformed spec or alignment, an alignment naming another version of either spec, or a scope naming an unknown concept (422 with the free report saying why). Only a check that ran becomes a job.
- **Privacy:** the specs are checked in memory when the job opens and never kept. The job log holds each spec's id, version and SHA-256, the alignment's SHA-256, the scope and a random reference; the report waits in memory until the work signs it (a restart in between loses it: the buyer opens a new job). The signed report names concepts and fields, never values.
- **Result:** a signed `WorldModelAlignmentChecked` record at `<pow>/align/<alignmentSha256>`: `verdict`, `direction`, `from`, `to`, `alignmentSha256`, `scope`, the full `report`, `reportSha256` (canonical JSON, recomputable with `cappz-market align`), `trust` (`checked`, `signedBy`, `proved: null`), `checker`, `specsStored: false`. Not a proof: Lean proofs run on a Linux host with HoTTLean (`tools/wm-prove.ts`), never on the node.
- **Tests:** `src/test/edge-node-align.test.ts` (routes, refusals before payment, what the job log keeps, the signed report equals a local check).

## World-model alignment proof (16.21.0)

`prove.ts` sells the proof level; Lean runs on a **prover service** (`../prover/server.ts`), because Lean has no Windows ARM64 build and a proof needs 4–21 GB.

- **Settings:** `CAPPZ_PROVER_URL` (the prover's HTTPS address) and `CAPPZ_PROVER_TOKEN` (its bearer token, at least 32 characters); without both the agent is off (503). `CAPPZ_PROVE_PRICE_XRP` (default 0.5).
- **Before any payment:** the deterministic check runs here; anything not provable (not equivalent or refines, `univalent` on a refinement, a concept over 15 fields) is 422, a prover that does not answer or has a full queue is 503. Nothing is due then.
- **Payment:** before the work starts (stage 0); the result is stage 1.
- **The prover holds no key.** The node checks that what comes back is about this job (spec and alignment SHA-256) and that the Lean file matches the record's hash, then signs `WorldModelAlignmentProved` at `<pow>/align/<alignmentSha256>/proof`: `state` (proved or rejected), the full proof record, `proofSha256`, `trust` (`checked`, `signedBy`, `proved`), `specsStored: false`. The result also carries the Lean file. No verdict (a timeout, a crash) is retried, never signed.
- **Privacy:** specs live in memory until the proof is sent, here and on the prover (which deletes the generated file when Lean ends). A node restart after payment loses them: the work fails asking for the same specs again at `POST /agents/prove/jobs/<id>/inputs`, accepted only when their SHA-256 match.
- **The prover service:** `CAPPZ_PROVER_TOKEN=… HOTTLEAN_DIR=… deno run --config deno.json --allow-net=127.0.0.1 --allow-env --allow-run=lake,git --allow-read --allow-write=<work dir> packages/cappz-edge-node/prover/main.ts`, on 127.0.0.1:8620. One proof at a time, a queue of 4; `GET /health` is public and names no job. A systemd user unit that starts it at boot: `../prover/cappz-prover.service`.
- **Reaching the prover.** On the same LAN, give the node `CAPPZ_PROVER_URL=http://<prover host>:8620` and forward that port to the service. A prover in WSL on Windows (as administrator on that machine): `netsh interface portproxy add v4tov4 listenaddress=<its LAN address> listenport=8620 connectaddress=127.0.0.1 connectport=8620` and an inbound rule allowing only the node's address (`New-NetFirewallRule -Direction Inbound -Protocol TCP -LocalPort 8620 -RemoteAddress <node address> -Action Allow`). The node's outbound "no LAN" rule (see Firewall) blocks it unless the prover's one address is left out of it, e.g. for 192.168.50.121: `Set-NetFirewallRule -DisplayName "CAPPZ agents: no LAN (TCP)" -RemoteAddress 10.0.0.0/8,172.16.0.0/12,192.168.0.0-192.168.50.120,192.168.50.122-192.168.255.255,169.254.0.0/16,100.64.0.0/10,fc00::/7,fe80::/10`. The agents that fetch buyers' URLs still refuse every private address in code. Over the LAN the specs and token travel as plain HTTP: keep the prover on a network you control, or publish it over HTTPS instead. When the node cannot reach the prover, `prove` answers 503 (nothing is opened) and its log says why.
- **Tests:** `src/test/edge-node-prove.test.ts`.

## ISO 20022 / FpML validation (16.7.0)

`xmlValidate.ts` on `src/lib/xml/xsdValidation.ts` (libxml2 compiled to WebAssembly: npm `xmllint-wasm`, MIT, runs in a worker thread under Deno and Node; no disk, no network).

- **Schemas are not shipped.** ISO 20022 and FpML redistribution terms are not the SDK's to decide, so each operator fetches them once: `deno run --config sdk-<commit>\deno.json --allow-net=www.iso20022.org --allow-read --allow-write sdk-<commit>\packages\cappz-edge-node\tools\fetch-xsd.ts --out <node folder>\xsd --iso default` downloads the common payments, statements and header messages from the ISO 20022 catalogue (or `--iso pacs.008.001.08,…`). FpML downloads need a free fpml.org login: download the view's XSD zip from the spec page and add it with `--fpml <zip> [--fpml-view confirmation]`. The tool writes `manifest.json` (file, SHA-256, source URL, fetch time); `--check` re-hashes everything.
- **Settings:** `CAPPZ_XSD_DIR=<node folder>\xsd` (both instances may share it; `run-agents.ps1` grants read there) and `CAPPZ_XML_VALIDATE_PRICE_XRP` (default 0.05). At start every file is checked against the manifest; a bad set is skipped (logged). No folder or no loadable set: the agent is off (503 with a clear message) and the others run.
- **Before any payment:** messages over 1 MB (413), with a DOCTYPE, without a namespace, or whose namespace (plus `fpmlVersion` for FpML) has no loaded set (422, listing `GET /agents/xml-validate/schemas`) open no job.
- **Privacy:** the message is validated in memory when the job opens and never kept. The job log holds its SHA-256, size, namespace and message type plus a random reference; the outcome waits in memory until the work signs it (at once; a restart in between loses it and the buyer opens a new job). Error text keeps element and type names; the message's values are redacted.
- **Result:** a signed `XmlMessageValidated` record: `valid`, `messageSha256`, `bytes`, `namespace`, `messageType`, `schemaSet.manifestSha256` (the schema set identity), set id, entry and its SHA-256, up to 100 errors `{line, column, kind, message}` (libxml2 gives columns for parser errors only), `validator`, `messageStored: false`. `verify.mjs result.json <payout> --message msg.xml` checks the signature and that your copy is the message validated.
- **Tests:** `src/test/xml-validate.test.ts` (rules under Node, a self-made schema) and `deno test --config deno.json --allow-read --allow-write --allow-env packages/cappz-edge-node/agents/xml_validate_test.ts` (routes).

## A wallet vouches for the signer, not the certificate (15.44.0)

The HTTPS certificate in front of the agents (Caddy with Let's Encrypt) is still needed. Browsers, XRPL wallets and `cappz-market hire` only accept a public-CA certificate for `https://`. But that certificate proves who controls the DNS name, not who signs the receipts. Without a declaration, a buyer learns the signing key from that page, so whoever takes over the name (a hijacked dynamic-DNS account, for example) could serve another key.

With a KeyZ declaration, the payout wallet itself vouches for the node key. There are two ways to sign it.

### On the ledger with Xaman (recommended, no seed anywhere)

The payout account signs one XRPL transaction in Xaman. The transaction is an `AccountSet` that changes nothing on the account; its memo names the node key. Fee: about 0.00001 XRP.

**One-time setup (about 3 minutes).** Xaman shows a sign request only when a registered app creates it:

1. Go to [apps.xumm.dev](https://apps.xumm.dev), sign in with Xaman, and create an app (any name, for example "my CAPPZ node").
2. Copy its API key and API secret into `<node folder>\agents\xaman.env`:
   ```
   CAPPZ_XAMAN_API_KEY=…
   CAPPZ_XAMAN_API_SECRET=…
   ```
   These can only *ask* you to sign. They cannot sign or move funds.
3. Copy `declare-node-key.ps1` into `<node folder>\agents\`, next to `run-agents.ps1`.

**Declare (now, and again before 90 days run out).** 16.16.0: every agent's `/health` shows the declaration and its `renewal` (`ok`, `renew-soon` within 21 days of expiry, `expired`, with a renew-by date), the node logs a reminder once a day inside that window, and `cappz-market reminders` collects it with your connector's key and your mandates (see below). Right-click `declare-node-key.ps1` > Run with PowerShell, or:

```powershell
powershell -ExecutionPolicy Bypass -File "<node folder>\agents\declare-node-key.ps1"
```

1. A QR code opens in the browser.
2. In Xaman, tap **Scan**, check the account is your payout address, and slide to accept.
3. The script waits for the ledger to validate the transaction (a few seconds), then writes `<node folder>\data\key-declarations.json`.
4. Restart the launchers (or reboot) the first time. After that, renewals are picked up within a minute.

| Option | Use |
|---|---|
| `-Check` | Show the state (no wallet needed) |
| `-Revoke` | Withdraw it with another Xaman approval. The agents stop signing within 5 minutes; verifiers see it at once |
| `-Network testnet` | Try it with test XRP first (in Xaman: Settings > Advanced > Developer mode) |
| `-Hash <tx>` | Register a declaration you signed and submitted another way |
| `-Json` | One JSON result line, for agents and scripts |

No Xaman app key? The script prints the transaction JSON for any wallet that can sign one, then waits for it on the ledger the same way.

The rules (`ledgerKeyz.ts`, repeated without dependencies in `docs/verify.mjs`):

- Records sign in `payload.signerDeclaration = "xrpl:<network>:<tx hash>"`.
- A declaration counts while it is validated with `tesSUCCESS`, its memo names the key and `signing`, the record falls inside its window (at most 90 days), and no later revocation memo from the same account exists.
- The ledger has already checked the account authorized it, so Ed25519 accounts, regular keys and multisign accounts all work.
- `verify.mjs` reads the transaction and the account's later history from public XRPL servers. With `--offline`, the signer stays unproven.

### Off the ledger with the seed

```powershell
# Once, and again before it expires (at most 90 days). The seed is typed at a hidden prompt, used in memory, never stored.
powershell -ExecutionPolicy Bypass -File "<node folder>\agents\declare-node-key.ps1" -Seed
# or directly:
deno run --config <sdk>\deno.json --allow-read --allow-write --allow-env <sdk>\packages\cappz-edge-node\tools\declare-node-key.ts `
  --env <node folder>\node.env --out <node folder>\data\key-declarations.json --purposes signing,hello --expect <payout r-address>
```

Use this when verification must work fully offline, or the node also needs a `hello` declaration (mesh peers and KeyZ Gate read only wallet-signed declarations). Running it on another machine and copying `key-declarations.json` over (it holds only public data) keeps the seed off the node.

### 15.47.0: nothing to copy

The agents read the payout account's ledger history themselves (`discoverLedgerAnchors`, hourly) and use any valid on-ledger declaration of their node key that they find there. After the Xaman approval, first time or renewal, there is no file to copy and no restart: a renewal is picked up within the hour, and the 14-day expiry warning in the log tells you when to renew. Settings: `CAPPZ_KEYZ_ACCOUNT` (default `CAPPZ_AGENT_PAYTO`), `CAPPZ_KEYZ_NETWORK` (default `mainnet`, also for the testnet instance), `CAPPZ_KEYZ_DISCOVER=0` to turn it off. Once the account has declared the key, signing pauses whenever no declaration is valid, as with a file. The script still writes `key-declarations.json`, which keeps working and is what `-Check` reads.

### Either way

- `run-agents.ps1` picks up `<node folder>\data\key-declarations.json` (`CAPPZ_NODE_KEY_DECLARATIONS`).
- From then on every record signs in `payload.signerDeclaration`. Results carry the declaration, and `verify.mjs <file> <r-address>` checks the wallet's secp256k1 signature offline.
- The agent card and `/agents/` show `declaredBy`.
- The same file is the node's own evidence for KeyZ Gate.
- `--check` prints the state.
- `--revoke` signs a revocation into `key-revocations.json`. Within a minute the agents stop signing, and receipts under that declaration then fail `verify.mjs --evidence`.
- Seed method only: the declaring account must be secp256k1 (most family seeds). Ed25519 XRPL accounts are refused. On the ledger, any account works.
- If the file is set but holds no valid declaration of this key, the agents refuse to start or to sign.


## Two networks: validate on testnet, earn on mainnet

Run one instance per network. Both use the same node key, so every signed record carries `payload.network`. A free testnet receipt never passes for a paid mainnet one; the verifiers show the network and flag test records. Each instance's docs link the other ("validate on testnet first").

List each agent on both marketplaces, pointing at its own instance:

```bash
cappz-market sell --category agents --kind service --unit job --price 0.05 --currency XRP --quantity 1000 --leadDays 0 \
  --endpoint https://node.example.com/testnet/agents/timestamp --title "…" --description "… guide: https://node.example.com/testnet/agents/#try-timestamp"
cappz-market sell --network mainnet …  --endpoint https://node.example.com/agents/timestamp …
```

## Run (Windows edge node)

Lay out the files in the node folder that already holds `run.ps1`, `node.env` and `sdk-<commit>\` (see the [edge node README](../README.md)):

```
<node folder>\agents\run-agents.ps1        copy of run-agents.ps1, $sdkCommit = the node's pin
<node folder>\agents\declare-node-key.ps1  copy of declare-node-key.ps1 (reads the pin from run-agents.ps1)
<node folder>\agents\xaman.env             optional: CAPPZ_XAMAN_API_KEY / CAPPZ_XAMAN_API_SECRET for Xaman sign requests
<node folder>\agents\agents.env            from agents.env.example (mainnet)
<node folder>\agents\agents-testnet.env    from agents-testnet.env.example
<node folder>\agents\data\                 jobs, results, logs (created on start)
```

1. Cache the server once: `deno cache --config sdk-<commit>\deno.json sdk-<commit>\packages\cappz-edge-node\agents\server.ts` (the launcher runs with `--cached-only`). 16.7.0: this also installs `xmllint-wasm` (and its `xmllint.wasm`) into `sdk-<commit>\node_modules`, which the agents read at run time.
2. Add two Startup shortcuts, one per instance:
   `powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "<node folder>\agents\run-agents.ps1"` and the same with `-EnvFile agents-testnet.env -Name testnet`.
3. Publish both through the node's TLS proxy. With Caddy:

```
handle /agents* {
	reverse_proxy 127.0.0.1:41460
}
handle /.well-known/agent-card.json {
	reverse_proxy 127.0.0.1:41460
}
handle_path /testnet/* {
	reverse_proxy 127.0.0.1:41461
}
```

`handle_path` strips `/testnet`, so the testnet instance sees `/agents/…` like the mainnet one. The `/.well-known/agent-card.json` line (16.7.0) serves the mainnet instance's signed A2A card at the site root; the testnet card is at `/testnet/.well-known/agent-card.json` through the existing `handle_path`.

Settings (env file): `CAPPZ_AGENT_PAYTO` (public payout address, required; it must be activated on that network), `CAPPZ_AGENT_NETWORK`, `CAPPZ_AGENT_PORT`, `CAPPZ_AGENT_PUBLIC_BASE`, `CAPPZ_AGENT_PEER_BASE`, `CAPPZ_AGENT_DATA` (required, one folder per network), `CAPPZ_TIMESTAMP_PRICE_XRP`, `CAPPZ_WEBHOOK_PRICE_XRP`, `CAPPZ_WEBHOOK_DAYS`, `CAPPZ_XSD_DIR`, `CAPPZ_XML_VALIDATE_PRICE_XRP`. Docs templates are re-read on every request, so wording changes need no restart. Settings changes need the launcher restarted.

## Renewal reminders (16.16.0)

KeyZ declarations last at most 90 days, and a mandate lapses on its date. Save your node's health URLs once, on your own computer:

```
npx -y @cappz/market reminders --add https://<your node>/agents/timestamp,https://<your node>
```

Then `npx -y @cappz/market reminders` lists, soonest first, the node key, the connector's attestation key and (when you are signed in) your mandates, each `ok`, `renew-soon` (inside 21 days), `expired` or `undeclared`, with the date to renew by and how. `due` counts what needs doing, so a scheduled task can run it weekly and tell you when it is above 0. It reads only and holds no key.

## The marketplace connector for anyone (16.14.0)

A node can also serve the CAPPZ Marketplace's keyless MCP connector, the same code as `https://check.cappz.ai/mcp`, so anyone can add `https://<your-host>/mcp` to claude.ai, ChatGPT or another chat app. It loads no session, wallet or key, and nothing it serves can sign, publish or move money: every action is a handoff link the person confirms on cappz.ai. It reads the public market from the marketplace's discovery document, once a minute at most.

1. Start it (Node.js 20 or newer): `npx -y @cappz/market@16.14.0 connector --port 8766` (listens on 127.0.0.1). For a Startup shortcut: `cmd.exe /c npx -y @cappz/market@16.14.0 connector --port 8766`.
2. Optional, to sign reputation attestations: set `CAPPZ_CONNECTOR_SIGNING_SEED` to 64 hex characters of a fresh Ed25519 seed (never a wallet seed; back it up). Its public key is shown at `GET /health`. Without it, `market_reputation` says this server signs none.
   16.15.0, to bind that key to your payout account: declare it on the ledger for purpose `attestation`, the same way as the node key (one AccountSet signed in Xaman; it changes nothing on the account):
   `deno run --config deno.json --allow-read --allow-write --allow-env --allow-net --allow-run packages/cappz-edge-node/tools/declare-node-key.ts --ledger --key <public key from /health> --purposes attestation --account <payout account> --out <node folder>/data/attestation-key.json --xaman-env <node folder>/xaman.env`
   Then set `CAPPZ_CONNECTOR_KEY_DECLARATION=xrpl:mainnet:<transaction hash>` and restart the connector: every attestation names the declaration, and `/health` shows it. Anyone checks one with `npx -y @cappz/market verify-reputation @attestation.json --account <payout account>`. A declaration lasts at most 90 days: renew it before it expires, as for the node key.
3. Publish it with Caddy:

```
handle /mcp {
	reverse_proxy 127.0.0.1:8766
}
handle /mainnet/market* {
	reverse_proxy 127.0.0.1:8766
}
handle /testnet/market* {
	reverse_proxy 127.0.0.1:8766
}
```

Put these before the `handle_path /testnet/*` block so `/testnet/market` reaches the connector. Check it with `curl -s -X POST https://<your-host>/mcp -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'` (10 tools) and `https://<your-host>/testnet/market?q=agent&format=text`.

To act with keys from a chat app, run `cappz-market mcp --http` instead (token-guarded, on another port and path): see the [cappz-market README](../../cappz-market/README.md).

## Limits and behaviour

- Listens on 127.0.0.1 only and holds no seed: buyers pay the payout address with each stage's destination tag. Payments are matched on the validated ledger every 15 s, or at once via `POST …/payments`.
- Webhook bodies are limited to 64 KB and 10,000 records per period. A POST before the deposit gets 402, after the period 410. The status GET shows a count, never bodies.
- The webhook's completion work sleeps until the period ends; payments for it are matched outside `tick()`, which would otherwise wait on that work.
