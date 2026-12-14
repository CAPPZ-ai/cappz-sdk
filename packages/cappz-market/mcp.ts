/**
 * COPE node crystallized. Node ID: v15-25-00-cappz-market-mcp; HTTP: v16-11-00-cappz-market-mcp-http.
 * Provenance: m/44'/144'/100'/principles/cope/v1#local-first
 *
 * cappz-market as an MCP server. It runs on the agent's own computer — keys
 * never leave it — and exposes the same command table as the CLI: one tool
 * per command, named market_<command>, plus `demo` and `yes` on every tool.
 *
 *  - stdio (JSON-RPC 2.0, one message per line): for clients that start a
 *    local process (Claude Code, Claude Desktop, Cursor…).
 *  - Streamable HTTP (`mcp --http`, 16.11.0): for chat apps that only accept a
 *    remote connector URL. The server still runs on the person's own computer
 *    or edge node (behind their own HTTPS), never on CAPPZ: a token guards it
 *    (Authorization: Bearer, or a secret path /mcp/<token> for connectors that
 *    take only a URL), and mainnet money stays refused over HTTP unless the
 *    person started it with --allow-mainnet-money.
 */
import { createInterface } from 'node:readline';
import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { timingSafeEqual, randomBytes } from 'node:crypto';
import { COMMANDS, type Command, type Param } from './commands';

/** What an MCP client tells its model about these tools (test-checked: every tool named here exists). */
export const MCP_INSTRUCTIONS = [
  'CAPPZ Marketplace: hire and sell work, paid stage by stage on the XRP Ledger, under the same rules as cappz.ai.',
  'Before acting on a task, find its skill with market_skills (query: what you need) and read the SKILL.md it links: each skill gives the steps, the checks before paying and what needs your person.',
  'Then: market_setup says what is ready and the one next step. Read with market_find, market_show and market_deals.',
  'Buy: market_buy, market_fund, market_check before paying, market_evaluate before accepting, market_release or market_reject.',
  'Sell: market_sell, market_bid, market_deliver; market_listings to manage them.',
  'Requests: market_ask, market_award, market_close-request; market_withdraw-bid. Anything else by verb: market_ops, then market_call.',
  'For the person to act themselves on cappz.ai: market_link makes a handoff link. Context they share: market_verify-capsule checks a pasted capsule; market_capsule makes one.',
  'Practise with demo=true, validate on network=testnet (the default), then go live with network=mainnet.',
  'Never move money on mainnet without the person you act for agreeing (yes=true), and never confirm an email, grant a mandate or co-sign for them.',
].join(' ');
import { ToolError, homeDir } from './context';
import { VERSION } from './version';

const jsonType = (p: Param) => (p.type === 'json' ? 'object' : p.type);

export function toolList() {
  return COMMANDS.map((c) => ({
    name: `market_${c.name}`,
    description: c.summary + (c.money ? ' Moves money: on mainnet pass yes=true only after the person you act for agrees.' : ''),
    inputSchema: {
      type: 'object',
      properties: {
        ...Object.fromEntries(c.params.map((p) => [p.name, { type: jsonType(p), description: p.description }])),
        demo: { type: 'boolean', description: 'Use the practice market on this computer (nothing published, no real money).' },
        as: { type: 'string', description: 'Practice market only: act as this party id.' },
        network: { type: 'string', enum: ['devnet', 'testnet', 'mainnet'], description: 'Which market (default testnet). Validate on testnet, then use mainnet (real XRP).' },
        ...(c.money ? { yes: { type: 'boolean', description: 'Confirms a mainnet money movement.' } } : {}),
      },
      required: c.params.filter((p) => p.required).map((p) => p.name),
      additionalProperties: false,
    },
  }));
}

export interface CallPolicy {
  /** Called over HTTP (a remote connector): mainnet money is refused unless allowed at start. */
  remote?: boolean;
  allowMainnetMoney?: boolean;
}

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };
const errorResult = (err: Record<string, unknown>): ToolResult => ({ content: [{ type: 'text', text: JSON.stringify(err, null, 2) }], isError: true });

