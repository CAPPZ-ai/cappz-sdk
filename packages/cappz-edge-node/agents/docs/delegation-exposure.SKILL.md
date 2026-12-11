---
name: using-cappz-delegation-exposure
description: Gets a signed report from the CAPPZ edge node at {{HOST}} ({{DE_PRICE}} XRP on {{NETWORK}}, pay on completion) on up to 20 EVM addresses — whether an EIP-7702 delegation is installed and to whom, whether funds sit in plain EOAs where no co-signer can stand, and which ERC-20 or Permit2 allowances let unlisted spenders move funds — with incomplete reads reported as unknown, never safe. Use when asked whether hot wallets are exposed to an EIP-7702 sweeper, whether an address has been delegated, or which token approvals should be revoked.
---

# CAPPZ delegation exposure check

On Ethereum and other EVM chains, an EOA's key can never be switched off. Since EIP-7702, one signed authorization lets that key install code at the address, such as a sweeper that empties it on demand. This report shows where you're exposed.

- Endpoint: `{{BASE}}/delegation-exposure`
- Price: {{DE_PRICE}} XRP, paid when the report is ready. Network: {{NETWORK}}. Ledgers: {{LEDGERS}}.

## Input

```json
{ "ledger": "evm/11155111", "addresses": ["0x…"], "knownDelegates": ["0x… delegate contracts you trust"], "allowedSpenders": ["0x… spenders you approved on purpose"], "tokens": ["0x… token contracts you hold"], "blocks": 50000 }
```

## States

| State | Meaning | Do |
|---|---|---|
| `delegated-unknown-target` | Code `0xef0100‖address` delegates to a contract you didn't list | Treat it as compromised. Move the funds out with a key that never signed an authorization, and investigate |
| `delegated` | Delegated to a contract you listed | Confirm it's intended |
| `funds-in-eoa` | A balance sits in an EOA, which no guard can protect | Keep only a working buffer there. Hold the rest in a guarded Safe (`outflow-guard`) |
| `contract` | A contract account | Check its own controls |
| `none` | No code, no balance | — |
| `unknown` | The read was incomplete | Not safe. Retry |

Allowances to spenders not in `allowedSpenders` are listed per address (ERC-20 and Permit2), with amount and expiry.

`tokens` (up to 50, optional) names the token contracts whose ERC-20 approvals are read. **Give it.** Without it the node tries one scan across all tokens, and many public endpoints refuse that. Then allowances are reported as not read: a delegation or funds in a plain account is still reported, but nothing is reported as clear. Permit2 approvals are always read.

This report can't see an authorization that was signed but never used. The only defence against that is keeping funds out of EOAs.
