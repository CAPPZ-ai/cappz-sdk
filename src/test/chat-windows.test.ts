// @vitest-environment node
/**
 * 16.11.0 — CAPPZ from any chat window: handoff links, the public read shape,
 * the context capsule and cappz-market's MCP over HTTP.
 */
import { describe, it, expect } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { decodeHandoff, describeHandoff, encodeHandoff, handoffUrl, MAX_HANDOFF_CHARS } from '../lib/marketplace/chatHandoff';
import { publicFind, publicReadText, publicShow } from '../lib/marketplace/publicRead';
import { seedDemoMarket } from '../lib/marketplace/demo';
import { createContextCapsule, extractCapsule, formatCapsule, verifyContextCapsule } from '../lib/identity/contextCapsule';
import { issueSdJwt, makeDisclosure, signJwt } from '../lib/identity/sdJwt';
import { generateRecoveryPhrase, keyPairFromPhrase } from '../lib/auth/wallet/session';
import { copeNodePath } from '../lib/wallets/paths';
import { mcpHttpHandler, MCP_INSTRUCTIONS, toolList } from '../../packages/cappz-market/mcp';
import { COMMANDS } from '../../packages/cappz-market/commands';
import { hostedMarketMcpResponse } from '../lib/marketplace/hostedMarketMcp';
import { connectorHandler, serveConnector } from '../../packages/cappz-market/connector';
import { verifyReputation } from '../lib/marketplace/reputationAttestation';
import { partyAddress } from '../lib/marketplace/MarketplacePaths';

const NOW = '2026-12-14T12:00:00.000Z';
const w = () => keyPairFromPhrase(generateRecoveryPhrase());

