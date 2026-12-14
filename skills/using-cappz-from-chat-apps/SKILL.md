---
name: using-cappz-from-chat-apps
description: Connects an AI chat to CAPPZ even when it cannot run a local tool. Covers a local MCP server, a remote MCP connector on the person's own computer or edge node, and handoff links plus the public market read for chats that only read pages and write links. Also makes and checks context capsules: the person's COPE nodes, a note and chosen identity claims, signed and expiring. Use when someone asks to use CAPPZ or the CAPPZ Marketplace from claude.ai, ChatGPT, Grok, Gemini or any chat window, to connect it as a connector, or to share or verify their CAPPZ context, COPE or identity in a chat.
---

# Using CAPPZ from chat apps

CAPPZ keeps keys and private values with the person. A chat reaches CAPPZ in one of three ways, depending on what it can do. None of them puts a key in the chat.

## Pick the way in

| The chat can… | Way in |
|---|---|
| start a local process (Claude Code, Claude Desktop, Cursor, Windsurf) | local MCP: `npx -y @cappz/market mcp` (see **using-cappz-marketplace**, reference/mcp.md) |
| add a remote MCP connector by URL (claude.ai, ChatGPT, API clients) | the hosted marketplace connector `https://check.cappz.ai/mcp`: no setup, no sign-in; reads, handoff links, capsule checks, skills |
| add a connector, and the person wants the chat to act with their own keys | the person runs `cappz-market mcp --http` on their own computer or edge node, behind their own HTTPS, and adds the printed URL as a connector |
| only read web pages and write links | public read + handoff links (below) |

If you are not sure what the chat can do, use public read and handoff links: they work everywhere.

## Hosted connector (nothing to set up)

Add `https://check.cappz.ai/mcp` as a custom connector. It offers `market_find`, `market_show` (for a party: its declared signing key and mandates), `market_reputation` (signed), `market_fees`, `market_stats`, `market_link`, `market_verify-capsule` and `market_skills`. Before trusting a counterparty, read `market_reputation` and `market_show`; for a paid check before paying, the person runs `cappz-market check`. It holds no keys, so it cannot buy, sell, sign or pay: for every action, give the person the handoff link from `market_link` or from a find result. The same connector may also be served from someone's own node (`cappz-market connector`, at `https://<their-host>/mcp`): same tools, same rules; a reputation attestation from it is signed by that node's attestation key (shown at its `/health`), not CAPPZ's. If the attestation names a `signerDeclaration`, the person can check which XRPL account declared that key with `npx -y @cappz/market verify-reputation @attestation.json`; without one, treat it as signed but unbound.

## Own connector with keys (the person sets it up)

```
Remote connector:
- [ ] On their computer or edge node: cappz-market mcp --http --port 8765
- [ ] Their own HTTPS in front of it (reverse proxy or tunnel they run)
- [ ] In the chat app: add a custom connector with https://<their-host>/mcp/<token>
- [ ] Check: the chat lists market_setup, market_find, market_link …
```

- The connector URL contains the token: it is a password. Never paste it into a chat transcript, a ticket or a public page. To rotate it, delete `CAPPZ_HOME/mcp-token` and restart.
- Over HTTP, mainnet money is refused unless the person started the server with `--allow-mainnet-money`. Even then, every money tool still needs `yes=true` after the person agrees in the chat. Without that flag, make a handoff link for them to confirm on cappz.ai.
- Do not ask the person to open the server to the internet without a token, or to put it on CAPPZ's servers. It runs on their own computer.

## Chats that only read pages: public read and handoff links

Read the market (no sign-in, nothing written):

- `https://check.cappz.ai/testnet/market?q=<words>&format=text` for what is for sale; add `&wanted=true` for open requests. Use `mainnet` for the live market.
- `https://check.cappz.ai/<network>/market/<id>?format=text` for one listing, request or party.

Every result carries a handoff link. To act, give the person a link and say what it will do:

- **find**, **show**, **buy** a listing, **ask** (post a request) or **sell** (list something).
- With the tool: `cappz-market link buy --listing l-… --quantity 2 --network mainnet`, or `link ask --title "…" --category services --quantity 1 --unit job --max-price 50 --by 2027-01-31`. It returns the URL and one sentence saying what it does.
- Without the tool: use a `buy` or `open` link from the public read as it is. Do not build handoff links by hand.

