/**
 * COPE node crystallized.
 * Node ID: v15-03-00-edge-node-relay
 * Provenance: m/44'/144'/100'/principles/cope/v1#local-first
 *
 * HTTPS relay for copies behind firewalls (replica-connect.bpmn). Put it
 * behind the operator's reverse proxy, which terminates TLS on 443:
 *
 *   location /cpz1/ {
 *     proxy_pass http://127.0.0.1:41445/cpz1/;
 *     proxy_http_version 1.1;          # keep-alive upstream
 *     proxy_set_header Connection "";
 *     proxy_buffering off;             # chunked frames flow as written
 *     proxy_read_timeout 3600s;
 *   }
 *
 * The ticket travels in the Authorization header, so default access logs
 * never record it.
 *
 * Ask price: CAPPZ_RELAY_ASK (CAPPZ, default 0) per CAPPZ_RELAY_ASK_UNIT
 * (flat | per-KB | per-MB, default per-MB). Hellos are Ed25519-verified.
 * CAPPZ_RELAY_REQUIRE_BOUND=1 carries only keys listed for the wallet in
 * <CAPPZ_NODE_DATA>/declared-hello-keys.json. CAPPZ_RELAY_MAX_TICKETS and
 * CAPPZ_RELAY_MAX_TICKETS_PER_WALLET cap open tickets (10000 / 8).
 * Decisions and tunnel records go to <CAPPZ_NODE_DATA>/relay-txs.jsonl.
 *
 * v15-04-00 — socket carriers above the HTTPS floor:
 *   WebSocket     GET /cpz1/ws (Upgrade). Behind nginx add
 *                 `proxy_set_header Upgrade $http_upgrade; proxy_set_header Connection "upgrade";`
 *                 on a `location /cpz1/ws` block. CAPPZ_RELAY_PUBLIC_URL
 *                 (https://relay.example.com/cpz1) names the public URL.
 *   WebTransport  HTTP/3 over QUIC on UDP <port> (the same number as the TCP
 *                 relay port), when the node has CAPPZ_TLS_CERT/CAPPZ_TLS_KEY
 *                 and runs with --unstable-net. CAPPZ_RELAY_WT_URL names it
 *                 (default https://localhost:<port>/cpz1/wt). For a
 *                 self-signed ECDSA cert (≤ 14 days, dev only) set
 *                 CAPPZ_RELAY_WT_SELF_SIGNED=1 and the offer carries its hash.
 * The ticket is sent in the first frame on both, never in the URL.
 *
 * v15-09-00: TLS material comes from tlsIdentity.ts (operator files as
 * before, or CAPPZ_TLS_AUTO=1 in-memory P-256 delegated by the node key). An
 * auto certificate is ≤ 13 days ECDSA P-256, so its hash is always offered.
 *
 * 16.7.0 — channel logs survive a restart: one file per channel under
 * <CAPPZ_NODE_DATA>/relay-channels/ (fileChannelStore), each bounded to the
 * relay's CAPPZ_RELAY_MAX_FRAMES (default 5000) entries and all of them to
 * CAPPZ_RELAY_LOG_MAX_MB (default 256; the channels touched longest ago go
 * first). CAPPZ_RELAY_CHANNEL_TTL_HOURS (default 1) is how long a quiet
 * channel waits for offline pickup. CAPPZ_RELAY_PERSIST=0 keeps logs in
 * memory only. Frames are sealed end to end; the relay never opens them.
 *
 * 16.7.0 — selling capacity on the sync market (relayCapability.ts):
 * CAPPZ_RELAY_ADVERTISE=1 (needs the node key and CAPPZ_RELAY_PUBLIC_URL)
 * signs a SyncCapabilityAdvertised on start and when the offer changes or
 * nears expiry: CAPPZ_RELAY_NETWORKS (testnet), CAPPZ_RELAY_SERVICES (relay;
 * relay,replication), CAPPZ_RELAY_PRICE_ASSET (USD),
 * CAPPZ_RELAY_PRICE_PER_REPLICA_MONTH (1), CAPPZ_RELAY_PRICE_PER_MB (0.02),
 * CAPPZ_RELAY_PRICE_PER_MONTH (10), CAPPZ_RELAY_CAPACITY_GB,
 * CAPPZ_RELAY_MAX_REPLICAS, CAPPZ_RELAY_ADVERT_DAYS (30).
 * CAPPZ_RELAY_ADVERTISE=0 withdraws a live offer on start; so does
 * `deno run -A tools/relay-capacity.ts withdraw` while the node runs.
 * Buyers read GET /cpz1/capacity (the signed TXs) and replay them with
 * replayRelayCapacity; the TXs also go to <CAPPZ_NODE_DATA>/edge-txs.jsonl.
 */

