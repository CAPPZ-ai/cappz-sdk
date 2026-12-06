/**
 * Public-URL guard for agents that fetch or call a URL the buyer chose (16.9.0: wakeup, snapshot, monitor).
 *
 * A node usually sits on someone's home or office network, so a buyer must never be able to make it reach the
 * router, the LAN, the machine itself or a cloud metadata address. Every fetch here:
 *   - takes http/https on ports 80, 443, 8080 or 8443 only, with no user name or password in the URL;
 *   - refuses local names (localhost, *.local, *.lan, *.internal, *.home.arpa) and the node's own host;
 *   - resolves the name and refuses it when ANY address is private, loopback, link-local, shared, multicast,
 *     documentation or reserved (IPv4 and IPv6, mapped and NAT64 forms included);
 *   - follows redirects itself (at most 5), checking each hop the same way;
 *   - stops after a time limit and a byte limit.
 * A name can still resolve differently between the check and the connection (DNS rebinding); the edge-node README
 * asks operators to block the agents' outbound traffic to private ranges in the host firewall as the second wall.
 */

export const ALLOWED_PORTS = new Set(['', '80', '443', '8080', '8443']);
const LOCAL_NAME = /(^|\.)(localhost|local|lan|internal|intranet|home\.arpa|localdomain)$/i;

const v4 = (ip: string): number[] | null => {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  const p = m.slice(1).map(Number);
  return p.every((x) => x <= 255) ? p : null;
};

function privateV4([a, b, c]: number[]): boolean {
  return a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 192 && b === 0 && (c === 0 || c === 2)) || (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113) || (a === 192 && b === 88 && c === 99);
}