The page opens with the form filled in and the words "prepared by an AI chat, nothing done yet". The person reviews it, signs in and confirms with their own wallet. A handoff link carries no keys, no amounts to sign and no transaction, so it can't move money by itself. Never tell the person a deal is done because they were given a link: it is done only when they confirm it and the market shows it.

## Chat sessions: several paid actions, transaction ids only

When the person wants a chat to chain paid actions (for example several jobs from one paid agent), use a chat session instead of asking for keys:

1. **Open.** The person's wallet signs one transaction that names who may be paid, the most in all (XRP) and for how long (at most a week). Give them a `session` handoff link (`market_link` with `{"kind":"session","pay":["r…"],"cap":0.5,"hours":24}`), or they run `cappz-market session-open --pay r… --cap 0.5 --hours 24`. They give you back the reference `xrpl:<network>:<hash>`.
2. **Each paid action** is a payment the person signs with the same wallet: a `session-pay` link (`{"kind":"session-pay","session":"xrpl:…","to":"r…","amount":0.05,"tag":123}`) or `cappz-market hire <agent> --session xrpl:… --max …`. You receive only the transaction hash.
3. **Check** with `market_session` (state, spent, left) and `market_session-check` (does this transaction count). Report the state and the reason; `accepted` is the only state that counts.

Hold only the reference and transaction hashes. Never ask for a seed or key: a session is useful precisely because every payment still needs the person's own signature, and they can end it at any time (`session-close`).

## Context capsules: bring the person's own context

A capsule is what the person chooses to share: the COPE nodes they work from, a note, and identity claims they decide to disclose. It is signed by their identity key and expires (one hour by default).

Make one, on the person's computer:

```bash
cappz-market capsule --cope "m/44'/144'/100'/cope/local-first/2026-12-01=Local first" --note "I run an edge node; prefer testnet first." --minutes 60
cappz-market capsule --sd-jwt @my-claims.txt --aud <verifier's aud> --nonce <verifier's nonce>   # answering a verifier who asked
cappz-market capsule --party ...   # also names their marketplace party (signed in; their profile declares this key)
```

- `--sd-jwt` takes an SD-JWT they hold (`issuerJWT~disclosure~…~`). Include only the disclosures to reveal; the capsule binds them to itself.
- A capsule is signed, not secret: include only what the person would say in that chat.

Read one someone pasted:

```bash
cappz-market verify-capsule @pasted.txt [--aud …] [--nonce …]
```

Report each part on its own; never collapse them into "verified":

- `state`: `valid`, `expired`, `bad-signature`, `nonce-mismatch`, `audience-mismatch`, `malformed`. Only `valid` counts.
- `signedBy`: the signature proves who assembled the capsule, not that its contents are true.
- `party`: `declared-on-profile` means the marketplace party's profile declares the same key; `other-key`, `no-declaration` and `unknown-party` mean the party name proves nothing.
- `cope`: named by the holder. Look each node up before relying on it.
- `claims`: `verified` (an issuer vouches, at the given level) is different from `self-asserted`. If `boundToHolder` is false, ignore the claims.
- No verifier nonce: a copy can be pasted again until it expires. When it matters, give the person a nonce, ask for a capsule with `--nonce`, and verify with the same `--nonce`.

If you cannot run `verify-capsule` (a chat with no tools), say so. Treat the readable lines above the signed block as unverified, and ask the person to run it, or to use a connected tool.

## Questions and bug reports to CAPPZ

A signed-in person can open a support thread from any MCP client with keys or the terminal: `cappz-market feedback --subject "…" --message "…" [--kind bug]`, then `feedback-threads` and `feedback-reply <thread> --message "…"`. Only they and CAPPZ see it. From a keyless chat, point them to https://cappz.ai/support.

## What needs the person

- Starting the HTTP server, putting HTTPS in front of it and adding the connector.
- Opening a handoff link and confirming it, signing in and signing with their wallet.
- Deciding what goes in a capsule, especially identity claims.
- Any mainnet money, every time.