import { createHttpsRelay, type PersistedChannel, type RelayChannelEntry, type RelayChannelStore, type RelayPolicy } from '../../src/lib/sync/transports/httpsRelay.ts';
import { capacityAdvertisedTx, capacityWithdrawnTx, relayCapabilityHash, signCapacityTx, DEFAULT_RELAY_PRICES, type RelayCapacityOffer, type RelayMarketNetwork, type RelayService } from '../../src/lib/sync/relayCapability.ts';
import type { SignedEdgeTx } from '../../src/lib/functions/edgeJobs.ts';
import type { NodeSigningKey } from './signingKey.ts';
import type { EndpointRecord } from '../../src/lib/sync/endpointDirectory.ts';
import { webSocketDuplex } from '../../src/lib/sync/transports/socketDuplex.ts';
import type { SyncPriceUnit } from '../../src/lib/sync/a2aSyncPricing.ts';
import { declaredKeysFrom } from './nodeKey.ts';
import type { TlsHandle } from './tlsIdentity.ts';

/** True when the node can serve WebTransport (TLS material + QUIC API present). */
export function webTransportPossible(tls: TlsHandle | null): boolean {
  // deno-lint-ignore no-explicit-any
  const D = Deno as any;
  return Boolean(tls && typeof D.QuicEndpoint === 'function' && typeof D.upgradeWebTransport === 'function');
}

