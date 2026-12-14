/**
 * COPE node crystallized. Node ID: v16-12-00-hosted-market-mcp.
 * Provenance: m/44'/144'/100'/principles/cope/v1#local-first
 * governingPrinciple: m/44'/144'/100'/principles/cope/v1
 *
 * The CAPPZ Marketplace's hosted MCP server, a marketplace service (served by
 * the check service at /mcp), for chat apps that take a connector URL and
 * nothing else. It is keyless by design: no sign-in, no wallet, nothing
 * signed or published. It reads the replayed public market, makes handoff
 * links for every action (the person confirms on cappz.ai with their own
 * sign-in and wallet), verifies context capsules and finds skills. Acting with
 * keys stays with cappz-market on the person's own computer (stdio or
 * `mcp --http`). It is a marketplace service, not a platform agent: it
 * exposes no platform tools.
 *
 * Plain Web Request/Response, so it runs on a Worker, an edge node or in a test.
 */
import { decodeHandoff, describeHandoff, handoffUrl, normalizeIntent, HANDOFF_KINDS } from './chatHandoff';
import { publicFind, publicShow } from './publicRead';
import type { MarketNetwork } from './publicLog';
import type { MarketState } from './replay';
import { verifyContextCapsule } from '../identity/contextCapsule';
import { parseDidKey } from '../identity/didKey';
import { agentKeyState } from './agentKeys';
import { marketUsage, formatAmounts, USAGE_PERIODS, type UsagePeriod } from './usage';
import type { PublicEntry } from './publicLog';
import { searchSkills, type SkillIndex } from '../../../packages/cappz-market/skillsSearch';
import { checkSession, checkSessionUse } from './chatSession';
import type { Rpc as XrplRpc } from '../../../packages/cappz-edge-node/agents/ledgerKeyz';

export const HOSTED_MCP_NAME = 'cappz-marketplace';
export const HOSTED_MCP_MAX_BODY = 256 * 1024;
const NETWORKS: readonly MarketNetwork[] = ['mainnet', 'testnet', 'devnet'];

export interface HostedMarketDeps {
  /** The replayed public market for a network, or null when the log cannot be read now. */
  state(network: MarketNetwork): Promise<MarketState | null>;
  skills: SkillIndex;
  version: string;
  /** Base of handoff links (default https://cappz.ai). */
  base?: string;
  /** The attributed public-log entries a network's state was replayed from (market_stats); absent = the tool says so. */
  entries?(network: MarketNetwork): Promise<readonly PublicEntry[] | null>;
  /** A signed reputation attestation for a party (market_reputation), made by the host's signing key; absent = the tool says so. */
  reputation?(network: MarketNetwork, partyId: string): Promise<unknown | null>;
  now?(): string;
  /** XRPL JSON-RPC for the chat-session tools (default: the public servers). */
  rpc?: XrplRpc;
}

export const HOSTED_MCP_INSTRUCTIONS = [
  'CAPPZ Marketplace (hosted, read-only): hire and sell work paid stage by stage on the XRP Ledger. This server holds no keys and moves no money.',
  'Find with market_find and market_show; before trusting a party, market_reputation (signed) and market_show (its key and mandates). market_fees and market_stats describe the market. To act (buy, post a request, list something), make a handoff link with market_link and give it to the person: they review and confirm it on cappz.ai with their own sign-in and wallet. Never say a deal is done because a link was given.',
  'A chat session (xrpl:<network>:<hash>) lets a chat chain paid actions by transaction id: check it with market_session, and each follow-up payment with market_session-check; to open one or pay under one, make a market_link of kind session or session-pay (the person signs in their own wallet).',
  'When the person pastes a CAPPZ context capsule, check it with market_verify-capsule and report signature, party, claims and COPE separately.',
  'For the steps of a task, market_skills finds the skill. To act with keys from a chat, the person runs cappz-market on their own computer (npx -y @cappz/market mcp, or mcp --http for a connector URL).',
  'Markets: network testnet (default, free test XRP) or mainnet (real XRP).',
].join(' ');

const network = { type: 'string', enum: [...NETWORKS], description: 'Which market (default testnet; mainnet is real XRP).' };

