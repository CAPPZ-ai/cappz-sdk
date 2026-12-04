/**
 * Generates skills/using-cappz-marketplace/reference/commands.md from the
 * command table, so the skill can never describe a different tool:
 *   npx vite-node packages/cappz-market/write-docs.ts
 * src/test/cappz-market-tool.test.ts fails when the file is stale.
 */
import { COMMANDS } from './commands';
import { CATEGORIES, REGIONS } from '../../src/lib/marketplace/catalog';

export function commandsMarkdown(): string {
  const toc = COMMANDS.map((c) => `- [${c.name}](#${c.name})`).join('\n');
  const body = COMMANDS.map((c) => {
    const pos = c.params.filter((p) => p.positional).map((p) => (p.required ? ` <${p.name}>` : ` [${p.name}]`)).join('');
    const opts = c.params.filter((p) => !p.positional);
    const rows = opts.length ? `\n| Option | Type | Required | What it is |\n|---|---|---|---|\n${opts.map((p) => `| \`--${p.name.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}\` | ${p.type} | ${p.required ? 'yes' : ''} | ${p.description.replace(/\|/g, '\\|')} |`).join('\n')}\n` : '';
    return `## ${c.name}\n\n\`cappz-market ${c.name}${pos}\`${c.money ? ' — **moves money** (mainnet needs `--yes`)' : ''}\n\n${c.summary}\n${rows}\nMCP tool: \`market_${c.name}\`.\n`;
  }).join('\n');
  return `# cappz-market commands\n\nGenerated from the tool's command table (packages/cappz-market/commands.ts). Every command prints JSON. Errors print \`{ "error", "next" }\` and exit 1. Every command also takes \`--demo\` (practice market), \`--as <party>\` (practice market only) and \`--yes\` (confirm a mainnet money movement).\n\n## Contents\n\n${toc}\n\n${body}`;
}

/** skills/using-cappz-marketplace/reference/catalog.md: every category id with its units, deal kinds, spec fields and examples, from catalog.ts. */
export function catalogMarkdown(): string {
  const esc = (t: string) => t.replace(/\|/g, '\\|');
  const rows = CATEGORIES.map((c) => `| \`${c.id}\` | ${esc(c.label)} | ${c.units.map((u) => `\`${u}\``).join(', ')} | ${c.kinds.join(', ')} | ${c.specFields.map((f) => `\`${f.key}\``).join(', ') || '—'} | ${c.typicalLeadDays ? `${c.typicalLeadDays[0]}–${c.typicalLeadDays[1]}` : '—'} | ${c.tokenizable ? 'yes' : '—'} | ${esc(c.examples.slice(0, 4).join('; ')) || '—'} |`).join('\n');
  const regions = Object.keys(REGIONS).sort().map((r) => `\`${r}\``).join(' ');
  return `# Categories and regions

Generated from the marketplace catalog (src/lib/marketplace/catalog.ts). Every listing and request names one category by id (\`--category\`); its first unit is the default (\`--unit\`). A child category (\`crops/specialty\`) is more precise than its parent (\`crops\`); searching a parent finds its children. Anything not listed fits a category plus a free description: \`goods\` for any other goods, \`services\` for work, \`agents\` for AI agents and automation.

| Category id | What | Units (first = default) | Deal kinds | Spec fields (\`attributes\`) | Typical lead days | Receipt token | Examples |
|---|---|---|---|---|---|---|---|
${rows}

Deal kinds: \`sale\` (buy outright), \`rent\` (use for a period), \`service\` (work done), \`production-contract\` (grown or made to order, paid by stage as it is produced).

## Regions

Places are coarse on purpose so the public log never carries an address: a two-letter US state code (\`--region\`), optionally a county (its 5-digit FIPS code) on the web. Distances for matching are between centroids.

${regions}
`;
}