export async function serveRelay(port: number, nodeAddress: string, dataDir: string, endpointRecord?: () => EndpointRecord | null, tls: TlsHandle | null = null, key: NodeSigningKey | null = null): Promise<void> {
  const amount = Number(Deno.env.get('CAPPZ_RELAY_ASK') ?? '0') || 0;
  const unit = (Deno.env.get('CAPPZ_RELAY_ASK_UNIT') ?? 'per-MB') as SyncPriceUnit;
  await Deno.mkdir(dataDir, { recursive: true });
  const logPath = `${dataDir}/relay-txs.jsonl`;
  const wt = await webTransportConfig(port, tls);
  const maxFrames = Number(Deno.env.get('CAPPZ_RELAY_MAX_FRAMES') ?? '') || 5_000;
  const channelTtlMs = (Number(Deno.env.get('CAPPZ_RELAY_CHANNEL_TTL_HOURS') ?? '') || 1) * 3_600_000;
  const channelStore = Deno.env.get('CAPPZ_RELAY_PERSIST') === '0' ? undefined
    : fileChannelStore(`${dataDir}/relay-channels`, { maxFrames, maxBytes: (Number(Deno.env.get('CAPPZ_RELAY_LOG_MAX_MB') ?? '') || 256) * 1_048_576 });
  const relay = createHttpsRelay({
    maxFramesPerChannel: maxFrames,
    channelTtlMs,
    channelStore,
    socketRungs: { wss: true, ...(wt ? { webtransport: wt.offer } : {}) },
    publicUrl: Deno.env.get('CAPPZ_RELAY_PUBLIC_URL') || undefined,
    // v15-05-00: the node answers for itself — its member-table record rides every offer.
    endpointRecord: endpointRecord ?? undefined,
    nodeAddress,
    ask: { baseCappz: amount, baseUnit: unit, priceCappz: amount, unit },
    requireBoundKey: Deno.env.get('CAPPZ_RELAY_REQUIRE_BOUND') === '1',
    declaredKeys: declaredKeysFrom(dataDir),
    maxTickets: Number(Deno.env.get('CAPPZ_RELAY_MAX_TICKETS') ?? '') || undefined,
    maxTicketsPerWallet: Number(Deno.env.get('CAPPZ_RELAY_MAX_TICKETS_PER_WALLET') ?? '') || undefined,
    allowOrigin: Deno.env.get('CAPPZ_RELAY_ORIGIN') ?? '*',
    record: (event) => Deno.writeTextFile(logPath, JSON.stringify(event) + '\n', { append: true }),
  });
  await relay.ready;
  console.log(`[edge-node] relay :${port}/cpz1  ask ${amount} CAPPZ ${unit}  rungs ${wt ? 'webtransport, ' : ''}wss, https-stream, https-poll  log ${channelStore ? `kept in ${dataDir}/relay-channels (${relay.stats().channels} channel(s) restored)` : 'memory only'}`);
  const capacityState = `${dataDir}/relay-capacity.json`;
  await syncCapacityAdvert({ dataDir, nodeAddress, key, env: (k) => Deno.env.get(k), rungs: wt ? ['webtransport', 'wss', 'https-stream', 'https-poll'] : ['wss', 'https-stream', 'https-poll'] })
    .then((r) => r && console.log(`[edge-node] relay capacity ${r.action}${r.capabilityHash ? ` ${r.capabilityHash.slice(0, 16)}…` : ''}${r.note ? ` (${r.note})` : ''}`))
    .catch((err) => console.warn('[edge-node] relay capacity advert failed:', err?.message ?? err));
  // Re-sign before the advert expires (checked twice a day; nothing is written while it is fresh).
  setInterval(() => void syncCapacityAdvert({ dataDir, nodeAddress, key, env: (k) => Deno.env.get(k), rungs: wt ? ['webtransport', 'wss', 'https-stream', 'https-poll'] : ['wss', 'https-stream', 'https-poll'] }).catch(() => undefined), 12 * 3_600_000);
  if (!wt) console.log('[edge-node] relay webtransport off: needs TLS (CAPPZ_TLS_CERT/CAPPZ_TLS_KEY or CAPPZ_TLS_AUTO=1) and --unstable-net');
  Deno.serve({ port }, (req) => {
    // v15-10-00: the node's current TLS certificate, for QUIC diallers to pin (dialQuic caCerts). Public material only.
    if (new URL(req.url).pathname.replace(/\/+$/, '').endsWith('/cpz1/tls')) {
      if (!tls) return Response.json({ error: 'this node serves no TLS' }, { status: 404 });
      const c = tls.current();
      return Response.json({ certificate: c.cert, sha256: c.sha256 ?? null, offeredHashes: tls.offeredHashes, delegation: c.delegation ?? null, notAfter: c.notAfter ?? null }, { headers: { 'cache-control': 'no-store' } });
    }
    // 16.7.0: the node's signed capacity TXs, for buyers to replay (replayRelayCapacity). Public by design.
    if (new URL(req.url).pathname.replace(/\/+$/, '').endsWith('/cpz1/capacity')) {
      return readCapacityState(capacityState).then((st) => Response.json({ node: nodeAddress, txs: st.txs }, { headers: { 'cache-control': 'no-store', 'access-control-allow-origin': '*' } }));
    }
    if (new URL(req.url).pathname.replace(/\/+$/, '').endsWith('/ws')) {
      if (req.headers.get('upgrade')?.toLowerCase() !== 'websocket') return new Response('websocket only', { status: 426 });
      const { socket, response } = Deno.upgradeWebSocket(req);
      socket.addEventListener('open', () => { void relay.attach(webSocketDuplex(socket), 'wss'); }, { once: true });
      return response;
    }
    return relay.handle(req);
  });
  if (wt) void serveWebTransport(port, tls!, relay);
}