export function hostedMarketTools() {
  return [
    { name: 'market_find', description: 'Search open listings (or open requests with wanted=true) on the public market. Each listing carries a buy handoff link.', inputSchema: { type: 'object', properties: { text: { type: 'string', description: 'What to look for, in plain words.' }, wanted: { type: 'boolean', description: 'Search open requests instead of listings.' }, category: { type: 'string', description: 'Category id (agents, services, digital, goods…).' }, region: { type: 'string', description: 'Two-letter state code.' }, limit: { type: 'number', description: 'Max results (default 20, at most 50).' }, network }, additionalProperties: false } },
    { name: 'market_show', description: 'One listing, request or party by id, from the public market.', inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'Any id from market_find.' }, network }, required: ['id'], additionalProperties: false } },
    { name: 'market_link', description: `Make a handoff link for the person to act on cappz.ai: kind ${HANDOFF_KINDS.join(', ')}. The page opens filled in; nothing happens until they review and confirm with their own sign-in and wallet.`, inputSchema: { type: 'object', properties: { kind: { type: 'string', enum: [...HANDOFF_KINDS] }, text: { type: 'string', description: 'find: what to look for.' }, wanted: { type: 'boolean' }, id: { type: 'string', description: 'show: any id.' }, listingId: { type: 'string', description: 'buy: the listing id.' }, title: { type: 'string', description: 'ask / sell.' }, category: { type: 'string' }, region: { type: 'string' }, quantity: { type: 'number' }, unit: { type: 'string' }, price: { type: 'number', description: 'sell: price per unit (the person sets the currency).' }, maxPrice: { type: 'number', description: 'ask: most per unit.' }, neededBy: { type: 'string', description: 'ask: YYYY-MM-DD.' }, description: { type: 'string' }, network }, required: ['kind'], additionalProperties: false } },
    { name: 'market_verify-capsule', description: 'Verify a CAPPZ context capsule the person pasted: who signed it, whether it is valid, the COPE nodes it names, the identity claims and their state, and whether the marketplace party it names declares that key.', inputSchema: { type: 'object', properties: { capsule: { type: 'string', description: 'The pasted capsule text or its signed block.' }, aud: { type: 'string' }, nonce: { type: 'string' }, network }, required: ['capsule'], additionalProperties: false } },
    { name: 'market_reputation', description: 'A signed reputation attestation for a marketplace party: completed deals, disputes, ratings, key declared, and its XRPL account facts. Free; signed by this server\'s attestation key (the check service\'s at check.cappz.ai).', inputSchema: { type: 'object', properties: { party: { type: 'string', description: 'The party id (p-… or a name id from market_find).' }, network: { type: 'string', enum: ['mainnet', 'testnet'], description: 'Which market (default testnet).' } }, required: ['party'], additionalProperties: false } },
    { name: 'market_fees', description: 'The marketplace fee schedule in force (as the operator published it on the market) and when it changed.', inputSchema: { type: 'object', properties: { network }, additionalProperties: false } },
    { name: 'market_stats', description: 'How much the market is used over time: entries, new parties, listings, orders and releases per day, week or month, with outside use kept apart from the operator\'s own.', inputSchema: { type: 'object', properties: { period: { type: 'string', enum: [...USAGE_PERIODS] }, network }, additionalProperties: false } },
    { name: 'market_session', description: 'A chat session as the ledger has it now (read only, no state kept here): active, expired, closed or spent; its account, who may be paid, the cap, what is spent and left, and each payment that named it with whether it counts. A session is opened by the person’s wallet; this never signs.', inputSchema: { type: 'object', properties: { session: { type: 'string', description: 'xrpl:<network>:<64-hex hash of the opening transaction>' } }, required: ['session'] } },
    { name: 'market_session-check', description: 'Check one follow-up transaction against its chat session: validated, signed by the same key that opened it, to an allowed payee, before the end, within the cap. Read only.', inputSchema: { type: 'object', properties: { session: { type: 'string', description: 'xrpl:<network>:<hash>' }, tx: { type: 'string', description: 'The follow-up transaction hash (64 hex).' } }, required: ['session', 'tx'] } },
    { name: 'market_skills', description: 'Find the CAPPZ agent skill for a task: what it is for, its commands and a link to its SKILL.md.', inputSchema: { type: 'object', properties: { query: { type: 'string', description: 'What you need, in a few words.' } }, additionalProperties: false } },
  ];
}

class ToolInputError extends Error {}
const netOf = (a: Record<string, unknown>): MarketNetwork => {
  const n = String(a.network ?? 'testnet').toLowerCase() as MarketNetwork;
  if (!NETWORKS.includes(n)) throw new ToolInputError(`network is one of ${NETWORKS.join(', ')}`);
  return n;
};
const text = (out: unknown, isError = false) => ({ content: [{ type: 'text' as const, text: JSON.stringify(out, null, 2) }], ...(isError ? { isError: true } : {}) });