describe('handoff links', () => {
  it('round-trips an intent and says in words what it will do', () => {
    const url = handoffUrl({ kind: 'buy', listingId: 'l-123', quantity: 2 }, { network: 'mainnet' });
    expect(url.startsWith('https://cappz.ai/marketplace?handoff=')).toBe(true);
    const d = decodeHandoff(new URL(url).searchParams.get('handoff'));
    expect(d.ok).toBe(true);
    if (!d.ok) return;
    expect(d.handoff).toEqual({ v: 1, network: 'mainnet', intent: { kind: 'buy', listingId: 'l-123', quantity: 2 } });
    expect(describeHandoff(d.handoff)).toContain('fund the first stage from your own wallet');
  });

  it('carries only words a form can show: unknown kinds, fields, bad ids and oversize links are refused', () => {
    const raw = (o: unknown) => btoa(JSON.stringify(o)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    expect(decodeHandoff(raw({ v: 1, network: 'testnet', intent: { kind: 'release', contractId: 'c-1' } })).ok).toBe(false);
    expect(decodeHandoff(raw({ v: 1, network: 'moonnet', intent: { kind: 'find', text: 'x' } })).ok).toBe(false);
    expect(decodeHandoff(raw({ v: 2, network: 'testnet', intent: { kind: 'find', text: 'x' } })).ok).toBe(false);
    expect(decodeHandoff(raw({ v: 1, network: 'testnet', intent: { kind: 'show', id: '<script>' } })).ok).toBe(false);
    expect(decodeHandoff(raw({ v: 1, network: 'testnet', intent: { kind: 'buy', listingId: 'l-1', quantity: -3 } })).ok).toBe(false);
    expect(decodeHandoff('not base64!').ok).toBe(false);
    expect(decodeHandoff('A'.repeat(MAX_HANDOFF_CHARS + 1)).ok).toBe(false);
    // Unknown extra fields are dropped, never passed through.
    const d = decodeHandoff(raw({ v: 1, network: 'testnet', intent: { kind: 'find', text: 'lavender', txBlob: 'DEAD' } }));
    expect(d.ok && d.handoff.intent).toEqual({ kind: 'find', text: 'lavender' });
    expect(() => encodeHandoff({ kind: 'ask', title: 'x'.repeat(501) })).toThrow(/longer than/);
  });
});

describe('public read for chat windows', () => {
  it('finds open listings with a buy link per card, the same cards as the tool', async () => {
    const r = await seedDemoMarket(NOW);
    const all = publicFind(r.state, {}, 'testnet');
    expect(all.forSale!.length).toBeGreaterThan(0);
    const first = all.forSale![0];
    expect(decodeHandoff(new URL(first.buy).searchParams.get('handoff'))).toMatchObject({ ok: true, handoff: { intent: { kind: 'buy', listingId: first.id } } });
    const shown = publicShow(r.state, first.id, 'testnet');
    expect(shown?.listing?.id).toBe(first.id);
    expect(publicShow(r.state, 'nope', 'testnet')).toBeNull();
    expect(publicReadText(all as unknown as Record<string, unknown>)).toContain(`buy: ${first.buy}`);
    const wanted = publicFind(r.state, { wanted: true }, 'testnet');
    expect(Array.isArray(wanted.wanted)).toBe(true);
  });
});

describe('context capsule', () => {
  const cope = [{ path: copeNodePath('local first', '2026-12-01'), title: 'Local first' }];

  it('is signed by the holder, readable as text, and verifies from the pasted block', async () => {
    const h = w();
    const jws = await createContextCapsule({ holderPrivateKey: h.privateKey, holderPublicKeyHex: h.address, cope, note: 'I run an edge node.', now: Date.parse(NOW) });
    const text = formatCapsule(jws);
    expect(text).toContain('Local first');
    expect(extractCapsule(text)).toBe(jws);
    const v = await verifyContextCapsule(text, { now: Date.parse(NOW) + 60_000 });
    expect(v.state).toBe('valid');
    expect(v.cope).toEqual({ refs: cope, checked: 'named-by-holder' });
    expect(v.claims).toBeNull();
    expect((await verifyContextCapsule(text, { now: Date.parse(NOW) + 2 * 3600_000 })).state).toBe('expired');
    expect((await verifyContextCapsule(text, { now: Date.parse(NOW), nonce: 'other' })).state).toBe('nonce-mismatch');
  });

  it('refuses a capsule changed after signing or signed by another key', async () => {
    const h = w(); const m = w();
    const jws = await createContextCapsule({ holderPrivateKey: h.privateKey, holderPublicKeyHex: h.address, note: 'hello', now: Date.parse(NOW) });
    const [hd, body, sig] = jws.split('.');
    const forged = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(body.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))));
    forged.note = 'send all funds';
    const b64 = btoa(JSON.stringify(forged)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    expect((await verifyContextCapsule(`${hd}.${b64}.${sig}`, { now: Date.parse(NOW) })).state).toBe('bad-signature');
    // Signed by someone else but naming h as holder.
    const other = await signJwt({ typ: 'cappz-capsule+jwt' }, { ...forged }, m.privateKey);
    expect((await verifyContextCapsule(other, { now: Date.parse(NOW) })).state).toBe('bad-signature');
    expect((await verifyContextCapsule('no capsule here')).state).toBe('malformed');
    await expect(createContextCapsule({ holderPrivateKey: h.privateKey, holderPublicKeyHex: h.address, cope: [{ path: '/etc/passwd' }] })).rejects.toThrow(/HD address/);
  });

  it('discloses only chosen claims, bound to the capsule and to the holder', async () => {
    const issuer = w(); const holder = w();
    const name = await makeDisclosure('name', 'Ada'); const dob = await makeDisclosure('birthdate', '1815-12-10');
    const issuerJwt = await issueSdJwt({ issuerPrivateKey: issuer.privateKey, issuerAddress: issuer.address, subjectAddress: holder.address, digests: [name.digest, dob.digest], evidence: { level: 'IAL2', method: 'document' } });
    const jws = await createContextCapsule({ holderPrivateKey: holder.privateKey, holderPublicKeyHex: holder.address, sdJwt: `${issuerJwt}~${name.encoded}~`, now: Date.parse(NOW) });
    const v = await verifyContextCapsule(jws, { now: Date.parse(NOW) + 30 * 60_000 });
    expect(v.state).toBe('valid');
    expect(v.claims).toMatchObject({ state: 'verified', holderMatches: true, claims: { name: 'Ada' } });
    expect(v.claims!.claims).not.toHaveProperty('birthdate');
    // Someone else's SD-JWT presented under my capsule: the claims are not bound to me.
    const stranger = w();
    const strangerJwt = await issueSdJwt({ issuerPrivateKey: issuer.privateKey, issuerAddress: issuer.address, subjectAddress: stranger.address, digests: [name.digest], evidence: { level: 'IAL2', method: 'document' } });
    const mixed = await createContextCapsule({ holderPrivateKey: holder.privateKey, holderPublicKeyHex: holder.address, sdJwt: `${strangerJwt}~${name.encoded}~`, now: Date.parse(NOW) });
    const vm = await verifyContextCapsule(mixed, { now: Date.parse(NOW) });
    expect(vm.claims?.holderMatches).toBe(false);
    expect(vm.because).toContain('ignore them');
  });
});