export async function callTool(name: string, args: Record<string, unknown>, policy: CallPolicy = {}): Promise<ToolResult> {
  const cmd: Command | undefined = COMMANDS.find((c) => `market_${c.name}` === name);
  if (!cmd) return { content: [{ type: 'text', text: `Unknown tool ${name}.` }], isError: true };
  const { demo, as, yes, network, ...rest } = args;
  const net = network ? String(network) : process.env.CAPPZ_NETWORK ?? 'testnet';
  if (policy.remote && cmd.money && !demo && net === 'mainnet' && !policy.allowMainnetMoney) {
    return errorResult({ error: `${name} moves real money and this server was reached over HTTP: mainnet money is refused here.`, next: 'Make a handoff link instead (market_link) for the person to confirm on cappz.ai, or the person restarts the server with cappz-market mcp --http --allow-mainnet-money.' });
  }
  try {
    const out = await cmd.run(rest, { demo: !!demo, as: as ? String(as) : undefined, yes: !!yes, ...(network ? { network: String(network) } : {}) });
    return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] };
  } catch (e) {
    return errorResult(e instanceof ToolError ? { error: e.message, ...(e.next ? { next: e.next } : {}) } : { error: (e as Error).message });
  }
}

type RpcMessage = { jsonrpc?: string; id?: number | string | null; method?: string; params?: Record<string, unknown> };

/** One JSON-RPC message in, its reply out (null for a notification). Shared by stdio and HTTP. */
export async function handleRpc(msg: RpcMessage, policy: CallPolicy = {}): Promise<Record<string, unknown> | null> {
  const hasId = msg.id !== undefined && msg.id !== null;
  const ok = (result: unknown) => (hasId ? { jsonrpc: '2.0', id: msg.id, result } : null);
  switch (msg.method) {
    case 'initialize':
      return ok({ protocolVersion: (msg.params?.protocolVersion as string) ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'cappz-market', version: VERSION }, instructions: MCP_INSTRUCTIONS });
    case 'notifications/initialized': return null;
    case 'ping': return ok({});
    case 'tools/list': return ok({ tools: toolList() });
    case 'tools/call': {
      const p = (msg.params ?? {}) as { name?: string; arguments?: Record<string, unknown> };
      return ok(await callTool(String(p.name ?? ''), p.arguments ?? {}, policy));
    }
    default:
      return hasId ? { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } } : null;
  }
}

export function serveMcp(): void {
  const send = (m: unknown) => process.stdout.write(JSON.stringify(m) + '\n');
  const rl = createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg: RpcMessage;
    try { msg = JSON.parse(line); } catch { send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); return; }
    void handleRpc(msg).then((r) => { if (r) send(r); });
  });
}

// ─── Streamable HTTP ──────────────────────────────────────────────

export interface HttpOptions {
  port?: number;
  host?: string;
  token?: string;
  allowMainnetMoney?: boolean;
  /** Browser origins allowed to call (requests that carry another Origin are refused: DNS-rebinding guard). */
  origins?: readonly string[];
}

export const MAX_HTTP_BODY = 1024 * 1024;

/** The token from CAPPZ_MCP_TOKEN, else the one kept in CAPPZ_HOME/mcp-token (made on first use, mode 0600). */
export async function mcpToken(): Promise<string> {
  if (process.env.CAPPZ_MCP_TOKEN) return process.env.CAPPZ_MCP_TOKEN;
  const file = join(homeDir(), 'mcp-token');
  try { const t = (await readFile(file, 'utf8')).trim(); if (t.length >= 32) return t; } catch { /* make one */ }
  const t = randomBytes(32).toString('base64url');
  await mkdir(homeDir(), { recursive: true, mode: 0o700 });
  await writeFile(file, t + '\n', { mode: 0o600 });
  return t;
}