async function webTransportConfig(port: number, tls: TlsHandle | null): Promise<{ offer: NonNullable<NonNullable<RelayPolicy['socketRungs']>['webtransport']> } | null> {
  if (!webTransportPossible(tls)) return null;
  const url = Deno.env.get('CAPPZ_RELAY_WT_URL') ?? `https://localhost:${port}/cpz1/wt`;
  const cur = tls!.current();
  if (cur.source === 'files' && Deno.env.get('CAPPZ_RELAY_WT_SELF_SIGNED') === '1' && !tls!.offeredHashes.length) {
    const der = Uint8Array.from(atob(cur.cert.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '')), (c) => c.charCodeAt(0));
    const d = new Uint8Array(await crypto.subtle.digest('SHA-256', der));
    tls!.offeredHashes.push(Array.from(d, (b) => b.toString(16).padStart(2, '0')).join(''));
  }
  // The handle's array is updated in place on rotation (current + next during the overlap), so every offer is current.
  const pin = cur.source === 'auto' || Deno.env.get('CAPPZ_RELAY_WT_SELF_SIGNED') === '1';
  return { offer: { url, ...(pin ? { certificateHashes: tls!.offeredHashes } : {}) } };
}

/** WebTransport (HTTP/3 over QUIC, UDP <port>): each session's bidirectional streams are carriers. */
async function serveWebTransport(port: number, tls: TlsHandle, relay: ReturnType<typeof createHttpsRelay>): Promise<void> {
  // deno-lint-ignore no-explicit-any
  const D = Deno as any;
  // '::' listens dual-stack: browsers resolve localhost to ::1 first, and QUIC has no IPv4 fallback.
  const endpoint = new D.QuicEndpoint({ hostname: '::', port });
  const listen = () => endpoint.listen({ cert: tls.current().cert, key: tls.current().key, alpnProtocols: ['h3'] });
  let listener = listen();
  tls.onRotate(() => { listener.stop(); listener = listen(); }, 'webtransport'); // stop, then listen again: the order verified on Deno 2.5
  console.log(`[edge-node] relay webtransport udp :${port}/cpz1/wt`);
  for (;;) {
    let conn;
    try { conn = await listener.accept(); } catch { continue; } // stopped for a rotation
    (async () => {
      const wt = await D.upgradeWebTransport(conn);
      await wt.ready;
      for await (const stream of wt.incomingBidirectionalStreams) {
        void relay.attach({ readable: stream.readable, writable: stream.writable, close: () => { try { wt.close(); } catch { /* closed */ } } }, 'webtransport');
      }
    })().catch((err) => console.warn('[edge-node] webtransport session ended:', err?.message ?? err));
  }
}

// ─── Channel logs through restarts (16.7.0) ─────────────────────

const b64 = (u: Uint8Array) => { let s = ''; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000)); return btoa(s); };
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
async function channelFileName(channelId: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(channelId)));
  return `${Array.from(d.slice(0, 16), (b) => b.toString(16).padStart(2, '0')).join('')}.jsonl`;
}

/**
 * One JSON-lines file per channel: a header line {channelId}, then
 * {seq, from, b64, at} per frame. A file is rewritten with only the kept
 * entries once it holds twice the bound; past maxBytes in all, the files
 * touched longest ago are removed first. Writes to a channel are serialised.
 */
