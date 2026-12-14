/**
 * COPE node crystallized. Node ID: v16-14-00-cappz-market-connector.
 * Provenance: m/44'/144'/100'/principles/cope/v1#local-first
 *
 * `cappz-market connector`: the CAPPZ Marketplace's keyless MCP connector (the same
 * hostedMarketMcp.ts the check service serves at /mcp), run on anyone's own computer or
 * edge node and published behind their own HTTPS for anyone to add to a chat app.
 *
 * It loads no session, no wallet and no market key: it reads the public market from the
 * marketplace's discovery document and answers with handoff links a person confirms on
 * cappz.ai. Nothing it serves can sign, publish or move money. Optional: an Ed25519
 * attestation seed (CAPPZ_CONNECTOR_SIGNING_SEED, never a wallet seed) lets it sign
 * reputation attestations; without one, market_reputation says this server signs none.
 *
 * Routes: POST /mcp (Streamable HTTP, JSON responses, no sign-in), GET /<mainnet|testnet>/market
 * [/id] (the public read, ?q= &wanted= &format=text), GET /health.
 */
import { ed25519 } from '@noble/curves/ed25519.js';
import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http';
import { hostedMarketMcpResponse, type HostedMarketDeps } from '../../src/lib/marketplace/hostedMarketMcp';
import { publicFind, publicShow, publicReadText } from '../../src/lib/marketplace/publicRead';
import { attributePublicLog, type PublicEntry } from '../../src/lib/marketplace/publicLog';
import { resolveMarket, type MarketState } from '../../src/lib/marketplace/replay';
import { buildReputationAttestation, signReputation } from '../../src/lib/marketplace/reputationAttestation';
import { readAccountFacts } from '../../src/lib/marketplace/counterpartyCheck';
import type { SkillIndex } from './skillsSearch';
import { publicEntries } from './context';
import { VERSION } from './version';
import { checkAnchor, parseAnchorRef, xrplRpc, type Rpc } from '../cappz-edge-node/agents/ledgerKeyz';
import { oncePerDay, renewalOf, type Renewal } from '../../src/lib/identity/renewal';
import SKILLS_INDEX from '../../skills/index.json';

type Net = 'mainnet' | 'testnet';
const NETS: readonly Net[] = ['mainnet', 'testnet'];
const CACHE_MS = 60_000;
const SEED = /^[0-9a-fA-F]{64}$/;

export interface ConnectorOptions {
  port?: number;
  host?: string;
  /** Ed25519 seed (64 hex) for reputation attestations only; never a wallet seed. */
  signingSeed?: string;
  /** 16.15.0: the ledger declaration of the attestation key, "xrpl:<network>:<tx hash>" (declare-node-key.ts --key … --purposes attestation --ledger). */
  keyDeclaration?: string;
  /** Where handoff links point (default https://cappz.ai). */
  base?: string;
  /** Test seam: read one network's public log. */
  entries?: (network: Net) => Promise<PublicEntry[]>;
  /** Test seam: XRPL account facts for a reputation attestation. */
  accountFacts?: typeof readAccountFacts;
  /** Test seam: the XRPL reader used to check the key declaration's state (16.16.0). */
  rpc?: Rpc;
}

/** 16.16.0: the attestation key's declaration as the ledger has it now, and when to renew it. */
export interface DeclarationStatus { state: string; account: string | null; because: string; renewal: Renewal; checkedAt: string }
const DECLARATION_RECHECK_MS = 6 * 3600_000;

