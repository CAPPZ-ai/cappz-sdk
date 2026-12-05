/**
 * 16.7.0 — the relay's file channel store and capacity adverts under Deno.
 * Run: deno test --config deno.json --allow-read --allow-write --allow-env packages/cappz-edge-node/relay_test.ts
 * (the relay rules are tested in src/lib/sync/__tests__/relayChannelStore.test.ts and relayCapability.test.ts.)
 */
import { fileChannelStore, readCapacityState, syncCapacityAdvert, withdrawCapacity } from './relay.ts';
import { replayRelayCapacity } from '../../src/lib/sync/relayCapability.ts';
import type { RelayChannelEntry } from '../../src/lib/sync/transports/httpsRelay.ts';

const eq = (a: unknown, b: unknown, what: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${what}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };
const entry = (seq: number): RelayChannelEntry => ({ seq, from: 'A', bytes: new Uint8Array([seq % 256, 1, 2, 3]) });

Deno.test('file channel store: restart keeps the tail, compacts, drops, and stays under the byte cap', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'cappz-relay-' });
  const a = fileChannelStore(dir, { maxFrames: 4, maxBytes: 1_000_000 });
  eq(await a.load(), [], 'empty folder');
  for (let i = 1; i <= 10; i++) await a.append('A~B', [entry(i)], Math.max(1, i - 3), 1000 + i);
  await a.append('C~D', [entry(1)], 1, 5000);
  const b = fileChannelStore(dir, { maxFrames: 4, maxBytes: 1_000_000 });
  const loaded = (await b.load()).sort((x, y) => x.channelId.localeCompare(y.channelId));
  eq(loaded.map((c) => c.channelId), ['A~B', 'C~D'], 'channels');
  eq(loaded[0].seq, 10, 'sequence continues');
  eq(loaded[0].entries.map((e) => e.seq), [7, 8, 9, 10], 'bounded tail');
  eq([...loaded[0].entries[3].bytes], [10, 1, 2, 3], 'bytes round-trip');
  eq(loaded[0].touchedAt, 1010, 'touchedAt');
  // A line cut by a crash is skipped.
  const name = [...Deno.readDirSync(dir)].map((e) => e.name).find((n) => Deno.readTextFileSync(`${dir}/${n}`).includes('"A~B"'))!;
  await Deno.writeTextFile(`${dir}/${name}`, '{"seq":11,"from":"A","b6', { append: true });
  eq((await fileChannelStore(dir, { maxFrames: 4, maxBytes: 1_000_000 }).load()).find((c) => c.channelId === 'A~B')!.seq, 10, 'torn line skipped');
  await b.drop('C~D');
  eq((await fileChannelStore(dir, { maxFrames: 4, maxBytes: 1_000_000 }).load()).map((c) => c.channelId), ['A~B'], 'dropped');
  // Byte cap: the channel touched longest ago goes first.
  const small = fileChannelStore(`${dir}/cap`, { maxFrames: 100, maxBytes: 400 });
  for (let i = 1; i <= 5; i++) await small.append('old', [entry(i)], 1, i);
  await new Promise((r) => setTimeout(r, 20));
  for (let i = 1; i <= 5; i++) await small.append('new', [entry(i)], 1, 100 + i);
  const left = (await fileChannelStore(`${dir}/cap`, { maxFrames: 100, maxBytes: 400 }).load()).map((c) => c.channelId);
  eq(left, ['new'], 'oldest channel removed past the cap');
  if ((await small.sizes()) > 400) throw new Error('over the byte cap');
  await Deno.remove(dir, { recursive: true });
});

Deno.test('capacity advert: sign on start, nothing while unchanged, re-sign on change, withdraw', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'cappz-capacity-' });
  const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']) as CryptoKeyPair;
  const pub = Array.from(new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey)), (b) => b.toString(16).padStart(2, '0')).join('');
  const key = { privateKey: kp.privateKey, publicKeyHex: pub };
  const vars: Record<string, string> = { CAPPZ_RELAY_ADVERTISE: '1', CAPPZ_RELAY_PUBLIC_URL: 'https://relay.example.com/cpz1', CAPPZ_RELAY_NETWORKS: 'testnet,mainnet', CAPPZ_RELAY_CAPACITY_GB: '100' };
  const env = (k: string) => vars[k];
  const now = Date.parse('2026-12-04T10:00:00Z');
  const p = { dataDir: dir, nodeAddress: 'rNode', key, env, now };
  eq((await syncCapacityAdvert({ ...p, key: null }))?.action, 'skipped', 'no key, no advert');
  eq((await syncCapacityAdvert(p))?.action, 'advertised', 'first start');
  eq((await syncCapacityAdvert({ ...p, now: now + 3_600_000 }))?.action, 'unchanged', 'restart the same day');
  eq((await syncCapacityAdvert({ ...p, now: now + 2 * 86_400_000 }))?.action, 'unchanged', 'fresh offer is not re-signed daily');
  eq((await syncCapacityAdvert({ ...p, now: now + 25 * 86_400_000 }))?.action, 'advertised', 're-signed in its last third');
  vars.CAPPZ_RELAY_PRICE_PER_MB = '0.01';
  eq((await syncCapacityAdvert({ ...p, now: now + 25 * 86_400_000 + 60_000 }))?.action, 'advertised', 'price change');
  let st = await readCapacityState(`${dir}/relay-capacity.json`);
  let replay = await replayRelayCapacity(st.txs, { now: now + 25 * 86_400_000 });
  eq(replay.listed.map((l) => [l.offer.prices.perMB, l.offer.networks, l.offer.capacity.storageBytes]), [[0.01, ['testnet', 'mainnet'], 100 * 1_073_741_824]], 'buyers see the newest offer');
  eq((await withdrawCapacity(dir, 'rNode', key, 'maintenance', new Date(now + 26 * 86_400_000).toISOString())).action, 'withdrawn', 'tool withdraw');
  st = await readCapacityState(`${dir}/relay-capacity.json`);
  replay = await replayRelayCapacity(st.txs, { now: now + 25 * 86_400_000 });
  eq(replay.listed.length, 0, 'withdrawn offer not listed');
  eq((await syncCapacityAdvert({ ...p, env: (k) => (k === 'CAPPZ_RELAY_ADVERTISE' ? '0' : env(k)) }))?.action, 'unchanged', 'nothing left to withdraw');
  eq((await syncCapacityAdvert({ ...p, env: (k) => (k === 'CAPPZ_RELAY_ADVERTISE' ? undefined : env(k)) })), null, 'flag unset: hands off');
  const log = (await Deno.readTextFile(`${dir}/edge-txs.jsonl`)).trim().split('\n').map((l) => JSON.parse(l).eventType);
  eq(log, ['SyncCapabilityAdvertised', 'SyncCapabilityAdvertised', 'SyncCapabilityAdvertised', 'SyncCapabilityWithdrawn'], 'signed TX log');
  await Deno.remove(dir, { recursive: true });
});