/** Expand an IPv6 address into 8 groups (null when it is not one). */
function v6Groups(ip: string): number[] | null {
  let s = ip.replace(/^\[|\]$/g, '').split('%')[0].toLowerCase();
  if (!s.includes(':')) return null;
  const tail = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  if (tail) { const p = v4(tail[1]); if (!p) return null; s = s.slice(0, -tail[1].length) + `${((p[0] << 8) | p[1]).toString(16)}:${((p[2] << 8) | p[3]).toString(16)}`; }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : []; const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  const all = [...head, ...Array(Math.max(0, fill)).fill('0'), ...rest];
  if (all.length !== 8 || all.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return all.map((g) => parseInt(g, 16));
}

/** True when the address must never be reached from a node (anything but a public unicast address). */
export function isPrivateAddress(ip: string): boolean {
  const p4 = v4(ip);
  if (p4) return privateV4(p4);
  const g = v6Groups(ip);
  if (!g) return true; // not an address we understand: refuse
  const embedded = (hi: number, lo: number) => privateV4([hi >> 8, hi & 255, lo >> 8, lo & 255]);
  if (g.every((x) => x === 0)) return true; // ::
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true; // ::1
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return embedded(g[6], g[7]); // ::ffff:a.b.c.d
  if (g.slice(0, 6).every((x) => x === 0)) return true; // ::a.b.c.d (deprecated compatible)
  if (g[0] === 0x64 && g[1] === 0xff9b) return embedded(g[6], g[7]); // NAT64
  if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g[0] & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local (deprecated)
  if ((g[0] & 0xff00) === 0xff00) return true; // multicast
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // documentation
  if (g[0] === 0x2002) return embedded(g[1], g[2]); // 6to4 wraps an IPv4 address
  if (g[0] === 0x2001 && g[1] === 0) return true; // Teredo
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true; // discard-only
  return false;
}

export type Resolver = (host: string) => Promise<string[]>;

/** Deno's resolver: A and AAAA records (an empty answer means the name does not resolve). */
export const denoResolver: Resolver = async (host) => {
  const out: string[] = [];
  for (const t of ['A', 'AAAA'] as const) { try { out.push(...await Deno.resolveDns(host, t)); } catch { /* no record of this type */ } }
  return out;
};

export interface UrlRules { httpsOnly?: boolean; ownHosts?: readonly string[] }

/** Syntax checks only (no DNS): the reason a URL is refused, or null. Used when an order is opened, before any payment. */
export function urlProblem(raw: unknown, rules: UrlRules = {}): string | null {
  if (typeof raw !== 'string' || raw.length > 2048) return 'Give a URL (at most 2048 characters).';
  let u: URL;
  try { u = new URL(raw); } catch { return `${raw.slice(0, 80)} is not a URL.`; }
  if (u.protocol !== 'https:' && (rules.httpsOnly || u.protocol !== 'http:')) return rules.httpsOnly ? 'The URL must start with https://.' : 'The URL must start with http:// or https://.';
  if (u.username || u.password) return 'Leave user names and passwords out of the URL.';
  if (!ALLOWED_PORTS.has(u.port)) return `Port ${u.port} is not allowed: use 80, 443, 8080 or 8443.`;
  const host = u.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (!host.includes('.') && !host.includes(':')) return `${host} is not a public host name.`;
  if (LOCAL_NAME.test(host)) return `${host} is a local name; this node only reaches public addresses.`;
  if ((rules.ownHosts ?? []).some((h) => h.toLowerCase() === host)) return 'This node does not call itself.';
  if ((v4(host) || v6Groups(host)) && isPrivateAddress(host)) return `${host} is a private or reserved address; this node only reaches public addresses.`;
  return null;
}

/** Syntax and DNS: the reason a URL is refused, or null. */
export async function publicUrlProblem(raw: string, resolve: Resolver, rules: UrlRules = {}): Promise<string | null> {
  const p = urlProblem(raw, rules);
  if (p) return p;
  const host = new URL(raw).hostname.replace(/^\[|\]$/g, '');
  if (v4(host) || v6Groups(host)) return null;
  const addrs = await resolve(host);
  if (!addrs.length) return `${host} does not resolve.`;
  const bad = addrs.find(isPrivateAddress);
  return bad ? `${host} resolves to ${bad}, a private or reserved address; this node only reaches public addresses.` : null;
}

export interface FetchOutcome {
  ok: boolean;
  /** Every hop: the URL asked and the status it answered. */
  hops: Array<{ url: string; status: number }>;
  finalUrl: string; status: number; ms: number;
  headers: Record<string, string>;
  body: Uint8Array; truncated: boolean;
  /** Why no answer was received (refused, timeout, network), when there was none. */
  error: string | null;
}

export interface SafeFetchOptions extends UrlRules {
  method?: 'GET' | 'POST' | 'HEAD';
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  resolve?: Resolver;
  fetchImpl?: typeof fetch;
}

const KEEP_HEADERS = ['content-type', 'content-length', 'last-modified', 'etag', 'date', 'server', 'cache-control', 'content-language', 'location'];

/** Fetch a public URL under the rules above. Never throws: a refusal or failure comes back as `error`. */
export async function safeFetch(raw: string, o: SafeFetchOptions = {}): Promise<FetchOutcome> {
  const resolve = o.resolve ?? denoResolver; const doFetch = o.fetchImpl ?? fetch;
  const maxBytes = o.maxBytes ?? 5 * 1024 * 1024; const started = Date.now();
  const deadline = started + (o.timeoutMs ?? 20_000);
  const hops: FetchOutcome['hops'] = [];
  const fail = (url: string, error: string, status = 0): FetchOutcome => ({ ok: false, hops, finalUrl: url, status, ms: Date.now() - started, headers: {}, body: new Uint8Array(), truncated: false, error });
  let url = raw; let method = o.method ?? 'GET'; let body = o.body;
  for (let hop = 0; hop <= (o.maxRedirects ?? 5); hop++) {
    const problem = await publicUrlProblem(url, resolve, o).catch((e) => `The address could not be checked (${(e as Error).message}).`);
    if (problem) return fail(url, problem);
    const left = deadline - Date.now();
    if (left <= 0) return fail(url, 'Timed out.');
    let res: Response;
    try {
      res = await doFetch(url, { method, headers: { 'user-agent': 'CAPPZ-edge-node/1 (+https://cappz.ai/marketplace)', ...o.headers }, body, redirect: 'manual', signal: AbortSignal.timeout(left) });
    } catch (e) { return fail(url, (e as Error).name === 'TimeoutError' ? 'Timed out.' : `No answer: ${(e as Error).message}`); }
    hops.push({ url, status: res.status });
    const location = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && location) {
      await res.body?.cancel().catch(() => {});
      try { url = new URL(location, url).toString(); } catch { return fail(url, `The redirect to ${location.slice(0, 80)} is not a URL.`, res.status); }
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) { method = 'GET'; body = undefined; }
      continue;
    }
    const headers: Record<string, string> = {};
    for (const k of KEEP_HEADERS) { const v = res.headers.get(k); if (v !== null) headers[k] = v.slice(0, 500); }
    const chunks: Uint8Array[] = []; let size = 0; let truncated = false;
    if (method !== 'HEAD' && res.body) {
      const reader = res.body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (size + value.length > maxBytes) { chunks.push(value.slice(0, maxBytes - size)); size = maxBytes; truncated = true; await reader.cancel().catch(() => {}); break; }
          chunks.push(value); size += value.length;
        }
      } catch (e) { return { ...fail(url, (e as Error).name === 'TimeoutError' ? 'Timed out while reading the answer.' : `The answer broke off: ${(e as Error).message}`, res.status), headers }; }
    }
    const out = new Uint8Array(size); let at = 0; for (const c of chunks) { out.set(c, at); at += c.length; }
    return { ok: res.status >= 200 && res.status < 400, hops, finalUrl: url, status: res.status, ms: Date.now() - started, headers, body: out, truncated, error: null };
  }
  return fail(url, `More than ${o.maxRedirects ?? 5} redirects.`);
}

export const hexOf = (b: ArrayBuffer | Uint8Array) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
export const sha256Bytes = async (b: Uint8Array) => hexOf(await crypto.subtle.digest('SHA-256', b as BufferSource));