/** The connector's request handler: a fetch-style function, so tests and other hosts can call it directly. */
export function connectorHandler(o: ConnectorOptions = {}) {
  if (o.signingSeed !== undefined && !SEED.test(o.signingSeed)) throw new Error('The attestation seed must be 64 hex characters (an Ed25519 seed, never a wallet seed).');
  if (o.keyDeclaration !== undefined && !/^xrpl:(mainnet|testnet|devnet):[0-9A-Fa-f]{64}$/.test(o.keyDeclaration)) throw new Error('The key declaration is xrpl:<network>:<transaction hash>.');
  const read = o.entries ?? (async (n: Net) => (await publicEntries({ network: n })).entries);
  const facts = o.accountFacts ?? readAccountFacts;
  const signingKey = o.signingSeed ? Buffer.from(ed25519.getPublicKey(Buffer.from(o.signingSeed, 'hex'))).toString('hex') : null;
  const cache = new Map<Net, { at: number; state: MarketState; entries: PublicEntry[] }>();
  let declared: { at: number; status: DeclarationStatus } | null = null;
  /** The declaration's state from the ledger, at most every 6 hours; null when nothing is declared. */
  const declarationStatus = async (): Promise<DeclarationStatus | null> => {
    if (!o.keyDeclaration || !signingKey) return null;
    if (declared && Date.now() - declared.at < DECLARATION_RECHECK_MS) return declared.status;
    const anchor = parseAnchorRef(o.keyDeclaration);
    try {
      const r = await checkAnchor(anchor!, signingKey, 'attestation', o.rpc ?? xrplRpc);
      const status: DeclarationStatus = { state: r.state, account: 'account' in r ? r.account : null, because: r.because, renewal: r.state === 'declared' ? renewalOf(r.until) : r.state === 'expired' ? { state: 'expired', expiresAt: null, renewBy: null, daysLeft: null } : renewalOf(null), checkedAt: new Date().toISOString() };
      declared = { at: Date.now(), status };
      return status;
    } catch (e) {
      return declared?.status ?? { state: 'unreadable', account: null, because: `the ledger could not be read (${(e as Error).message})`, renewal: renewalOf(null), checkedAt: new Date().toISOString() };
    }
  };
  const log = async (n: string) => {
    if (!(NETS as readonly string[]).includes(n)) return null;
    const net = n as Net;
    const hit = cache.get(net);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit;
    try {
      const entries = await read(net);
      const fresh = { at: Date.now(), state: resolveMarket(attributePublicLog(entries).accepted), entries };
      cache.set(net, fresh);
      return fresh;
    } catch { return hit ?? null; }
  };
  const deps: HostedMarketDeps = {
    state: async (n) => (await log(n))?.state ?? null,
    entries: async (n) => (await log(n))?.entries ?? null,
    ...(o.signingSeed ? {
      reputation: async (n, id) => {
        const state = (await log(n))?.state;
        if (!state?.parties.has(id)) return null;
        const acct = state.parties.get(id)?.xrplAccount;
        const ledger = acct ? await facts(n as Net, acct).catch((e: Error) => ({ address: acct, activated: null, balanceXrp: null, ownedObjects: null, flags: null, regularKey: null, firstSeen: null, lastActive: null, error: e.message })) : null;
        const { ledgerIndex: _l, reserveBase: _b, reserveInc: _i, ...rest } = (ledger ?? {}) as Record<string, unknown>;
        const signed = signReputation(buildReputationAttestation(state, id, n, new Date().toISOString(), { ledger: ledger ? rest as never : null }), o.signingSeed!);
        return o.keyDeclaration ? { ...signed, signerDeclaration: o.keyDeclaration } : signed;
      },
    } : {}),
    skills: SKILLS_INDEX as SkillIndex,
    version: VERSION,
    ...(o.base ? { base: o.base } : {}),
  };
  const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'content-type, mcp-protocol-version, mcp-session-id' };
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body, null, 2), { status, headers: { ...CORS, 'content-type': 'application/json', 'cache-control': 'no-store' } });

  return async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (url.pathname === '/mcp') return hostedMarketMcpResponse(req, deps, CORS);
    if (req.method === 'GET' && url.pathname === '/health') return json(200, { ok: true, service: 'cappz-market connector', version: VERSION, keyless: true, reputation: signingKey ? { alg: 'Ed25519', publicKey: signingKey, declaration: o.keyDeclaration ?? null, declarationStatus: await declarationStatus(), renew: 'declare-node-key.ts --ledger --key <publicKey> --purposes attestation --account <payout account>, then set CAPPZ_CONNECTOR_KEY_DECLARATION', check: 'npx -y @cappz/market verify-reputation @attestation.json' } : 'not signed' });
    const mr = url.pathname.match(/^\/(mainnet|testnet)\/market(?:\/([A-Za-z0-9._-]{1,80}))?\/?$/);
    if (req.method === 'GET' && mr) {
      const network = mr[1] as Net;
      const state = await deps.state(network);
      if (!state) return json(503, { error: 'The marketplace log could not be read just now. Retry shortly.' });
      const sp = url.searchParams;
      const result = mr[2] ? publicShow(state, mr[2], network, o.base) : publicFind(state, { text: sp.get('q') ?? '', wanted: sp.get('wanted') === 'true' || sp.get('wanted') === '1', category: sp.get('category') ?? undefined, region: sp.get('region') ?? undefined, limit: Number(sp.get('limit') ?? 20) || 20 }, network, o.base);
      if (sp.get('format') === 'text') return new Response(publicReadText(result as Record<string, unknown> | null), { status: result ? 200 : 404, headers: { ...CORS, 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=60' } });
      return result ? json(200, result) : json(404, { error: `Nothing on the ${network} market has id ${mr[2]}.` });
    }
    if (req.method === 'GET' && url.pathname === '/') return json(200, { service: 'CAPPZ Marketplace connector (keyless)', version: VERSION, mcp: `${url.origin}/mcp`, market: `${url.origin}/<mainnet|testnet>/market?q=<words>`, note: 'Holds no key; never signs, publishes or moves money. To act, a person opens the handoff link and confirms on cappz.ai.' });
    return json(404, { error: 'Not found. POST /mcp, GET /<mainnet|testnet>/market, GET /health.' });
  };
}

const MAX_BODY = 256 * 1024;

async function toRequest(req: IncomingMessage, origin: string): Promise<Request | null> {
  const chunks: Buffer[] = []; let size = 0;
  for await (const c of req) { size += (c as Buffer).length; if (size > MAX_BODY) return null; chunks.push(c as Buffer); }
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v);
  const body = req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS' ? undefined : Buffer.concat(chunks);
  return new Request(new URL(req.url ?? '/', origin), { method: req.method, headers, body });
}