export async function callHostedMarketTool(name: string, a: Record<string, unknown>, deps: HostedMarketDeps) {
  const base = deps.base ?? 'https://cappz.ai';
  try {
    switch (name) {
      case 'market_find': case 'market_show': {
        const n = netOf(a); const s = await deps.state(n);
        if (!s) return text({ error: 'The market log could not be read just now. Retry shortly.' }, true);
        if (name === 'market_find') return text({ ...publicFind(s, { text: a.text ? String(a.text) : '', wanted: a.wanted === true, category: a.category ? String(a.category) : undefined, region: a.region ? String(a.region) : undefined, limit: Number(a.limit ?? 20) || 20 }, n, base), next: 'To act, give the person the item\'s link; they confirm on cappz.ai.' });
        const r = publicShow(s, String(a.id ?? ''), n, base);
        if (!r) return text({ error: `Nothing on the ${n} market has id ${String(a.id ?? '')}.` }, true);
        if (r.party) {
          // Who speaks for the party: its declared signing key (KeyZ state) and the mandates it holds or granted, as public as the log is.
          const now = deps.now?.() ?? new Date().toISOString(); const p = s.parties.get(r.party.id)!;
          const key = p.keyDeclaration ? await agentKeyState(s, p.partyId, p.keyDeclaration.publicKey, now) : null;
          const t = Date.parse(now);
          const mandates = s.mandates.filter((m) => m.agentPartyId === p.partyId || m.grantedBy === p.partyId).map((m) => ({ id: m.mandateId, agent: m.agentPartyId, grantedBy: m.grantedBy, expiresAt: m.limits.expiresAt, active: Date.parse(m.limits.expiresAt) > t, keyBound: !!m.boundKey }));
          return text({ ...r, party: { ...r.party, signingKey: key ? { state: key.state, because: key.because, expiresAt: key.expiresAt ?? null, binding: key.binding } : { state: 'undeclared', because: 'the profile declares no signing key' }, mandates } });
        }
        return text(r);
      }
      case 'market_link': {
        const n = netOf(a); const { network: _n, ...raw } = a;
        let intent;
        try { intent = normalizeIntent(raw); } catch (e) { throw new ToolInputError((e as Error).message); }
        const url = handoffUrl(intent, { network: n, base });
        const d = decodeHandoff(new URL(url).searchParams.get('handoff'));
        return text({ url, says: d.ok ? describeHandoff(d.handoff) : null, network: n, next: 'Give the person this link. Nothing happens until they review and confirm it themselves.' });
      }
      case 'market_verify-capsule': {
        const v = await verifyContextCapsule(String(a.capsule ?? ''), { aud: a.aud ? String(a.aud) : undefined, nonce: a.nonce ? String(a.nonce) : undefined });
        let party: { id: string; state: string } | null = null;
        if (v.body?.party && v.state !== 'malformed' && v.state !== 'bad-signature') {
          const s = await deps.state(netOf(a));
          const p = s?.parties.get(v.body.party); const key = parseDidKey(v.body.holder)?.publicKeyHex.toLowerCase();
          party = { id: v.body.party, state: !s ? 'not-checked (market unreadable)' : !p ? 'unknown-party' : !p.keyDeclaration ? 'no-declaration' : p.keyDeclaration.walletAddress.toLowerCase() === key ? 'declared-on-profile' : 'other-key' };
        }
        return text({ state: v.state, because: v.because, holder: v.holder ?? null, signedBy: v.state === 'bad-signature' || v.state === 'malformed' ? 'nobody verifiable' : 'the holder key (proves who assembled it, not that its contents are true)', party, validUntil: v.body ? new Date(v.body.exp * 1000).toISOString() : null, cope: { nodes: v.cope.refs, checked: 'named by the holder; look each up before relying on it' }, note: v.body?.note ?? null, claims: v.claims ? { state: v.claims.state, because: v.claims.because, boundToHolder: v.claims.holderMatches, values: v.claims.holderMatches ? v.claims.claims : {}, issuer: v.claims.issuer ?? null, level: v.claims.evidence?.level ?? null } : null });
      }
      case 'market_reputation': {
        const n = netOf(a);
        if (n === 'devnet') throw new ToolInputError('reputation attestations cover mainnet and testnet');
        if (!deps.reputation) return text({ error: 'This server signs no reputation attestations.' }, true);
        const out = await deps.reputation(n, String(a.party ?? ''));
        return out ? text(out) : text({ error: `No party ${String(a.party ?? '')} on the ${n} market, or the market could not be read now.` }, true);
      }
      case 'market_fees': {
        const n = netOf(a); const s = await deps.state(n);
        if (!s) return text({ error: 'The market log could not be read just now. Retry shortly.' }, true);
        return text({ network: n, schedule: s.fees, published: s.feeHistory.length, note: s.fees ? 'Every contract freezes the fees in force when it forms; its price breakdown shows them.' : 'No fee schedule is published on this market.' });
      }
      case 'market_stats': {
        const n = netOf(a);
        const period = String(a.period ?? 'week') as UsagePeriod;
        if (!USAGE_PERIODS.includes(period)) throw new ToolInputError(`period is one of ${USAGE_PERIODS.join(', ')}`);
        const entries = deps.entries ? await deps.entries(n) : null;
        if (!entries) return text({ error: 'Usage over time is not available from this server just now.' }, true);
        const u = marketUsage(entries, { period, now: deps.now?.() ?? new Date().toISOString() });
        return text({ network: n, period, from: u.from, to: u.to, outsideUse: u.lastExternalAt ? `last outside activity ${u.lastExternalAt}` : 'no outside party has used this market yet', totals: u.totals, funnel: u.funnel, released: formatAmounts(u.volume.released), series: u.series.filter((x) => x.entries).map((x) => ({ period: x.period, entries: x.entries, outside: x.externalEntries, newParties: x.newParties, listings: x.listings, orders: x.orders })) });
      }
      case 'market_session': {
        const ref = String(a.session ?? '');
        if (!/^xrpl:(mainnet|testnet|devnet):[0-9A-Fa-f]{64}$/.test(ref)) throw new ToolInputError('session is xrpl:<network>:<64-hex hash>');
        const s = await checkSession(ref, { rpc: deps.rpc });
        return text({ ...s, uses: s.uses.slice(-50), note: 'Recomputed from the ledger now; nothing is stored. Each payment under it is signed by the person’s own wallet.' }, s.state === 'unreadable');
      }
      case 'market_session-check': {
        const ref = String(a.session ?? ''); const tx = String(a.tx ?? '');
        if (!/^xrpl:(mainnet|testnet|devnet):[0-9A-Fa-f]{64}$/.test(ref)) throw new ToolInputError('session is xrpl:<network>:<64-hex hash>');
        if (!/^[0-9A-Fa-f]{64}$/.test(tx)) throw new ToolInputError('tx is a 64-hex transaction hash');
        const r = await checkSessionUse(ref, tx, { rpc: deps.rpc });
        return text({ use: r.use, because: r.because, session: { state: r.session.state, account: r.session.account, spent: r.session.spent, remaining: r.session.remaining, until: r.session.until } });
      }
      case 'market_skills': {
        const q = a.query ? String(a.query).slice(0, 200) : '';
        const found = searchSkills(deps.skills, q);
        return text({ skills: found.map((s) => ({ name: s.name, useWhen: s.description, skill: s.raw })), next: found.length ? `Read ${found[0].raw}.` : 'No match; call without a query for every skill.' });
      }
      default: return text({ error: `Unknown tool ${name}.` }, true);
    }
  } catch (e) {
    return text({ error: e instanceof ToolInputError ? e.message : 'The tool failed.' }, true);
  }
}

