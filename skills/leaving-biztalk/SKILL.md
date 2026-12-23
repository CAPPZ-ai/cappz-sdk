---
name: leaving-biztalk
description: Plans a move off Microsoft BizTalk Server one message corridor at a time with CAPPZ — inventories maps (.btm), schemas, orchestrations (.odx) and exported bindings locally, links each receive port to its maps, orchestrations and send ports, sorts corridors by risk, and names the one to assess first with what is missing. Use when asked about BizTalk end of support or end of sale, a BizTalk migration or replacement, which BizTalk map, orchestration or interface to move first, or to inventory a BizTalk application or bindings file.
---

# Leaving BizTalk

The rule: **one corridor, proven beside BizTalk, before the next.** Full guide: [docs/MOVE_OFF_BIZTALK.md](../../docs/MOVE_OFF_BIZTALK.md).

## Steps

1. **Collect the files.** The solution folder (`.btproj`, `.btm`, `.xsd`, `.odx`) and an export of the application's bindings (`.xml`). Bindings can hold server names and credentials: keep them on the person's machine and never paste them into a chat.
2. **Inventory** (free, local, changes nothing):
   `deno run --allow-read --allow-write packages/cappz-edge-node/tools/biztalk-inventory.ts --src ./MyBizTalkApp --out ./biztalk-plan`
3. **Read `PLAN.md`, warnings first.** No corridors means no bindings file. "Not traced" means a send port subscribes by something other than the receive port name: ask who operates it, do not guess. "Missing" means a file to find before estimating.
4. **Pick the first corridor.** The plan suggests one with all its files and the lowest wave. Check with the person that it matters enough to be worth proving and is safe enough to be first.
5. **Collect real messages** for that corridor, including failures and partner exceptions, and record what BizTalk sends for each. That output is the acceptance test.
6. **Rebuild and compare.** Rebuild the map and the process, run them beside BizTalk, and compare every output. ISO 20022 and FpML messages can be checked with the skill validating-iso20022-messages. HTTP flows can be shadowed as in retiring-legacy-apps.
7. **Switch** only when the comparison is clean, with BizTalk ready to take the corridor back.

## Keep it honest

- Nothing is converted automatically. Say so before anyone plans around it.
- Waves and effort sort corridors. They are not days or prices.
- Pipelines, business rules policies, BAM, EDI agreements and parties are not read. Ask about each.
- Azure Logic Apps is Microsoft's recommended successor. Name it as an option, and compare on what the corridor needs: where the data may live, who runs it, and what evidence is kept.
- Quote support dates from Microsoft's lifecycle page, not from memory.

Report in plain words: how many corridors, which one first and why, what is missing, and what the person must decide.
