/**
 * COPE node crystallized.
 * Node ID: v16-22-00-biztalk-inventory-tool
 * Provenance: m/44'/144'/100'/principles/cope/v1#local-first
 *
 * Plan a move off BizTalk, corridor by corridor. Reads files; changes nothing, sends nothing:
 *   deno run --allow-read --allow-write packages/cappz-edge-node/tools/biztalk-inventory.ts --src ./MyBizTalkApp --out ./biztalk-plan
 *   → biztalk-plan/PLAN.md, biztalk-plan/inventory.json
 * Put the exported bindings (.xml) in the source folder too: corridors come from them.
 */
import { BIZTALK_FILE, biztalkPlanMarkdown, decodeBiztalkText, inventoryBiztalkApp, type BiztalkFile } from '../../../src/lib/legacyPort/biztalkInventory.ts';

const flag = (name: string, d?: string) => { const i = Deno.args.indexOf(`--${name}`); return i >= 0 ? Deno.args[i + 1] : d; };
const src = flag('src')?.replace(/[\\/]+$/, ''); const out = flag('out', './biztalk-plan')!;
if (!src) { console.log('biztalk-inventory --src <folder with .btm .xsd .odx .btproj and exported bindings .xml> [--out ./biztalk-plan]'); Deno.exit(2); }

const files: BiztalkFile[] = []; const skipped: string[] = [];
async function walk(dir: string) {
  for await (const e of Deno.readDir(dir)) {
    const p = `${dir}/${e.name}`;
    if (e.isDirectory) { if (!['bin', 'obj', '.git', '.vs', 'node_modules'].includes(e.name)) await walk(p); continue; }
    if (!e.isFile || !BIZTALK_FILE.test(e.name)) continue;
    if ((await Deno.stat(p)).size > 20 * 1024 * 1024) { skipped.push(p); continue; }
    files.push({ path: p.slice(src!.length + 1), text: decodeBiztalkText(await Deno.readFile(p)) });
  }
}
await walk(src);
const inv = inventoryBiztalkApp({ files });
await Deno.mkdir(out, { recursive: true });
await Deno.writeTextFile(`${out}/inventory.json`, JSON.stringify(inv, null, 2));
await Deno.writeTextFile(`${out}/PLAN.md`, biztalkPlanMarkdown(inv));
const t = inv.totals;
console.log(`${t.receivePorts} corridors (wave 1: ${t.byWave[1]}, 2: ${t.byWave[2]}, 3: ${t.byWave[3]}, 4: ${t.byWave[4]}) · ${t.maps} maps · ${t.schemas} schemas · ${t.orchestrations} orchestrations`);
console.log(`assess first: ${inv.firstCorridor ?? 'not decided (no corridor has all its files)'}`);
for (const w of inv.warnings) console.log(`warning: ${w}`);
for (const s of skipped) console.log(`skipped (over 20 MB): ${s}`);
console.log(`plan: ${out}/PLAN.md`);
