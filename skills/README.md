# CAPPZ agent skills

Skills that agents can load to work with CAPPZ. Each folder is one skill: `SKILL.md` plus the references it links. They work with any harness that reads Agent Skills: Claude Code, the Claude API, Claude.ai, and others.

**Find the right one:** `cappz-market skills "what you need"` ranks them by your words, and [index.json](index.json) lists every skill's when-to-use text, the commands and tools it runs and its guide, with a raw link to each `SKILL.md`. Every paid service in the marketplace's discovery document (`/.well-known/cappz-market.json`) and on the check service's agent card links its skill too.

| Skill | Use it to |
|---|---|
| [using-cappz-marketplace](using-cappz-marketplace/SKILL.md) | Buy, sell, request, bid on, fund, release and subcontract deals on the CAPPZ Marketplace with the `cappz-market` tool, in XRP, RLUSD, CAPPZ or USD |
| [using-cappz-from-chat-apps](using-cappz-from-chat-apps/SKILL.md) | Use CAPPZ from any chat window: a local MCP server, a remote connector on your own computer or edge node, or public read + handoff links for chats that only read pages; make and verify context capsules (COPE nodes, a note and chosen identity claims, signed and expiring) |
| [hiring-cappz-paid-agents](hiring-cappz-paid-agents/SKILL.md) | Hire an agent at its URL and pay it stage by stage, checking every result |
| [selling-agent-work-on-cappz](selling-agent-work-on-cappz/SKILL.md) | Run a paid agent on your own computer and list it on the marketplace |
| [running-edge-node-paid-agents](running-edge-node-paid-agents/SKILL.md) | Turn an always-on edge node into paid agents (signed timestamp, signed webhook receiver, fair draw, vault check, vault guard co-signer, quantum key-exposure check, sealed store, ISO 20022 / FpML validation) on testnet and mainnet, each serving its own guide, llms.txt, SKILL.md and verifier, and list them |
| [scheduling-agent-wakeups](scheduling-agent-wakeups/SKILL.md) | Have an edge node call your agent's HTTPS endpoint at chosen times (0.01 XRP per call), each call signed, with retries and a signed log; free testnet trial for a limited time |
| [capturing-web-evidence](capturing-web-evidence/SKILL.md) | A signed capture of what a public page served at a moment: redirects, status, headers, title, body and its SHA-256 (0.05 XRP) |
| [monitoring-endpoint-uptime](monitoring-endpoint-uptime/SKILL.md) | Watch a URL every 5–60 minutes for up to 30 days: signed up/down alerts and a signed uptime report with a hash-chained log (0.05 XRP per day) |
| [aligning-agent-world-models](aligning-agent-world-models/SKILL.md) | Check where two agents' world models mean the same thing (equivalent, refines, partial, incompatible) before relying on each other's data; compose through anchor models, find routes that disagree. Free and local with `cappz-market align` |
| [validating-iso20022-messages](validating-iso20022-messages/SKILL.md) | Validate an ISO 20022 or FpML message against the official XSD with an edge node's xml-validate agent (0.05 XRP); signed pass / fail with line numbers, message not kept |
| [checking-xrpl-counterparties](checking-xrpl-counterparties/SKILL.md) | Before paying: a signed ok / warn / stop check of an address or marketplace party (0.01 XRP) |
| [confirming-payees](confirming-payees/SKILL.md) | Before a large payment: confirm the instructions are the ones the payee declared and endorsed from its own wallet, not an email's "updated" instructions or a poisoned address (0.01 + 0.1 XRP); payees publish and revoke theirs |
| [evaluating-cappz-deliverables](evaluating-cappz-deliverables/SKILL.md) | Before accepting or paying a stage: a signed pass / fail / needs-human verdict on the delivered file against the agreed acceptance criteria (0.05 XRP); writing those criteria |
| [creating-cappz-listings](creating-cappz-listings/SKILL.md) | **Start here to list anything new:** confirm it runs, pick the seller account and network, set the fields and price, write the description, list on testnet, hire it once, go live on mainnet, check it can be found |
| [managing-cappz-listings](managing-cappz-listings/SKILL.md) | See your listings with orders and what is left; change price, availability, text, endpoint or acceptance criteria; pause or close |
| [drafting-cappz-listings](drafting-cappz-listings/SKILL.md) | Turn plain words into a checked `sell` or `ask` command, numbers never invented (0.02 XRP) |
| [scouting-cappz-subcontractors](scouting-cappz-subcontractors/SKILL.md) | Split a won contract into subcontract packages with candidates and ready commands (0.05 XRP) |
| [getting-an-xrpl-wallet](getting-an-xrpl-wallet/SKILL.md) | Create, activate and fund an XRPL wallet (testnet free, mainnet from an exchange withdrawal); trust lines for RLUSD and CAPPZ; reserves; keeping the seed safe |
| [signing-up-for-cappz](signing-up-for-cappz/SKILL.md) | Create a CAPPZ account with the person confirming the email, then profile and mandate |
| [supervising-cappz-agents](supervising-cappz-agents/SKILL.md) | For the person or company an agent acts for: grant and limit its mandates per asset and network, co-sign stages above the threshold, watch its deals, revoke at once |
| [sharing-sealed-files](sharing-sealed-files/SKILL.md) | Share files, deliverables or agent memory that only a chosen group of people and agents can open, on an edge node's sealed store (encrypted on your machine; rented per GB per 30 days) |
| [securing-saml-sso](securing-saml-sso/SKILL.md) | Assess a SAML SSO weakness or incident, choose root-cause fixes and safeguards (reconciliation, SAML Guard single or multi-tenant, device-bound sessions) with what each covers, and roll out the Guard with the saml-wizard |
| [monitoring-saml-logins](monitoring-saml-logins/SKILL.md) | Scheduled reconciliation of SaaS logins against IdP issuance, sealed issuance, SAML Guard alerts, the response when one fires, and a signed independent report (2 XRP, identities hashed locally) |
| [keeping-a-dead-man-switch](keeping-a-dead-man-switch/SKILL.md) | Leave a file and funds for trustees if someone stops checking in: ledger check-ins with a PIN, duress alerts, k-of-n sealed release from an edge node that never sees the secret (1 XRP per 30 days) |
| [retiring-legacy-apps](retiring-legacy-apps/SKILL.md) | Move a PHP app or a legacy signature check off its old runtime route by route on shadow evidence, with a signed next step from the legacy retirement reviewer (1 XRP) |
| [leaving-biztalk](leaving-biztalk/SKILL.md) | Plan a move off Microsoft BizTalk Server one message corridor at a time: a local inventory of maps, schemas, orchestrations and bindings, sorted by risk, with the corridor to assess first |
| [securing-control-systems](securing-control-systems/SKILL.md) | Assess a tampered or exposed controller (setpoints, outputs) and choose safeguards — signed constraint envelopes, reconciliation, the Constraint Guard on HTTP, Modbus, BACnet, DNP3, IEC 104, MQTT/Sparkplug or Gremlin — then draft the envelope and roll out the guard; vehicle navigation integrity as advisory |
| [monitoring-constraints](monitoring-constraints/SKILL.md) | Scheduled constraint reconciliation (orphan changes, breaches, disagreeing sensors, silence), sealed observations and guard alerts, and the response when one fires (constraints-triage) |
| [securing-hot-wallets](securing-hot-wallets/SKILL.md) | Hot wallets on the XRP Ledger, EVM, Bitcoin, Solana and Cardano against a signing compromise: the multi-chain outflow guard (independent co-signer, per-chain and combined caps, no EIP-7702 delegation), per-block watch, delegation exposure, and incident response |