export function fileChannelStore(dir: string, opts: { maxFrames: number; maxBytes: number }): RelayChannelStore & { sizes(): Promise<number> } {
  const queues = new Map<string, Promise<void>>();
  const lines = new Map<string, number>();
  const serial = (id: string, job: () => Promise<void>) => {
    const next = (queues.get(id) ?? Promise.resolve()).then(job, job);
    queues.set(id, next.catch(() => undefined));
    return next;
  };
  async function readFile(path: string): Promise<PersistedChannel | null> {
    let text: string;
    try { text = await Deno.readTextFile(path); } catch { return null; }
    const rows = text.split('\n').filter(Boolean);
    let channelId = ''; let seq = 0; let touchedAt = 0; let floor = 0;
    const entries: RelayChannelEntry[] = [];
    for (const row of rows) {
      let r: Record<string, unknown>;
      try { r = JSON.parse(row); } catch { continue; } // a line cut by a crash is skipped
      if (typeof r.channelId === 'string') { channelId = r.channelId; continue; }
      if (typeof r.floor === 'number') { floor = Math.max(floor, r.floor); continue; }
      if (typeof r.seq !== 'number' || typeof r.b64 !== 'string') continue;
      entries.push({ seq: r.seq, from: String(r.from ?? ''), bytes: unb64(r.b64) });
      seq = Math.max(seq, r.seq); touchedAt = Math.max(touchedAt, Number(r.at) || 0);
    }
    if (!channelId) return null;
    const kept = entries.filter((e) => e.seq >= floor).slice(-opts.maxFrames);
    return { channelId, seq, touchedAt, entries: kept };
  }
  async function enforceTotal(keep: string): Promise<void> {
    const files: Array<{ path: string; size: number; mtime: number }> = [];
    try {
      for await (const e of Deno.readDir(dir)) {
        if (!e.isFile || !e.name.endsWith('.jsonl')) continue;
        const st = await Deno.stat(`${dir}/${e.name}`);
        files.push({ path: `${dir}/${e.name}`, size: st.size, mtime: st.mtime?.getTime() ?? 0 });
      }
    } catch { return; }
    let total = files.reduce((n, f) => n + f.size, 0);
    for (const f of files.sort((a, b) => a.mtime - b.mtime)) {
      if (total <= opts.maxBytes) break;
      if (f.path.endsWith(keep)) continue;
      try { await Deno.remove(f.path); total -= f.size; } catch { /* gone */ }
    }
  }
  return {
    async load() {
      await Deno.mkdir(dir, { recursive: true });
      const out: PersistedChannel[] = [];
      for await (const e of Deno.readDir(dir)) {
        if (!e.isFile || !e.name.endsWith('.jsonl')) continue;
        const c = await readFile(`${dir}/${e.name}`);
        if (c) { out.push(c); lines.set(c.channelId, c.entries.length + 1); }
      }
      return out;
    },
    append(channelId, entries, floor, touchedAt) {
      return serial(channelId, async () => {
        await Deno.mkdir(dir, { recursive: true });
        const name = await channelFileName(channelId);
        const path = `${dir}/${name}`;
        let n = lines.get(channelId);
        if (n === undefined) {
          const exists = await Deno.stat(path).then(() => true, () => false);
          if (!exists) await Deno.writeTextFile(path, JSON.stringify({ channelId }) + '\n');
          n = exists ? (await readFile(path))?.entries.length ?? 0 : 1;
        }
        const body = entries.map((e) => JSON.stringify({ seq: e.seq, from: e.from, b64: b64(e.bytes), at: touchedAt })).join('\n') + '\n';
        await Deno.writeTextFile(path, body, { append: true });
        n += entries.length;
        if (n > opts.maxFrames * 2) {
          // Compact: header, the floor, the kept entries; written beside and renamed over, so a crash leaves one whole file.
          const c = await readFile(path);
          const kept = (c?.entries ?? []).filter((e) => e.seq >= floor).slice(-opts.maxFrames);
          const tmp = `${path}.tmp`;
          await Deno.writeTextFile(tmp, [JSON.stringify({ channelId }), JSON.stringify({ floor }), ...kept.map((e) => JSON.stringify({ seq: e.seq, from: e.from, b64: b64(e.bytes), at: touchedAt }))].join('\n') + '\n');
          await Deno.rename(tmp, path);
          n = kept.length + 2;
        }
        lines.set(channelId, n);
        await enforceTotal(name);
      });
    },
    drop(channelId) {
      return serial(channelId, async () => {
        lines.delete(channelId);
        try { await Deno.remove(`${dir}/${await channelFileName(channelId)}`); } catch { /* already gone */ }
      });
    },
    async sizes() {
      let total = 0;
      try { for await (const e of Deno.readDir(dir)) if (e.isFile) total += (await Deno.stat(`${dir}/${e.name}`)).size; } catch { /* none */ }
      return total;
    },
  };
}

