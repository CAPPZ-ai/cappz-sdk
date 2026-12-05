/**
 * COPE node crystallized. Node ID: v16-07-00-xsd-validation.
 * Provenance: m/44'/144'/100'/principles/cope/v1#local-first
 *
 * XSD validation of ISO 20022 and FpML messages with libxml2 compiled to WebAssembly
 * (npm xmllint-wasm, MIT; runs under Node and Deno: it starts a worker_threads worker
 * that loads xmllint.wasm from its package folder). Everything runs in memory: the
 * message and the schemas are handed to the WASM file system, nothing touches disk and
 * nothing reaches the network (libxml2 inside WASM has no network).
 *
 * Schemas are NOT shipped here: ISO 20022 and FpML redistribution terms are not this
 * repository's to decide. An operator fetches them once (packages/cappz-edge-node/tools/
 * fetch-xsd.ts) into a folder with a manifest; `loadSchemaSets` checks every file
 * against the manifest's SHA-256 before using it. The schema set identity a result
 * names is the SHA-256 of the manifest bytes.
 *
 *   manifest.json  { v: 1, generatedAt, sets: [{ id, family, entry, version?, view?,
 *                    files: [{ file, sha256, source, fetchedAt }] }] }
 *
 * `file` is relative to the manifest's folder; within one set every file's base name is
 * unique, because includes and imports are resolved by base name next to the entry.
 *
 * Privacy: payment messages carry personal data. `validateMessage` returns errors whose
 * text has the message's own values redacted (libxml2 quotes the offending value,
 * e.g. "'Jane Doe' is not a valid value"); element and type names stay.
 */
import { validateXML } from 'xmllint-wasm';

export const MAX_MESSAGE_BYTES = 1024 * 1024;
export const MAX_ERRORS = 100;
export const VALIDATOR = 'libxml2 (xmllint-wasm 5.3.0)';

export type MessageFamily = 'iso20022' | 'fpml' | 'other';
export interface SchemaFile { file: string; sha256: string; source: string; fetchedAt: string }
export interface SchemaSetEntry { id: string; family: MessageFamily; entry: string; version?: string; view?: string; files: SchemaFile[] }
export interface SchemaManifest { v: 1; generatedAt?: string; sets: SchemaSetEntry[] }

export interface LoadedSchemaSet {
  id: string; family: MessageFamily; namespace: string; version: string | null; view: string | null;
  entry: string; entrySha256: string;
  /** Base name → bytes, entry included. */
  files: Map<string, Uint8Array>;
}
export interface LoadedSchemas { manifestSha256: string; sets: LoadedSchemaSet[]; problems: string[] }

export interface DetectedMessage {
  rootElement: string; namespace: string; family: MessageFamily;
  /** ISO 20022: the message identifier (pacs.008.001.08). FpML: "FpML <version> <view> <root>". */
  messageType: string;
  /** FpML's fpmlVersion attribute on the root (e.g. 5-13). */
  fpmlVersion: string | null;
  view: string | null;
}

export interface ValidationError { line: number | null; column: number | null; kind: 'schema' | 'parser' | 'other'; message: string }
export interface ValidationOutcome { valid: boolean; errors: ValidationError[]; truncated: boolean }

const enc = new TextEncoder();
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
export async function sha256Hex(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === 'string' ? enc.encode(data) : data;
  const copy = new Uint8Array(bytes.byteLength); copy.set(bytes);
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', copy.buffer)));
}
const baseName = (p: string) => p.split(/[\\/]/).pop()!;

// ─── Message detection (no DOM: Node and Deno have none) ─────────────────────

const NAME = /^[A-Za-z_][\w.-]*(?::[A-Za-z_][\w.-]*)?$/;

/**
 * The root element, its namespace and the message type. A string answer is the reason the message is refused:
 * not XML, a DOCTYPE (ISO 20022 and FpML never use one; it is the entity-expansion door), or no namespace.
 */
