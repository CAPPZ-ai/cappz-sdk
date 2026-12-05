/**
 * COPE node crystallized.
 * Node ID: v16-07-00-relay-capacity-tool
 * Provenance: m/44'/144'/100'/principles/cope/v1#local-first
 *
 * Advertise, withdraw or show the relay capacity this node sells on the sync
 * market (relay.ts, relayCapability.ts). Works while the node runs: the node
 * serves GET /cpz1/capacity from the same state file.
 *
 *   deno run --config deno.json --allow-read --allow-write --allow-env \
 *     packages/cappz-edge-node/tools/relay-capacity.ts <show|advertise|withdraw> \
 *     --env <node folder>/node.env [--reason "why"]
 *
 * node.env supplies CAPPZ_NODE_DATA, CAPPZ_POW, CAPPZ_NODE_KEY/CAPPZ_NODE_PUB
 * and the CAPPZ_RELAY_* offer settings (see relay.ts); real environment
 * variables win over the file. `advertise` signs a new offer when it differs
 * from the live one; `withdraw` signs the withdrawal of the live one.
 */

import { capacityOfferFromEnv, liveAdvert, readCapacityState, syncCapacityAdvert, withdrawCapacity } from '../relay.ts';
import { replayRelayCapacity } from '../../../src/lib/sync/relayCapability.ts';
import type { NodeSigningKey } from '../signingKey.ts';

const args = [...Deno.args];
const cmd = args.find((a) => !a.startsWith('--')) ?? 'show';
const flag = (name: string) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };

const file: Record<string, string> = {};
const envPath = flag('env');
if (envPath) for (const l of (await Deno.readTextFile(envPath)).split(/\r?\n/)) { const m = /^\s*([A-Z0-9_]+)=(.*)$/.exec(l); if (m) file[m[1]] = m[2].trim(); }
const env = (k: string) => Deno.env.get(k) ?? file[k];

const dataDir = env('CAPPZ_NODE_DATA') ?? './cappz-node-data';
const nodeAddress = env('CAPPZ_POW') ?? 'unset-pow';

async function key(): Promise<NodeSigningKey> {
  const pkcs8 = env('CAPPZ_NODE_KEY'); const pub = env('CAPPZ_NODE_PUB');
  if (!pkcs8 || !pub) { console.error('CAPPZ_NODE_KEY and CAPPZ_NODE_PUB are needed: capacity TXs are signed with the node key.'); Deno.exit(2); }
  const privateKey = await crypto.subtle.importKey('pkcs8', Uint8Array.from(atob(pkcs8!), (c) => c.charCodeAt(0)), { name: 'Ed25519' }, false, ['sign']);
  return { privateKey, publicKeyHex: pub!.toLowerCase() };
}

if (cmd === 'show') {
  const st = await readCapacityState(`${dataDir}/relay-capacity.json`);
  const replay = await replayRelayCapacity(st.txs);
  const live = liveAdvert(st);
  console.log(JSON.stringify({ node: nodeAddress, live: live ? { txId: live.txId, capabilityHash: live.payload.capabilityHash, offer: live.payload.relayOffer } : null, listed: replay.listed.length, setAside: replay.setAside, wouldAdvertise: capacityOfferFromEnv(env, nodeAddress, undefined) }, null, 2));
} else if (cmd === 'advertise') {
  // Keep the carrier rungs the running node last advertised (the tool cannot see its TLS state).
  const live = liveAdvert(await readCapacityState(`${dataDir}/relay-capacity.json`));
  const rungs = (live?.payload.relayOffer as { rungs?: Parameters<typeof capacityOfferFromEnv>[2] } | undefined)?.rungs;
  const r = await syncCapacityAdvert({ dataDir, nodeAddress, key: await key(), rungs, env: (k) => (k === 'CAPPZ_RELAY_ADVERTISE' ? '1' : env(k)) });
  console.log(JSON.stringify(r));
} else if (cmd === 'withdraw') {
  console.log(JSON.stringify(await withdrawCapacity(dataDir, nodeAddress, await key(), flag('reason') ?? 'operator-withdrawn')));
} else {
  console.error('usage: relay-capacity.ts <show|advertise|withdraw> --env node.env [--reason "why"]');
  Deno.exit(2);
}