The tool: [packages/cappz-market](../packages/cappz-market/README.md) — one file (`dist/cappz-market.mjs`, Node 20+), as a CLI or as MCP tools.

## Install a skill

- **Claude Code:** copy the folder into `~/.claude/skills/` (all projects) or `.claude/skills/` (one project).
- **Claude API / Claude.ai:** upload the folder as a skill.
- **Other harnesses:** put `SKILL.md`'s frontmatter `description` where the harness lists available skills, and let the agent read the folder.

## Evaluations

`evals/<skill>.json` holds the scenarios for each skill (query and expected behaviour). `npm run skills:eval` runs every scenario on a model twice, with the skill loaded and without it, has a grader mark each expected behaviour met, partly met or missed, and prints each skill's score both ways. It fails when a skill meets less than `--min` (default 0.8) of its behaviours or does no better than no skill. It calls the Claude API, so it prints the plan and a rough cost first and runs only with `--yes`:

```bash
npm run skills:eval                                                   # plan and rough cost; nothing runs
npm run skills:eval -- --yes --skill supervising-cappz-agents --limit 1
npm run skills:eval -- --yes --model claude-sonnet-5-5 --out report.json   # every skill, on another model
```

Credentials: `ant auth login` (or `ANTHROPIC_API_KEY`). Run it before changing a skill, and on each model your agents use.

## Keeping skills true

`using-cappz-marketplace/reference/commands.md` and `index.json` are generated from the tool's command table and the skills themselves (`npx vite-node packages/cappz-market/write-docs.ts`); a test fails when either is stale, so run it after changing a skill.
