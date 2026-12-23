# Move off BizTalk, one corridor at a time

Try the inventory in your browser: https://cappz.ai/gtm/biztalk-migration (files are read on your device and never uploaded).

BizTalk Server 2020 is the last version. Microsoft plans to stop selling it on March 31, 2027. Mainstream support ends April 11, 2028 and extended support ends April 9, 2030 ([end-of-sale announcement](https://techcommunity.microsoft.com/blog/integrationsonazureblog/biztalk-server-2020-end-of-sale-announcement/4551317), [lifecycle update](https://techcommunity.microsoft.com/blog/integrationsonazureblog/microsoft-biztalk-server-product-lifecycle-update/4478559)). Check the dates for your own licence and edition with Microsoft.

A **corridor** is one message flow: the port it arrives on, the maps and orchestrations it passes through, and the ports it leaves by. Moving one corridor at a time keeps every step small enough to compare and to undo.

## What exists today

| Step | What CAPPZ gives you |
|---|---|
| Inventory and order | The `biztalk-inventory` tool below. It reads your files and writes a plan |
| Rebuild the map and process | **Your work, or an assessment with us.** Maps and orchestrations are not converted automatically |
| Compare with BizTalk | For flows exposed over HTTP, the route host shadows a new route beside the old one ([MOVE_OFF_PHP.md](MOVE_OFF_PHP.md)). For files, queues and SFTP you compare recorded outputs yourself |
| Check ISO 20022 and FpML messages | The edge node's `xml-validate` agent, against the official schemas |
| Keep both sides on the same version | Replicator |

## Run the inventory

1. Copy the BizTalk solution folder: `.btproj`, `.btm`, `.xsd` and `.odx` files.
2. Export the bindings (BizTalk Administration → the application → Export → Bindings) and put the `.xml` file in the same folder. Corridors come from the bindings; without them you get maps and orchestrations only.
3. Run:

```sh
deno run --allow-read --allow-write packages/cappz-edge-node/tools/biztalk-inventory.ts --src ./MyBizTalkApp --out ./biztalk-plan
```

It writes `PLAN.md` and `inventory.json`. It changes nothing and makes no network calls. To try it first, use `--src packages/cappz-sdk/examples/biztalk-app` (synthetic files).

From code: `inventoryBiztalkApp({ files })` in `@cappz/sdk/port`. BizTalk saves maps as UTF-16, so decode file bytes with `decodeBiztalkText`.

## Read the plan

| Wave | Meaning |
|---|---|
| 1 · Direct | Links and built-in functoids, no orchestration |
| 2 · Orchestrated or scripted | An orchestration, or script inside a map |
| 3 · Stateful | Correlation, transactions, compensation, parallel branches, listen shapes or the rules engine |
| 4 · Outside code or missing files | External assemblies, custom or database functoids, or a file the plan needs and did not get |

The corridor to assess first is one with all its files, in the lowest wave, with the least effort. Effort (S, M, L) counts links, functoids and shapes. It is a sorting aid, not an estimate in days.

## Limits

- It reads files and runs nothing. "Detected" is not "proven".
- It follows only links the export states. A send port that subscribes by message type or another property is listed as not traced. Ask the people who operate it.
- Without `.btproj` files, a map is matched by a unique file name, and the plan says so.
- Older map files don't name their functoids, so a database lookup in one shows only as a functoid.
- Custom pipelines, business rules policies, BAM, EDI agreements and parties are not read.
- Addresses and transport settings are never reported, because bindings hold server names and credentials. Port, map and type names are reported, so treat the plan as internal.
- Tested on the synthetic example and on three public BizTalk codebases: 56 maps, 41 orchestration files and 214 schemas, all read without an error. It has not yet been run on a production estate.