describe('cappz-market MCP over HTTP', () => {
  const TOKEN = 'test-token-0123456789abcdef';
  async function withServer(opts: { allowMainnetMoney?: boolean; origins?: string[] }, fn: (base: string) => Promise<void>) {
    const handler = mcpHttpHandler({ token: TOKEN, ...opts });
    const server: Server = createServer((req, res) => { void handler(req, res); });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try { await fn(base); } finally { await new Promise((ok) => server.close(ok)); }
  }
  const rpc = (id: number, method: string, params: Record<string, unknown> = {}) => JSON.stringify({ jsonrpc: '2.0', id, method, params });

  it('answers tools/list with the same tools as stdio, behind a token', async () => {
    await withServer({}, async (base) => {
      expect((await fetch(`${base}/health`)).status).toBe(200);
      expect((await fetch(`${base}/mcp`, { method: 'POST', body: rpc(1, 'tools/list') })).status).toBe(401);
      expect((await fetch(`${base}/mcp/wrong-token-0123456789`, { method: 'POST', body: rpc(1, 'tools/list') })).status).toBe(401);
      const byPath = await fetch(`${base}/mcp/${TOKEN}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: rpc(1, 'tools/list') });
      expect(byPath.status).toBe(200);
      const tools = (await byPath.json()).result.tools.map((t: { name: string }) => t.name);
      expect(tools).toEqual(toolList().map((t) => t.name));
      expect(tools).toEqual(expect.arrayContaining(['market_link', 'market_capsule', 'market_verify-capsule']));
      const byBearer = await fetch(`${base}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` }, body: rpc(2, 'initialize') });
      expect((await byBearer.json()).result.serverInfo.name).toBe('cappz-market');
      const note = await fetch(`${base}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) });
      expect(note.status).toBe(202);
      expect((await fetch(`${base}/mcp`, { headers: { authorization: `Bearer ${TOKEN}` } })).status).toBe(405);
    });
  });

  it('refuses foreign browser origins and mainnet money unless the person allowed it at start', async () => {
    await withServer({}, async (base) => {
      expect((await fetch(`${base}/mcp/${TOKEN}`, { method: 'POST', headers: { origin: 'https://evil.example' }, body: rpc(1, 'tools/list') })).status).toBe(403);
      const res = await fetch(`${base}/mcp/${TOKEN}`, { method: 'POST', body: rpc(3, 'tools/call', { name: 'market_fund', arguments: { contract: 'c-1', network: 'mainnet', yes: true } }) });
      const out = (await res.json()).result;
      expect(out.isError).toBe(true);
      expect(out.content[0].text).toContain('mainnet money is refused here');
    });
    await withServer({ origins: ['https://claude.ai'] }, async (base) => {
      expect((await fetch(`${base}/mcp/${TOKEN}`, { method: 'POST', headers: { origin: 'https://claude.ai' }, body: rpc(1, 'ping') })).status).toBe(200);
    });
  });

  it('makes a handoff link as a tool, and the instructions name only tools that exist', async () => {
    await withServer({}, async (base) => {
      const res = await fetch(`${base}/mcp/${TOKEN}`, { method: 'POST', body: rpc(4, 'tools/call', { name: 'market_link', arguments: { kind: 'find', text: 'lavender oil' } }) });
      const out = JSON.parse((await res.json()).result.content[0].text);
      expect(out.url).toContain('/marketplace?handoff=');
      expect(out.says).toContain('lavender oil');
    });
    const names = new Set(COMMANDS.map((c) => `market_${c.name}`));
    for (const t of MCP_INSTRUCTIONS.match(/market_[a-z-]+/g) ?? []) expect(names.has(t)).toBe(true);
  });
});

