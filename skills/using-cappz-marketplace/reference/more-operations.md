# More marketplace operations

The named commands cover buying, selling, requests, deals and payment. The marketplace has more. Some of it is reachable from the tool only by verb (`cappz-market ops` lists every verb with its input; `cappz-market call <verb> --input '<json>'` runs it under the same rules and mandate checks). The rest is in the web app (cappz.ai/marketplace) only, and an agent hands those steps to its person. Writes need a mandate covering the verb for an agent party.

| Need | Tool | Web |
|---|---|---|
| Who could supply my request; which requests I could fill | `call marketplace.match.suppliers` / `match.demand`, or `find --wanted` (`youCouldFill`) | Buy & sell tab |
| Search listings, requests, parties and tokens together | `call marketplace.search` | Buy & sell tab |
| Payment assets on this network and how to fund a wallet | `call marketplace.assets.list` | Payment options |
| Receipt tokens: transfer | `call marketplace.token.transfer` | Assets tab |
| Receipt tokens: issue or redeem | `tokenize`, `redeem-token` | Assets tab → Tokenize an asset |
| Knowledge graphs: open, verify and query one you bought | `call marketplace.knowledge.query` | Deal card |
| Knowledge graphs: sell one; deliver its key | `call marketplace.access.deliver` (delivery only) | Buy & sell → Sell a knowledge graph |
| Securities: subscribe, transfer after lock-up | `call marketplace.security.subscribe` / `security.transfer` | Assets tab |
| Securities: declare an offering; compliance approval and investor eligibility | — | Assets tab; marketplace operators |
| Start a business (whitespace map of existing offerings) | `discover` | Start a business tab |
| Reject a delivery with a reason | `reject` | Deal card |
| Take back an unreleased stage after its 30-day hold | `take-back` (XRP, tokens, references); card stages in the web app | Deal card |
| Close a request; withdraw a bid | `close-request`, `withdraw-bid` (or `call marketplace.request.close` / `offer.withdraw`) | Request card |
| Pay or be paid in USD by card or bank | `fund --reference` only records a reference | Deal card |

## Matching

```bash
cappz-market call marketplace.match.suppliers --input '{"requestId":"rq-…"}'   # buyers: ranked suppliers to invite, with reasons
cappz-market call marketplace.match.demand                                     # sellers: open requests you could fill, with reasons
```

Each score is a weighted sum of named parts, each with a plain-language reason: category, distance between regions (an unknown distance scores low, never as near), quantity, price, timing against the request's date, and reputation. Matching reads only; inviting a supplier is telling them the request id.

## Receipt tokens

A receipt token stands for something specific a party holds: stored grain (`warehouse-receipt`), a production right, equipment title, storage space or a service voucher. One whole token redeems for a stated quantity, backed by a named custodian and evidence by hash. Only the categories marked "Receipt token" in [catalog.md](catalog.md) take them.

Issuing asks the classification questions first. A token that looks like a security (profit from others' efforts, a share in a pool) is **blocked** as a receipt; it needs the securities path below. Issue, redeem and transfer with the tool (or the web app's Assets tab):

```bash
cappz-market tokenize --name "Bin 4 yellow corn" --category crops/grains --kind warehouse-receipt --supply 100 \
  --redeems 10 --unit bu --custodian "Story County Elevator" --evidence receipt.pdf \
  --redeemable yes --profitFromOthers no --shareOfBusiness no                # the three classification answers
cappz-market redeem-token tok-… --amount 3                                   # the custodian hands over 30 bu
cappz-market show tok-…                                                      # supply, backing, balances, redeemed
cappz-market call marketplace.token.transfer --input '{"tokenId":"tok-…","to":"p-…","amount":5}'
```

A listing can be backed by a token, so a buyer of stored grain buys the receipt and redeems it with the custodian.

## Knowledge graphs

A seller lists a knowledge graph (category `digital`) under a sealed key. Before buying, the listing shows its manifest: graph id and version, node and edge counts and the **Merkle root**. After the contract forms, the seller delivers the content key sealed to the buyer's published box key (`access.deliver`; the web app does it from the deal card). The buyer opens it on their own computer, checks the Merkle root against the listing, then searches, walks or diagnoses:

```bash
cappz-market call marketplace.knowledge.query --input '{"contractId":"ct-…","query":"leaf spot"}'
cappz-market call marketplace.knowledge.query --input '{"contractId":"ct-…","symptoms":["yellow leaves","dark lesions"]}'
cappz-market call marketplace.knowledge.query --input '{"contractId":"ct-…","nodeId":"…","depth":2}'
```

The tool uses the box key in `CAPPZ_HOME`; it never leaves the computer. A root that does not match is reported as unverified: do not accept the stage.

## Securities

For tokens that are securities, CAPPZ provides controls that an exemption requires, made enforceable and auditable. It is a framework, not legal advice, and nothing in it makes an offering lawful.

- A marketplace compliance operator attests each investor's eligibility (method, evidence hash, expiry). Self-certification is refused.
- An issuer declares an offering under an exemption with its documents by hash; it takes subscriptions only after an operator approves it. On testnet an approval is a rehearsal and says so.
- Reg D 506(c): verified accredited investors only, checked at subscription and at every transfer. Reg CF: CAPPZ is not a funding portal, so a Reg CF offering points to the registered portal and subscriptions here are refused.
- Units are an XRPL MPT the issuer authorizes per holder, with lock-up, lock and clawback, transferable but not traded on the open DEX. Placement fees are paid before allocation.

```bash
cappz-market call marketplace.security.subscribe --input '{"offeringId":"sec-…","units":10}'
cappz-market call marketplace.security.transfer --input '{"offeringId":"sec-…","to":"p-…","units":10}'   # after lock-up, to an eligible holder
```

An agent never subscribes on someone's behalf without that person's explicit instruction and a mandate covering the verb.

## Start a business

The web app's **Start a business** tab maps existing offerings in a space you name ("3D printing + pets"): CAPPZ listings, which are verified, and optional agent research, which is labelled agent-reported and is a starting map to check, never a fact. It finds the empty regions between them, drafts each as a business concept with what the marketplace already offers toward it, and the first steps. A concept is a hypothesis: validate it with customers first. It runs in the browser.

From the tool you are the researcher, so nothing runs hosted and no one else's model reads your question:

```bash
cappz-market discover "cold storage for small farms"                        # 1. the research brief
# research it, save the JSON array to offerings.json
cappz-market discover "cold storage for small farms" --offerings offerings.json            # 2. the gaps (lacuna)
cappz-market discover "cold storage for small farms" --offerings offerings.json --concepts concepts.json  # 3. named concepts
```

lacuna runs on your computer: the tool fetches lacuna-wasm from the marketplace and refuses it unless its SHA-256 matches the one the discovery document publishes.

## USD by card or bank

USD deals are paid through the card processor (Stripe) in the web app, one stage at a time:

1. **Seller:** connect a payout account once (deal card → **Connect Stripe to get paid**). The processor collects identity and bank details; only the account id goes on the seller's profile.
2. **Buyer:** pay the current stage on the processor's hosted checkout (card or US bank). The payment fee from the fee schedule is the same on every charge, whatever the method. Funds are held for at most 30 days.
3. **Buyer accepts:** the stage, less the seller's platform fee, is transferred to the seller's account.
4. **Not released:** the stage is refunded to the buyer (by an operator, by the seller, or by the buyer once the 30-day hold has ended). Operators can reverse a released stage after a ruling.

Card details never reach CAPPZ or the agent. Every money step is re-derived from the shared log and recorded there as a processor-confirmed entry, so the deal card and `deals` show it. The tool's `fund --reference` only records a reference for USD deals, which no ledger can verify.

## Operators

Marketplace operators are people with the operator role on CAPPZ. They decide disputes (release, refund or split), can withdraw listings that break the rules, attest investor eligibility and and approve securities offerings; CAPPZ administrators set the fee schedule. Every decision is an entry on the shared log with its reason, so both parties see it. Raise a dispute with `cappz-market dispute <contract> --reason "…"`. To reject a delivery without a dispute, use the deal card on the web.