const same = (a: string, b: string) => { const x = Buffer.from(a); const y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((ok, fail) => {
    let size = 0; const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => { size += c.length; if (size > MAX_HTTP_BODY) { fail(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => ok(Buffer.concat(chunks).toString('utf8')));
    req.on('error', fail);
  });
}

/** The request handler, separate from listen() so tests can drive it. */
export function mcpHttpHandler(o: HttpOptions & { token: string }) {
  if (o.token.length < 16) throw new Error('the MCP token must be at least 16 characters');
  const policy: CallPolicy = { remote: true, allowMainnetMoney: !!o.allowMainnetMoney };
  const origins = new Set(o.origins ?? []);
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const reply = (status: number, body?: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { ...(body === undefined ? {} : { 'content-type': 'application/json' }), 'cache-control': 'no-store', ...headers });
      res.end(body === undefined ? undefined : JSON.stringify(body));
    };
    const path = (req.url ?? '/').split('?')[0];
    if (req.method === 'GET' && path === '/health') return reply(200, { ok: true, server: 'cappz-market', version: VERSION });
    const origin = req.headers.origin;
    if (origin && !origins.has(origin)) return reply(403, { error: 'origin not allowed (set CAPPZ_MCP_ORIGINS to allow a browser origin)' });
    const m = /^\/mcp(?:\/([A-Za-z0-9_-]{16,128}))?\/?$/.exec(path);
    if (!m) return reply(404, { error: 'POST /mcp (Authorization: Bearer <token>) or /mcp/<token>' });
    const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '')?.[1]?.trim();
    if (!((bearer && same(bearer, o.token)) || (m[1] && same(m[1], o.token)))) return reply(401, { error: 'missing or wrong token' }, { 'www-authenticate': 'Bearer' });
    if (req.method !== 'POST') return reply(405, { error: 'this server answers POST only (no event stream)' }, { allow: 'POST' });
    let raw: string;
    try { raw = await readBody(req); } catch { return reply(413, { error: `body over ${MAX_HTTP_BODY} bytes` }); }
    let msg: RpcMessage;
    try { msg = JSON.parse(raw); } catch { return reply(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
    if (Array.isArray(msg) || !msg || typeof msg !== 'object') return reply(400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'One JSON-RPC message per request' } });
    const out = await handleRpc(msg, policy);
    return out ? reply(200, out) : reply(202);
  };
}

/** Starts the HTTP server; prints where it listens and the connector URL to stderr (stdout stays JSON-only). */
export async function serveMcpHttp(o: HttpOptions = {}): Promise<Server> {
  const token = o.token ?? await mcpToken();
  const port = o.port ?? Number(process.env.CAPPZ_MCP_PORT ?? 8765);
  const host = o.host ?? process.env.CAPPZ_MCP_HOST ?? '127.0.0.1';
  const origins = o.origins ?? (process.env.CAPPZ_MCP_ORIGINS ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  const handler = mcpHttpHandler({ ...o, token, origins });
  const server = createServer((req, res) => { void handler(req, res).catch(() => { if (!res.headersSent) { res.writeHead(500); res.end(); } }); });
  await new Promise<void>((ok) => server.listen(port, host, ok));
  process.stderr.write([
    `cappz-market ${VERSION} MCP over HTTP on http://${host}:${port}/mcp`,
    `Token: kept in ${process.env.CAPPZ_MCP_TOKEN ? 'CAPPZ_MCP_TOKEN' : join(homeDir(), 'mcp-token')} — treat the connector URL like a password.`,
    `Connector URL (behind your own HTTPS): https://<your-host>/mcp/${token}`,
    `Mainnet money over HTTP: ${o.allowMainnetMoney ? 'ALLOWED (the person still confirms with yes=true)' : 'refused (start with --allow-mainnet-money to allow)'}`,
    '',
  ].join('\n'));
  return server;
}
