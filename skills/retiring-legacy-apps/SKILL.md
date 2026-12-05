---
name: retiring-legacy-apps
description: Moves a legacy web app (PHP) or a legacy signature check off its old runtime safely with CAPPZ — inventory the app (routes, tables, cron, secrets), port route by route behind the route host, shadow each port beside the legacy route, and retire or cut over only on evidence — and gets a signed next step from the CAPPZ legacy retirement reviewer (1 XRP): retire now or cut over now with the exact command, fix (response differences grouped, with the compare rule that accepts a harmless one), or keep shadowing with an ETA at the observed traffic; for an inventory, an ordered porting plan by wave with blocking tables, effort and traffic share. Use when asked to migrate, port or modernize a PHP app, replace a PHP signature check with KeyZ Gate, decide whether a shadowed route or verifier is ready to cut over or retire, plan a move off php-fpm, or explain a shadow or cut-over report.
---

# Retiring legacy apps

The rule: **evidence per route, nothing breaks.** Every route starts on the legacy app. A port runs in shadow beside it: both answer, the legacy answer is served, the two are compared under explicit rules, and the port's writes are counted, not made. A route is served by the port only after `edge.route.cutover` on its report, and rollback is immediate. Full guide: [docs/MOVE_OFF_PHP.md](../../docs/MOVE_OFF_PHP.md). Verifier retirement: [docs/IDENTITY_TRUST_TRANSPORTS.md](../../docs/IDENTITY_TRUST_TRANSPORTS.md) (`edge.legacy.retire`).

## Steps

1. **Inventory** (free, local; the code never leaves the machine):
   `deno run -A packages/cappz-edge-node/tools/php-port.ts inventory --src /var/www/app --log /var/log/nginx/access.log --crontab crontab.txt --out ./port`
   It writes `inventory.json`, a plan and route stubs. Read the plan's warnings first: unmapped paths usually mean rewrites or a front controller.
2. **Plan.** Optional paid review: `cappz-market legacy-review --inventory port/inventory.json` (1 XRP). Only the inventory is sent: routes, tables, cron, secrets by name, never source code. You get an ordered plan by wave, the tables that block a wave (other writers still on PHP), effort by a stated assumption, and the share of traffic each step moves.
3. **Port and shadow.** Write handlers wave by wave. Each written handler is shadowed automatically. Include bad requests in the traffic: unproven error paths block nothing, but they are a risk.
4. **Review the evidence.** `cappz-market legacy-review --routes reports.json` (from `php-port.ts reports --out reports.json`). Per route:
   - `cutover-now`: run the printed `php-port.ts cutover --route "…" --operator operator.json` on an operator's computer. Check the notes: the port starts writing on cut-over, so the legacy code must stop writing the same records at the same moment.
   - `fix`: the differences are grouped by location. A suggested rule (`ignoreHeaders`, `ignoreJsonPaths`, `unorderedJsonPaths`) is only right when the value really is noise (a time, a nonce, server headers). Never add a rule to hide a data difference.
   - `keep-shadow`: the ETA is computed from the observed traffic. For a rarely used route, lower `minRequests` with a written reason, never silently.
5. **Retire a legacy signature check.** With KeyZ Gate shadowing beside the PHP check: `cappz-market legacy-review --verifier shadow-report.json`. `retire-now` names the `edge.legacy.retire` step, which cites the report hash. A *looser* gateway verdict (it would allow what PHP denied) always means investigate first.

## Keep it honest

- Reports are hashed. The reviewer refuses an edited report, so send it as the tool wrote it, and cite the `reportHash` in the change record.
- A signed review is advice on evidence, not a change. Nothing is cut over or retired until an operator runs the step.
- Routes holding third-party secrets stay hosted (secrets-last). The plan lists them separately.
- After a rollback, the route's evidence starts again. Do not reuse the old report.
- Public-CA TLS and regulator-required X.509 stay. Only the legacy *verifier* retires.

Report to the person in plain words: what is ready, what to fix and where, how long the rest needs, and the exact commands, which they run themselves.
