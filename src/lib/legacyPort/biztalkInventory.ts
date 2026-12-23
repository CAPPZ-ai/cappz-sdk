/**
 * COPE node crystallized.
 * Node ID: v16-22-00-biztalk-inventory
 * Provenance: m/44'/144'/100'/principles/cope/v1#local-first
 * governingPrinciple: m/44'/144'/100'/principles/cope/v1
 *
 * Read a BizTalk application (maps .btm, schemas .xsd, orchestrations .odx,
 * projects .btproj and exported bindings .xml) and answer: which message
 * corridors exist, what each one depends on, how hard it is to move and which
 * one to move first. Pure function: the same code runs in the CLI
 * (packages/cappz-edge-node/tools/biztalk-inventory.ts) and in the browser
 * (cappz.ai/gtm/biztalk-migration); nothing is uploaded.
 *
 * A corridor starts at a receive port and follows only links the export
 * states: a service port's ReceivePortRef and SendPortRef, a port's
 * Transforms, an orchestration's Transform shape (ClassName) and the
 * orchestrations it calls or starts (Invokee), and a send port filter on
 * BTS.ReceivePortName. Any other filter is reported as "not traced", never
 * guessed. A type is matched to its file by the
 * TypeName/Namespace in the .btproj; without one, by a unique file name, and
 * the match says so.
 *
 * It reads files, it does not run them: the plan says "detected", never
 * "proven", and it converts nothing. Bindings hold server names and
 * credentials, so addresses and transport settings are never reported.
 *
 * Waves, lowest risk first:
 *   1 direct        links and built-in functoids, no orchestration
 *   2 orchestrated  an orchestration, or script inside a map
 *   3 stateful      correlation, long-running or atomic transactions,
 *                   compensation, parallel branches, the rules engine
 *   4 outside code  external assemblies, custom or database functoids, or a
 *                   map or orchestration missing from the files given
 */

export interface BiztalkFile { path: string; text: string }
export type BiztalkWave = 1 | 2 | 3 | 4;
export type Effort = 'S' | 'M' | 'L';
export type MessageStandard = 'ISO 20022' | 'EDI X12' | 'EDIFACT' | 'HL7' | 'FpML' | 'FIX' | 'ACORD' | 'other';

export interface BiztalkSchema { path: string; targetNamespace: string | null; standard: MessageStandard; roots: string[] }
export interface BiztalkMap {
  path: string; typeName: string; namedBy: 'project' | 'file-name';
  sourceSchemas: string[]; targetSchemas: string[];
  links: number; functoids: number;
  inlineScripts: string[]; externalAssemblies: string[];
  customFunctoids: number; databaseFunctoids: number;
  wave: BiztalkWave; effort: Effort;
}
export interface BiztalkOrchestration {
  path: string; typeName: string;
  shapes: Record<string, number>;
  transforms: string[]; stateful: string[];
  /** Orchestrations this one calls or starts. */
  calls: string[];
  wave: BiztalkWave; effort: Effort;
}
export interface BiztalkPort { name: string; direction: 'receive' | 'send'; application: string | null; adapters: string[]; twoWay: boolean; transforms: string[]; untracedFilters: string[] }
export type LinkState = 'project' | 'file-name' | 'missing' | 'ambiguous';
export interface TypeLink { typeName: string; state: LinkState; path: string | null }
export interface BiztalkCorridor {
  receivePort: string; application: string | null; adapters: string[];
  maps: TypeLink[]; orchestrations: TypeLink[]; sendPorts: string[]; standards: MessageStandard[];
  wave: BiztalkWave; effort: Effort; complete: boolean; reasons: string[];
}
export interface BiztalkInventory {
  schemas: BiztalkSchema[]; maps: BiztalkMap[]; orchestrations: BiztalkOrchestration[]; ports: BiztalkPort[]; corridors: BiztalkCorridor[];
  /** The corridor to assess first: complete, lowest wave, then least effort. Null when none is complete. */
  firstCorridor: string | null;
  adapters: Array<{ name: string; ports: number }>;
  totals: { files: number; schemas: number; maps: number; orchestrations: number; receivePorts: number; sendPorts: number; byWave: Record<BiztalkWave, number> };
  unreadable: Array<{ path: string; because: string }>;
  warnings: string[];
}

