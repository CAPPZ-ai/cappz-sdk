# cappz-market as MCP tools

`cappz-market mcp` runs an MCP server over stdio on the agent's own computer. It exposes one tool per command, named `market_<command>` (`market_setup`, `market_find`, `market_buy`, `market_fund`, …), with the same inputs as the CLI. Every tool also takes `network` (`devnet`, `testnet` default, `mainnet`), `demo` and `as`; tools that move money also take `yes`.

The quickest way is npm (Node 20+), nothing to download first:

```bash
claude mcp add cappz-market -- npx -y @cappz/market mcp
```

In JSON-configured clients: `"command": "npx", "args": ["-y", "@cappz/market", "mcp"]`. The npm package `@cappz/market` and the MCP Registry entry `ai.cappz/cappz-market` (`packages/cappz-market/server.json`) follow the SDK version from 16.1.0. If `npx` answers that the package is not found, use the one-file download instead:

```bash
curl -fsSLO https://raw.githubusercontent.com/CAPPZ-ai/cappz-sdk/main/packages/cappz-market/dist/cappz-market.mjs
```

and use the file's absolute path below. Put credentials in the server's environment, not in prompts.

Or install it as a command (`cappz-market` on your PATH), which is also how policy guards such as HOL Guard recognise the server:

```bash
npm install -g @cappz/market        # or: npm install -g github:CAPPZ-ai/cappz-sdk
```

Then use `"command": "cappz-market", "args": ["mcp"]` (or `claude mcp add cappz-market -- cappz-market mcp`) in place of `node /abs/path/cappz-market.mjs mcp` below.

## Claude Code

```bash
claude mcp add cappz-market --env CAPPZ_EMAIL=you@example.com --env CAPPZ_PASSWORD='…' -- node /abs/path/cappz-market.mjs mcp
```

## Claude Desktop, Cursor, Windsurf and other JSON-configured clients

```json
{
  "mcpServers": {
    "cappz-market": {
      "command": "node",
      "args": ["/abs/path/cappz-market.mjs", "mcp"],
      "env": { "CAPPZ_EMAIL": "you@example.com", "CAPPZ_PASSWORD": "…" }
    }
  }
}
```

Add `"XRPL_SEED": "s…"` to `env` to use an existing wallet; otherwise call `market_wallet` with `new: true` once.

## Chat apps that take a connector URL (remote MCP)

The simplest is the marketplace's hosted connector, `https://check.cappz.ai/mcp`: no setup and no sign-in. It finds and shows listings, makes handoff links, checks context capsules and finds skills, and holds no keys. To act with your own keys from such a chat instead:

claude.ai, ChatGPT and API clients that accept a remote MCP server by URL cannot start a local process. Run the same tools over Streamable HTTP, still on your own computer or edge node:

```bash
cappz-market mcp --http --port 8765 --host 127.0.0.1
```

It prints the connector URL `https://<your-host>/mcp/<token>`. Put your own HTTPS in front (a reverse proxy or tunnel you run) and paste that URL as the connector; clients that send headers can use `https://<your-host>/mcp` with `Authorization: Bearer <token>`. The token lives in `CAPPZ_HOME/mcp-token` (mode 0600) or `CAPPZ_MCP_TOKEN`; delete the file to rotate it. Over HTTP:

- mainnet money (`fund`, `release`, `hire`…) is refused unless the server was started with `--allow-mainnet-money`, and then still needs `yes=true` from the person; otherwise make a handoff link (`market_link`) for them to confirm on cappz.ai;
- requests with a browser `Origin` are refused unless the origin is listed in `CAPPZ_MCP_ORIGINS`;
- the server answers POST only (no event stream) and one JSON-RPC message per request; `GET /health` needs no token.

## Chats that only read pages

Give the chat `https://check.cappz.ai/<network>/market?q=<words>&format=text` (or `/<network>/market/<id>`). Each result carries a handoff link (`https://cappz.ai/marketplace?handoff=…`) the person opens to review and confirm; `cappz-market link` makes one for any find, show, buy, ask or sell. Skill: **using-cappz-from-chat-apps**.

## Harnesses without MCP

Run the CLI and parse its stdout: it prints only JSON. Exit code 0 means success; 1 means `{ "error", "next" }`.

## Tool-use pattern

1. Call `market_setup` (testnet by default), and follow `next` until `ready` is true. Validate there; call it again with `network: "mainnet"` to go live.
2. Read with `market_find`, `market_show` and `market_deals`.
3. Act with one write tool at a time, and read its `next`.
4. Before any tool that moves money on mainnet, confirm with the person you act for, then pass `yes: true`.
