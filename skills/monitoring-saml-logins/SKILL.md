---
name: monitoring-saml-logins
description: Sets up and runs ongoing detection for SAML single sign-on abuse with CAPPZ — scheduled reconciliation of SaaS login logs against identity-provider issuance (orphan and replayed logins, gaps reported as gaps), tamper-evident sealed issuance, and SAML Guard alerts (responses the SP accepted that the guard refused, cross-tenant attempts) — and responds when one fires: contain, scope, root cause, record with report hashes. Use when asked to monitor SSO or SAML logins, detect forged or replayed SAML sessions, schedule checks after a SAML incident, investigate a SAML Guard or reconciliation alert, or prove which logins an IdP actually issued. For an independent signed report an auditor, insurer or incident responder can cite, it uses the CAPPZ SAML login reconciliation (2 XRP), with identities hashed on the person's computer.
---

# Monitoring SAML logins

Prevention fails quietly. A SaaS that accepts a forged assertion still writes "successful SSO login" in its own log. Monitoring compares that log with what your identity provider (IdP) actually issued, and watches SAML Guard where it runs. Tools and options: [docs/SAML_GUARD.md](../../docs/SAML_GUARD.md). Choosing safeguards: **securing-saml-sso**.

## Two signals

| Signal | Source | Covers | Cadence |
|---|---|---|---|
| **Reconciliation** (`saml-reconcile.ts`) | IdP sign-in export + SaaS login audit export | Any SP, including third-party SaaS: logins the IdP never issued (`orphan`), one assertion used twice (`reused`) | Daily, or after each export; immediately for an incident window |
| **Guard alerts** (`saml-wizard status --alert`) | `data/saml-alerts.jsonl` on a host running SAML Guard | SPs behind the Guard: responses the SP **accepted** that the Guard refused (shadow), and cross-tenant attempts (any mode) | Every 5 minutes |

## Set up reconciliation

1. **Exports.** Find where each log comes from and how it gets to the monitoring host. Typical sources: the Okta System Log API or export, Entra sign-in logs (Graph `auditLogs/signIns` or the portal download), ADFS events to CSV, and the SaaS admin console's login audit export or API.
   - Use read-only credentials, keep them on the monitoring host, and never put them in the report.
   - If the SaaS export carries the SAML assertion ID, map it (`assertionId`): matching then becomes exact.
2. **Mapping.** Write the SaaS field map (`at`, `subject`, `app`, `where` for SSO-login rows only, plus `ip` and `assertionId` when available). Add `apps.json` so both sides name the application the same way, and `aliases.json` if the SaaS identifies users differently from the IdP.
3. **First run, by hand,** on a week you believe is clean. Expect `clean`, or `gaps-only` while mappings are wrong.
   - An `unmapped-app` means the names don't match, or the app doesn't use SSO. Fix the mapping. Never treat a gap as clean.
   - A real `orphan` in a "clean" week is a finding. Treat it as an incident.
4. **Schedule it.** `saml-wizard monitor` prints systemd timers and cron lines. The reconcile command exits 1 on findings and 2 on gaps only. Page on 1, and open a ticket on 2.
5. **Tamper evidence (recommended).** On the edge node, `saml-reconcile.ts seal --issued <today's IdP export>` as each export arrives, then reconcile with `--sealed`. Someone who can forge logins may also edit IdP logs, and a sealed, chained batch shows the edit.

## A signed, independent report (paid)

When the result has to convince someone else (an auditor, an insurer, a customer, an incident record), run the same reconciliation through CAPPZ:

```
cappz-market saml-reconcile --issued okta:system-log.json --logins csv:saas-audit.csv --logins-map saas-map.json [--apps apps.json] [--aliases aliases.json]
```

- **Privacy.** Every subject, assertion ID, session ID and IP is hashed on this computer under a random salt that never leaves it. The service refuses clear identifiers, and it keeps neither the logs nor the hashes, only their digests and counts.
- **Output.** A report signed with the published CAPPZ key: counts, findings, severity, hypotheses (each marked strong or possible), clusters (one IP behind several users is the strongest sign), and ordered actions. The command checks the signature, then writes a revealed copy with real names next to it. The reveal key is in `~/.cappz/market/saml/`, mode 0600.
- **Sharing.** Share the signed report (hashes only). Keep the reveal key and the revealed copy with the incident owner.
- **Cost.** 2 XRP per run, from the wallet, paid on completion. Run a test on testnet first (`--network testnet`).
- **Size.** One run takes up to 12,000 records per side (about a day for a few hundred users). A longer period is cut into time batches, each its own run and signed report: the tool refuses with the count and the cost, and `--split <n>` agrees to pay for up to n runs. Batches carry the whole export's coverage, its applications and the assertions already used, so the counts equal one run's. The one exception: without assertion IDs, a login just after a cut (within the matching window) may share an issuance with one before it and count as matched; the result lists the cut times. The free local tool has no size limit.

## Set up Guard alerts

Where SAML Guard runs (see **securing-saml-sso**): schedule `saml-wizard status --alert` every 5 minutes. It prints only alerts new since the last run, and exits 1 if there are any. Also check that the guard is reachable: a failed status call is itself an alert, because a stopped guard in front of an SP is an outage or a bypass.

## When something fires

1. **Contain.** Revoke the sessions in question at the SaaS: orphan or reused logins from reconciliation, or the subject hash plus tenant from a Guard alert. If a Guard tenant is still in shadow and the reason is attack-class (`cross-tenant`, `bad-signature`, `bad-digest`, `replayed`, wrapping), propose enforcing that tenant now, with `--force --reason "incident <ref>"`. Ask the person first: it changes production login.
2. **Scope.** Reconcile the affected application over the whole suspected window, not just the alert's time. List orphan subjects, source IPs and times.
3. **Root cause.** The reason names the check the SP skipped: tenant binding, addressing (audience, recipient, destination), signature, time or one-time use. Hand off to **securing-saml-sso** for the fix-or-safeguard decision.
4. **Record.** Put the reconciliation `reportHash` and the Guard report hash in the incident record, with which export files (and their hashes, `inputHashes`) they came from.

Report to the person in plain words: how many logins, which users (by name only where they are allowed to see it), when, what was done, and what stays open. Never paste assertions, NameIDs or session cookies into chat or tickets.

## Keep it honest

- **A quiet monitor isn't proof.** Check monthly that both exports still arrive and still map: `gaps-only` that grows, or zero logins on a busy app, means the pipeline broke.
- **Clock drift between the IdP, the SaaS and the host** shows up as orphans near the window edge. Fix the clocks before widening `--window-min`.
- **Credentials and certificates change.** Keep the IdP and SaaS export credentials and the IdP certificate pins on the same calendar as their expiry, and watch the doctor's `pin-expiring` warning.
