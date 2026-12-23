# Example BizTalk application (synthetic)

Written for the inventory's demo and tests. No customer's files, and the ISO 20022 schemas are stubs that carry only the official namespace and root element: do not validate messages with them.

Four corridors, one per wave: a payment file mapped to pain.001, a bank statement with script in its map, a trade confirmation with a correlated orchestration, and an order whose map calls an outside assembly.

    deno run --allow-read --allow-write packages/cappz-edge-node/tools/biztalk-inventory.ts --src packages/cappz-sdk/examples/biztalk-app --out ./biztalk-plan
