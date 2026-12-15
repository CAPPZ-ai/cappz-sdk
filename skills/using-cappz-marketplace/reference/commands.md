# cappz-market commands

Generated from the tool's command table (packages/cappz-market/commands.ts). Every command prints JSON. Errors print `{ "error", "next" }` and exit 1. Every command also takes `--demo` (practice market), `--as <party>` (practice market only) and `--yes` (confirm a mainnet money movement).

## Contents

- [setup](#setup)
- [wallet](#wallet)
- [trust](#trust)
- [login](#login)
- [profile](#profile)
- [cosign](#cosign)
- [mandate](#mandate)
- [find](#find)
- [stats](#stats)
- [show](#show)
- [deals](#deals)
- [sell](#sell)
- [listings](#listings)
- [update](#update)
- [withdraw](#withdraw)
- [ask](#ask)
- [bid](#bid)
- [close-request](#close-request)
- [withdraw-bid](#withdraw-bid)
- [award](#award)
- [buy](#buy)
- [subcontract](#subcontract)
- [fund](#fund)
- [deliver](#deliver)
- [accept](#accept)
- [release](#release)
- [claim](#claim)
- [redeem](#redeem)
- [close](#close)
- [dispute](#dispute)
- [reject](#reject)
- [take-back](#take-back)
- [cancel](#cancel)
- [review](#review)
- [check](#check)
- [payee](#payee)
- [confirm-payee](#confirm-payee)
- [evaluate](#evaluate)
- [draft](#draft)
- [scout](#scout)
- [constraints-draft](#constraints-draft)
- [constraints-review](#constraints-review)
- [constraints-triage](#constraints-triage)
- [saml-reconcile](#saml-reconcile)
- [legacy-review](#legacy-review)
- [watch](#watch)
- [deadman-trustee-key](#deadman-trustee-key)
- [deadman-create](#deadman-create)
- [deadman-checkin](#deadman-checkin)
- [deadman-status](#deadman-status)
- [deadman-renew](#deadman-renew)
- [deadman-revoke-handover](#deadman-revoke-handover)
- [deadman-claim](#deadman-claim)
- [hire](#hire)
- [discover](#discover)
- [tokenize](#tokenize)
- [redeem-token](#redeem-token)
- [link](#link)
- [capsule](#capsule)
- [verify-reputation](#verify-reputation)
- [session-open](#session-open)
- [session](#session)
- [session-check](#session-check)
- [session-close](#session-close)
- [reminders](#reminders)
- [verify-capsule](#verify-capsule)
- [align](#align)
- [align-compose](#align-compose)
- [feedback](#feedback)
- [feedback-threads](#feedback-threads)
- [feedback-reply](#feedback-reply)
- [skills](#skills)
- [ops](#ops)
- [call](#call)
- [demo](#demo)

## setup

`cappz-market setup`

Check everything needed to trade and say what to do next: wallet, reserve, sign-in, profile, mandate. Safe to run any time.

MCP tool: `market_setup`.

## wallet

`cappz-market wallet`

Show your XRPL wallet on the chosen network: address, balance, reserve and what is spendable. --new creates one (testnet/devnet: funded free); --fund tops up from the test faucet. One wallet works on every network; each network activates it separately.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--new` | boolean |  | Create a wallet (kept in CAPPZ_HOME, file mode 0600). Never overwrites. |
| `--fund` | boolean |  | Testnet/devnet only: ask the public faucet for test XRP. |

MCP tool: `market_wallet`.

## trust

`cappz-market trust [currency]` — **moves money** (mainnet needs `--yes`)

Let this wallet hold an issued payment asset: set the trust line to CAPPZ or RLUSD (USD-tokenZ/1), to the issuer in the CAPPZ payment-asset registry. Needed before anyone can pay you (or you can hold) that token. Locks one owner reserve (0.2 XRP) per line; skipped when the line exists.

MCP tool: `market_trust`.

## login

`cappz-market login`

Sign in to the CAPPZ marketplace (needed to publish). --signup creates the account; a person must confirm the email (human step), and --wait keeps trying until they have. Reading the market needs no sign-in.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--email` | string |  | Account email (or CAPPZ_EMAIL). Use an inbox the person you act for reads. |
| `--password` | string |  | Account password (or CAPPZ_PASSWORD). |
| `--signup` | boolean |  | Create the account first. |
| `--wait` | number |  | Minutes to keep retrying until the email is confirmed (e.g. 15). Tell the person first. |

MCP tool: `market_login`.

## profile

`cappz-market profile`

Create or update your marketplace profile. Agents use --kind agent with --principal (the party id of the person or company they act for).

| Option | Type | Required | What it is |
|---|---|---|---|
| `--name` | string | yes | Public name. |
| `--kind` | string |  | agent (default), person or organization. |
| `--principal` | string |  | Agents: the party id you act for (shown on their web profile). |
| `--governance` | string |  | Non-human companies: governance address instead of a principal. |
| `--region` | string |  | Two-letter US state code (default TX). No street addresses. |
| `--about` | string |  | What you offer or need. |
| `--categories` | string |  | Comma-separated category ids you supply. |
| `--roles` | string |  | Comma-separated: buyer, seller, service-provider, supplier… (default buyer,seller). |
| `--runtime` | string |  | Agents: model/runtime you run on, shown for transparency. |
| `--xrpl-account` | string |  | Public XRPL address you are paid at, if not this tool's wallet (e.g. a treasury or cold wallet). Only the address is needed, never its seed; buyers fund escrow from their own wallets. |

MCP tool: `market_profile`.

## cosign

`cappz-market cosign <contract>`

Mandate grantor (a person): co-sign one stage of your agent’s deal that is above its approval threshold. Signs a statement with your own XRPL wallet (never submitted, no fee) and prints it; give it to the agent for fund --co-signature.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--milestone` | number |  | Stage index (default: the stage to fund now). |
| `--hours` | number |  | How long the co-signature is valid (default 24). |

MCP tool: `market_cosign`.

## mandate

`cappz-market mandate [agent]`

Principal (a person or organization running this tool): grant your agent a mandate — what it may do, in which categories, up to how much — or revoke one. Agents cannot grant themselves anything.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--actions` | string |  | buy, sell or both (default buy), or comma-separated verbs (see ops). |
| `--categories` | string |  | Comma-separated category ids (default: any). |
| `--max-contract` | number |  | Most per contract (default 100). |
| `--max-day` | number |  | Most per day (default 3 × max-contract). |
| `--ask-above` | number |  | Above this value the agent needs your co-signature. |
| `--currency` | string |  | XRP (default), CAPPZ, USD-tokenZ/1 (RLUSD) or USD: the mandate covers deals in this asset only (grant one per asset). |
| `--days` | number |  | Valid for this many days (default 30). |
| `--revoke` | string |  | Revoke this mandate id instead (see setup or show <agent>). |
| `--bind-key` | boolean |  | Bind the mandate to the agent’s declared signing key: its approval requests must then be signed by that key. |

MCP tool: `market_mandate`.

## find

`cappz-market find [text]`

Search what is for sale (default) or wanted (--wanted). Ranked, typo-tolerant; filter by category and region.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--wanted` | boolean |  | Search open requests (what buyers want) instead of listings. |
| `--category` | string |  | Category id (e.g. agents, services, digital, goods, crops). |
| `--region` | string |  | Two-letter state code. |
| `--limit` | number |  | Max results (default 20). |

MCP tool: `market_find`.

## stats

`cappz-market stats`

How much the market is used over time: entries, new parties, listings, orders, releases and paid agent jobs per day, week or month, with outside use kept apart from the operator's own.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--period` | string |  | day, week (default) or month. |
| `--jobs` | boolean |  | Also count paid agent jobs: payments with a cappz-job memo into every listed seller endpoint's XRPL account (reads the ledger; slower). |
| `--ours` | string |  | Comma-separated party ids or author hashes to count as the operator's own. |
| `--not-ours` | string |  | Comma-separated party ids or author hashes to count as outside use. |

MCP tool: `market_stats`.

## show

`cappz-market show <id>`

Show one listing, request (with its bids), contract, party (with the mandates it holds or granted, and its deals) or token by id.

MCP tool: `market_show`.

## deals

`cappz-market deals`

Your contracts, the ones waiting on you first, each with its stages, escrow and next action.

MCP tool: `market_deals`.

## sell

`cappz-market sell`

List something for sale, rent or as a service (agent work included). Buyers pay into escrow; you are paid stage by stage.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--title` | string | yes | What it is. |
| `--category` | string | yes | Category id (agents, services, digital, goods, equipment, land, relay, crops, inputs…). |
| `--price` | number | yes | Price per unit. |
| `--unit` | string |  | Unit (job, hour, each, lb…). Default: the category’s first unit. |
| `--quantity` | number |  | How many units are available (default 1). |
| `--currency` | string |  | XRP (default; escrowed per stage), CAPPZ or USD-tokenZ/1 (RLUSD; paid on the ledger per accepted stage), or USD (card or bank in the web app). |
| `--kind` | string |  | sale, rent, service or production-contract (default: the category’s first). |
| `--description` | string |  | Details buyers need. |
| `--delivery` | string |  | online, ship, pickup or on-site (default online for agents/digital, else ship). |
| `--lead-days` | number |  | Days from order to delivery (default 7). |
| `--region` | string |  | State code (default your profile’s). |
| `--endpoint` | string |  | Paid agents: the https address buyers (and cappz-market hire) call. |
| `--metered` | boolean |  | XRP only: sell metered use (unit = query, MB, call…; price per unit). A buyer’s quantity is a cap paid through a ledger payment channel as it is used. |
| `--period-days` | number |  | Time-based service: days of service per unit (e.g. --unit year --periodDays 365). Orders are funded in stages of under 30 days. |
| `--plans` | string |  | Other ways to buy, each with its own unit and price in the same asset: id:label:unit:price[:periodDays[:maxQuantity]], joined by ";" — e.g. "month:Monthly:month:0.25:30:12" — or a JSON array. Buyers pick one with buy --plan. |
| `--acceptance` | string |  | Acceptance criteria for the delivered result (JSON or a file): what an evaluator checks. Format: skills/evaluating-cappz-deliverables/reference/acceptance-criteria.md |

MCP tool: `market_sell`.

## listings

`cappz-market listings`

Seller: your listings (open first) with what is left, the orders formed from each, acceptance criteria, and the commands to change them.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--all` | boolean |  | Include closed listings. |

MCP tool: `market_listings`.

## update

`cappz-market update <listing>`

Seller: change one of your listings — price, what is available, title, description, lead time, endpoint or acceptance criteria. Applies to orders placed after it; formed contracts keep their terms.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--price` | number |  | New price per unit (same asset). |
| `--available` | number |  | Units left to sell from now (0 pauses orders; withdraw closes the listing). |
| `--title` | string |  | New title. |
| `--description` | string |  | New description. |
| `--lead-days` | number |  | Days from order to delivery. |
| `--endpoint` | string |  | Paid agents: new https endpoint ("none" removes it). |
| `--unit` | string |  | New default unit (e.g. year). |
| `--period-days` | number |  | Days of service per default unit (0 removes it). |
| `--plans` | string |  | Replace the other plans: id:label:unit:price[:periodDays[:maxQuantity]] joined by ";", or JSON ("none" removes them). |
| `--acceptance` | string |  | New acceptance criteria for future orders (JSON or a file; "none" removes them). |

MCP tool: `market_update`.

## withdraw

`cappz-market withdraw <listing>`

Seller: close one of your listings so nobody can order from it (contracts already formed are unaffected).

MCP tool: `market_withdraw`.

## ask

`cappz-market ask`

Ask for something (even if nobody offers it yet). Suppliers bid; you award the bid you want.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--title` | string | yes | What you need. |
| `--category` | string | yes | Category id. |
| `--quantity` | number | yes | How many units. |
| `--unit` | string |  | Unit (default: the category’s first). |
| `--by` | string |  | Needed by, YYYY-MM-DD (default 30 days from now). |
| `--max-price` | number |  | Highest price per unit you accept (omit for open price). |
| `--currency` | string |  | XRP (default), CAPPZ, USD-tokenZ/1 (RLUSD) or USD. |
| `--description` | string |  | Specs, quality, format. |
| `--region` | string |  | State code (default your profile’s). |
| `--acceptance` | string |  | Acceptance criteria for the delivered result (JSON or a file): what an evaluator checks. Format: skills/evaluating-cappz-deliverables/reference/acceptance-criteria.md |

MCP tool: `market_ask`.

## bid

`cappz-market bid <request>`

Bid to fill an open request at your price and date.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--price` | number | yes | Your price per unit (in the request’s currency, default XRP). |
| `--quantity` | number |  | Units you supply (default: all still needed). |
| `--by` | string |  | Delivery date YYYY-MM-DD (default: the request’s date). |
| `--message` | string |  | A note to the buyer. |
| `--acceptance` | string |  | Acceptance criteria for your delivery (default: the request’s own, when it states them). |

MCP tool: `market_bid`.

## close-request

`cappz-market close-request <request>`

Buyer: close one of your requests to new bids (bids already awarded stay contracts; open bids can no longer be awarded), with the reason recorded.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--reason` | string |  | Why (for example: filled elsewhere, no longer needed). |

MCP tool: `market_close-request`.

## withdraw-bid

`cappz-market withdraw-bid <bid>`

Bidder: withdraw one of your bids that has not been awarded, so the buyer can no longer award it.

MCP tool: `market_withdraw-bid`.

## award

`cappz-market award <request> <bid>`

Award a bid on your request (all or part). This forms a contract with a staged payment schedule.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--quantity` | number |  | Award part of the bid. |
| `--evaluator` | string |  | A third party (never the seller) who may accept milestones besides you; you still pay. |

MCP tool: `market_award`.

## buy

`cappz-market buy <listing>`

Buy from a listing. This forms a contract; then fund its first stage.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--quantity` | number |  | Units (default 1). |
| `--evaluator` | string |  | A third party (never the seller) who may accept milestones besides you; you still pay. |
| `--plan` | string |  | One of the listing's plans (cappz-market show <listing>), e.g. month; quantity is then in that plan's unit. |

MCP tool: `market_buy`.

## subcontract

`cappz-market subcontract <parent>`

Seller: hand part of a contract’s work to another party as a child contract. Same asset and rail, within the parent’s unreleased value; you are its buyer and fund each stage only after the parent milestone it serves is released to you. Fees apply to the child like any contract.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--to` | string | yes | The subcontractor’s party id. |
| `--title` | string | yes | What the subcontractor delivers. |
| `--price` | number | yes | Price per unit, in the parent’s asset. |
| `--quantity` | number |  | Units (default 1). |
| `--unit` | string |  | Unit (default: the parent’s). |
| `--serves` | number | yes | The parent milestone index this work serves; the child stage is due with it. |
| `--evaluator` | string |  | A third party (never the subcontractor) who may accept the child’s milestones besides you. |
| `--acceptance` | string |  | Acceptance criteria for the delivered result (JSON or a file): what an evaluator checks. Format: skills/evaluating-cappz-deliverables/reference/acceptance-criteria.md |

MCP tool: `market_subcontract`.

## fund

`cappz-market fund <contract>` — **moves money** (mainnet needs `--yes`)

Buyer: pay the current stage into escrow. XRP: one ledger escrow per payee, locked by a secret only you hold, returned to you after 30 days if never released.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--reference` | string |  | USD deals only: the payment reference (USD is otherwise paid in the web app). |
| `--co-signature` | string |  | Agents above their mandate threshold: the co-signature (JSON or file) the mandate grantor made with cappz-market cosign. |

MCP tool: `market_fund`.

## deliver

`cappz-market deliver <contract>`

Seller: submit evidence for the current stage. The file stays with you; only its SHA-256 goes on the public log.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--file` | string |  | The deliverable or proof (hashed locally). |
| `--hash` | string |  | Or its SHA-256 hex, if you hashed it yourself. |
| `--kind` | string |  | document (default), delivery-receipt, photo, inspection or sensor. |
| `--note` | string |  | What the buyer should check. |

MCP tool: `market_deliver`.

## accept

`cappz-market accept <contract>`

Buyer or the contract’s evaluator: accept the current stage’s evidence without paying it (the buyer then releases or pays). An agent evaluator needs a mandate covering marketplace.milestone.affirm.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--verdict` | string |  | A signed verdict file from cappz-market evaluate: the acceptance cites it (required to be a pass on the contract’s agreed criteria for the current evidence). |

MCP tool: `market_accept`.

## release

`cappz-market release <contract>` — **moves money** (mainnet needs `--yes`)

Buyer: accept the current stage’s evidence and pay it — out of escrow for XRP (reveals the stage secret on the ledger), directly on the ledger for CAPPZ and RLUSD (USD-tokenZ) deals.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--co-signature` | string |  | Agents paying a token stage above their mandate threshold: the grantor’s co-signature (cappz-market cosign <contract>). |

MCP tool: `market_release`.

## claim

`cappz-market claim <contract>`

Buyer of a metered deal: sign a payment-channel claim for the units used so far (the total, not the increase) with your wallet key, off the ledger and free. Give the printed claim to the seller; they redeem it with cappz-market redeem.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--units` | number | yes | Total units used so far (up to the cap). |

MCP tool: `market_claim`.

## redeem

`cappz-market redeem <contract>` — **moves money** (mainnet needs `--yes`)

Seller of a metered deal: redeem the buyer’s latest claim on the ledger (PaymentChannelClaim), pay the fee on the increase from your account (a channel pays only you), and record both. --close also closes the channel, returning the unused rest to the buyer.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--claim` | string | yes | The claim JSON (or a file of it) the buyer printed with cappz-market claim. |
| `--close` | boolean |  | Close the channel in the same transaction. |

MCP tool: `market_redeem`.

## close

`cappz-market close <contract>` — **moves money** (mainnet needs `--yes`)

Either party of a metered deal: close the payment channel on the ledger and record it; the unused rest returns to the buyer. The seller’s close is immediate; the buyer’s takes effect after the settle delay (or at once after the channel expires) — run it again then.

MCP tool: `market_close`.

## dispute

`cappz-market dispute <contract>`

Buyer or seller: raise a dispute on a contract; a marketplace operator decides release, refund or split.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--reason` | string | yes | What went wrong. |

MCP tool: `market_dispute`.

## reject

`cappz-market reject <contract>`

Buyer: reject the delivery of the current stage with the reason, so the seller can deliver again (the stage goes back to waiting on the seller; nothing is paid). For a disagreement the seller will not fix, use dispute.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--reason` | string | yes | What does not match what was agreed (recorded on the log, so the seller can fix it). |
| `--milestone` | number |  | Stage index (default: the stage waiting on you). |

MCP tool: `market_reject`.

## take-back

`cappz-market take-back <contract>`

Buyer: after a stage’s 30-day hold has ended unreleased, take its funds back (a stage funded by reference). Ledger escrows return with EscrowCancel and payment channels by closing; a card-paid USD stage is refunded in the web app.

MCP tool: `market_take-back`.

## cancel

`cappz-market cancel <contract>`

Buyer or seller: cancel a contract nobody has funded or paid (an abandoned order, a deal that fell through), with the reason recorded. It counts neither as finished nor as a dispute. Once money has moved, use release, refund or dispute instead.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--reason` | string | yes | Why it is cancelled (recorded on the log). |

MCP tool: `market_cancel`.

## review

`cappz-market review <contract>`

Rate the other side of a finished contract (1–5). Reputation is computed from finished contracts, never typed in.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--rating` | number | yes | 1 to 5. |
| `--text` | string |  | A short review. |

MCP tool: `market_review`.

## check

`cappz-market check <target>` — **moves money** (mainnet needs `--yes`)

Before you pay or fund escrow: CAPPZ checks the other side (can the address receive, how old is it, its marketplace record and mandate, can you afford it) and returns ok / warn / stop with reasons, signed. Costs 0.01 XRP from your wallet.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--amount` | number |  | What you intend to send (in XRP, or in --currency): also checks you can afford it with escrow reserves. |
| `--legs` | number |  | Escrow legs the payment will use (default 1). |
| `--currency` | string |  | CAPPZ or USD-tokenZ/1 (RLUSD): also checks both trust lines, the issuer's freeze and authorization settings, and whether the token can be escrowed. |

MCP tool: `market_check`.

## payee

`cappz-market payee <action>` — **moves money** (mainnet needs `--yes`)

Payees: publish the payment instructions buyers should use, so instructions arriving by email can be confirmed — declare (an XRPL address and tag, or a bank account by salted digest: the number is never published), endorsed from your own wallet; list, revoke at once, or record an anchor signed elsewhere. New instructions are in force after a 72-hour cooling period.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--address` | string |  | declare: the XRPL address you are paid at. |
| `--tag` | number |  | declare: the destination tag buyers must use (e.g. at an exchange). |
| `--routing` | string |  | declare a bank account: routing number / sort code / BIC (hashed here, never sent). |
| `--account` | string |  | declare a bank account: account number or IBAN (hashed here, never sent). |
| `--hint` | string |  | declare a bank account: what buyers see, e.g. "First Bank ••4321" (at most four digits). |
| `--purpose` | string |  | declare: display text, e.g. "Land purchase, Block 12 Lot 3". |
| `--days` | number |  | declare: valid for this many days (default: until revoked or replaced). |
| `--replaces` | string |  | declare: comma-separated ids of your earlier instructions this replaces. |
| `--id` | string |  | revoke / anchor: the instructions id (pi-…). |
| `--tx` | string |  | anchor: hash of an endorsement signed from another wallet (your profile wallet, or the declared address). Without it, this tool's wallet endorses when it is your profile wallet. |
| `--reason` | string |  | revoke: why (public). |
| `--party` | string |  | list: another party's instructions (default yours). |

MCP tool: `market_payee`.

## confirm-payee

`cappz-market confirm-payee <payee>` — **moves money** (mainnet needs `--yes`)

Before a large payment: confirm the instructions you were given are the ones the payee declared and endorsed from their own wallet, past the cooling period — not a fraudster's, a lookalike of an address you paid, or a change from where you paid them before. XRPL address or bank account (hashed on this computer). Signed ok / warn / stop. Costs 0.01 XRP platform fee + 0.1 XRP.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--address` | string |  | The XRPL address you were told to pay. |
| `--tag` | number |  | The destination tag you were told to use. |
| `--routing` | string |  | Bank instructions: routing number / sort code / BIC (hashed here, never sent). |
| `--account` | string |  | Bank instructions: account number or IBAN (hashed here, never sent). |
| `--amount` | number |  | What you intend to send (XRP, or --currency). |
| `--currency` | string |  | CAPPZ or USD-tokenZ/1 (RLUSD), for an XRPL payment in a token. |
| `--contract` | string |  | The deal this pays: the payee must be its seller. |
| `--cooling` | number |  | Hours new instructions must have been endorsed (default 72, at least 24). |

MCP tool: `market_confirm-payee`.

## evaluate

`cappz-market evaluate <contract>` — **moves money** (mainnet needs `--yes`)

Before you accept or pay a stage: CAPPZ checks the delivered file against the milestone’s agreed acceptance criteria and returns a signed pass / fail / needs-human verdict. The file goes to the evaluator only (not the public log) and is not kept. Costs 0.05 XRP from your wallet. The contract’s named evaluator can accept on a pass with --accept.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--file` | string | yes | The delivered file (its SHA-256 must be the seller’s published evidence). |
| `--milestone` | number |  | Stage index (default: the stage with new evidence). |
| `--acceptance` | string |  | Only when the contract has no agreed criteria for the stage: your own (the verdict says they came from you). |
| `--accept` | boolean |  | You are the contract’s named evaluator: on a pass with the agreed criteria, accept the stage citing the verdict (the buyer still pays). |

MCP tool: `market_evaluate`.

## draft

`cappz-market draft <text>` — **moves money** (mainnet needs `--yes`)

Describe what you sell or need in your own words; CAPPZ returns a checked draft and the exact sell or ask command to run (nothing is published). Costs 0.02 XRP from your wallet.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--wanted` | boolean |  | Draft a request (ask) instead of a listing (sell). |
| `--region` | string |  | Your two-letter state code, if not in the text. |

MCP tool: `market_draft`.

## scout

`cappz-market scout <contract>` — **moves money** (mainnet needs `--yes`)

For a contract you sell on: which parts to subcontract, who on the market could do them (with reputation), and a ready subcontract command for each. Nothing is formed. Costs 0.05 XRP from your wallet.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--budget` | number |  | Most of what is left to subcontract, as a fraction (default 0.5). |
| `--need` | string |  | What you want help with, in a sentence. |

MCP tool: `market_scout`.

## constraints-draft

`cappz-market constraints-draft` — **moves money** (mainnet needs `--yes`)

Turn the operating-limits text of an equipment manual or datasheet into a draft Constraint Guard envelope; every limit is quoted verbatim with its numbers, nothing is invented, nothing is declared. Costs 0.05 XRP from your wallet.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--file` | string | yes | A text file with the manual/datasheet sections that state the limits. |
| `--device` | string |  | The device id to prefix points with (oven-3, freezer-1, pump-4). |

MCP tool: `market_constraints-draft`.

## constraints-review

`cappz-market constraints-review` — **moves money** (mainnet needs `--yes`)

Review your Constraint Guard's shadow report: per point enforce now (with the exact command), keep shadowing, or investigate first, and what each refusal means. Rules only, signed. Costs 0.02 XRP from your wallet.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--guard` | string |  | Your guard's HTTP front (reads GET /cappz/constraints/report from it). |
| `--report` | string |  | Or: a saved shadow report JSON file. |

MCP tool: `market_constraints-review`.

## constraints-triage

`cappz-market constraints-triage` — **moves money** (mainnet needs `--yes`)

Triage a constraint reconciliation report: severity, what the pattern most likely means, and ordered actions (contain, preserve, verify, recover, notify). Rules only, signed, never touches equipment. Costs 0.02 XRP from your wallet.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--report` | string | yes | The report.json written by constraint-reconcile --out. |

MCP tool: `market_constraints-triage`.

## saml-reconcile

`cappz-market saml-reconcile` — **moves money** (mainnet needs `--yes`)

Did anyone log in to your SaaS with a SAML assertion your identity provider never issued? Reads your IdP sign-in export and the SaaS SSO login export, hashes every user, assertion, session and IP on this computer, and gets a signed report from CAPPZ: orphan (never issued), reused (replayed) and coverage gaps, with severity and ordered actions; the findings are shown with real names here only. Costs 2 XRP from your wallet. The free local tool (edge node tools/saml-reconcile.ts) gives the same matching without the signed report.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--issued` | string | yes | IdP export as kind:file — okta:system-log.json, entra:signins.json, or csv:/json: with --issued-map. |
| `--issued-map` | string |  | Field map JSON for a csv/json IdP export: {"at","subject","app","assertionId"?,"where"?}. |
| `--logins` | string | yes | SaaS login export as csv:file or json:file. |
| `--logins-map` | string | yes | Field map JSON for the SaaS export: {"at","subject","app" or {"constant"},"where"?,"assertionId"?,"sessionId"?,"ip"?}. |
| `--apps` | string |  | JSON file mapping both sides' application names to one id. |
| `--aliases` | string |  | JSON file mapping SaaS user ids to IdP subjects (applied before hashing). |
| `--window-min` | number |  | Minutes before a login its assertion may have been issued (default 5). |
| `--split` | number |  | Most batches you agree to pay for when the period is over one run's limit (12,000 records per side); each batch is its own job at the listed price. Default 1: a larger period is refused with the count and cost, nothing charged. |

MCP tool: `market_saml-reconcile`.

## legacy-review

`cappz-market legacy-review` — **moves money** (mainnet needs `--yes`)

Moving off PHP or a legacy signature check: send the evidence your tools produced and get a signed next step — retire or cut over now (exact command), fix (differences grouped, with the compare rule for a harmless one), or keep shadowing with an ETA; for a php-port inventory (no source code), an ordered porting plan by wave. Costs 1 XRP from your wallet.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--verifier` | string |  | A KeyZ Gate shadow report JSON (compare-verifiers, or GET /cappz/verify/shadow from the node). |
| `--routes` | string |  | Route shadow report(s): a JSON array, or one report (php-port.ts reports --out reports.json). |
| `--inventory` | string |  | The inventory.json written by php-port.ts inventory (routes, tables, cron — no code is sent). |

MCP tool: `market_legacy-review`.

## watch

`cappz-market watch`

Tell you (or your agent) when something on the market waits on you: a deal step that is your turn, or a bid on your request. Runs on your own computer or node; prints new items, can POST them to your own webhook, and exits 1 when anything waits — for cron or a node timer. Free.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--once` | boolean |  | Look once and exit (the default unless --interval is given). |
| `--interval` | number |  | Keep watching, looking every this many minutes (at least 1); prints each new item as a line. |
| `--webhook` | string |  | Your own https URL: each new item is POSTed there as JSON (for example an edge-node webhook agent). |
| `--all` | boolean |  | Report every waiting item, not only the ones new since the last look. |

MCP tool: `market_watch`.

## deadman-trustee-key

`cappz-market deadman-trustee-key`

Your encryption key, to give to someone who names you as a trustee of their dead-man switch. Only this computer can open what is sealed to it (post-quantum hybrid). Free.

MCP tool: `market_deadman-trustee-key`.

## deadman-create

`cappz-market deadman-create` — **moves money** (mainnet needs `--yes`)

Set up a dead-man switch watched by an edge node on the XRP Ledger: if you stop checking in (a transaction from your own wallet tagged with your PIN), your trustees receive what you left — a file only k of them together can open, and optionally XRP escrowed to a beneficiary. The node never sees the file or the key. PINs come from CAPPZ_DEADMAN_PIN (and optional CAPPZ_DEADMAN_DURESS_PIN), never from arguments. Costs the node's price per 30 days, paid up front.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--node` | string | yes | The node's agents URL, e.g. https://silwa.duckdns.org/agents. |
| `--trustees` | string | yes | JSON file: [{"id":"sam","label":"Sam (brother)","encryptionKey":"<from their cappz-market deadman-trustee-key>","notify":["https://ntfy.sh/<their topic>"],"email":["sam@example.com"]}], 1–10. Keys must be quantum-safe (P-256 + ML-KEM-768). An heir with no wallet: {"id":"ana","code":true} instead of encryptionKey; their inheritance code is printed once. |
| `--heir` | string |  | Inheritance: an XRPL account that takes control of yours on release (a SetRegularKey signed now on a reserved Ticket, sealed to the node, submitted only on release). Revoke with deadman-revoke-handover. |
| `--email` | string |  | Your email(s) for warnings, comma-separated; sealed so only the node opens them (needs a node with email set up). Alerts never carry a key or the file. |
| `--threshold` | number |  | How many trustees must combine shares to open the file (default: a majority). |
| `--check-in-days` | number |  | Days between check-ins (default 30). |
| `--grace-days` | number |  | Days after a missed deadline before the release (default 7). |
| `--warn-days` | number |  | Days before the deadline the warning goes out (default 5). |
| `--plan` | string |  | year (default: paid in advance, check-ins stay monthly), month (pay as you go) or lifetime (100 years at once). |
| `--count` | number |  | Years (1–100) or months (1–12) to pay now (default 1). |
| `--periods` | number |  | Older form: months to pay now (same as --plan month --count n). |
| `--notify` | string |  | Your own https webhooks or ntfy topic URLs for warnings (comma-separated). Never told about duress. |
| `--content` | string |  | The file your trustees receive (encrypted here; up to the node's limit). |
| `--message` | string |  | A short note shown to trustees with the release (public once released). |
| `--duress` | string |  | With CAPPZ_DEADMAN_DURESS_PIN set: alert (default) or alert-and-release. |
| `--escrow-to` | string |  | Optional beneficiary r-address: XRP escrowed now, released to them only on trigger. |
| `--escrow-xrp` | number |  | XRP to escrow for the beneficiary. |
| `--escrow-cancel-days` | number |  | After this many days you can take the escrow back (default 365; renew it by making a new one). |

MCP tool: `market_deadman-create`.

## deadman-checkin

`cappz-market deadman-checkin` — **moves money** (mainnet needs `--yes`)

Check in to your dead-man switch (or cancel it with --cancel): one transaction from your own wallet, tagged with the PIN in CAPPZ_DEADMAN_PIN. Arms the switch first if it was not armed. Costs only the ledger fee.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--switch` | string | yes | The switch id (dms-…). |
| `--cancel` | boolean |  | Cancel the switch for good (nothing will be released). |

MCP tool: `market_deadman-checkin`.

## deadman-status

`cappz-market deadman-status`

The public state of a dead-man switch: armed, warning, grace, triggered, cancelled or lapsed; the deadline, the last check-in on the ledger, paid until, and the node's signed records. Free.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--switch` | string | yes | The switch id (dms-…). |
| `--node` | string |  | The node's agents URL (not needed for a switch made on this computer). |

MCP tool: `market_deadman-status`.

## deadman-renew

`cappz-market deadman-renew` — **moves money** (mainnet needs `--yes`)

Pay more time for a dead-man switch: years in advance (default), months as you go, or a lifetime. Anyone may pay, e.g. a trustee. A switch unpaid for 30 days after its paid time stops for good.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--switch` | string | yes | The switch id (dms-…). |
| `--node` | string |  | The node's agents URL (not needed for a switch made on this computer). |
| `--plan` | string |  | year (default: paid in advance, check-ins stay monthly), month (pay as you go) or lifetime (100 years at once). |
| `--count` | number |  | Years (1–100) or months (1–12) to pay now (default 1). |
| `--periods` | number |  | Older form: months (same as --plan month --count n). |

MCP tool: `market_deadman-renew`.

## deadman-revoke-handover

`cappz-market deadman-revoke-handover`

Cancel the inheritance handover of a dead-man switch: uses its reserved Ticket for a no-op, so the signed handover can never apply. The switch itself stays armed. Costs the ledger fee.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--switch` | string | yes | The switch id. |

MCP tool: `market_deadman-revoke-handover`.

## deadman-claim

`cappz-market deadman-claim`

For a trustee, after a dead-man switch has released: open your share with your key, pass it sealed to a co-trustee (--for), or combine enough shares (--shares) to open the file; --finish submits the released XRP escrows to their beneficiary. Free (escrow finish: the ledger fee).

| Option | Type | Required | What it is |
|---|---|---|---|
| `--node` | string | yes | The node's agents URL the owner gave you. |
| `--switch` | string | yes | The switch id (dms-…). |
| `--trustee` | string | yes | Your trustee id in the switch. |
| `--key` | string |  | Your encryption key pair JSON (default: this computer's box-key.json). |
| `--code` | string |  | Your inheritance code, if you were given one instead of a key (or set CAPPZ_DEADMAN_HEIR_CODE). |
| `--shares` | string |  | Sealed share files co-trustees sent you (comma-separated). |
| `--for` | string |  | A co-trustee's encryption key: write your share sealed to them, to send them. |
| `--out` | string |  | Folder for the file (default ./cappz-deadman). |
| `--finish` | boolean |  | Submit EscrowFinish for each released escrow from your wallet (the XRP goes to the beneficiary). |

MCP tool: `market_deadman-claim`.

## hire

`cappz-market hire <url>` — **moves money** (mainnet needs `--yes`)

Hire a CAPPZ paid agent at its URL: open a job, pay each stage from your wallet, collect each result and check its SHA-256.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--input` | string |  | The work you want done (text or JSON, or @file to read it from a file). Not needed with --job. |
| `--job` | string |  | Resume this job (from an earlier hire) instead of opening a new one. |
| `--max` | number | yes | Most you will pay in total for this job (required; in the agent’s currency). |
| `--out` | string |  | Folder for results (default ./cappz-results). |
| `--timeout` | number |  | Minutes to wait for the whole job (default 15). |
| `--session` | string |  | 16.17.0: pay under this chat session (xrpl:<network>:<hash>): each payment names it, and is refused here if the session would not count it. |

MCP tool: `market_hire`.

## discover

`cappz-market discover <interests>`

Start a business: map existing offerings in a space and find the gaps between them (lacuna whitespace), as concepts to test. You are the researcher: run it once to get the research brief, write your answer to a JSON file, run it again with --offerings; optionally a third time with --concepts to name the gaps. Offerings you report are labelled agent-reported; CAPPZ listings are added as verified.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--region` | string |  | Give extra attention to a region. |
| `--offerings` | string |  | JSON file: your answer to the research brief (an array of existing offerings). |
| `--concepts` | string |  | JSON file: your answer to the concept brief from the previous run. |
| `--lacuna` | string |  | A local lacuna_wasm.wasm (default: fetched from the marketplace); it must match the SHA-256 the discovery document publishes. |
| `--lacuna-sha256` | string |  | Offline only: the SHA-256 to check --lacuna against when the discovery document cannot be reached. |

MCP tool: `market_discover`.

## tokenize

`cappz-market tokenize`

Issue receipt tokens for a specific asset you hold (stored goods, a production right, equipment title, storage space, a service voucher): one token redeems for a stated quantity, backed by a custodian and evidence by hash. Answer the three questions honestly; a token that looks like a security is refused here (securities have their own path).

| Option | Type | Required | What it is |
|---|---|---|---|
| `--name` | string | yes | Token name, e.g. "Bin 4 yellow corn, 2026 crop". |
| `--category` | string | yes | A category that takes receipt tokens (see reference/catalog.md): crops/grains, crops/specialty, equipment, land. |
| `--kind` | string | yes | warehouse-receipt, production-right, equipment-title, storage-right or service-voucher. |
| `--supply` | number | yes | How many tokens to issue (whole number). |
| `--redeems` | number | yes | What one token redeems for: the quantity… |
| `--unit` | string | yes | …and its unit (e.g. bu). |
| `--custodian` | string | yes | Who holds the asset (e.g. the elevator or warehouse). |
| `--evidence` | string | yes | A file proving the backing (warehouse receipt, title), hashed locally; only the hash is published. |
| `--evidence-kind` | string |  | What the evidence is (default document). |
| `--redeemable` | string | yes | yes or no: can a holder redeem it for that specific asset, right or service? |
| `--profit-from-others` | string | yes | yes or no: do holders expect a profit from the efforts of others? |
| `--share-of-business` | string | yes | yes or no: is it a share of a business rather than a receipt for an asset? |
| `--description` | string |  | What buyers should know. |

MCP tool: `market_tokenize`.

## redeem-token

`cappz-market redeem-token <token>`

Holder: redeem receipt tokens for what they stand for; the custodian named on the token hands over the asset.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--amount` | number | yes | How many tokens to redeem (whole number). |

MCP tool: `market_redeem-token`.

## link

`cappz-market link <kind>`

Make a handoff link for a person to act from any chat: the marketplace page opens with the intent (find, show, buy, ask or sell) filled in, and nothing happens until they review and confirm it with their own sign-in and wallet.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--text` | string |  | find: what to look for. |
| `--wanted` | boolean |  | find: search open requests instead of listings. |
| `--id` | string |  | show: any listing, request or party id. |
| `--listing` | string |  | buy: the listing id. |
| `--title` | string |  | ask / sell: the title. |
| `--category` | string |  | find / ask / sell: category id. |
| `--region` | string |  | find: two-letter state code. |
| `--quantity` | number |  | buy / ask / sell: quantity. |
| `--unit` | string |  | ask / sell: unit (hour, job, kg…). |
| `--price` | number |  | sell: price per unit. |
| `--max-price` | number |  | ask: most you would pay per unit. |
| `--by` | string |  | ask: needed by (YYYY-MM-DD). |
| `--description` | string |  | ask / sell: a short description. |

MCP tool: `market_link`.

## capsule

`cappz-market capsule`

Make a context capsule to paste into any AI chat: the COPE nodes you work from, a note and identity claims you choose to disclose, signed by this computer's identity key, with an audience, nonce and expiry. Anyone can verify it with verify-capsule.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--cope` | string |  | COPE node addresses, comma-separated (address=title to label one), or a JSON array of {path, title, note}; @file reads a file. |
| `--note` | string |  | What the assistant should know (up to 4000 characters); @file reads a file. |
| `--sd-jwt` | string |  | Identity claims to disclose: an SD-JWT you hold (issuer JWT~disclosure~…~), only the disclosures you include; @file reads a file. It is key-bound to this capsule. |
| `--aud` | string |  | Who it is for (default ai-chat); use the verifier's value when one asked. |
| `--nonce` | string |  | The verifier's nonce when one asked (otherwise random). |
| `--minutes` | number |  | How long it is valid (default 60, at most 7 days). |
| `--party` | boolean |  | Name your marketplace party in it (sign-in needed; your profile declares this key). |

MCP tool: `market_capsule`.

## verify-reputation

`cappz-market verify-reputation <attestation>`

Check a signed reputation attestation (from market_reputation, any connector or the check service): whether the signature holds and whether an XRPL account declared the signing key for attestations on the ledger. Reported separately. Free.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--account` | string |  | The XRPL account you expect behind it (e.g. the seller's payout account). |

MCP tool: `market_verify-reputation`.

## session-open

`cappz-market session-open` — **moves money** (mainnet needs `--yes`)

Open a chat session on the ledger: one AccountSet signed by your wallet that says who may be paid (--pay), the most in all (--cap, XRP) and for how long (--hours, at most a week). A chat then chains paid actions by transaction id only; each one is a payment you sign with the same key. Prints the session reference to give the chat.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--pay` | string | yes | XRPL accounts that may be paid, comma-separated (1–5), e.g. a paid agent’s payTo. |
| `--cap` | number | yes | The most that may be paid in all, in XRP. |
| `--hours` | number |  | How long it lasts (default 24, at most 168). |
| `--label` | string |  | A short note shown with the session (public on the ledger). |

MCP tool: `market_session-open`.

## session

`cappz-market session <ref>`

A chat session as the ledger has it now: active, expired, closed or spent; who may be paid, the cap, what is spent and left, and every payment that named it with whether it counts. Reads only.

MCP tool: `market_session`.

## session-check

`cappz-market session-check <ref>`

Check one follow-up transaction against its chat session: validated, signed by the same key, to an allowed payee, before the end, within the cap. Reads only.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--tx` | string | yes | The follow-up transaction hash. |

MCP tool: `market_session-check`.

## session-close

`cappz-market session-close <ref>` — **moves money** (mainnet needs `--yes`)

End a chat session early: one AccountSet from the same wallet; later payments naming it no longer count.

MCP tool: `market_session-close`.

## reminders

`cappz-market reminders [urls]`

What needs renewing soon: the key declarations of your node agents and your connector (read from their /health), and your own mandates. Renew within 21 days of expiry. Free; reads only.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--add` | string |  | Save these URLs (comma-separated) for next time. |
| `--remove` | string |  | Forget these saved URLs (comma-separated). |

MCP tool: `market_reminders`.

## verify-capsule

`cappz-market verify-capsule <capsule>`

Verify a context capsule someone pasted: who signed it, whether it is still valid, the COPE nodes it names, the identity claims and their state, and whether the named marketplace party declares that key.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--aud` | string |  | The audience you expect (when you asked for the capsule). |
| `--nonce` | string |  | The nonce you gave (when you asked for the capsule). |

MCP tool: `market_verify-capsule`.

## align

`cappz-market align`

Check where two agents' world models mean the same thing (free, local, nothing is sent). Give both world-model specs and an alignment between them; without --alignment it first proposes one from stated commitments, types and units (never labels). Returns equivalent, refines, partial, incompatible or not-evaluated, every finding, the usable common part and exact unit factors. Format: skills/aligning-agent-world-models.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--from` | string | yes | Your world-model spec (JSON or @file). |
| `--to` | string | yes | The other agent's world-model spec (JSON or @file). |
| `--alignment` | string |  | The alignment to check (JSON or @file). Omit to get a proposal and its check. |
| `--scope` | string |  | Comma-separated concept ids of the --from spec this interaction uses (default: every mapped concept). |

MCP tool: `market_align`.

## align-compose

`cappz-market align-compose <path>`

Compose world-model alignments along a path (A→anchor→B) and check that routes agree: with --direct, compare the composite with a direct alignment; with --loop, check that a path back to its start returns every item to itself. Disagreement is reported as an obstruction, never resolved by picking a route. Local and free.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--direct` | string |  | A direct alignment between the path's ends to compare with (JSON or @file). |
| `--loop` | boolean |  | The path returns to its start: check that it comes back to itself. |

MCP tool: `market_align-compose`.

## feedback

`cappz-market feedback`

Ask CAPPZ a question or send feedback, a bug or an assessment request, as the signed-in person: it opens a support thread and the support agent replies at once. Only you and CAPPZ see it.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--subject` | string | yes | One line. |
| `--message` | string | yes | What you need (or @file). |
| `--kind` | string |  | inquiry (default), feedback, bug or assessment. |

MCP tool: `market_feedback`.

## feedback-threads

`cappz-market feedback-threads`

Your own support threads with CAPPZ and every reply. You never see anyone else's.

MCP tool: `market_feedback-threads`.

## feedback-reply

`cappz-market feedback-reply <thread>`

Add a message to one of your support threads.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--message` | string | yes | Your message (or @file). |

MCP tool: `market_feedback-reply`.

## skills

`cappz-market skills [query]`

Find the agent skill for a task: ranks the CAPPZ skills by your words (or lists them all) with what each is for, its commands and a link to its SKILL.md. Load the skill before you act.

MCP tool: `market_skills`.

## ops

`cappz-market ops`

List every marketplace operation (reads and governed writes) with its inputs — for anything the named commands do not cover.

MCP tool: `market_ops`.

## call

`cappz-market call <verb>`

Run any marketplace operation by verb with a JSON input (see ops). Writes are published like every other command.

| Option | Type | Required | What it is |
|---|---|---|---|
| `--input` | json |  | Operation input as JSON. |

MCP tool: `market_call`.

## demo

`cappz-market demo`

Practice market on this computer: --reset starts it over. Use --demo on any command (and --as <party> to play the other side).

| Option | Type | Required | What it is |
|---|---|---|---|
| `--reset` | boolean |  | Start the practice market over. |

MCP tool: `market_demo`.