// ─── Capacity on the sync market (16.7.0) ───────────────────────

interface CapacityState { txs: SignedEdgeTx[] }
const MAX_CAPACITY_TXS = 20;

export async function readCapacityState(path: string): Promise<CapacityState> {
  try { const st = JSON.parse(await Deno.readTextFile(path)); return { txs: Array.isArray(st.txs) ? st.txs : [] }; } catch { return { txs: [] }; }
}

/** The offer the environment describes, or why there is none. */
export function capacityOfferFromEnv(env: (k: string) => string | undefined, nodeAddress: string, rungs: RelayCapacityOffer['rungs'], now = Date.now()): RelayCapacityOffer | string {
  const endpoint = env('CAPPZ_RELAY_PUBLIC_URL');
  if (!endpoint) return 'CAPPZ_RELAY_PUBLIC_URL is not set';
  const list = (k: string, d: string) => (env(k) ?? d).split(',').map((x) => x.trim()).filter(Boolean);
  const num = (k: string, d: number) => { const v = env(k); return v === undefined || v === '' ? d : Number(v); };
  const opt = (k: string, scale = 1) => { const v = env(k); return v ? Number(v) * scale : undefined; };
  const days = num('CAPPZ_RELAY_ADVERT_DAYS', 30);
  // validUntil on a whole day, so restarts on the same day sign the same offer (and write nothing).
  const until = new Date(Math.floor((now + days * 86_400_000) / 86_400_000) * 86_400_000).toISOString();
  return {
    nodeAddress, endpoint,
    services: list('CAPPZ_RELAY_SERVICES', 'relay') as RelayService[],
    networks: list('CAPPZ_RELAY_NETWORKS', 'testnet') as RelayMarketNetwork[],
    capacity: Object.fromEntries(Object.entries({
      storageBytes: opt('CAPPZ_RELAY_CAPACITY_GB', 1_073_741_824),
      maxReplicas: opt('CAPPZ_RELAY_MAX_REPLICAS'),
      maxConcurrentSessions: opt('CAPPZ_RELAY_MAX_TICKETS'),
    }).filter(([, v]) => v !== undefined)),
    prices: {
      asset: env('CAPPZ_RELAY_PRICE_ASSET') || DEFAULT_RELAY_PRICES.asset,
      perReplicaMonth: num('CAPPZ_RELAY_PRICE_PER_REPLICA_MONTH', DEFAULT_RELAY_PRICES.perReplicaMonth),
      perMB: num('CAPPZ_RELAY_PRICE_PER_MB', DEFAULT_RELAY_PRICES.perMB),
      perMonth: num('CAPPZ_RELAY_PRICE_PER_MONTH', DEFAULT_RELAY_PRICES.perMonth),
    },
    ...(rungs ? { rungs } : {}),
    validUntil: until,
  };
}

/** The advert still live in the state (newest advert not followed by its withdrawal). */
export function liveAdvert(st: CapacityState): SignedEdgeTx | null {
  const last = [...st.txs].sort((a, b) => a.timestamp.localeCompare(b.timestamp)).at(-1);
  return last?.eventType === 'SyncCapabilityAdvertised' ? last : null;
}

async function writeCapacityTx(dataDir: string, st: CapacityState, tx: SignedEdgeTx): Promise<void> {
  st.txs = [...st.txs, tx].slice(-MAX_CAPACITY_TXS);
  const path = `${dataDir}/relay-capacity.json`;
  await Deno.writeTextFile(`${path}.tmp`, JSON.stringify(st, null, 2));
  await Deno.rename(`${path}.tmp`, path);
  await Deno.writeTextFile(`${dataDir}/edge-txs.jsonl`, JSON.stringify(tx) + '\n', { append: true });
}