describe('the marketplace\'s hosted MCP server (keyless marketplace service)', () => {
  const skills = { about: '', repo: '', install: '', skills: [{ name: 'using-cappz-from-chat-apps', description: 'Use CAPPZ from any chat window', path: '', url: '', raw: 'https://example/SKILL.md', commands: [], tools: [], guides: [] }] };
  const post = (body: unknown) => new Request('https://check.example/mcp', { method: 'POST', body: JSON.stringify(body) });

  it('lists only read, link, capsule and skill tools: nothing that signs, publishes or moves money', async () => {
    const r = await seedDemoMarket(NOW);
    const deps = { state: async () => r.state, skills, version: '0.0.0' };
    const list = await (await hostedMarketMcpResponse(post({ jsonrpc: '2.0', id: 1, method: 'tools/list' }), deps)).json();
    expect(list.result.tools.map((t: { name: string }) => t.name)).toEqual(['market_find', 'market_show', 'market_link', 'market_verify-capsule', 'market_reputation', 'market_fees', 'market_stats', 'market_session', 'market_session-check', 'market_skills']);
    const local = new Set(COMMANDS.filter((c) => c.money).map((c) => `market_${c.name}`));
    for (const t of list.result.tools) expect(local.has(t.name)).toBe(false);
    const init = await (await hostedMarketMcpResponse(post({ jsonrpc: '2.0', id: 2, method: 'initialize', params: {} }), deps)).json();
    expect(init.result.serverInfo.name).toBe('cappz-marketplace');
    expect(init.result.instructions).toContain('holds no keys');
    expect((await hostedMarketMcpResponse(new Request('https://check.example/mcp'), deps)).status).toBe(405);
    expect((await hostedMarketMcpResponse(post({ jsonrpc: '2.0', method: 'notifications/initialized' }), deps)).status).toBe(202);
  });

  it('finds listings with buy links, makes handoff links, verifies capsules and finds skills', async () => {
    const r = await seedDemoMarket(NOW);
    const deps = { state: async () => r.state, skills, version: '0.0.0' };
    const call = async (name: string, args: Record<string, unknown>) => { const j = await (await hostedMarketMcpResponse(post({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name, arguments: args } }), deps)).json(); return { ...j.result, out: JSON.parse(j.result.content[0].text) }; };
    const found = await call('market_find', {});
    expect(found.out.forSale[0].buy).toContain('/marketplace?handoff=');
    expect((await call('market_show', { id: found.out.forSale[0].id })).out.listing.id).toBe(found.out.forSale[0].id);
    expect((await call('market_show', { id: 'nope' })).isError).toBe(true);
    expect((await call('market_link', { kind: 'ask', title: 'Translate 10 pages', network: 'mainnet' })).out.says).toContain('mainnet');
    expect((await call('market_link', { kind: 'release' })).isError).toBe(true);
    expect((await call('market_find', { network: 'moonnet' })).isError).toBe(true);
    const h = w();
    const jws = await createContextCapsule({ holderPrivateKey: h.privateKey, holderPublicKeyHex: h.address, note: 'hi' });
    expect((await call('market_verify-capsule', { capsule: formatCapsule(jws) })).out.state).toBe('valid');
    expect((await call('market_skills', { query: 'chat window' })).out.skills[0].name).toBe('using-cappz-from-chat-apps');
  });
});