// ─── Reading ──────────────────────────────────────────────────────

/** BizTalk saves maps and schemas as UTF-16 and orchestrations as UTF-8: decode by byte-order mark. */
export function decodeBiztalkText(bytes: Uint8Array): string {
  const enc = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : bytes[0] === 0x3c && bytes[1] === 0 ? 'utf-16le' : 'utf-8';
  return new TextDecoder(enc).decode(bytes);
}

export const BIZTALK_FILE = /\.(?:btm|xsd|odx|btproj|xml)$/i;

interface El { local: string; attrs: Record<string, string>; kids: El[]; text: string }

const ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
const unescape = (s: string) => s.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(\w{2,4}));/gi, (m, h, d, n) => {
  if (n) return ENTITIES[n] ?? m;
  const cp = h ? parseInt(h, 16) : Number(d);
  return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
});
const localName = (q: string) => q.slice(q.indexOf(':') + 1);

/** A small XML reader for tool-written files. No entities are resolved beyond the built-in five; a DOCTYPE is refused. */
function readXml(src: string): El {
  const top: El = { local: '#', attrs: {}, kids: [], text: '' };
  const stack = [top];
  let i = 0;
  const until = (mark: string, from: number) => { const e = src.indexOf(mark, from); if (e < 0) throw new Error(`unterminated ${mark}`); return e; };
  while (i < src.length) {
    const lt = src.indexOf('<', i);
    const cur = stack[stack.length - 1];
    if (lt < 0) break;
    if (lt > i) cur.text += unescape(src.slice(i, lt));
    if (src.startsWith('<!--', lt)) { i = until('-->', lt + 4) + 3; continue; }
    if (src.startsWith('<![CDATA[', lt)) { const e = until(']]>', lt + 9); cur.text += src.slice(lt + 9, e); i = e + 3; continue; }
    if (src.startsWith('<?', lt)) { i = until('?>', lt + 2) + 2; continue; }
    if (src.startsWith('<!', lt)) throw new Error('a DOCTYPE is not read');
    let gt = lt + 1; let quote = '';
    for (; gt < src.length; gt++) { const c = src[gt]; if (quote) { if (c === quote) quote = ''; } else if (c === '"' || c === "'") quote = c; else if (c === '>') break; }
    if (gt >= src.length) throw new Error('unterminated tag');
    const raw = src.slice(lt + 1, gt); i = gt + 1;
    if (raw[0] === '/') { if (stack.length < 2 || stack[stack.length - 1].local !== localName(raw.slice(1).trim())) throw new Error(`mismatched </${raw.slice(1).trim().slice(0, 60)}>`); stack.pop(); continue; }
    const closed = raw.endsWith('/');
    const name = /^[^\s/]+/.exec(raw)?.[0]; if (!name) throw new Error('a tag without a name');
    const el: El = { local: localName(name), attrs: {}, kids: [], text: '' };
    for (const m of raw.slice(name.length).matchAll(/([^\s=/]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) el.attrs[localName(m[1])] = unescape(m[2] ?? m[3]);
    cur.kids.push(el);
    if (!closed) { stack.push(el); if (stack.length > 400) throw new Error('nested too deeply'); }
  }
  if (stack.length > 1) throw new Error(`unclosed <${stack[stack.length - 1].local}>`);
  if (!top.kids.length) throw new Error('no XML element');
  return top.kids[0];
}

function* all(el: El, local: string): Generator<El> { for (const k of el.kids) { if (k.local === local) yield k; yield* all(k, local); } }
const child = (el: El | undefined, local: string) => el?.kids.find((k) => k.local === local);
const stem = (p: string) => p.slice(p.lastIndexOf('/') + 1).replace(/\.\w+$/, '');
const uniq = (xs: string[]) => [...new Set(xs)].sort();
const maxWave = (...w: BiztalkWave[]) => Math.max(1, ...w) as BiztalkWave;

/** The standard a schema declares by its target namespace; its file name is never used. */
export function standardOf(ns: string | null): MessageStandard {
  if (!ns) return 'other';
  if (/^urn:iso:std:iso:20022:/i.test(ns)) return 'ISO 20022';
  if (/\/BizTalk\/EDI\/X12\//i.test(ns)) return 'EDI X12';
  if (/\/BizTalk\/EDI\/EDIFACT\//i.test(ns)) return 'EDIFACT';
  if (/HealthCare\/HL7|^urn:hl7-org:/i.test(ns)) return 'HL7';
  if (/fpml\.org\//i.test(ns)) return 'FpML';
  if (/fixprotocol\.org\//i.test(ns)) return 'FIX';
  if (/acord\.org\//i.test(ns)) return 'ACORD';
  return 'other';
}

// ─── One reader per file type ─────────────────────────────────────

function readMap(path: string, root: El, typeName: string, namedBy: BiztalkMap['namedBy']): BiztalkMap {
  const refs = (tree: string) => uniq([...all(root, tree)].flatMap((t) => [...all(t, 'Reference')]).map((r) => r.attrs.Location ?? '').filter(Boolean).map((l) => l.replace(/\\/g, '/').replace(/^\.\//, '')));
  const functoids = [...all(root, 'Functoid')];
  const scripts = [...all(root, 'Script')];
  const nameOf = (f: El) => f.attrs['Functoid-Name'] ?? '';
  const inlineScripts = uniq(scripts.filter((s) => s.attrs.Language && s.attrs.Language !== 'ExternalAssembly').map((s) => s.attrs.Language));
  const externalAssemblies = uniq(scripts.filter((s) => s.attrs.Language === 'ExternalAssembly').map((s) => (s.attrs.Assembly ?? 'unnamed assembly').split(',')[0]));
  // Microsoft reserves functoid IDs up to 6000 for the built-in set.
  const customFunctoids = functoids.filter((f) => Number(f.attrs['Functoid-FID']) > 6000).length;
  // Only maps saved by later mapper versions name their functoids, so older ones cannot show a database lookup here.
  const databaseFunctoids = functoids.filter((f) => /^(?:Database Lookup|Value Extractor|Error Return)$/i.test(nameOf(f))).length;
  const links = [...all(root, 'Link')].length;
  const wave: BiztalkWave = externalAssemblies.length || customFunctoids || databaseFunctoids ? 4 : inlineScripts.length ? 2 : 1;
  const effort: Effort = links > 150 || functoids.length > 40 ? 'L' : links > 40 || functoids.length > 10 || wave > 1 ? 'M' : 'S';
  return { path, typeName, namedBy, sourceSchemas: refs('SrcTree'), targetSchemas: refs('TrgTree'), links, functoids: functoids.length, inlineScripts, externalAssemblies, customFunctoids, databaseFunctoids, wave, effort };
}

const STATEFUL: Record<string, string> = {
  CorrelationDeclaration: 'correlation', LongRunningTransaction: 'long-running transaction', AtomicTransaction: 'atomic transaction',
  Compensation: 'compensation', Compensate: 'compensation', Parallel: 'parallel branches', Listen: 'listen', CallRules: 'rules engine',
};
const SHAPES = ['Receive', 'Send', 'Transform', 'Construct', 'MessageAssignment', 'VariableAssignment', 'Decision', 'Loop', 'Call', 'Exec', 'Scope', 'Catch', 'Delay', 'Terminate', 'Throw', 'Suspend', ...Object.keys(STATEFUL)];

/** An .odx holds one designer model between #if and #endif; each ServiceDeclaration in it is an orchestration. */
function readOrchestrations(path: string, text: string): BiztalkOrchestration[] {
  const from = text.indexOf('<om:MetaModel'); const end = text.indexOf('</om:MetaModel>');
  if (from < 0 || end < 0) throw new Error('no designer model');
  const root = readXml(text.slice(from, end + '</om:MetaModel>'.length));
  const prop = (el: El, name: string) => el.kids.find((k) => k.local === 'Property' && k.attrs.Name === name)?.attrs.Value ?? '';
  return [...all(root, 'Element')].filter((m) => m.attrs.Type === 'Module').flatMap((mod) => [...all(mod, 'Element')].filter((e) => e.attrs.Type === 'ServiceDeclaration').map((svc) => {
    const shapes: Record<string, number> = {}; const transforms: string[] = []; const calls: string[] = [];
    for (const e of all(svc, 'Element')) {
      const type = e.attrs.Type;
      if (SHAPES.includes(type)) shapes[type] = (shapes[type] ?? 0) + 1;
      if (type === 'Transform' && prop(e, 'ClassName')) transforms.push(prop(e, 'ClassName'));
      if ((type === 'Call' || type === 'Exec') && prop(e, 'Invokee')) calls.push(prop(e, 'Invokee'));
    }
    const stateful = uniq(Object.keys(shapes).filter((s) => STATEFUL[s]).map((s) => STATEFUL[s]));
    const n = Object.values(shapes).reduce((a, b) => a + b, 0);
    return { path, typeName: [prop(mod, 'Name'), prop(svc, 'Name')].filter(Boolean).join('.'), shapes, transforms: uniq(transforms), stateful, calls: uniq(calls), wave: (stateful.length ? 3 : 2) as BiztalkWave, effort: (n > 40 ? 'L' : n > 12 || stateful.length ? 'M' : 'S') as Effort };
  }));
}

interface Service { name: string; receives: string[]; sends: string[] }
interface Bindings { ports: BiztalkPort[]; services: Service[]; routes: Array<{ sendPort: string; receivePort: string }> }

function readBindings(root: El): Bindings {
  const out: Bindings = { ports: [], services: [], routes: [] };
  const transformsOf = (el: El) => uniq(el.kids.filter((k) => /Transforms$/.test(k.local)).flatMap((t) => [...all(t, 'Transform')]).map((t) => t.attrs.FullName ?? '').filter(Boolean));
  const app = (el: El) => child(el, 'ApplicationName')?.text.trim() || null;
  for (const s of all(root, 'Service')) {
    const ref = (k: string) => uniq([...all(s, k)].map((r) => r.attrs.Name ?? '').filter(Boolean));
    if (s.attrs.Name) out.services.push({ name: s.attrs.Name, receives: ref('ReceivePortRef'), sends: ref('SendPortRef') });
  }
  for (const p of all(root, 'ReceivePort')) {
    const adapters = uniq([...all(p, 'ReceiveLocationTransportType')].map((t) => t.attrs.Name ?? '').filter(Boolean));
    out.ports.push({ name: p.attrs.Name ?? '', direction: 'receive', application: app(p), adapters, twoWay: p.attrs.IsTwoWay === 'true', transforms: transformsOf(p), untracedFilters: [] });
  }
  for (const p of all(root, 'SendPort')) {
    const name = p.attrs.Name ?? ''; const untraced: string[] = [];
    const filter = child(p, 'Filter')?.text.trim();
    if (filter) {
      try {
        for (const st of all(readXml(filter), 'Statement')) {
          // Operator 0 is "equals": the only filter that names the receive port outright.
          if (st.attrs.Property === 'BTS.ReceivePortName' && st.attrs.Operator === '0' && st.attrs.Value) out.routes.push({ sendPort: name, receivePort: st.attrs.Value });
          else untraced.push(st.attrs.Property ?? 'unknown property');
        }
      } catch { untraced.push('unreadable filter'); }
    }
    const main = child(p, 'PrimaryTransport');
    const adapter = child(main, 'TransportType')?.attrs.Name;
    out.ports.push({ name, direction: 'send', application: app(p), adapters: adapter ? [adapter] : [], twoWay: p.attrs.IsTwoWay === 'true', transforms: transformsOf(p), untracedFilters: uniq(untraced) });
  }
  return out;
}

// ─── The inventory ────────────────────────────────────────────────

export function inventoryBiztalkApp(input: { files: BiztalkFile[] }): BiztalkInventory {
  const files = input.files.map((f) => ({ path: f.path.replace(/\\/g, '/'), text: f.text.replace(/^\uFEFF/, '') })).filter((f) => BIZTALK_FILE.test(f.path));
  const unreadable: BiztalkInventory['unreadable'] = [];
  const attempt = <T>(path: string, f: () => T): T | undefined => { try { return f(); } catch (e) { unreadable.push({ path, because: (e as Error).message }); return undefined; } };
  const ext = (e: string) => files.filter((f) => f.path.toLowerCase().endsWith(e));

  // .btproj: <Map Include="Maps\X.btm"><TypeName/><Namespace/></Map>, relative to the project.
  const declared = new Map<string, string>();
  for (const f of ext('.btproj')) attempt(f.path, () => {
    const dir = f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/') + 1) : '';
    for (const m of all(readXml(f.text), 'Map')) {
      const type = child(m, 'TypeName')?.text.trim(); const ns = child(m, 'Namespace')?.text.trim();
      if (m.attrs.Include && type) declared.set((dir + m.attrs.Include.replace(/\\/g, '/')).toLowerCase(), ns ? `${ns}.${type}` : type);
    }
  });

  const schemas = ext('.xsd').flatMap((f) => attempt(f.path, () => {
    const root = readXml(f.text); const ns = root.attrs.targetNamespace ?? null;
    return { path: f.path, targetNamespace: ns, standard: standardOf(ns), roots: root.kids.filter((k) => k.local === 'element' && k.attrs.name).map((k) => k.attrs.name) };
  }) ?? []);
  const maps = ext('.btm').flatMap((f) => attempt(f.path, () => {
    const root = readXml(f.text); if (root.local !== 'mapsource') throw new Error('not a BizTalk map');
    const name = declared.get(f.path.toLowerCase());
    return readMap(f.path, root, name ?? stem(f.path), name ? 'project' : 'file-name');
  }) ?? []);
  const orchestrations = ext('.odx').flatMap((f) => attempt(f.path, () => readOrchestrations(f.path, f.text)) ?? []);
  const bindings = ext('.xml').filter((f) => /<BindingInfo[\s>]/.test(f.text)).flatMap((f) => attempt(f.path, () => readBindings(readXml(f.text))) ?? []);
  const services = bindings.flatMap((b) => b.services); const routes = bindings.flatMap((b) => b.routes);
  const seen = new Set<string>();
  const ports = bindings.flatMap((b) => b.ports).filter((p) => { const k = `${p.direction}|${p.application}|${p.name}`; if (!p.name || seen.has(k)) return false; seen.add(k); return true; });

  const linkMap = (typeName: string): TypeLink => {
    const exact = maps.filter((m) => m.namedBy === 'project' && m.typeName === typeName);
    if (exact.length === 1) return { typeName, state: 'project', path: exact[0].path };
    const byFile = maps.filter((m) => m.namedBy === 'file-name' && m.typeName === typeName.slice(typeName.lastIndexOf('.') + 1));
    if (exact.length + byFile.length > 1) return { typeName, state: 'ambiguous', path: null };
    return byFile.length ? { typeName, state: 'file-name', path: byFile[0].path } : { typeName, state: 'missing', path: null };
  };
  const linkOrchestration = (typeName: string): TypeLink => {
    const hit = orchestrations.filter((o) => o.typeName === typeName);
    return { typeName, state: hit.length === 1 ? 'project' : hit.length ? 'ambiguous' : 'missing', path: hit.length === 1 ? hit[0].path : null };
  };
  const schemaOf = (from: string, location: string): BiztalkSchema | undefined => {
    const parts = from.split('/').slice(0, -1);
    for (const seg of location.split('/')) { if (seg === '..') parts.pop(); else if (seg && seg !== '.') parts.push(seg); }
    return schemas.find((s) => s.path.toLowerCase() === parts.join('/').toLowerCase());
  };

  const corridors: BiztalkCorridor[] = ports.filter((p) => p.direction === 'receive').map((rp) => {
    const used = services.filter((s) => s.receives.includes(rp.name));
    const sendPorts = uniq([...used.flatMap((s) => s.sends), ...routes.filter((r) => r.receivePort === rp.name).map((r) => r.sendPort)]);
    // Bound orchestrations, then the ones they call or start, until nothing new appears.
    const orch: TypeLink[] = []; const orchFiles: BiztalkOrchestration[] = [];
    for (const queue = uniq(used.map((s) => s.name)); queue.length;) {
      const l = linkOrchestration(queue.shift()!);
      if (orch.some((o) => o.typeName === l.typeName)) continue;
      orch.push(l);
      const file = orchestrations.find((o) => l.path !== null && o.path === l.path && o.typeName === l.typeName);
      if (file) { orchFiles.push(file); queue.push(...file.calls); }
    }
    const mapLinks = uniq([...rp.transforms, ...ports.filter((p) => p.direction === 'send' && sendPorts.includes(p.name)).flatMap((p) => p.transforms), ...orchFiles.flatMap((o) => o.transforms)]).map(linkMap);
    const mapFiles = mapLinks.flatMap((l) => maps.filter((m) => m.path === l.path));
    const reasons: string[] = [];
    for (const l of [...orch, ...mapLinks]) if (!l.path) reasons.push(`${l.typeName}: ${l.state === 'missing' ? 'not in the files given' : 'more than one file has this name'}`);
    for (const m of mapFiles) {
      if (m.externalAssemblies.length) reasons.push(`${m.typeName} calls ${m.externalAssemblies.join(', ')}`);
      if (m.databaseFunctoids) reasons.push(`${m.typeName} looks up a database`);
      if (m.customFunctoids) reasons.push(`${m.typeName} uses ${m.customFunctoids} custom functoid(s)`);
      if (m.inlineScripts.length) reasons.push(`${m.typeName} has inline ${m.inlineScripts.join(', ')}`);
    }
    for (const o of orchFiles) if (o.stateful.length) reasons.push(`${o.typeName}: ${o.stateful.join(', ')}`);
    const answered = sendPorts.length > 0 || rp.twoWay; // a two-way port answers its caller
    if (!answered) reasons.push('no send port is named by a service or a receive-port filter; ask where this message goes');
    const missing = [...orch, ...mapLinks].some((l) => !l.path);
    const wave = maxWave(...mapFiles.map((m) => m.wave), ...orchFiles.map((o) => o.wave), ...(orch.length ? [2 as const] : []), ...(missing ? [4 as const] : []));
    const efforts = [...mapFiles, ...orchFiles].map((x) => x.effort);
    const effort: Effort = efforts.includes('L') || efforts.length > 6 ? 'L' : efforts.includes('M') || efforts.length > 2 || missing ? 'M' : 'S';
    const standards = [...new Set(mapFiles.flatMap((m) => [...m.sourceSchemas, ...m.targetSchemas].map((l) => schemaOf(m.path, l)?.standard)).filter((s): s is MessageStandard => !!s && s !== 'other'))].sort();
    return { receivePort: rp.name, application: rp.application, adapters: rp.adapters, maps: mapLinks, orchestrations: orch, sendPorts, standards, wave, effort, complete: !missing && answered, reasons };
  });
  const size = { S: 0, M: 1, L: 2 };
  corridors.sort((a, b) => Number(b.complete) - Number(a.complete) || a.wave - b.wave || size[a.effort] - size[b.effort] || a.receivePort.localeCompare(b.receivePort));

  const adapterCount = new Map<string, number>();
  for (const p of ports) for (const a of p.adapters) adapterCount.set(a, (adapterCount.get(a) ?? 0) + 1);
  const byWave: Record<BiztalkWave, number> = { 1: 0, 2: 0, 3: 0, 4: 0 };
  for (const c of corridors) byWave[c.wave]++;

  const warnings: string[] = [];
  if (!ports.length) warnings.push('No bindings found, so no corridors: export the application bindings (BizTalk Administration → application → Export → Bindings) and add the .xml file.');
  const untraced = ports.filter((p) => p.untracedFilters.length);
  if (untraced.length) warnings.push(`${untraced.length} send port(s) subscribe by a filter other than the receive port name, so their corridor is not traced: ${untraced.slice(0, 5).map((p) => p.name).join(', ')}.`);
  if (maps.some((m) => m.namedBy === 'file-name')) warnings.push('Some maps were matched by file name. Include the .btproj files to match them by their declared type.');
  if (unreadable.length) warnings.push(`${unreadable.length} file(s) could not be read and are not counted.`);
  return {
    schemas, maps, orchestrations, ports, corridors, firstCorridor: corridors.find((c) => c.complete)?.receivePort ?? null,
    adapters: [...adapterCount].map(([name, n]) => ({ name, ports: n })).sort((a, b) => b.ports - a.ports || a.name.localeCompare(b.name)),
    totals: { files: files.length, schemas: schemas.length, maps: maps.length, orchestrations: orchestrations.length, receivePorts: corridors.length, sendPorts: ports.length - corridors.length, byWave },
    unreadable, warnings,
  };
}

export const BIZTALK_WAVES: Record<BiztalkWave, string> = { 1: 'Direct', 2: 'Orchestrated or scripted', 3: 'Stateful', 4: 'Outside code or missing files' };

/** The corridor plan as Markdown. */
export function biztalkPlanMarkdown(inv: BiztalkInventory): string {
  const cell = (s: string) => s.replace(/\|/g, '\\|').replace(/\s+/g, ' ');
  const t = inv.totals;
  const L = ['# BizTalk corridor plan', '', `${t.receivePorts} corridors · ${t.maps} maps · ${t.schemas} schemas · ${t.orchestrations} orchestrations · ${t.sendPorts} send ports`, '',
    'Detected by reading the files; nothing was run or converted. Confirm each corridor with the people who operate it.', '',
    inv.firstCorridor ? `**Assess first:** ${cell(inv.firstCorridor)}` : '**Assess first:** not decided; no corridor has all its files.', '',
    '## Corridors', '', '| Receive port | Wave | Effort | Maps | Orchestrations | Send ports | Notes |', '|---|---|---|---|---|---|---|'];
  for (const c of inv.corridors) L.push(`| ${[c.receivePort, `${c.wave} · ${BIZTALK_WAVES[c.wave]}`, c.effort, c.maps.map((m) => m.typeName).join(', ') || '—', c.orchestrations.map((o) => o.typeName).join(', ') || '—', c.sendPorts.join(', ') || '—', c.reasons.join('; ') || '—'].map(cell).join(' | ')} |`);
  if (inv.maps.length) { L.push('', '## Maps', '', '| Map | Links | Functoids | Script | Outside code | Effort |', '|---|---|---|---|---|---|'); for (const m of inv.maps) L.push(`| ${[m.typeName, String(m.links), String(m.functoids), m.inlineScripts.join(', ') || '—', m.externalAssemblies.join(', ') || '—', m.effort].map(cell).join(' | ')} |`); }
  if (inv.adapters.length) { L.push('', '## Adapters', ''); for (const a of inv.adapters) L.push(`- ${cell(a.name)}: ${a.ports} port(s)`); }
  if (inv.warnings.length) { L.push('', '## Warnings', ''); for (const w of inv.warnings) L.push(`- ${cell(w)}`); }
  if (inv.unreadable.length) { L.push('', '## Not read', ''); for (const u of inv.unreadable) L.push(`- ${cell(u.path)}: ${cell(u.because)}`); }
  L.push('', '## For the first corridor', '', '1. Collect real messages for it, including the failures.', '2. Record what BizTalk sends for each one. That output is what the new route must match.', '3. Rebuild the map and the process, run them beside BizTalk, and compare every output.', '4. Switch when the comparison is clean, and keep BizTalk ready to take the corridor back.', '');
  return L.join('\n');
}