export function detectMessage(xml: string): DetectedMessage | string {
  let i = 0;
  if (xml.charCodeAt(0) === 0xfeff) i = 1;
  for (;;) {
    while (i < xml.length && /\s/.test(xml[i])) i++;
    if (xml.startsWith('<?', i)) { const e = xml.indexOf('?>', i); if (e < 0) return 'Not well-formed XML: an unterminated processing instruction.'; i = e + 2; continue; }
    if (xml.startsWith('<!--', i)) { const e = xml.indexOf('-->', i); if (e < 0) return 'Not well-formed XML: an unterminated comment.'; i = e + 3; continue; }
    if (xml.startsWith('<!', i)) return 'Messages with a DOCTYPE are refused: ISO 20022 and FpML messages never declare one.';
    break;
  }
  if (xml[i] !== '<') return 'Not XML: the message must start with an element (after an optional XML declaration).';
  const end = startTagEnd(xml, i);
  if (end < 0) return 'Not well-formed XML: the root start tag does not end.';
  const tag = xml.slice(i + 1, end).replace(/\/$/, '');
  const m = /^([^\s/>]+)([\s\S]*)$/.exec(tag);
  if (!m || !NAME.test(m[1])) return 'Not well-formed XML: the root element has no valid name.';
  const attrs = new Map<string, string>();
  const re = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  for (let a; (a = re.exec(m[2]));) attrs.set(a[1], a[2] ?? a[3]);
  const [prefix, local] = m[1].includes(':') ? m[1].split(':') : ['', m[1]];
  const namespace = attrs.get(prefix ? `xmlns:${prefix}` : 'xmlns') ?? '';
  if (!namespace) return `The root element <${m[1]}> has no namespace: ISO 20022 and FpML messages name theirs (for example xmlns="urn:iso:std:iso:20022:tech:xsd:pacs.008.001.08").`;
  const fpmlVersion = attrs.get('fpmlVersion') ?? null;
  const iso = /^urn:iso:std:iso:20022:tech:xsd:([a-z]{4}\.\d{3}\.\d{3}\.\d{2})$/.exec(namespace);
  if (iso) return { rootElement: local, namespace, family: 'iso20022', messageType: iso[1], fpmlVersion: null, view: null };
  const fpml = /^http:\/\/www\.fpml\.org\/FpML-(\d+)\/([a-z-]+)$/.exec(namespace) ?? /^http:\/\/www\.fpml\.org\/(?:\d{4}\/)?FpML-(\d+-\d+)$/.exec(namespace);
  if (fpml) {
    const view = fpml[2] ?? null;
    const version = fpmlVersion ?? fpml[1];
    return { rootElement: local, namespace, family: 'fpml', messageType: `FpML ${version}${view ? ` ${view} view` : ''} ${local}`, fpmlVersion, view };
  }
  return { rootElement: local, namespace, family: 'other', messageType: local, fpmlVersion, view: null };
}

/** Index of the '>' closing the start tag at `i`, skipping quoted attribute values. */
function startTagEnd(s: string, i: number): number {
  let q = '';
  for (let k = i + 1; k < s.length && k < i + 64 * 1024; k++) {
    const c = s[k];
    if (q) { if (c === q) q = ''; } else if (c === '"' || c === "'") q = c; else if (c === '>') return k;
  }
  return -1;
}

// ─── Schema sets ─────────────────────────────────────────────────────────────

export function manifestProblem(m: unknown): string | null {
  const x = m as SchemaManifest;
  if (!x || x.v !== 1 || !Array.isArray(x.sets)) return 'manifest.json must be {"v":1,"sets":[…]} (written by fetch-xsd.ts).';
  for (const s of x.sets) {
    if (typeof s?.id !== 'string' || typeof s.entry !== 'string' || !Array.isArray(s.files) || !s.files.length) return `set ${JSON.stringify(s?.id)}: needs id, entry and files.`;
    if (!s.files.some((f) => f.file === s.entry)) return `set ${s.id}: the entry ${s.entry} is not among its files.`;
    const names = s.files.map((f) => baseName(f.file));
    if (new Set(names).size !== names.length) return `set ${s.id}: two files share a base name (includes resolve by base name).`;
    for (const f of s.files) if (typeof f.file !== 'string' || !/^[0-9a-f]{64}$/.test(f.sha256) || f.file.split(/[\\/]/).includes('..')) return `set ${s.id}: file ${JSON.stringify(f.file)} needs a relative path and a SHA-256.`;
  }
  return null;
}

export const targetNamespaceOf = (xsd: string): string | null => /<(?:[\w-]+:)?schema\b[^>]*?\btargetNamespace\s*=\s*["']([^"']+)["']/.exec(xsd)?.[1] ?? null;

/**
 * Read and check every schema set the manifest lists. A set with a missing file or a SHA-256 that does not match
 * is left out (named in problems); the others load. The namespace is read from the entry schema itself.
 */
export async function loadSchemaSets(manifestBytes: Uint8Array, readFile: (relative: string) => Promise<Uint8Array>): Promise<LoadedSchemas> {
  const manifestSha256 = await sha256Hex(manifestBytes);
  let manifest: SchemaManifest;
  try { manifest = JSON.parse(new TextDecoder().decode(manifestBytes)); } catch { return { manifestSha256, sets: [], problems: ['manifest.json is not JSON.'] }; }
  const bad = manifestProblem(manifest);
  if (bad) return { manifestSha256, sets: [], problems: [bad] };
  const sets: LoadedSchemaSet[] = []; const problems: string[] = [];
  for (const s of manifest.sets) {
    try {
      const files = new Map<string, Uint8Array>();
      for (const f of s.files) {
        const bytes = await readFile(f.file);
        const got = await sha256Hex(bytes);
        if (got !== f.sha256) throw new Error(`${f.file} has SHA-256 ${got.slice(0, 16)}…, the manifest says ${f.sha256.slice(0, 16)}… (fetch it again)`);
        files.set(baseName(f.file), bytes);
      }
      const entry = baseName(s.entry);
      const namespace = targetNamespaceOf(new TextDecoder().decode(files.get(entry)!));
      if (!namespace) throw new Error(`${s.entry} declares no targetNamespace`);
      sets.push({ id: s.id, family: s.family ?? 'other', namespace, version: s.version ?? null, view: s.view ?? null, entry, entrySha256: s.files.find((f) => f.file === s.entry)!.sha256, files });
    } catch (e) { problems.push(`set ${s.id}: ${(e as Error).message}`); }
  }
  return { manifestSha256, sets, problems };
}

