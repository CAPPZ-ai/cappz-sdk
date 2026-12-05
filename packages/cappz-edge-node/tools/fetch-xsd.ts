/**
 * COPE node crystallized.
 * Node ID: v16-07-00-fetch-xsd
 * Provenance: m/44'/144'/100'/principles/cope/v1#local-first
 *
 * Fetch the official ISO 20022 and FpML schemas once, for the xml-validate agent (agents/xmlValidate.ts).
 * The SDK ships no schema: their redistribution terms belong to ISO 20022 RA / ISDA, so each operator
 * downloads them from the official source onto their own node. This writes the files and a manifest:
 *
 *   <out>/manifest.json                     { v: 1, generatedAt, sets: [{ id, family, entry, version?, view?,
 *                                             files: [{ file, sha256, source, fetchedAt }] }] }
 *   <out>/iso20022/<message id>.xsd         one file per ISO 20022 message (self-contained)
 *   <out>/fpml/<version>/<view>/*.xsd       one FpML view's schema files (entry fpml-main-<version>.xsd)
 *
 * Results name the SHA-256 of manifest.json as the schema set's identity, and the agents check every file
 * against it at start. Re-running adds or replaces sets by id; other sets stay.
 *
 *   deno run --config deno.json --allow-net=www.iso20022.org --allow-read --allow-write \
 *     packages/cappz-edge-node/tools/fetch-xsd.ts --out C:\cappz-xsd [--iso default | --iso pacs.008.001.08,camt.053.001.08]
 *   … fetch-xsd.ts --out C:\cappz-xsd --fpml <downloaded FpML zip or folder> [--fpml-view confirmation] [--fpml-version 5-13]
 *   … fetch-xsd.ts --out C:\cappz-xsd --check        (re-hash every file against the manifest; no network)
 *
 * ISO 20022: each message's XSD comes from the ISO 20022 message catalogue,
 *   https://www.iso20022.org/sites/default/files/documents/messages/<area>/schemas/<message id>.xsd
 * (area = the first four letters: pacs, pain, camt, head, …). --iso default fetches DEFAULT_ISO below.
 *
 * FpML: the schema downloads need a (free) fpml.org login, so this tool cannot fetch them itself. Download the
 * view's XSD zip from the specification page of the version you use (https://www.fpml.org/spec/, e.g.
 * https://www.fpml.org/spec/fpml-5-13-7-rec-1/ → Confirmation → schema), then pass the zip (or the unzipped
 * folder) with --fpml. The manifest records the specification page as each file's source.
 */
import { unzipSync } from 'fflate';

const ISO_URL = (id: string) => `https://www.iso20022.org/sites/default/files/documents/messages/${id.slice(0, 4)}/schemas/${id}.xsd`;
const FPML_SPEC = 'https://www.fpml.org/spec/';
/** Payments (CBPR+ / HVPS+ / SEPA-era versions widely in use), statements and the business application header. */
export const DEFAULT_ISO = [
  'pacs.008.001.08', 'pacs.009.001.08', 'pacs.002.001.10', 'pacs.004.001.09', 'pacs.003.001.08',
  'pain.001.001.09', 'pain.002.001.10', 'pain.008.001.08',
  'camt.052.001.08', 'camt.053.001.08', 'camt.054.001.08', 'camt.056.001.08', 'camt.029.001.09',
  'head.001.001.02',
];

interface SchemaFile { file: string; sha256: string; source: string; fetchedAt: string }
interface SchemaSet { id: string; family: 'iso20022' | 'fpml'; entry: string; version?: string; view?: string; files: SchemaFile[] }
interface Manifest { v: 1; generatedAt: string; sets: SchemaSet[] }

const hex = (b: ArrayBuffer) => Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, '0')).join('');
const sha256 = async (b: Uint8Array) => hex(await crypto.subtle.digest('SHA-256', b as BufferSource));
const arg = (k: string) => { const i = Deno.args.indexOf(k); return i >= 0 ? Deno.args[i + 1] : undefined; };
const die = (m: string): never => { console.error(`fetch-xsd: ${m}`); Deno.exit(1); };
const tns = (xsd: string) => /<(?:[\w-]+:)?schema\b[^>]*?\btargetNamespace\s*=\s*["']([^"']+)["']/.exec(xsd)?.[1] ?? null;
const base = (p: string) => p.split(/[\\/]/).pop()!;

const out = (arg('--out') ?? die('--out <folder> is required (the folder CAPPZ_XSD_DIR will name)')).replace(/[\\/]+$/, '');
const manifestPath = `${out}/manifest.json`;

async function readManifest(): Promise<Manifest> {
  try { const m = JSON.parse(await Deno.readTextFile(manifestPath)); if (m?.v === 1 && Array.isArray(m.sets)) return m; die(`${manifestPath} is not a fetch-xsd manifest`); }
  catch (e) { if (!(e instanceof Deno.errors.NotFound)) throw e; }
  return { v: 1, generatedAt: new Date().toISOString(), sets: [] };
}
async function writeManifest(m: Manifest): Promise<void> {
  m.generatedAt = new Date().toISOString();
  m.sets.sort((a, b) => a.id.localeCompare(b.id));
  const tmp = `${manifestPath}.tmp`;
  await Deno.writeTextFile(tmp, JSON.stringify(m, null, 2) + '\n');
  await Deno.rename(tmp, manifestPath);
  console.log(`fetch-xsd: ${manifestPath}: ${m.sets.length} set(s), SHA-256 ${await sha256(await Deno.readFile(manifestPath))}`);
}
function upsert(m: Manifest, s: SchemaSet) { m.sets = [...m.sets.filter((x) => x.id !== s.id), s]; }