async function send(res: ServerResponse, r: Response): Promise<void> {
  res.writeHead(r.status, Object.fromEntries(r.headers.entries()));
  res.end(r.body ? Buffer.from(await r.arrayBuffer()) : undefined);
}

/** Serve the connector on host:port (default 127.0.0.1:8766): publish it behind your own HTTPS. */
export async function serveConnector(o: ConnectorOptions = {}): Promise<Server> {
  const port = o.port ?? Number(process.env.CAPPZ_CONNECTOR_PORT ?? 8766);
  const host = o.host ?? process.env.CAPPZ_CONNECTOR_HOST ?? '127.0.0.1';
  const seed = o.signingSeed ?? (process.env.CAPPZ_CONNECTOR_SIGNING_SEED || undefined);
  const decl = o.keyDeclaration ?? (process.env.CAPPZ_CONNECTOR_KEY_DECLARATION || undefined);
  const handle = connectorHandler({ ...o, ...(seed ? { signingSeed: seed } : {}), ...(decl ? { keyDeclaration: decl } : {}) });
  // 16.16.0: once a day, say in the log when the attestation key's declaration needs renewing.
  const remind = oncePerDay();
  const checkRenewal = async () => {
    try {
      const h = await (await handle(new Request('http://connector/health'))).json() as { reputation?: { declarationStatus?: DeclarationStatus | null } };
      const s = h.reputation?.declarationStatus;
      if (s && (s.state !== 'declared' || s.renewal.state !== 'ok') && remind('attestation-key')) {
        process.stderr.write(`cappz-market connector: the attestation key's declaration is ${s.state}${s.renewal.expiresAt ? `, expires ${s.renewal.expiresAt}` : ''}${s.renewal.renewBy ? ` (renew by ${s.renewal.renewBy})` : ''}: declare it again (declare-node-key.ts --ledger --key <publicKey> --purposes attestation) and update CAPPZ_CONNECTOR_KEY_DECLARATION.\n`);
      }
    } catch { /* the next check tries again */ }
  };
  if (decl && seed) { void checkRenewal(); setInterval(checkRenewal, DECLARATION_RECHECK_MS).unref(); }
  const origin = `http://${host}:${port}`;
  const server = createServer((req, res) => {
    void (async () => {
      const r = await toRequest(req, origin);
      await send(res, r ? await handle(r) : new Response(JSON.stringify({ error: 'body too large' }), { status: 413, headers: { 'content-type': 'application/json' } }));
    })().catch(() => { if (!res.headersSent) { res.writeHead(500); res.end(); } });
  });
  await new Promise<void>((ok) => server.listen(port, host, ok));
  process.stderr.write([
    `cappz-market ${VERSION} marketplace connector (keyless) on ${origin}/mcp`,
    'It holds no key and never signs, publishes or moves money; publish it behind your own HTTPS (e.g. Caddy: /mcp, /mainnet/market* and /testnet/market* to this port).',
    `Reputation attestations: ${seed ? `signed with CAPPZ_CONNECTOR_SIGNING_SEED (its public key is at GET /health); ${decl ? `key declared on the ledger at ${decl}` : 'key not declared on the ledger yet (declare-node-key.ts --key <public key> --purposes attestation --ledger, then set CAPPZ_CONNECTOR_KEY_DECLARATION)'}` : 'not signed (set CAPPZ_CONNECTOR_SIGNING_SEED to an Ed25519 seed, never a wallet seed)'}`,
    '',
  ].join('\n'));
  return server;
}
