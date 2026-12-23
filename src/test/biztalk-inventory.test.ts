// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { biztalkPlanMarkdown, decodeBiztalkText, inventoryBiztalkApp, standardOf, type BiztalkFile } from '../lib/legacyPort/biztalkInventory';

const ROOT = fileURLToPath(new URL('../../packages/cappz-sdk/examples/biztalk-app', import.meta.url));
const load = (dir = ROOT, base = ''): BiztalkFile[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? load(join(dir, e.name), `${base}${e.name}/`) : [{ path: base + e.name, text: decodeBiztalkText(readFileSync(join(dir, e.name))) }]);
const files = load();
const without = (part: string) => files.filter((f) => !f.path.includes(part));
const edit = (part: string, f: (t: string) => string) => files.map((x) => (x.path.includes(part) ? { ...x, text: f(x.text) } : x));
const corridor = (fs: BiztalkFile[], name: string) => inventoryBiztalkApp({ files: fs }).corridors.find((c) => c.receivePort === name)!;

describe('16.22.0 BizTalk inventory', () => {
  it('finds one corridor per wave in the example and picks the direct payment first', () => {
    const inv = inventoryBiztalkApp({ files });
    expect(inv.unreadable).toEqual([]);
    expect(inv.totals).toMatchObject({ schemas: 8, maps: 4, orchestrations: 1, receivePorts: 4, sendPorts: 4, byWave: { 1: 1, 2: 1, 3: 1, 4: 1 } });
    expect(inv.firstCorridor).toBe('ERP.Payments.In');
    expect(inv.corridors[0]).toMatchObject({ wave: 1, effort: 'S', complete: true, sendPorts: ['Bank.Payments.Out'], standards: ['ISO 20022'], reasons: [] });
    expect(inv.corridors.map((c) => [c.receivePort, c.wave])).toEqual([['ERP.Payments.In', 1], ['Bank.Statements.In', 2], ['Trade.Confirms.In', 3], ['Partner.Orders.In', 4]]);
  });

  it('follows a bound orchestration to its map and send port, and says why it is stateful', () => {
    expect(corridor(files, 'Trade.Confirms.In')).toMatchObject({
      orchestrations: [{ typeName: 'Example.Payments.ConfirmMatching', state: 'project' }], maps: [{ typeName: 'Example.Payments.ConfirmToStatus', state: 'project' }],
      sendPorts: ['Trade.Status.Out'], reasons: ['Example.Payments.ConfirmMatching: correlation, long-running transaction'],
    });
  });

  it('a missing map is reported and its corridor is never recommended first', () => {
    const fs = without('PaymentToPain001');
    expect(corridor(fs, 'ERP.Payments.In')).toMatchObject({ wave: 4, complete: false, maps: [{ state: 'missing', path: null }] });
    expect(inventoryBiztalkApp({ files: fs }).firstCorridor).toBe('Bank.Statements.In');
  });

  it('without a project, maps match by a unique file name and say so; two files with one name are ambiguous', () => {
    const fs = without('.btproj');
    expect(corridor(fs, 'ERP.Payments.In').maps[0].state).toBe('file-name');
    expect(inventoryBiztalkApp({ files: fs }).warnings.join()).toContain('matched by file name');
    const copy = { path: 'Old/PaymentToPain001.btm', text: fs.find((f) => f.path.endsWith('PaymentToPain001.btm'))!.text };
    expect(corridor([...fs, copy], 'ERP.Payments.In')).toMatchObject({ complete: false, maps: [{ state: 'ambiguous', path: null }] });
  });

  it('a filter that does not name the receive port is left untraced, not guessed', () => {
    const fs = edit('bindings.xml', (t) => t.replace('Property="BTS.ReceivePortName" Operator="0" Value="ERP.Payments.In"', 'Property="BTS.MessageType" Operator="0" Value="ERP.Payments.In"'));
    expect(corridor(fs, 'ERP.Payments.In')).toMatchObject({ sendPorts: [], complete: false });
    expect(inventoryBiztalkApp({ files: fs }).warnings.join()).toContain('Bank.Payments.Out');
    // "not equal" names the port it excludes
    expect(corridor(edit('bindings.xml', (t) => t.replace('Operator="0" Value="ERP.Payments.In"', 'Operator="5" Value="ERP.Payments.In"')), 'ERP.Payments.In').sendPorts).toEqual([]);
  });

  it('follows orchestrations it calls, once each, and treats a two-way port as answered', () => {
    const el = (type: string, props: Record<string, string>, kids = '') => `<om:Element Type="${type}">${Object.entries(props).map(([k, v]) => `<om:Property Name="${k}" Value="${v}" />`).join('')}${kids}</om:Element>`;
    const odx = (name: string, inner: string) => ({ path: `${name}.odx`, text: `#if __DESIGNER_DATA\n<om:MetaModel xmlns:om="x">${el('Module', { Name: 'N' }, el('ServiceDeclaration', { Name: name }, inner))}</om:MetaModel>\n#endif` });
    const bind = { path: 'b.xml', text: '<BindingInfo><Service Name="N.A"><Port><ReceivePortRef Name="In"/></Port></Service><ReceivePort Name="In" IsTwoWay="true"/></BindingInfo>' };
    const c = corridor([odx('A', el('Call', { Invokee: 'N.B' })), odx('B', el('Exec', { Invokee: 'N.A' }) + el('Parallel', { Name: 'p' })), bind], 'In');
    expect(c.orchestrations.map((o) => o.typeName)).toEqual(['N.A', 'N.B']);
    expect(c).toMatchObject({ wave: 3, complete: true });
  });

  it('decodes UTF-16 as BizTalk writes it, and reports files it cannot read', () => {
    const src = files.find((f) => f.path.endsWith('PaymentToPain001.btm'))!.text;
    const le = new Uint8Array(2 + src.length * 2); le.set([0xff, 0xfe]); for (let i = 0; i < src.length; i++) { le[2 + i * 2] = src.charCodeAt(i) & 255; le[3 + i * 2] = src.charCodeAt(i) >> 8; }
    expect(decodeBiztalkText(le).replace(/^\uFEFF/, '')).toBe(src);
    const inv = inventoryBiztalkApp({ files: [{ path: 'bad.btm', text: '<mapsource><a></mapsource>' }, { path: 'dtd.xsd', text: '<!DOCTYPE x [<!ENTITY a "b">]><x/>' }, { path: 'none.odx', text: 'class X {}' }] });
    expect(inv.unreadable.map((u) => u.path)).toEqual(['dtd.xsd', 'bad.btm', 'none.odx']);
    expect(inv.firstCorridor).toBeNull();
  });

  it('never reports an address or transport setting, and escapes table cells', () => {
    const fs = edit('bindings.xml', (t) => t.replaceAll('<Address>example.invalid</Address>', '<Address>sftp://svc:hunter2@bank.internal/in</Address><TransportTypeData>&lt;Password&gt;hunter2&lt;/Password&gt;</TransportTypeData>').replaceAll('Bank.Payments.Out', 'Bank|Out'));
    const inv = inventoryBiztalkApp({ files: fs });
    expect(JSON.stringify(inv) + biztalkPlanMarkdown(inv)).not.toMatch(/hunter2|bank\.internal/);
    expect(biztalkPlanMarkdown(inv)).toContain('Bank\\|Out');
  });

  it('names a standard from the target namespace only', () => {
    expect(standardOf('urn:iso:std:iso:20022:tech:xsd:pain.001.001.09')).toBe('ISO 20022');
    expect(standardOf('http://schemas.microsoft.com/BizTalk/EDI/X12/2006')).toBe('EDI X12');
    expect(standardOf('http://example.com/pain001')).toBe('other');
    expect(standardOf(null)).toBe('other');
  });
});