/**
 * Bring the signed state in line with the environment: advertise when asked
 * and the offer changed (or the live one is in its last third), withdraw when
 * CAPPZ_RELAY_ADVERTISE=0 and an offer is live, otherwise write nothing.
 */
export async function syncCapacityAdvert(p: { dataDir: string; nodeAddress: string; key: NodeSigningKey | null; env: (k: string) => string | undefined; rungs?: RelayCapacityOffer['rungs']; now?: number }): Promise<{ action: 'advertised' | 'withdrawn' | 'unchanged' | 'skipped'; capabilityHash?: string; note?: string } | null> {
  const flag = p.env('CAPPZ_RELAY_ADVERTISE');
  if (flag !== '1' && flag !== '0') return null;
  const now = p.now ?? Date.now();
  const st = await readCapacityState(`${p.dataDir}/relay-capacity.json`);
  const live = liveAdvert(st);
  if (!p.key) return { action: 'skipped', note: 'no node key (CAPPZ_NODE_KEY / CAPPZ_NODE_PUB): capacity TXs are signed' };
  if (flag === '0') {
    if (!live) return { action: 'unchanged', note: 'nothing advertised' };
    return withdrawCapacity(p.dataDir, p.nodeAddress, p.key, 'CAPPZ_RELAY_ADVERTISE=0', new Date(now).toISOString());
  }
  const offer = capacityOfferFromEnv(p.env, p.nodeAddress, p.rungs, now);
  if (typeof offer === 'string') return { action: 'skipped', note: offer };
  const hash = await relayCapabilityHash(offer);
  if (live && live.payload.capabilityHash === hash) return { action: 'unchanged', capabilityHash: hash };
  const liveOffer = live?.payload.relayOffer as RelayCapacityOffer | undefined;
  if (live && liveOffer && sameExceptExpiry(liveOffer, offer)) {
    const left = Date.parse(liveOffer.validUntil ?? '') - now;
    const span = Date.parse(liveOffer.validUntil ?? '') - Date.parse(live.timestamp);
    if (left > span / 3) return { action: 'unchanged', capabilityHash: String(live.payload.capabilityHash), note: 'offer still fresh' };
  }
  const tx = await signCapacityTx(await capacityAdvertisedTx(offer, new Date(now).toISOString()), p.key);
  await writeCapacityTx(p.dataDir, st, tx);
  return { action: 'advertised', capabilityHash: hash };
}

function sameExceptExpiry(a: RelayCapacityOffer, b: RelayCapacityOffer): boolean {
  return JSON.stringify({ ...a, validUntil: undefined }) === JSON.stringify({ ...b, validUntil: undefined });
}

/** Withdraw the live advert (the tool and CAPPZ_RELAY_ADVERTISE=0). */
export async function withdrawCapacity(dataDir: string, nodeAddress: string, key: NodeSigningKey, reason: string, at = new Date().toISOString()): Promise<{ action: 'withdrawn' | 'unchanged'; capabilityHash?: string; note?: string }> {
  const st = await readCapacityState(`${dataDir}/relay-capacity.json`);
  const live = liveAdvert(st);
  if (!live) return { action: 'unchanged', note: 'nothing advertised' };
  const hash = String(live.payload.capabilityHash);
  // Replay orders by time: a withdrawal stamped before its advert (clock skew) would withdraw nothing.
  const stamp = Date.parse(at) > Date.parse(live.timestamp) ? at : new Date(Date.parse(live.timestamp) + 1).toISOString();
  const tx = await signCapacityTx(await capacityWithdrawnTx(nodeAddress, hash, reason, stamp), key);
  await writeCapacityTx(dataDir, st, tx);
  return { action: 'withdrawn', capabilityHash: hash };
}