async function fetchIso(m: Manifest, ids: string[]): Promise<void> {
  await Deno.mkdir(`${out}/iso20022`, { recursive: true });
  for (const id of ids) {
    if (!/^[a-z]{4}\.\d{3}\.\d{3}\.\d{2}$/.test(id)) die(`${id} is not an ISO 20022 message id (e.g. pacs.008.001.08)`);
    const url = ISO_URL(id);
    const r = await fetch(url, { headers: { 'user-agent': 'cappz-edge-node fetch-xsd' } });
    const bytes = new Uint8Array(await r.arrayBuffer());
    const text = new TextDecoder().decode(bytes);
    const want = `urn:iso:std:iso:20022:tech:xsd:${id}`;
    if (!r.ok || tns(text) !== want) { console.warn(`fetch-xsd: ${id}: not available at ${url} (HTTP ${r.status}${r.ok ? ', not that schema' : ''}); skipped`); continue; }
    const file = `iso20022/${id}.xsd`;
    await Deno.writeFile(`${out}/${file}`, bytes);
    upsert(m, { id, family: 'iso20022', entry: file, files: [{ file, sha256: await sha256(bytes), source: url, fetchedAt: new Date().toISOString() }] });
    console.log(`fetch-xsd: ${id} (${bytes.length} bytes)`);
  }
}

async function readFpml(src: string): Promise<Map<string, Uint8Array>> {
  const all = new Map<string, Uint8Array>();
  if ((await Deno.stat(src)).isDirectory) {
    const walk = async (d: string, rel: string) => { for await (const e of Deno.readDir(d)) { const p = `${d}/${e.name}`; if (e.isDirectory) await walk(p, `${rel}${e.name}/`); else if (e.name.endsWith('.xsd')) all.set(`${rel}${e.name}`, await Deno.readFile(p)); } };
    await walk(src.replace(/[\\/]+$/, ''), '');
  } else for (const [name, bytes] of Object.entries(unzipSync(await Deno.readFile(src)))) if (name.endsWith('.xsd')) all.set(name, bytes);
  return all;
}

async function addFpml(m: Manifest, src: string, view: string, versionArg?: string): Promise<void> {
  const all = await readFpml(src);
  const inView = [...all].filter(([p]) => p.split('/').includes(view));
  const picked = new Map(inView.length ? inView : all);
  const mains = [...picked.keys()].filter((p) => /^fpml-main-\d+-\d+\.xsd$/.test(base(p)));
  if (mains.length !== 1) die(`expected one fpml-main-<version>.xsd for view ${view} in ${src}, found ${mains.length ? mains.join(', ') : 'none'} (pick the view with --fpml-view)`);
  const version = versionArg ?? /fpml-main-(\d+-\d+)\.xsd$/.exec(mains[0])![1];
  const names = [...picked.keys()].map(base);
  if (new Set(names).size !== names.length) die(`two schema files share a name in view ${view}; unzip the view's folder only and pass it`);
  const ns = tns(new TextDecoder().decode(picked.get(mains[0])!));
  if (!ns?.startsWith('http://www.fpml.org/')) die(`${mains[0]} does not declare an FpML targetNamespace`);
  const dir = `fpml/${version}/${view}`;
  await Deno.mkdir(`${out}/${dir}`, { recursive: true });
  const fetchedAt = new Date().toISOString();
  const files: SchemaFile[] = [];
  for (const [p, bytes] of picked) { const file = `${dir}/${base(p)}`; await Deno.writeFile(`${out}/${file}`, bytes); files.push({ file, sha256: await sha256(bytes), source: `${arg('--fpml-source') ?? FPML_SPEC} (${base(src)}: ${p})`, fetchedAt }); }
  upsert(m, { id: `fpml-${version}-${view}`, family: 'fpml', entry: `${dir}/${base(mains[0])}`, version, view, files });
  console.log(`fetch-xsd: FpML ${version} ${view} view: ${files.length} files, namespace ${ns}`);
}

async function check(m: Manifest): Promise<void> {
  let bad = 0;
  for (const s of m.sets) for (const f of s.files) {
    let got = 'missing'; try { got = await sha256(await Deno.readFile(`${out}/${f.file}`)); } catch { /* reported below */ }
    if (got !== f.sha256) { bad++; console.log(`MISMATCH ${f.file}: ${got}`); }
  }
  console.log(`fetch-xsd: ${m.sets.length} set(s) ${bad ? `with ${bad} bad file(s)` : 'all files match'}; manifest SHA-256 ${await sha256(await Deno.readFile(manifestPath))}`);
  if (bad) Deno.exit(1);
}

await Deno.mkdir(out, { recursive: true });
const manifest = await readManifest();
if (Deno.args.includes('--check')) { await check(manifest); Deno.exit(0); }
const iso = arg('--iso');
const fpml = arg('--fpml');
if (!iso && !fpml) die('nothing to do: pass --iso default (or a list of message ids) and/or --fpml <zip or folder>');
if (iso) await fetchIso(manifest, iso === 'default' ? DEFAULT_ISO : iso.split(',').map((s) => s.trim()).filter(Boolean));
if (fpml) await addFpml(manifest, fpml, arg('--fpml-view') ?? 'confirmation', arg('--fpml-version'));
await writeManifest(manifest);
console.log(`fetch-xsd: set CAPPZ_XSD_DIR=${out} in agents.env (and agents-testnet.env), then restart the agents.`);