/** The set for a message: same namespace, and for FpML the same fpmlVersion when the set names one. */
export function findSchemaSet(sets: readonly LoadedSchemaSet[], m: DetectedMessage): LoadedSchemaSet | null {
  const same = sets.filter((s) => s.namespace === m.namespace);
  if (m.family === 'fpml' && m.fpmlVersion) return same.find((s) => s.version === m.fpmlVersion) ?? same.find((s) => !s.version) ?? null;
  return same[0] ?? null;
}

export const describeSets = (sets: readonly LoadedSchemaSet[]) => sets.map((s) => ({ id: s.id, family: s.family, namespace: s.namespace, ...(s.version ? { fpmlVersion: s.version } : {}), ...(s.view ? { view: s.view } : {}) }));

// ─── Validation ──────────────────────────────────────────────────────────────

/**
 * Replace the message's own values in libxml2's error text: "'Jane Doe' is not a valid value…",
 * "The value 'Jane Doe' is not accepted…", "[facet 'enumeration'] The value 'X' is not an element of the set…".
 * Names in braces ({ns}Nm), facet names and type names are kept.
 */
export function redactValues(message: string): string {
  // Lazy up to the words that follow the value, so a value holding an apostrophe (O'Brien) is redacted whole.
  return message
    .replace(/The value '(.*?)' (is not|has)/g, (_m, v: string, rest: string) => `The value <${v.length} chars redacted> ${rest}`)
    .replace(/: '(.*?)' is not (a valid value|accepted|an element)/g, (_m, v: string, rest: string) => `: <${v.length} chars redacted> is not ${rest}`)
    .replace(/key-sequence \[(.*?)\] /g, (_m, v: string) => `key-sequence <${v.length} chars redacted> `);
}

const MESSAGE_FILE = 'message.xml';

/** Turn xmllint's stderr into located errors; columns come from libxml2's caret line where it prints one. */
export function parseXmllintOutput(raw: string, sourceLines: readonly string[]): { errors: ValidationError[]; schemaProblem: string | null } {
  const lines = raw.split('\n');
  const errors: ValidationError[] = [];
  let schemaProblem: string | null = null;
  for (let k = 0; k < lines.length; k++) {
    const l = lines[k];
    if (!l.trim() || l === `${MESSAGE_FILE} validates` || l === `${MESSAGE_FILE} fails to validate`) continue;
    const at = /^message\.xml:(\d+): (.*)$/.exec(l);
    if (!at) {
      // A schema that does not compile is the operator's problem, never the buyer's.
      if (/^[^:\s]+\.xsd:\d+: |failed to compile|WXS schema .* failed/.test(l)) { schemaProblem ??= l; continue; }
      continue; // parser context lines (snippet, caret) are read with their error below
    }
    const line = Number(at[1]);
    const text = at[2];
    const kind: ValidationError['kind'] = /Schemas validity error/.test(text) ? 'schema' : /parser error|namespace error|validity error/.test(text) ? 'parser' : 'other';
    let column: number | null = null;
    // libxml2 prints the parser error's context and a caret line under it: "<snippet>\n    ^".
    const snippet = lines[k + 1], caret = lines[k + 2];
    if (kind === 'parser' && snippet !== undefined && caret !== undefined && /^\s*\^$/.test(caret)) {
      const src = sourceLines[line - 1] ?? '';
      const at2 = snippet ? src.indexOf(snippet) : -1;
      if (at2 >= 0) column = at2 + caret.indexOf('^') + 1;
      k += 2;
    }
    errors.push({ line, column, kind, message: redactValues(text.replace(/^(Schemas validity error|parser error|namespace error) : /, '$1: ')) });
  }
  return { errors, schemaProblem };
}

/** Validate one message against one loaded set, in memory. Throws only when the schema set itself is broken. */
export async function validateMessage(set: LoadedSchemaSet, xml: string): Promise<ValidationOutcome> {
  const preload = [...set.files].filter(([n]) => n !== set.entry).map(([fileName, contents]) => ({ fileName, contents }));
  const r = await validateXML({
    xml: [{ fileName: MESSAGE_FILE, contents: xml }],
    schema: [{ fileName: set.entry, contents: set.files.get(set.entry)! }],
    preload,
    // A 1 MB message and a large schema set (FpML: ~100 files) fit in 256 MiB.
    initialMemoryPages: 512, maxMemoryPages: 4096,
  });
  const { errors, schemaProblem } = parseXmllintOutput(r.rawOutput, xml.split('\n'));
  if (schemaProblem && !errors.length) throw new Error(`the schema set ${set.id} did not compile: ${schemaProblem}`);
  if (!r.valid && !errors.length) errors.push({ line: null, column: null, kind: 'other', message: 'The message does not validate (libxml2 gave no located error).' });
  return { valid: r.valid, errors: errors.slice(0, MAX_ERRORS), truncated: errors.length > MAX_ERRORS };
}
