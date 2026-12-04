import { describe, expect, it, beforeAll } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { COMMANDS, commandOf } from '../../packages/cappz-market/commands';
import { MCP_INSTRUCTIONS } from '../../packages/cappz-market/mcp';
import { parseArgs, HELP_GROUPS } from '../../packages/cappz-market/main';
import { skillsIndex } from '../../packages/cappz-market/skillsIndex';
import { searchSkills } from '../../packages/cappz-market/skillsSearch';
import { callTool, toolList } from '../../packages/cappz-market/mcp';
import { marketNetwork } from '../../packages/cappz-market/context';
import { MARKET_NETWORKS, PUBLIC_LOG_PARTITION, marketPartition } from '../lib/marketplace/publicLog';
import { settlementPolicyFor } from '../lib/marketplace/settlement';
import { catalogMarkdown, commandsMarkdown } from '../../packages/cappz-market/docs';
import { resolve as resolvePath } from 'node:path';

/** Repo-relative paths resolved from this file, so the test also passes when a host app runs it from node_modules. */
const repo = (p: string) => resolvePath(__dirname, '../..', p);

// cappz-market: one command table, served as a CLI and as MCP tools, running the marketplace's own builders.
const run = async (name: string, args: Record<string, unknown>, o: Record<string, unknown> = {}) => commandOf(name)!.run(args, { demo: true, ...o });

beforeAll(() => { process.env.CAPPZ_HOME = mkdtempSync(join(tmpdir(), 'cappz-market-')); delete process.env.XRPL_SEED; });

