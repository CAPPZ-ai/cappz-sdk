// @vitest-environment node
/** 16.7.0 — a relay's channel log survives a restart through its channelStore (offline pickup). */
import { afterEach, describe, expect, it } from 'vitest';
import { createHttpsRelay, type HttpsRelay, type PersistedChannel, type RelayChannelStore } from '../transports/httpsRelay';
import { inProcessFetch, requestReplicaConnect } from '../transports/httpsTunnel';
import { encodeJsonFrame, decodeJsonFrame, FrameDecoder } from '../frameCodec';

const EP = 'https://relay.test/cpz1';
const price = { baseCappz: 0, baseUnit: 'flat' as const, priceCappz: 0, unit: 'flat' as const };

function memoryStore(): RelayChannelStore & { rows: Map<string, PersistedChannel>; drops: string[] } {
  const rows = new Map<string, PersistedChannel>();
  const drops: string[] = [];
  return {
    rows, drops,
    load: () => [...rows.values()].map((r) => ({ ...r, entries: [...r.entries] })),
    append(channelId, entries, floor, touchedAt) {
      const r = rows.get(channelId) ?? { channelId, seq: 0, touchedAt, entries: [] };
      r.entries = [...r.entries, ...entries].filter((e) => e.seq >= floor);
      r.seq = Math.max(r.seq, ...entries.map((e) => e.seq));
      r.touchedAt = touchedAt;
      rows.set(channelId, r);
    },
    drop(channelId) { rows.delete(channelId); drops.push(channelId); },
  };
}

const relays: HttpsRelay[] = [];
afterEach(() => { for (const r of relays.splice(0)) r.close(); });
function start(store: RelayChannelStore, extra: Partial<Parameters<typeof createHttpsRelay>[0]> = {}) {
  const relay = createHttpsRelay({ nodeAddress: 'node-1', ask: price, allowUnsignedHello: true, channelStore: store, keepAliveMs: 50, ...extra });
  relays.push(relay);
  return { relay, fetchImpl: inProcessFetch(relay.handle) };
}
async function ticket(fetchImpl: ReturnType<typeof inProcessFetch>, copyId: string) {
  const { decision } = await requestReplicaConnect({ endpoint: EP, walletAddress: `w-${copyId}`, copyId, channelId: 'A~B', bid: price, fetchImpl });
  if (decision.eventType !== 'ReplicaConnectOffered') throw new Error('no offer');
  return decision.ticket;
}
async function up(fetchImpl: ReturnType<typeof inProcessFetch>, t: string, n: number, from = 0) {
  const parts = await Promise.all(Array.from({ length: n }, (_, i) => encodeJsonFrame('frame', { i: from + i })));
  const body = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0; for (const p of parts) { body.set(p, o); o += p.length; }
  return (await fetchImpl(`${EP}/up`, { method: 'POST', headers: { authorization: `Bearer ${t}` }, body })).json();
}
async function poll(fetchImpl: ReturnType<typeof inProcessFetch>, t: string, cursor: number) {
  const res = await fetchImpl(`${EP}/poll?cursor=${cursor}&wait=0`, { headers: { authorization: `Bearer ${t}` } });
  const frames = await new FrameDecoder().feed(new Uint8Array(await res.arrayBuffer()));
  return { data: frames.filter((f) => f.command === 'frame').map((f) => decodeJsonFrame<{ i: number }>(f).i), cursors: frames.filter((f) => f.command === 'pong').map((f) => decodeJsonFrame<{ cursor: number }>(f).cursor) };
}

describe('relay channel log through a restart', () => {
  it('B picks up what A sent before the restart, from its cursor, and sequence numbers continue', async () => {
    const store = memoryStore();
    const first = start(store);
    const ta = await ticket(first.fetchImpl, 'A');
    expect(await up(first.fetchImpl, ta, 3)).toMatchObject({ accepted: 3, head: 3 });
    const tb = await ticket(first.fetchImpl, 'B');
    expect((await poll(first.fetchImpl, tb, 0)).data).toEqual([0, 1, 2]);
    expect(await up(first.fetchImpl, ta, 2, 3)).toMatchObject({ head: 5 });
    first.relay.close();

    // Restart: tickets are gone (bearer secrets are never stored), the log is not.
    const second = start(store);
    await second.relay.ready;
    const stale = await second.fetchImpl(`${EP}/poll?cursor=3&wait=0`, { headers: { authorization: `Bearer ${tb}` } });
    expect(stale.status).toBe(401);
    const tb2 = await ticket(second.fetchImpl, 'B');
    const got = await poll(second.fetchImpl, tb2, 3);
    expect(got.data).toEqual([3, 4]);
    expect(got.cursors.at(-1)).toBe(5);
    const ta2 = await ticket(second.fetchImpl, 'A');
    expect(await up(second.fetchImpl, ta2, 1)).toMatchObject({ head: 6 });
  });

  it('keeps only the bounded tail and drops channels older than the TTL on load', async () => {
    const store = memoryStore();
    const first = start(store, { maxFramesPerChannel: 4 });
    const ta = await ticket(first.fetchImpl, 'A');
    await up(first.fetchImpl, ta, 10);
    expect(store.rows.get('A~B')!.entries.map((e) => e.seq)).toEqual([7, 8, 9, 10]);
    first.relay.close();

    let clock = Date.now() + 2 * 3_600_000;
    const late = start(store, { channelTtlMs: 3_600_000, now: () => clock });
    await late.relay.ready;
    expect(late.relay.stats().channels).toBe(0);
    expect(store.drops).toEqual(['A~B']);
    clock += 1;
  });

  it('an unreadable store starts empty instead of wedging the relay', async () => {
    const broken: RelayChannelStore = { load: () => { throw new Error('disk gone'); }, append: () => { throw new Error('disk full'); }, drop: () => undefined };
    const { fetchImpl } = start(broken);
    const ta = await ticket(fetchImpl, 'A');
    expect(await up(fetchImpl, ta, 1)).toMatchObject({ accepted: 1 });
  });
});
