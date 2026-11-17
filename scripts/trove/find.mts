// Which design systems have a component. Run: TROVE_DB=<path> tsx scripts/trove/find.mts badge [--json]
import { openTroveDb } from '../../src/trove/db.ts';
import { findComponents } from '../../src/trove/find.ts';

const args = process.argv.slice(2);
const json = args.includes('--json');
const query = args.filter((a) => a !== '--json').join(' ');
if (!query) throw new Error('usage: find.mts <kind or words> [--json]');
const systems = findComponents(openTroveDb(process.env.TROVE_DB!), query, 3);
if (json) {
  process.stdout.write(`${JSON.stringify(systems, null, 1)}\n`);
} else {
  process.stdout.write(`${systems.length} systems have "${query}"\n\n`);
  for (const s of systems) {
    process.stdout.write(`${s.key}  (${s.saves} saves)\n`);
    for (const c of s.components) {
      const add = c.itemUrl ? `pnpm dlx shadcn@latest add ${c.itemUrl}` : '(no verified install link)';
      process.stdout.write(`  ${c.name.padEnd(28)} ${add}\n`);
    }
  }
}