type Rpc = { id?: number | string | null; method?: string; params?: Record<string, unknown> };

export async function handleHostedMarketRpc(msg: Rpc, deps: HostedMarketDeps): Promise<Record<string, unknown> | null> {
  const hasId = msg.id !== undefined && msg.id !== null;
  const ok = (result: unknown) => (hasId ? { jsonrpc: '2.0', id: msg.id, result } : null);
  switch (msg.method) {
    case 'initialize': return ok({ protocolVersion: typeof msg.params?.protocolVersion === 'string' ? msg.params.protocolVersion : '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: HOSTED_MCP_NAME, version: deps.version }, instructions: HOSTED_MCP_INSTRUCTIONS });
    case 'notifications/initialized': return null;
    case 'ping': return ok({});
    case 'tools/list': return ok({ tools: hostedMarketTools() });
    case 'tools/call': { const p = (msg.params ?? {}) as { name?: string; arguments?: Record<string, unknown> }; return ok(await callHostedMarketTool(String(p.name ?? ''), p.arguments && typeof p.arguments === 'object' ? p.arguments : {}, deps)); }
    default: return hasId ? { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } } : null;
  }
}

/** Streamable HTTP (JSON responses, no event stream), stateless: one JSON-RPC message per POST. */
export async function hostedMarketMcpResponse(req: Request, deps: HostedMarketDeps, headers: Record<string, string> = {}): Promise<Response> {
  const reply = (status: number, body?: unknown, extra: Record<string, string> = {}) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { ...headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }), 'cache-control': 'no-store', ...extra } });
  if (req.method !== 'POST') return reply(405, { error: 'POST one JSON-RPC message (MCP Streamable HTTP, no event stream).' }, { allow: 'POST' });
  const len = Number(req.headers.get('content-length') ?? 0);
  if (len > HOSTED_MCP_MAX_BODY) return reply(413, { error: 'body too large' });
  const raw = await req.text();
  if (raw.length > HOSTED_MCP_MAX_BODY) return reply(413, { error: 'body too large' });
  let msg: Rpc;
  try { msg = JSON.parse(raw); } catch { return reply(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return reply(400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'One JSON-RPC message per request' } });
  const out = await handleHostedMarketRpc(msg, deps);
  return out ? reply(200, out) : reply(202);
}