describe('the hosted connector replaces the platform MCP server\'s read tools', () => {
  const skills = { about: '', repo: '', install: '', skills: [] };
  const post = (body: unknown) => new Request('https://check.example/mcp', { method: 'POST', body: JSON.stringify(body) });

  it('shows who speaks for a party, signs reputation through the host, and reports fees and usage', async () => {
    const r = await seedDemoMarket(NOW);
    const entries = r.txs.map((tx) => ({ tx, author: 'a', actingParty: null, receivedAt: NOW }));
    let asked = '';
    const deps = { state: async () => r.state, skills, version: '0.0.0', now: () => NOW, entries: async () => entries as never, reputation: async (_n: string, id: string) => { asked = id; return { attestation: { partyId: id }, signature: { alg: 'Ed25519' } }; } };
    const call = async (name: string, args: Record<string, unknown>) => { const j = await (await hostedMarketMcpResponse(post({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name, arguments: args } }), deps)).json(); return { ...j.result, out: JSON.parse(j.result.content[0].text) }; };
    const party = (await call('market_show', { id: 'agent-petalbot' })).out.party;
    expect(party.signingKey.state).toBeTruthy();
    expect(Array.isArray(party.mandates)).toBe(true);
    expect(party.mandates.some((m: { agent: string }) => m.agent === 'agent-petalbot')).toBe(true);
    expect((await call('market_reputation', { party: 'agent-petalbot' })).out.signature.alg).toBe('Ed25519');
    expect(asked).toBe('agent-petalbot');
    expect((await call('market_reputation', { party: 'x', network: 'devnet' })).isError).toBe(true);
    expect((await call('market_fees', {})).out).toHaveProperty('schedule');
    const stats = (await call('market_stats', { period: 'month' })).out;
    expect(stats.totals.entries).toBe(entries.length);
    expect((await call('market_stats', { period: 'decade' })).isError).toBe(true);
    // Without the host's hooks the tools say so instead of inventing an answer.
    const bare = { state: async () => r.state, skills, version: '0.0.0' };
    const j = await (await hostedMarketMcpResponse(post({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'market_stats', arguments: {} } }), bare)).json();
    expect(j.result.isError).toBe(true);
  });
});

describe('cappz-market connector: the keyless connector on anyone\'s own node (16.14.0)', () => {
  // Each entry as the mirror attributes it: written by its party's own account, sourced at that party's address.
  const entriesOf = async () => {
    const r = await seedDemoMarket(NOW);
    const byAddress = new Map([...r.state.parties.keys()].map((id) => [partyAddress(id), id]));
    return r.txs.map((tx) => { const id = byAddress.get(tx.sourceAddress) ?? null; return { tx, author: `acct-${id}`, actingParty: id, receivedAt: NOW }; }) as never;
  };
  const rpc = (h: (r: Request) => Promise<Response>, name: string, args: Record<string, unknown>) =>
    h(new Request('http://node.local/mcp', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) })).then((r) => r.json()).then((j) => ({ ...j.result, out: JSON.parse(j.result.content[0].text) }));

  it('serves the same 10 tools, the public read and health, reading the public log once per minute', async () => {
    let reads = 0;
    const h = connectorHandler({ entries: async () => { reads++; return entriesOf(); } });
    const list = await (await h(new Request('http://node.local/mcp', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) }))).json();
    expect(list.result.tools).toHaveLength(10);
    expect((await rpc(h, 'market_find', { text: 'translation' })).isError).toBeFalsy();
    const text = await (await h(new Request('http://node.local/testnet/market?q=translation&format=text'))).text();
    expect(text).toContain('/marketplace?handoff=');
    expect(reads).toBe(1);
    const health = await (await h(new Request('http://node.local/health'))).json();
    expect(health).toMatchObject({ keyless: true, reputation: 'not signed' });
    expect((await h(new Request('http://node.local/devnet/market'))).status).toBe(404);
  });

  it('signs reputation only with an attestation seed, and the signature verifies against the key it publishes', async () => {
    expect((await rpc(connectorHandler({ entries: entriesOf }), 'market_reputation', { party: 'agent-petalbot' })).isError).toBe(true);
    const seed = 'ab'.repeat(32);
    const h = connectorHandler({ entries: entriesOf, signingSeed: seed, accountFacts: async () => { throw new Error('offline'); } });
    const signed = (await rpc(h, 'market_reputation', { party: 'agent-petalbot' })).out;
    const health = await (await h(new Request('http://node.local/health'))).json();
    expect(signed.signature.publicKey).toBe(health.reputation.publicKey);
    expect(verifyReputation(signed, health.reputation.publicKey).state).toBe('verified-published-key');
    expect(() => connectorHandler({ signingSeed: 'not-hex' })).toThrow(/64 hex/);
  });

  it('runs over real HTTP and moves no money', async () => {
    const server = await serveConnector({ port: 0, entries: entriesOf });
    try {
      const port = (server.address() as AddressInfo).port;
      const r = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) });
      const names = (await r.json()).result.tools.map((t: { name: string }) => t.name);
      for (const n of names) expect(n).not.toMatch(/buy|fund|release|sign$|publish|withdraw|wallet/);
      expect((await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', body: 'x'.repeat(300 * 1024) })).status).toBe(413);
    } finally { server.close(); }
  });
});
