// Prints the shadcn "registries" block for Trove's design systems, or merges it into a project.
// Run: TROVE_DB=<path> tsx scripts/trove/registries.mts [--only key,key] [--write path/to/components.json]
// --write keeps the project's own entries: a namespace the project already defines is never replaced.
import fs from 'node:fs';
import { openTroveDb } from '../../src/trove/db.ts';
import { chooseRegistries, registriesBlock } from '../../src/trove/agent-registries.ts';

const arg = (flag: string) => { const i = process.argv.indexOf(flag); return i > 0 ? process.argv[i + 1] : undefined; };
const only = arg('--only')?.split(',').map((k) => k.trim()).filter(Boolean);
const block = registriesBlock(chooseRegistries(openTroveDb(process.env.TROVE_DB!), only ? new Set(only) : undefined));
const target = arg('--write');
if (!target) {
  process.stdout.write(`${JSON.stringify({ registries: block }, null, 2)}\n`);
} else {
  const config = JSON.parse(fs.readFileSync(target, 'utf8')) as { registries?: Record<string, unknown> };
  const own = config.registries ?? {};
  const added = Object.keys(block).filter((ns) => !(ns in own));
  fs.writeFileSync(target, `${JSON.stringify({ ...config, registries: { ...block, ...own } }, null, 2)}\n`);
  process.stdout.write(`added ${added.length} registries to ${target}; kept ${Object.keys(own).length} of the project's own\n`);
}