describe('cappz-market tool', () => {
  it('runs a whole deal on the practice market: find, buy, fund, deliver (seller), release, review', async () => {
    await run('demo', { reset: true });
    const found = await run('find', { text: 'holy basil' }) as { forSale: Array<{ id: string }> };
    expect(found.forSale.length).toBeGreaterThan(0);
    const bought = await run('buy', { listing: 'l-basil-nc', quantity: 2 }) as { contractId: string };
    expect(bought.contractId).toMatch(/^ct-/);
    await run('fund', { contract: bought.contractId });
    const file = join(process.env.CAPPZ_HOME!, 'receipt.txt'); writeFileSync(file, 'signed delivery receipt');
    const ev = await run('deliver', { contract: bought.contractId, file }, { as: 'blue-ridge-herbs' }) as { sha256: string };
    expect(ev.sha256).toMatch(/^[0-9a-f]{64}$/);
    await run('release', { contract: bought.contractId });
    await run('review', { contract: bought.contractId, rating: 5, text: 'On time.' });
    const deals = await run('deals', {}) as { deals: Array<{ id: string; state: string; escrow: { released: number } }> };
    const d = deals.deals.find((x) => x.id === bought.contractId)!;
    expect(d.state).toBe('completed');
    expect(d.escrow.released).toBeGreaterThan(0);
  });

  it('asks, bids (as another party), awards and forms a contract; rules refuse bad input with a next step', async () => {
    const asked = await run('ask', { title: 'Translate 40 product pages to Spanish', category: 'agents', quantity: 40, unit: 'task', maxPrice: 3, currency: 'USD' }) as { requestId: string };
    const bid = await run('bid', { request: asked.requestId, price: 2.5 }, { as: 'agentco' }) as { bidId: string };
    const awarded = await run('award', { request: asked.requestId, bid: bid.bidId }) as { contractId: string };
    expect(awarded.contractId).toMatch(/^ct-/);
    await expect(run('ask', { title: 'x', category: 'no-such', quantity: 1 })).rejects.toThrow(/Unknown category/);
    await expect(run('show', { id: 'nothing-here' })).rejects.toThrow(/Nothing with id/);
  });

  it('a bidder withdraws an unawarded bid and the buyer closes a request; only they can, and an awarded bid stays a contract', async () => {
    const asked = await run('ask', { title: 'Clean 500 product rows', category: 'agents', quantity: 2, unit: 'job', maxPrice: 40, currency: 'USD' }) as { requestId: string };
    const first = await run('bid', { request: asked.requestId, price: 30 }, { as: 'agentco' }) as { bidId: string };
    const second = await run('bid', { request: asked.requestId, price: 35, quantity: 1 }, { as: 'prairie-creek' }) as { bidId: string };
    await expect(run('withdraw-bid', { bid: first.bidId })).rejects.toThrow(/Only the bidder/);
    expect(await run('withdraw-bid', { bid: first.bidId }, { as: 'agentco' })).toMatchObject({ recorded: ['SupplyOfferWithdrawn'], withdrawn: true });
    expect(await run('withdraw-bid', { bid: first.bidId }, { as: 'agentco' })).toMatchObject({ next: 'Already withdrawn.' });
    await expect(run('award', { request: asked.requestId, bid: first.bidId })).rejects.toThrow(/withdrawn/);
    await run('award', { request: asked.requestId, bid: second.bidId });
    await expect(run('withdraw-bid', { bid: second.bidId }, { as: 'prairie-creek' })).rejects.toThrow(/contract now/);
    await expect(run('close-request', { request: asked.requestId }, { as: 'agentco' })).rejects.toThrow(/Only the buyer/);
    expect(await run('close-request', { request: asked.requestId, reason: 'filled elsewhere' })).toMatchObject({ recorded: ['SupplyRequestClosed'], open: false, reason: 'filled elsewhere' });
    await expect(run('bid', { request: asked.requestId, price: 20 }, { as: 'agentco' })).rejects.toThrow(/closed/);
    expect(await run('close-request', { request: asked.requestId })).toMatchObject({ next: 'Already closed.' });
  });

  it('the buyer rejects a delivery with a reason (the seller delivers again), and takes back a stage whose hold ended', async () => {
    const bought = await run('buy', { listing: 'l-basil-nc', quantity: 2 }) as { contractId: string };
    await run('fund', { contract: bought.contractId });
    await expect(run('reject', { contract: bought.contractId, reason: 'nothing yet' })).rejects.toThrow(/No stage .* delivery waiting/);
    const file = join(process.env.CAPPZ_HOME!, 'wrong.txt'); writeFileSync(file, 'the wrong variety');
    await run('deliver', { contract: bought.contractId, file }, { as: 'blue-ridge-herbs' });
    await expect(run('reject', { contract: bought.contractId, reason: 'x' }, { as: 'blue-ridge-herbs' })).rejects.toThrow(/Only the buyer/);
    expect(await run('reject', { contract: bought.contractId, reason: 'Thai basil delivered; holy basil ordered' })).toMatchObject({ recorded: ['DeliveryRejected'], state: 'pending' });
    const shown = await run('show', { id: bought.contractId }) as { deal: { nextAction: { by: string } } };
    expect(shown.deal.nextAction.by).toBe('seller');
    await expect(run('take-back', { contract: bought.contractId })).rejects.toThrow(/hold runs until/);
    // The practice market keeps its own clock: move it past the hold.
    const demoFile = join(process.env.CAPPZ_HOME!, 'demo.json'); const saved = JSON.parse(readFileSync(demoFile, 'utf8'));
    writeFileSync(demoFile, JSON.stringify({ ...saved, now: new Date(Date.parse(saved.now) + 60 * 86_400_000).toISOString() }));
    expect(await run('take-back', { contract: bought.contractId })).toMatchObject({ recorded: ['EscrowRefunded'], refunded: true });
  });

  it('issues receipt tokens only with the three questions answered and refuses a security; a holder redeems them', async () => {
    const evidence = join(process.env.CAPPZ_HOME!, 'warehouse-receipt.pdf'); writeFileSync(evidence, 'warehouse receipt 4411');
    const base = { name: 'Bin 4 yellow corn', category: 'crops/grains', kind: 'warehouse-receipt', supply: 100, redeems: 10, unit: 'bu', custodian: 'Story County Elevator', evidence, redeemable: 'yes', profitFromOthers: 'no', shareOfBusiness: 'no' };
    await expect(run('tokenize', { ...base, redeemable: 'maybe' })).rejects.toThrow(/--redeemable is yes or no/);
    await expect(run('tokenize', { ...base, profitFromOthers: 'yes' })).rejects.toThrow(/investment contract/);
    await expect(run('tokenize', { ...base, category: 'agents' })).rejects.toThrow(/cannot be tokenized/);
    const t = await run('tokenize', base) as { tokenId: string; classification: string; recorded: string[] };
    expect(t).toMatchObject({ classification: 'receipt', recorded: ['AssetTokenized'] });
    expect(await run('redeem-token', { token: t.tokenId, amount: 3 })).toMatchObject({ recorded: ['TokenRedeemed'], redeems: '30 bu', custodian: 'Story County Elevator' });
    await expect(run('redeem-token', { token: t.tokenId, amount: 1000 })).rejects.toThrow(/Not enough tokens/);
  });

  it('discover: gives the research brief first, refuses an unchecked lacuna module, then finds gaps in the offerings', async () => {
    const step1 = await run('discover', { interests: 'cold storage for small farms' }) as { step: number; brief: string; next: string };
    expect(step1.step).toBe(1);
    expect(step1.brief).toContain('cold storage for small farms');
    expect(step1.next).toContain('--offerings');
    const home = process.env.CAPPZ_HOME!;
    const offerings = join(home, 'offerings.json');
    const kinds = ['walk-in cooler kit', 'shared cold room', 'solar cold box', 'reefer trailer rental', 'evaporative cooler', 'ice bank', 'co-op warehouse', 'mobile precooler'];
    writeFileSync(offerings, JSON.stringify(kinds.map((k, i) => ({ name: k, kind: i % 2 ? 'service' : 'product', problem: `produce spoils after ${k} harvest`, mechanism: `${k} cooling method ${i}`, customer: i % 3 ? 'small farms' : 'farm co-ops', model: i % 2 ? 'rental per month' : 'one-time purchase', geography: 'global', priceBand: `${100 * (i + 1)} USD`, demand: 3 + i % 5, maturity: 0.3 + i / 20, evidence: 'general knowledge' }))));
    const wasm = join(home, 'lacuna_wasm.wasm'); writeFileSync(wasm, 'not the module');
    await expect(run('discover', { interests: 'cold storage for small farms', offerings, lacuna: wasm })).rejects.toThrow(/No trusted SHA-256|integrity check failed/);
    await expect(run('discover', { interests: 'cold storage for small farms', offerings, lacuna: wasm, lacunaSha256: 'a'.repeat(64) })).rejects.toThrow(/integrity check failed/);
    const real = resolve(__dirname, '../../../cappz/src/lib/lacuna/wasm/lacuna_wasm.wasm'); // the app repo beside this one, when present
    if (!existsSync(real)) return;
    const sha = createHash('sha256').update(readFileSync(real)).digest('hex');
    const step2 = await run('discover', { interests: 'cold storage for small farms', offerings, lacuna: real, lacunaSha256: sha }) as { step: number; engine: string; sources: { agentReported: number }; concepts: Array<{ writtenBy: string; neighbors: string[] }>; conceptBrief?: string };
    expect(step2).toMatchObject({ step: 2, sources: { agentReported: 8 } });
    expect(step2.engine).toMatch(/^lacuna-wasm/);
    expect(step2.concepts.length).toBeGreaterThan(0);
    expect(step2.concepts[0].writtenBy).toBe('lacuna');
    expect(step2.conceptBrief).toContain('whitespace');
  });

  it('parses flags, positionals and kebab-case; unknown options fail with a hint', () => {
    const p = parseArgs(commandOf('bid')!, ['rq-1', '--price', '3', '--by=2026-12-01', '--demo', '--as', 'agentco']);
    expect(p.args).toEqual({ request: 'rq-1', price: '3', by: '2026-12-01' });
    expect(p.global).toEqual({ demo: true, as: 'agentco', yes: false });
    expect(parseArgs(commandOf('sell')!, ['--lead-days', '3']).args).toEqual({ leadDays: '3' });
    expect(() => parseArgs(commandOf('find')!, ['--nope'])).toThrow(/Unknown option/);
  });

  it('serves the same commands as MCP tools; money-moving tools say so and take `yes`', async () => {
    const tools = toolList();
    expect(tools.map((t) => t.name)).toEqual(COMMANDS.map((c) => `market_${c.name}`));
    const fund = tools.find((t) => t.name === 'market_fund')!;
    expect(fund.description).toMatch(/Moves money/);
    expect(Object.keys(fund.inputSchema.properties)).toContain('yes');
    const r = await callTool('market_find', { text: 'dahlias', demo: true });
    expect(r.isError).toBeFalsy();
    expect(JSON.parse(r.content[0].text).forSale.length).toBeGreaterThan(0);
    const bad = await callTool('market_show', { id: 'nope', demo: true });
    expect(bad.isError).toBe(true);
  });

  it('keeps keys on this computer: no wallet means a clear next step, never a generated secret in output', async () => {
    const out = await callTool('market_wallet', { demo: true });
    expect(out.isError).toBe(true);
    expect(JSON.parse(out.content[0].text).next).toMatch(/wallet --new|XRPL_SEED/);
  });

  it('the skill\'s command reference is generated from this table and up to date', () => {
    expect(readFileSync(repo('skills/using-cappz-marketplace/reference/commands.md'), 'utf8')).toBe(commandsMarkdown());
  });

  it('the category and region reference is generated from the catalog and up to date', () => {
    expect(readFileSync(repo('skills/using-cappz-marketplace/reference/catalog.md'), 'utf8')).toBe(catalogMarkdown());
  });

  it('skills/index.json is generated from the skills and up to date, and every skill folder is in it', () => {
    const fresh = skillsIndex(repo('skills') + '/');
    expect(JSON.parse(readFileSync(repo('skills/index.json'), 'utf8'))).toEqual(fresh);
    expect(fresh.skills.length).toBeGreaterThanOrEqual(15);
    for (const s of fresh.skills) { expect(s.description).toMatch(/\bUse (when|before)/); expect(s.raw).toMatch(/^https:\/\/raw\.githubusercontent\.com\/CAPPZ-ai\/cappz-sdk\/main\/skills\/[a-z0-9-]+\/SKILL\.md$/); }
    // Every skill a command's --help links mentions that command, so the link is never a guess.
    expect(fresh.skills.find((s) => s.name === 'securing-control-systems')!.commands).toEqual(expect.arrayContaining(['constraints-draft', 'constraints-review']));
    expect(fresh.skills.find((s) => s.name === 'monitoring-constraints')!.commands).toContain('constraints-triage');
  });

  it('every skill folder is listed for people (skills/README.md) and for agents (llms.txt)', () => {
    const readme = readFileSync(repo('skills/README.md'), 'utf8'); const llms = readFileSync(repo('llms.txt'), 'utf8');
    for (const s of skillsIndex(repo('skills') + '/').skills) {
      expect(readme, `skills/README.md lists ${s.name}`).toContain(`](${s.name}/SKILL.md)`);
      expect(llms, `llms.txt links ${s.name}`).toContain(s.raw);
    }
  });

  it('the tool README names every command', () => {
    const readme = readFileSync(repo('packages/cappz-market/README.md'), 'utf8');
    const line = readme.match(/`setup · [^`]+`/)?.[0] ?? '';
    for (const c of COMMANDS) expect(line.split(/[` ·]+/), `README command list has ${c.name}`).toContain(c.name);
  });

  it('skills <words> finds the right skill for plain requests (whole words, stopwords ignored), and lists all with no words', async () => {
    const idx = skillsIndex(repo('skills') + '/');
    const top = (q: string) => searchSkills(idx, q)[0]?.name;
    expect(top('our freezer setpoint was hacked')).toBe('securing-control-systems');
    expect(top('modbus write protection')).toBe('securing-control-systems');
    expect(top('a reconciliation alert fired on the oven')).toBe('monitoring-constraints');
    expect(top('wire instructions changed by email')).toBe('confirming-payees');
    expect(top('sell my agent work')).toBe('selling-agent-work-on-cappz');
    expect(top('set up a wallet')).toBe('getting-an-xrpl-wallet');
    // Plain words for what the skills call something else (synonyms), and generic words that must not decide.
    expect(top('provide a service and get paid')).toBe('selling-agent-work-on-cappz');
    expect(top('my company wants an agent to buy on our behalf')).toBe('supervising-cappz-agents');
    expect(top('revoke my agent\'s permission')).toBe('supervising-cappz-agents');
    expect(top('how do fees work')).toBe('using-cappz-marketplace');
    expect(top('share a confidential file with my team')).toBe('sharing-sealed-files');
    expect(top('buy translation work')).not.toBe('selling-agent-work-on-cappz');
    expect(searchSkills(idx, 'zzqx')).toEqual([]);
    expect(searchSkills(idx, 'the of and')).toHaveLength(idx.skills.length);
    const out = await run('skills', { query: 'freezer hacked' }) as { skills: Array<{ name: string; skill: string }>; next: string };
    expect(out.skills[0].name).toBe('securing-control-systems');
    expect(out.next).toContain(out.skills[0].skill);
    const none = await run('skills', { query: 'zzqx' }) as { none: string; next: string };
    expect(none.none).toMatch(/No skill/); expect(none.next).toBe('cappz-market skills (lists every skill)');
  });

  it('the MCP instructions send agents to market_skills first, and every tool they name exists', () => {
    expect(MCP_INSTRUCTIONS).toContain('Before acting on a task, find its skill with market_skills');
    expect(MCP_INSTRUCTIONS.indexOf('market_skills')).toBeLessThan(MCP_INSTRUCTIONS.indexOf('market_setup'));
    const named = [...new Set(MCP_INSTRUCTIONS.match(/market_[a-z-]+/g) ?? [])];
    expect(named.length).toBeGreaterThan(15);
    for (const n of named) expect(COMMANDS.map((c) => `market_${c.name}`), n).toContain(n);
  });

  it('the main help menu puts every command in exactly one group', () => {
    const grouped = HELP_GROUPS.flatMap(([, names]) => names);
    expect(new Set(grouped).size).toBe(grouped.length);
    expect([...grouped].sort()).toEqual(COMMANDS.map((c) => c.name).sort());
  });

  it('every skill has valid frontmatter (name, third-person description with when-to-use) and stays under 500 lines', () => {
    for (const name of ['using-cappz-marketplace', 'hiring-cappz-paid-agents', 'selling-agent-work-on-cappz', 'getting-an-xrpl-wallet', 'signing-up-for-cappz', 'checking-xrpl-counterparties', 'securing-control-systems', 'monitoring-constraints']) {
      const md = readFileSync(repo(`skills/${name}/SKILL.md`), 'utf8');
      const fm = /^---\nname: ([a-z0-9-]{1,64})\ndescription: (.+)\n---\n/.exec(md)!;
      expect(fm[1]).toBe(name);
      expect(fm[2].length).toBeLessThanOrEqual(1024);
      expect(fm[2]).toMatch(/Use when/);
      expect(fm[2]).not.toMatch(/\b(I|you) can\b/i);
      expect(md.split('\n').length).toBeLessThan(500);
      for (const link of md.matchAll(/\]\((reference\/[^)]+)\)/g)) expect(() => readFileSync(repo(`skills/${name}/${link[1]}`))).not.toThrow();
    }
  });

  it('one market per network: testnet is the default and keeps the original log; each network has its own partition and policy', () => {
    delete process.env.CAPPZ_NETWORK;
    expect(marketNetwork({})).toBe('testnet');
    expect(marketNetwork({ network: 'Mainnet' })).toBe('mainnet');
    expect(() => marketNetwork({ network: 'moon' })).toThrow(/Unknown network/);
    expect(marketPartition('testnet')).toBe(PUBLIC_LOG_PARTITION);
    expect(new Set(MARKET_NETWORKS.map(marketPartition)).size).toBe(3);
    for (const n of MARKET_NETWORKS) expect(settlementPolicyFor(n).network).toBe(n);
    const p = parseArgs(commandOf('find')!, ['tea', '--network', 'mainnet']);
    expect(p.global.network).toBe('mainnet');
    expect(Object.keys(toolList()[0].inputSchema.properties)).toContain('network');
  });

  it('a principal grants and revokes its agent\'s mandate with the tool; an agent cannot grant itself one', async () => {
    const g = await run('mandate', { agent: 'agent-fieldops', actions: 'sell', categories: 'services', maxContract: 500 }, { as: 'jones-custom' }) as { mandateId: string; recorded: string[] };
    expect(g.recorded).toEqual(['PermissionGranted']);
    await expect(run('mandate', { agent: 'agent-fieldops' }, { as: 'agent-fieldops' })).rejects.toThrow(/cannot grant/);
    const r = await run('mandate', { revoke: g.mandateId }, { as: 'jones-custom' }) as { recorded: string[] };
    expect(r.recorded).toEqual(['PermissionRevoked']);
  });
});
